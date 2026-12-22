'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

// Pure primitives shared by every provider ledger. Provider-specific usage
// shapes, pricing policies, parsers and persistence stay in their own modules.
// Ledgers are whole-file JSON snapshots, read only at startup: live numbers come
// from memory. Each snapshot holds its source cursors, so usage since the last
// save is replayed from the source after a crash, never lost or counted twice.
const SAVE_DELAY_MS = 5 * 60 * 1000;
const MISSING_SOURCE_BACKOFF_MS = 5 * 60 * 1000;

function num(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function dayKey(timestamp) {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// Return a detached, numeric-only view; callers must not be able to mutate
// ledger state through a historical model snapshot.
function modelHistory(history = {}) {
  return Object.fromEntries(Object.entries(history).map(([day, models]) => [day,
    Object.fromEntries(Object.entries(models || {}).map(([name, row]) => [name, {
      tokens: num(row?.tokens), cost: num(row?.cost),
    }])),
  ]));
}

// Provider transcripts use both ISO strings and Unix timestamps.  Date.parse
// does not accept numeric Unix milliseconds, so normalise the value before it
// reaches dayKey()/new Date(); otherwise an old record can fall back to the
// scan time and be incorrectly reported as today's usage.
function parseTimestamp(value, fallback = Date.now()) {
  if (value instanceof Date) {
    const timestamp = value.getTime();
    return Number.isFinite(timestamp) ? timestamp : fallback;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 0 && value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(text)) {
      const numeric = Number(text);
      if (Number.isFinite(numeric)) return numeric > 0 && numeric < 1e12 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

// A rebuild is allowed to reprice a complete retained ledger, but it must
// never turn a source outage/partial transcript into a lower all-time total.
// These are the usage fields shared by the provider ledgers (unknown fields
// are intentionally ignored so old state files remain forward-compatible).
const MONOTONIC_USAGE_FIELDS = Object.freeze([
  'tokens', 'input', 'output', 'inputTotal', 'cachedInput', 'cacheRead', 'cacheWrite',
  'cacheWrite5m', 'cacheWrite1h', 'cacheCreate', 'reasoningOutput', 'msgs',
  'messages',
]);

function mergeUsageMax(previous, current) {
  const before = previous && typeof previous === 'object' ? previous : {};
  const out = { ...(current && typeof current === 'object' ? current : {}) };
  for (const key of MONOTONIC_USAGE_FIELDS) {
    const a = Number(before[key]);
    const b = Number(out[key]);
    if (Number.isFinite(a) && a > 0 && (!Number.isFinite(b) || b < a)) out[key] = a;
  }
  return out;
}

function usageHasLoss(previous, current) {
  const before = previous && typeof previous === 'object' ? previous : {};
  const after = current && typeof current === 'object' ? current : {};
  return MONOTONIC_USAGE_FIELDS.some((key) => {
    const a = Number(before[key]);
    const b = Number(after[key]);
    return Number.isFinite(a) && a > 0 && (!Number.isFinite(b) || b < a);
  });
}

function mergeLifetime(previous, current) {
  const out = mergeUsageMax(previous, current);
  // Pricing can legitimately move down during a refresh. Preserve cost only
  // when the source itself lost rows; otherwise use the newly repriced value.
  if (usageHasLoss(previous, current)) {
    const before = Number(previous && previous.cost);
    const after = Number(out.cost);
    if (Number.isFinite(before) && before > after) out.cost = before;
  }
  return out;
}

// Detached 24-hour token/cost arrays per day for the detail panel. Only the
// panel reads this, so it is not part of the frequent getStats() payload.
function hourlyHistory(tokensByDay = {}, costByDay = {}) {
  const hours = values => Array.from({ length: 24 }, (_, hour) => num(Array.isArray(values) ? values[hour] : 0));
  const days = new Set([...Object.keys(tokensByDay || {}), ...Object.keys(costByDay || {})]);
  return Object.fromEntries([...days].map(day => [day, {
    tokens: hours(tokensByDay && tokensByDay[day]), cost: hours(costByDay && costByDay[day]),
  }]));
}

// Back off background scans to 5 minutes when a tool's transcript root does
// not exist on this machine; resume the normal cadence as soon as it appears.
function createAdaptiveTimer(fn, { intervalMs = 30000, missingBackoffMs = MISSING_SOURCE_BACKOFF_MS, hasSource } = {}) {
  let timer = null;
  let stopped = false;
  function schedule() {
    if (stopped) return;
    let present = true;
    if (typeof hasSource === 'function') {
      try { present = !!hasSource(); } catch { present = false; }
    }
    const delay = present ? intervalMs : Math.max(intervalMs, missingBackoffMs);
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      Promise.resolve().then(() => fn()).catch(() => {}).finally(schedule);
    }, delay);
    if (timer.unref) timer.unref();
  }
  schedule();
  return {
    stop() {
      stopped = true;
      if (timer) { clearTimeout(timer); timer = null; }
    },
  };
}

// Asynchronous atomic JSON write for background periodic flushes so multi-MB
// ledgers do not block the Electron main thread.
async function writeJsonAtomicAsync(stateDir, statePath, prefix, data) {
  await fsp.mkdir(stateDir, { recursive: true });
  const tmp = path.join(stateDir, `.${prefix}.${process.pid}.${Date.now()}.tmp`);
  await fsp.writeFile(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
  await fsp.rename(tmp, statePath);
  try { await fsp.chmod(statePath, 0o600); } catch {}
}

// Stat-validated JSON cache for frequently queried metadata files (e.g.
// pricing-cache.json) so callers do not re-parse hundreds of KB on every tick.
const jsonFileCache = new Map();
function readJsonCached(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const hit = jsonFileCache.get(filePath);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.value;
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    jsonFileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, value });
    return value;
  } catch {
    jsonFileCache.delete(filePath);
    return null;
  }
}

module.exports = {
  SAVE_DELAY_MS,
  MISSING_SOURCE_BACKOFF_MS,
  createAdaptiveTimer,
  writeJsonAtomicAsync,
  readJsonCached,
  num,
  dayKey,
  modelHistory,
  hourlyHistory,
  parseTimestamp,
  MONOTONIC_USAGE_FIELDS,
  usageHasLoss,
  mergeUsageMax,
  mergeLifetime,
};
