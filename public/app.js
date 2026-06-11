/* ─── State ───────────────────────────────────────────────────────────────── */
let nextRunTime        = null;
let autoRefreshSecs    = 30;
let autoRefreshTimer   = null;
let pollingTimer       = null;

/* ─── Theme ───────────────────────────────────────────────────────────────── */
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const btn = document.getElementById('themeBtn');
  if (btn) btn.textContent = theme === 'light' ? '🌙' : '☀️';
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') || 'dark';
  const next = current === 'dark' ? 'light' : 'dark';
  localStorage.setItem('theme', next);
  applyTheme(next);
}

/* ─── Bootstrap ──────────────────────────────────────────────────────────── */
document.addEventListener('DOMContentLoaded', () => {
  const savedTheme = localStorage.getItem('theme') || 'dark';
  applyTheme(savedTheme);
  loadAll();
  resetAutoRefresh();
  setInterval(tickCountdowns, 1000);
});

/* ─── Auto-refresh ───────────────────────────────────────────────────────── */
function resetAutoRefresh() {
  autoRefreshSecs = 30;
  clearInterval(autoRefreshTimer);
  autoRefreshTimer = setInterval(() => {
    autoRefreshSecs--;
    if (autoRefreshSecs <= 0) {
      autoRefreshSecs = 30;
      loadAll();
    }
  }, 1000);
}

/* ─── Tick every second ──────────────────────────────────────────────────── */
function tickCountdowns() {
  // Auto-refresh countdown
  const rc = document.getElementById('refreshCountdown');
  if (rc) rc.textContent = `${autoRefreshSecs}s`;

  // Next scheduled run countdown
  if (nextRunTime) {
    const diffSec = Math.max(0, Math.floor((new Date(nextRunTime) - Date.now()) / 1000));
    const m = Math.floor(diffSec / 60);
    const s = diffSec % 60;
    const el = document.getElementById('statNextRun');
    if (el) el.textContent = `${m}:${String(s).padStart(2, '0')}`;
  }
}

/* ─── Main data loader ───────────────────────────────────────────────────── */
async function loadAll() {
  try {
    const [statusRes, delaysRes, historyRes] = await Promise.all([
      fetch('/api/status'),
      fetch('/api/delays/latest'),
      fetch('/api/delays/history'),
    ]);

    const status  = await statusRes.json();
    const delays  = delaysRes.ok  ? await delaysRes.json()  : null;
    const history = historyRes.ok ? await historyRes.json() : [];

    renderStatus(status);
    if (delays)  renderDelays(delays);
    renderHistory(history);
  } catch (e) {
    console.error('loadAll error:', e);
  }
  resetAutoRefresh();
}

/* ─── Render: status cards ───────────────────────────────────────────────── */
function renderStatus(s) {
  const dot   = document.getElementById('statusDot');
  const label = document.getElementById('statusLabel');
  const btn   = document.getElementById('runBtn');

  if (s.isRunning) {
    dot.className   = 'dot running';
    label.textContent = 'Scanning…';
    btn.disabled    = true;
    startPolling();
  } else {
    dot.className   = 'dot idle';
    label.textContent = 'Idle';
    btn.disabled    = false;
    stopPolling();
  }

  if (s.nextRun)       nextRunTime = s.nextRun;
  if (s.lastRun)       setText('statLastUpdated', formatTime(s.lastRun));
  if (s.lastDurationMs !== null && s.lastDurationMs !== undefined)
                       setText('statDuration', `${(s.lastDurationMs / 1000).toFixed(1)}s`);
  if (s.routesChecked !== null && s.routesChecked !== undefined)
                       setText('statRoutes', s.routesChecked.toLocaleString());
}

/* ─── Render: delay table ────────────────────────────────────────────────── */
function renderDelays(data) {
  const delays = data.delays || [];
  const count  = delays.length;

  setText('statDelayed', count);
  setText('delayBadge',  count);

  // Accent card when there are delays
  document.getElementById('delayCard')
    .classList.toggle('accent', count > 0);

  const tbody = document.getElementById('delayBody');

  if (count === 0) {
    tbody.innerHTML = `
      <tr class="empty-row">
        <td colspan="9">
          <div class="empty-state">
            <span style="font-size:32px">✅</span>
            <span>No delays detected right now</span>
          </div>
        </td>
      </tr>`;
    return;
  }

  tbody.innerHTML = delays.map(f => `
    <tr>
      <td><span class="cell-flight">${esc(f.flight)}</span></td>
      <td><span class="cell-airport">${esc(f.from)}</span></td>
      <td><span class="cell-airport">${esc(f.to)}</span></td>
      <td class="cell-time">${esc(f.date)}</td>
      <td class="cell-time">${fmtIso(f.scheduledDep)}</td>
      <td class="cell-time">${fmtIso(f.estimatedDep || f.actualDep)}</td>
      <td>${delayBadge(f.depDelayMin)}</td>
      <td>${delayBadge(f.arrDelayMin)}</td>
      <td>${statusBadge(f.status)}</td>
    </tr>
  `).join('');
}

/* ─── Render: history bar chart ──────────────────────────────────────────── */
function renderHistory(history) {
  const chart = document.getElementById('historyChart');
  if (!history || history.length === 0) {
    chart.innerHTML = `<div class="empty-state"><span>No history yet</span></div>`;
    return;
  }

  const recent = history.slice(0, 20).reverse();
  const max    = Math.max(...recent.map(h => h.delayedCount), 1);

  chart.innerHTML = recent.map(h => {
    const height = Math.max(4, Math.round((h.delayedCount / max) * 72));
    const t      = new Date(h.timestamp)
      .toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return `
      <div class="bar-wrap" title="${t} — ${h.delayedCount} delayed / ${h.routesChecked} routes">
        <div class="bar ${h.delayedCount === 0 ? 'bar-zero' : ''}" style="height:${height}px"></div>
        <div class="bar-label">${t}</div>
      </div>`;
  }).join('');
}

/* ─── Action: trigger manual run ─────────────────────────────────────────── */
async function triggerRun() {
  const btn = document.getElementById('runBtn');
  btn.disabled = true;
  try {
    const resp = await fetch('/api/monitor/run', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ force: false }),
    });
    if (resp.ok) {
      document.getElementById('statusDot').className   = 'dot running';
      document.getElementById('statusLabel').textContent = 'Scanning…';
      startPolling();
    } else {
      btn.disabled = false;
    }
  } catch {
    btn.disabled = false;
  }
}

/* ─── Status polling (while running) ────────────────────────────────────── */
function startPolling() {
  if (pollingTimer) return;
  pollingTimer = setInterval(async () => {
    try {
      const s = await fetch('/api/status').then(r => r.json());
      renderStatus(s);
      if (!s.isRunning) {
        stopPolling();
        loadAll();
      }
    } catch { /* ignore */ }
  }, 2000);
}

function stopPolling() {
  if (pollingTimer) {
    clearInterval(pollingTimer);
    pollingTimer = null;
  }
}

/* ─── Helpers ─────────────────────────────────────────────────────────────── */
function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}

function formatTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function fmtIso(iso) {
  if (!iso) return '<span style="color:var(--muted)">—</span>';
  return `<span class="cell-time">${formatTime(iso)}</span>`;
}

function delayBadge(mins) {
  if (!mins || mins <= 0) return '<span style="color:var(--muted)">—</span>';
  const cls = mins >= 60 ? 'delay-high' : mins >= 30 ? 'delay-medium' : 'delay-low';
  return `<span class="delay-badge ${cls}">+${mins} min</span>`;
}

function statusBadge(status) {
  const map = {
    OnTime:    ['status-ontime',    'On Time'],
    Delay:     ['status-delay',     'Delayed'],
    Cancelled: ['status-cancelled', 'Cancelled'],
  };
  const [cls, label] = map[status] || ['status-unknown', status || 'Unknown'];
  return `<span class="status-badge ${cls}">${label}</span>`;
}

function esc(str) {
  if (str == null) return '—';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
