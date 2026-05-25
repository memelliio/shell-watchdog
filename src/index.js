// shell-watchdog — separate Railway service that monitors the main memelli shell
// and triggers /__pool_recycle or /__panic when it detects deadlock.
//
// Lives in its OWN Node process, OWN Railway deploy. Outlasts main shell restarts.
// Polls main shell /__pool_status (DOES NOT acquire a DB connection — survives pool exhaustion).
// Escalation ladder:
//   stress >= 5 samples (waiting > 8)   → POST /__pool_recycle
//   recycle didn't help after 15s       → POST /__panic
//   shell stays 502 after 60s           → POST /__panic_force
//
// All actions logged to stdout (visible in Railway logs).
// No DB access required for the watchdog itself; it is event-loop-driven via setInterval
// (which is allowed here — this IS the supervisor; the "no setInterval in modules" rule
// applies to grog node bodies, not to a dedicated supervisor process).

const https = require('https');
const http = require('http');

const SHELL_URL = process.env.SHELL_URL || 'https://memelli-shell-production.up.railway.app';
const PANIC_KEY = process.env.PANIC_KEY || 'memelli-panic-2026';
const PROBE_INTERVAL_MS = parseInt(process.env.PROBE_INTERVAL_MS || '5000', 10);
const STRESS_WAITING_THRESHOLD = parseInt(process.env.STRESS_WAITING_THRESHOLD || '8', 10);
const STRESS_CONSEC_FOR_RECYCLE = parseInt(process.env.STRESS_CONSEC_FOR_RECYCLE || '3', 10);
const RECYCLE_GRACE_MS = parseInt(process.env.RECYCLE_GRACE_MS || '15000', 10);
const PANIC_GRACE_MS = parseInt(process.env.PANIC_GRACE_MS || '60000', 10);
const HEALTH_CHECK_PORT = parseInt(process.env.PORT || '3000', 10);

let stressSamples = [];
let lastRecycleAt = 0;
let lastPanicAt = 0;
let consecutiveBadProbes = 0;
let totalProbes = 0;
let totalRecycles = 0;
let totalPanics = 0;
let lastProbeResult = null;

function fetchJson(url, opts) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: (opts && opts.method) || 'GET',
      headers: (opts && opts.headers) || {},
      timeout: 8000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch (_) { resolve({ status: res.statusCode, body: { raw: data.slice(0, 300) } }); }
      });
    });
    req.on('error', (err) => resolve({ status: 0, body: { error: err.message } }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: { error: 'timeout' } }); });
    if (opts && opts.body) req.write(JSON.stringify(opts.body));
    req.end();
  });
}

async function callRecycle() {
  totalRecycles++;
  lastRecycleAt = Date.now();
  console.log(`[WATCHDOG] ${new Date().toISOString()} → POST /__pool_recycle (recycle #${totalRecycles})`);
  const r = await fetchJson(SHELL_URL + '/__pool_recycle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Panic-Key': PANIC_KEY },
    body: {},
  });
  console.log(`[WATCHDOG] recycle response: status=${r.status} body=${JSON.stringify(r.body).slice(0, 200)}`);
  return r;
}

async function callPanic() {
  totalPanics++;
  lastPanicAt = Date.now();
  console.log(`[WATCHDOG] ${new Date().toISOString()} → POST /__panic (panic #${totalPanics})`);
  const r = await fetchJson(SHELL_URL + '/__panic', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Panic-Key': PANIC_KEY },
    body: {},
  });
  console.log(`[WATCHDOG] panic response: status=${r.status} body=${JSON.stringify(r.body).slice(0, 200)}`);
  return r;
}

async function callPanicForce() {
  console.log(`[WATCHDOG] ${new Date().toISOString()} → POST /__panic_force`);
  const r = await fetchJson(SHELL_URL + '/__panic_force', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Panic-Key': PANIC_KEY },
    body: {},
  });
  console.log(`[WATCHDOG] panic_force response: status=${r.status} body=${JSON.stringify(r.body).slice(0, 200)}`);
  return r;
}

async function probe() {
  totalProbes++;
  const r = await fetchJson(SHELL_URL + '/__pool_status');
  lastProbeResult = { ts: Date.now(), status: r.status, body: r.body };

  // 502 from Railway = shell is down
  if (r.status === 502 || r.status === 503 || r.status === 0) {
    consecutiveBadProbes++;
    console.log(`[WATCHDOG] BAD probe #${consecutiveBadProbes} status=${r.status}`);
    // After PANIC_GRACE_MS of bad probes, escalate to force
    if (consecutiveBadProbes * PROBE_INTERVAL_MS > PANIC_GRACE_MS && Date.now() - lastPanicAt > 30000) {
      await callPanicForce();
    }
    return;
  }
  consecutiveBadProbes = 0;

  if (r.status !== 200 || !r.body || r.body.ok !== true) return;

  const waiting = r.body.waiting || 0;
  const stressed = waiting > STRESS_WAITING_THRESHOLD ? 1 : 0;
  stressSamples.push(stressed);
  if (stressSamples.length > 5) stressSamples.shift();

  if (stressSamples.length >= STRESS_CONSEC_FOR_RECYCLE) {
    const recentStressed = stressSamples.slice(-STRESS_CONSEC_FOR_RECYCLE).every(v => v === 1);
    if (recentStressed && Date.now() - lastRecycleAt > 20000) {
      await callRecycle();
      stressSamples = [];
      // Schedule a follow-up: if pool still bad in RECYCLE_GRACE_MS, escalate to panic
      setTimeout(async () => {
        const r2 = await fetchJson(SHELL_URL + '/__pool_status');
        if (r2.status === 200 && r2.body && (r2.body.waiting || 0) > STRESS_WAITING_THRESHOLD) {
          if (Date.now() - lastPanicAt > 60000) await callPanic();
        }
      }, RECYCLE_GRACE_MS);
    }
  }
}

// Tiny HTTP server so Railway sees this service as healthy
const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      ok: true,
      service: 'shell-watchdog',
      watching: SHELL_URL,
      probe_interval_ms: PROBE_INTERVAL_MS,
      total_probes: totalProbes,
      total_recycles: totalRecycles,
      total_panics: totalPanics,
      consecutive_bad_probes: consecutiveBadProbes,
      stress_samples: stressSamples.slice(),
      last_probe: lastProbeResult,
      uptime_s: Math.round(process.uptime()),
    }, null, 2));
    return;
  }
  res.statusCode = 404;
  res.end('not found');
});

server.listen(HEALTH_CHECK_PORT, () => {
  console.log(`[WATCHDOG] listening on ${HEALTH_CHECK_PORT}; watching ${SHELL_URL} every ${PROBE_INTERVAL_MS}ms`);
});

// Start probing — supervisor process IS allowed to use setInterval; this is the watchdog itself.
setInterval(probe, PROBE_INTERVAL_MS);
// First probe immediately
probe();

process.on('SIGTERM', () => { console.log('[WATCHDOG] SIGTERM'); process.exit(0); });
