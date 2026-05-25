# memelli shell-watchdog

Separate Railway service that monitors the main memelli shell process and triggers cheap recovery (`/__pool_recycle`) or full restart (`/__panic`, `/__panic_force`) when it detects pool deadlock.

## Why a separate service?

The main shell (`infinity-database`) runs HTTP serving + grog dispatch in the same Node process and shares one 30-connection pg pool. When grog cascades saturate the pool, customer-facing routes (`/`) starve. Even if we add backpressure inside the shell, a sufficiently bad bug can still wedge the process — and at that point nothing inside the process can recover itself reliably.

This watchdog lives in its own Railway service, with its own process and no DB pool. It can ALWAYS call the shell's recovery endpoints because it's outside the deadlock.

## Behavior

Polls `https://memelli-shell-production.up.railway.app/__pool_status` every 5s.

Escalation ladder:
| Trigger | Action |
|---|---|
| `waiting > 8` for 3 consecutive samples | POST `/__pool_recycle` (cheap; new pool, no exit) |
| 15s after recycle, still stressed | POST `/__panic` (`process.exit(0)`; Railway auto-restart) |
| 60s of 502/503/connection-refused | POST `/__panic_force` (exit + abort backup) |

## Deploy

1. Push this repo to GitHub
2. Create a new Railway service pointing at the repo
3. Set env: `PANIC_KEY` (must match main shell), optionally `SHELL_URL`, `PROBE_INTERVAL_MS`
4. Railway will run `npm start` — node `src/index.js`

That's it. No DB, no dependencies. Single 200-line file.

## Self-health

GET `/health` on this service returns its own stats: probe count, recycle count, panic count, current stress samples.
