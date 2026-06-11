const express = require('express');
const path    = require('path');
const fs      = require('fs');
const cron    = require('node-cron');
const { fetchFlightPairs, checkDelays, resolveVersion, proxyManager } = require('./wizzApi');

const app  = express();
const PORT = 3000;

// ── Paths ─────────────────────────────────────────────────────────────────────
const DATA_DIR    = path.join(__dirname, 'data');
const LATEST_FILE = path.join(DATA_DIR, 'delays_latest.json');
const LOG_FILE    = path.join(DATA_DIR, 'delays_log.json');
const CACHE_FILE  = path.join(DATA_DIR, 'flight_pairs_cache.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ── In-memory state ───────────────────────────────────────────────────────────
const state = {
  isRunning:    false,
  lastRun:      null,
  nextRun:      null,
  lastDuration: null,
  latestResult: null,
};

// Load persisted data on startup
try {
  if (fs.existsSync(LATEST_FILE)) {
    state.latestResult = JSON.parse(fs.readFileSync(LATEST_FILE, 'utf8'));
    state.lastRun      = state.latestResult.checkedAt;
    state.lastDuration = state.latestResult.durationMs;
  }
} catch { /* ignore */ }

// ── Next cron-run calculator ───────────────────────────────────────────────────
function computeNextRun() {
  const now  = new Date();
  const next = new Date(now);
  next.setSeconds(0, 0);
  const m        = next.getMinutes();
  const nextMins = Math.ceil((m + 1) / 15) * 15;
  if (nextMins >= 60) {
    next.setHours(next.getHours() + 1, 0, 0, 0);
  } else {
    next.setMinutes(nextMins, 0, 0);
  }
  return next.toISOString();
}

state.nextRun = computeNextRun();

// ── Core monitor cycle ────────────────────────────────────────────────────────
async function runMonitorCycle(force = false) {
  if (state.isRunning) {
    console.log('[monitor] Already running – skipping.');
    return null;
  }

  state.isRunning = true;
  const start = Date.now();
  console.log(`\n[${new Date().toISOString()}] ── Monitor cycle started ──`);

  try {
    // 0. Always resolve the latest API version
    await resolveVersion();

    // 1. Get / refresh pairs cache (every 60 min)
    let pairs;
    const cacheAgeMin = fs.existsSync(CACHE_FILE)
      ? (Date.now() - fs.statSync(CACHE_FILE).mtimeMs) / 60_000
      : Infinity;

    if (force || cacheAgeMin > 60) {
      console.log(`  → Fetching flight pairs (cache age: ${Math.round(cacheAgeMin)} min)…`);
      const freshPairs = await fetchFlightPairs();

      // Merge with existing cache: keep old pairs whose std is still in the
      // next-24h window even if SmartSearch stopped returning them (closed for booking).
      const now24    = new Date();
      const cutoff24 = new Date(now24.getTime() + 24 * 60 * 60 * 1000);
      const merged   = new Map();

      // 1. Load existing cache first (older entries, within window)
      if (fs.existsSync(CACHE_FILE)) {
        try {
          const old = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
          for (const p of old) {
            const std = new Date(p.std);
            if (std >= now24 && std <= cutoff24)
              merged.set(`${p.dep}|${p.arr}`, p);
          }
        } catch { /* ignore corrupt cache */ }
      }

      // 2. Overlay with fresh API results (may update std to a newer flight)
      for (const p of freshPairs)
        merged.set(`${p.dep}|${p.arr}`, p);

      pairs = Array.from(merged.values());
      fs.writeFileSync(CACHE_FILE, JSON.stringify(pairs, null, 2));
      console.log(`  → Cached ${pairs.length} unique routes (${freshPairs.length} from API + ${pairs.length - freshPairs.length} retained)`);
    } else {
      pairs = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      console.log(`  → Using ${pairs.length} cached routes (${Math.round(cacheAgeMin)} min old)`);
    }

    // 2. Parallel delay check
    console.log(`  → Checking delays for ${pairs.length} routes…`);
    const delays = await checkDelays(pairs);
    const durationMs = Date.now() - start;

    // 3. Build result object
    const result = {
      checkedAt:     new Date().toISOString(),
      durationMs,
      routesChecked: pairs.length,
      delayedCount:  delays.length,
      delays,
    };

    // 4. Persist latest snapshot
    fs.writeFileSync(LATEST_FILE, JSON.stringify(result, null, 2));
    state.latestResult = result;
    state.lastRun      = result.checkedAt;
    state.lastDuration = durationMs;

    // 5. Append to rolling log (keep 500 entries)
    const log = fs.existsSync(LOG_FILE)
      ? JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'))
      : [];
    log.unshift({
      timestamp:     result.checkedAt,
      durationMs,
      routesChecked: result.routesChecked,
      delayedCount:  result.delayedCount,
    });
    fs.writeFileSync(LOG_FILE, JSON.stringify(log.slice(0, 500), null, 2));

    console.log(`[${new Date().toISOString()}] ── Done in ${(durationMs / 1000).toFixed(1)}s | ${delays.length} delayed ──`);
    return result;
  } catch (err) {
    console.error('[monitor] Error:', err.message);
    return null;
  } finally {
    state.isRunning = false;
  }
}

// ── Scheduler: every 15 minutes ───────────────────────────────────────────────
cron.schedule('*/15 * * * *', () => {
  state.nextRun = computeNextRun();
  runMonitorCycle();
});

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── REST API ─────────────────────────────────────────────────────────────────

// GET /api/status
app.get('/api/status', (req, res) => {
  res.json({
    isRunning:     state.isRunning,
    lastRun:       state.lastRun,
    nextRun:       state.nextRun,
    lastDurationMs: state.lastDuration,
    delayedCount:  state.latestResult?.delayedCount ?? null,
    routesChecked: state.latestResult?.routesChecked ?? null,
  });
});

// GET /api/delays/latest
app.get('/api/delays/latest', (req, res) => {
  if (!state.latestResult)
    return res.status(404).json({ error: 'No data yet – first scan in progress.' });
  res.json(state.latestResult);
});

// GET /api/delays/history
app.get('/api/delays/history', (req, res) => {
  if (!fs.existsSync(LOG_FILE)) return res.json([]);
  try   { res.json(JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'))); }
  catch { res.json([]); }
});

// GET /api/proxy/status
app.get('/api/proxy/status', (req, res) => {
  res.json(proxyManager.stats());
});

// POST /api/proxy/reload
app.post('/api/proxy/reload', (req, res) => {
  proxyManager.reload();
  res.json({ ok: true, ...proxyManager.stats() });
});

// POST /api/monitor/run  { force: true|false }
app.post('/api/monitor/run', (req, res) => {
  if (state.isRunning)
    return res.status(409).json({ error: 'Monitor is already running.' });
  const force = req.body?.force === true;
  res.json({ started: true, force });
  runMonitorCycle(force);
});

// ── Start ─────────────────────────────────────────────────────────────────────
(async () => {
  app.listen(PORT, () => {
    console.log(`\n🚀  Wizz Delay Monitor  →  http://localhost:${PORT}`);
    console.log(`📅  Next scheduled run:    ${state.nextRun}\n`);
    runMonitorCycle(); // immediate first scan (resolves version internally)
  });
})();
