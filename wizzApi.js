const axios              = require('axios');
const fs                 = require('fs');
const path               = require('path');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

const CONCURRENCY = 40;

// ── Proxy manager ─────────────────────────────────────────────────────────────
const _proxyManager = (() => {
  let _agents  = [];
  let _enabled = false;
  let _counter = 0;

  function load() {
    try {
      const cfg = JSON.parse(
        fs.readFileSync(path.join(__dirname, 'proxies.json'), 'utf8')
      );
      _enabled = cfg.enabled === true && Array.isArray(cfg.proxies) && cfg.proxies.length > 0;
      if (!_enabled) { console.log('[proxy] Disabled – running without proxies'); return; }

      _agents = cfg.proxies.map(url => {
        const isSocks = url.startsWith('socks');
        const agent   = isSocks ? new SocksProxyAgent(url) : new HttpsProxyAgent(url);
        return { url, agent };
      });
      console.log(`[proxy] Loaded ${_agents.length} proxies (strategy: ${cfg.strategy || 'round-robin'})`);
    } catch (e) {
      console.warn('[proxy] Could not load proxies.json – running without proxies:', e.message);
    }
  }

  function next() {
    if (!_enabled || _agents.length === 0) return null;
    const entry = _agents[_counter % _agents.length];
    _counter++;
    return entry.agent;
  }

  function stats() {
    return { enabled: _enabled, total: _agents.length, used: _counter };
  }

  load(); // load on startup
  return { next, reload: load, stats };
})();

// ── Dynamic version (fetched from be.wizzair.com/version.json) ───────────────
let _apiVersion = '28.10.1'; // fallback
let _baseUrl    = `https://be.wizzair.com/${_apiVersion}/Api`;

async function resolveVersion() {
  try {
    const agent = _proxyManager.next();
    const { data } = await axios.get('https://be.wizzair.com/version.json', {
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36' },
      timeout: 8000,
      responseType: 'text',
      ...(agent && { httpsAgent: agent }),
    });
    const json = JSON.parse(data.replace(/^\uFEFF/, '').trim());
    const ver  = json?.ApiVersion || json?.apiVersion || json?.version;
    if (ver) {
      _apiVersion = ver;
      _baseUrl    = `https://be.wizzair.com/${ver}/Api`;
      console.log(`[wizzApi] API version resolved: ${ver}`);
    } else {
      console.warn('[wizzApi] version.json had no version field – using fallback:', _apiVersion);
    }
  } catch (e) {
    console.warn('[wizzApi] Could not fetch version.json – using fallback:', _apiVersion, e.message);
  }
  return _apiVersion;
}

const IATA_CODES = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'iata_codes.json'), 'utf8').replace(/^\uFEFF/, '')
);

const HEADERS = {
  accept:               'application/json, text/plain, */*',
  'accept-language':    'en-US,en;q=0.9',
  origin:               'https://www.wizzair.com',
  referer:              'https://www.wizzair.com/',
  'sec-ch-ua':          '"Google Chrome";v="149", "Chromium";v="149", "Not)A;Brand";v="24"',
  'sec-ch-ua-mobile':   '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest':     'empty',
  'sec-fetch-mode':     'cors',
  'sec-fetch-site':     'same-site',
  'user-agent':         'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
};

// ── Concurrency-limited parallel execution ────────────────────────────────────
async function withConcurrency(concurrency, items, fn) {
  const results = new Array(items.length).fill(null);
  let idx = 0;

  async function worker() {
    while (true) {
      const i = idx++;
      if (i >= items.length) break;
      try   { results[i] = await fn(items[i], i); }
      catch { results[i] = null; }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, worker)
  );
  return results;
}

// ── Fetch all flights for one IATA code on one date ───────────────────────────
async function fetchFlightsForDate(code, date) {
  try {
    const agent = _proxyManager.next();
    const { data } = await axios.post(
      `${_baseUrl}/search/SmartSearchCheapFlightsV2`,
      {
        departureStations: [code],
        arrivalStations:   null,
        stdPlan:           null,
        isReturnFlight:    false,
        tripDuration:      'anytime',
        pax:               1,
        dateFilterType:    'Exact',
        departureDate:     date,
        returnDate:        null,
      },
      { headers: { ...HEADERS, 'content-type': 'application/json' }, timeout: 15000, ...(agent && { httpsAgent: agent }) }
    );
    return data?.items || [];
  } catch {
    return [];
  }
}

// ── Build unique dep/arr pairs for the next 24 hours ─────────────────────────
async function fetchFlightPairs() {
  const now    = new Date();
  const cutoff = new Date(now.getTime() + 24 * 60 * 60 * 1000);

  const dates = [...new Set([
    now.toISOString().split('T')[0],
    cutoff.toISOString().split('T')[0],
  ])];

  const tasks = [];
  for (const date of dates)
    for (const code of IATA_CODES)
      tasks.push({ code, date });

  const results = await withConcurrency(
    CONCURRENCY,
    tasks,
    ({ code, date }) => fetchFlightsForDate(code, date)
  );

  const pairsMap = new Map();
  for (const items of results) {
    if (!items) continue;
    for (const item of items) {
      const f = item?.outboundFlight;
      if (!f) continue;
      const std = new Date(f.std);
      if (std >= now && std <= cutoff) {
        const key = `${f.departureStation}|${f.arrivalStation}`;
        if (!pairsMap.has(key))
          pairsMap.set(key, { dep: f.departureStation, arr: f.arrivalStation, std: f.std });
      }
    }
  }

  return Array.from(pairsMap.values());
}

// ── Fetch live flight status for one route ────────────────────────────────────
async function fetchFlightInfo(dep, arr) {
  try {
    const agent = _proxyManager.next();
    const { data } = await axios.post(
      `${_baseUrl}/asset/flightinformation`,
      { departureIATA: dep, arrivalIATA: arr },
      { headers: { ...HEADERS, 'content-type': 'application/json' }, timeout: 15000, ...(agent && { httpsAgent: agent }) }
    );
    return data?.flightInformationResponseItems || [];
  } catch {
    return [];
  }
}

// ── Check all pairs and return only delayed flights ───────────────────────────
async function checkDelays(pairs) {
  const now    = new Date();
  const cutoff = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const validDates = new Set([
    now.toISOString().split('T')[0],
    cutoff.toISOString().split('T')[0],
  ]);

  const results = await withConcurrency(
    CONCURRENCY,
    pairs,
    ({ dep, arr }) => fetchFlightInfo(dep, arr)
  );

  const delayed = [];
  for (const items of results) {
    if (!items) continue;
    for (const f of items) {
      const opDay = f.operationDay?.split('T')[0];
      if (!validDates.has(opDay)) continue;

      const std = new Date(f.scheduledDepartureTime);
      if (std < now || std > cutoff) continue;

      const depDelay = parseInt(f.departureDelayMinutes) || 0;
      if (depDelay > 0) {
        delayed.push({
          flight:        `${f.carrierCode || 'W6'}${f.flightNumber}`,
          from:          f.departureAirport,
          to:            f.arrivalAirport,
          date:          opDay,
          scheduledDep:  f.scheduledDepartureTime,
          estimatedDep:  f.estimatedDepartureTime,
          actualDep:     f.actualDepartureTime,
          depDelayMin:   depDelay,
          arrDelayMin:   parseInt(f.arrivalDelayMinutes) || 0,
          status:        f.flightStatus,
        });
      }
    }
  }

  return delayed.sort((a, b) => b.depDelayMin - a.depDelayMin);
}

module.exports = { fetchFlightPairs, checkDelays, IATA_CODES, resolveVersion, proxyManager: _proxyManager };
