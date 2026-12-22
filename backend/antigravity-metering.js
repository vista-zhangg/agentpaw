'use strict';

// Persistent Google Antigravity token & cost ledger (read-only, from transcripts).
//
// Antigravity writes one JSONL transcript per conversation under:
//   ~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
//   ~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
//   ~/.gemini/antigravity-ide/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
//
// Model turns are recorded as `type: "PLANNER_RESPONSE"` rows carrying:
//   { step_index, created_at, model, input_tokens, cache_read_tokens, output_tokens }
//
// Token semantics (verified against live multi-step trajectories):
//   - `input_tokens` is UNCACHED new input tokens.
//   - `cache_read_tokens` is a SEPARATE cached input category (NOT a subset of
//     `input_tokens`), matching Claude / opencode separate-cache semantics.
//   - Total input = input_tokens + cache_read_tokens (+ cache_write_tokens if present).
//   - Total tokens = total input + output_tokens.
//
// Model names often include thinking-effort suffixes (e.g. `gemini-4-neon-medium`,
// `gemini-4-hydrogen-tiered-high`, `claude-opus-5-5-low`). Pricing resolves exact
// model ids first, then strips effort suffixes to hit models.dev prices, and falls
// back to built-in family rates when offline.

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { STATE_DIR } = require('./paths');
const {
  SAVE_DELAY_MS,
  createAdaptiveTimer,
  writeJsonAtomicAsync,
  readJsonCached,
  num,
  dayKey,
  modelHistory,
  hourlyHistory,
  parseTimestamp,
  mergeLifetime,
} = require('./metering-common');
const { createMeterQueue } = require('./meter-queue');

const DEFAULT_BRAIN_DIRS = Object.freeze([
  path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
  path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
  path.join(os.homedir(), '.gemini', 'antigravity-ide', 'brain'),
]);
const PRICING_CACHE_PATH = path.join(STATE_DIR, 'pricing-cache.json');
const PRICING_OVERRIDE_PATH = path.join(STATE_DIR, 'antigravity-pricing.json');
const SCHEMA_VERSION = 1;
const DAILY_KEEP_DAYS = 95;
const BACKFILL_MS = DAILY_KEEP_DAYS * 24 * 60 * 60 * 1000;

// USD per 1,000,000 tokens. Offline fallback when pricing-cache.json is absent.
const DEFAULT_PRICING = {
  'gemini-4-neon':     { input: 3.00,  output: 15.00, cachedInput: 0.15,   cacheWrite: 3.75  },
  'gemini-4-carbon':   { input: 4.00,  output: 20.00, cachedInput: 0.20,   cacheWrite: 5.00  },
  'gemini-4-hydrogen': { input: 1.50,  output: 7.50,  cachedInput: 0.075,  cacheWrite: 1.875 },
  'gemini-4-helium':   { input: 1.575, output: 7.875, cachedInput: 0.0788, cacheWrite: 1.9688 },
  gemini:              { input: 1.25,  output: 10.00, cachedInput: 0.125,  cacheWrite: 1.5625 },
  'claude-opus':       { input: 4.00,  output: 20.00, cachedInput: 0.20,   cacheWrite: 5.00  },
  'claude-sonnet':     { input: 2.00,  output: 10.00, cachedInput: 0.10,   cacheWrite: 2.50  },
  'claude-haiku':      { input: 1.00,  output: 5.00,  cachedInput: 0.10,   cacheWrite: 1.25  },
  gpt:                 { input: 1.25,  output: 10.00, cachedInput: 0.125,  cacheWrite: 1.5625 },
  default:             { input: 1.50,  output: 7.50,  cachedInput: 0.075,  cacheWrite: 1.875 },
};

function normModelName(model) {
  const s = String(model || '').toLowerCase().trim();
  if (!s) return '';
  return s
    .replace(/-\d{4}-\d{2}-\d{2}\b/g, '')
    .replace(/-\d{4}\d{2}\d{2}\b/g, '')
    .replace(/@.*$/, '')
    .split('/')
    .pop() || s;
}

function stripEffortSuffix(norm) {
  return String(norm || '').replace(/-(?:tiered-)?(?:low|medium|high|xhigh|extra)$/i, '');
}

function normalizePriceRow(row, fallback = DEFAULT_PRICING.default) {
  const input = Number.isFinite(row && row.input) ? row.input : fallback.input;
  const output = Number.isFinite(row && row.output) ? row.output : fallback.output;
  const cachedInput = Number.isFinite(row && row.cachedInput)
    ? row.cachedInput
    : Number.isFinite(row && row.cacheRead) ? row.cacheRead : input * 0.1;
  const cacheWrite = Number.isFinite(row && row.cacheWrite)
    ? row.cacheWrite
    : Number.isFinite(row && row.cacheWrite5m) ? row.cacheWrite5m : input * 1.25;
  return { input, output, cachedInput, cacheWrite };
}

function loadPricing(pricingCachePath = PRICING_CACHE_PATH, pricingOverridePath = PRICING_OVERRIDE_PATH) {
  const out = JSON.parse(JSON.stringify(DEFAULT_PRICING));
  out._models = {};
  const cache = readJsonCached(pricingCachePath);
  if (cache && typeof cache === 'object') {
    for (const table of ['openaiModels', 'otherModels', 'models']) {
      const rows = cache[table] && typeof cache[table] === 'object' ? cache[table] : {};
      for (const [id, row] of Object.entries(rows)) {
        if (row && typeof row === 'object' && Number.isFinite(row.input)) {
          const k = normModelName(id);
          out._models[k] = normalizePriceRow(row, out._models[k] || out.default);
        }
      }
    }
  }
  try {
    const raw = JSON.parse(fs.readFileSync(pricingOverridePath, 'utf8'));
    for (const [key, row] of Object.entries(raw)) {
      if (key === 'models' && row && typeof row === 'object') {
        for (const [id, r] of Object.entries(row)) {
          const k = normModelName(id);
          if (r && typeof r === 'object') out._models[k] = normalizePriceRow(r, out._models[k] || out.default);
        }
      } else if (row && typeof row === 'object') {
        out[key] = normalizePriceRow(row, out[key] || out.default);
      }
    }
  } catch {}
  return out;
}

function priceFor(model, pricing = DEFAULT_PRICING) {
  const p = pricing || DEFAULT_PRICING;
  const models = p._models || {};
  const norm = normModelName(model);
  if (norm && models[norm]) return { row: normalizePriceRow(models[norm]), exact: true };
  const base = stripEffortSuffix(norm);
  if (base && models[base]) return { row: normalizePriceRow(models[base]), exact: true };
  if (base && p[base]) return { row: normalizePriceRow(p[base]), exact: false };
  const m = base || norm;
  if (m.includes('gemini-4-neon') || m.includes('neon')) return { row: normalizePriceRow(p['gemini-4-neon'] || p.gemini), exact: false };
  if (m.includes('gemini-4-carbon') || m.includes('carbon')) return { row: normalizePriceRow(p['gemini-4-carbon'] || p.gemini), exact: false };
  if (m.includes('gemini-4-hydrogen') || m.includes('hydrogen')) return { row: normalizePriceRow(p['gemini-4-hydrogen'] || p.gemini), exact: false };
  if (m.includes('gemini-4-helium') || m.includes('helium')) return { row: normalizePriceRow(p['gemini-4-helium'] || p.gemini), exact: false };
  if (m.includes('claude')) {
    if (m.includes('opus')) return { row: normalizePriceRow(p['claude-opus'] || p.default), exact: false };
    if (m.includes('haiku')) return { row: normalizePriceRow(p['claude-haiku'] || p.default), exact: false };
    return { row: normalizePriceRow(p['claude-sonnet'] || p.default), exact: false };
  }
  if (m.includes('gemini')) return { row: normalizePriceRow(p.gemini), exact: false };
  if (m.includes('gpt')) return { row: normalizePriceRow(p.gpt), exact: false };
  return { row: normalizePriceRow(p.default), exact: false };
}

function emptyUsage() {
  return { tokens: 0, input: 0, output: 0, cachedInput: 0, reasoningOutput: 0, cacheWrite: 0, cost: 0 };
}

function normalizeUsage(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const input = num(o.input_tokens);
  const output = num(o.output_tokens);
  const cachedInput = num(o.cache_read_tokens);
  const cacheWrite = num(o.cache_write_tokens);
  const reasoningOutput = num(o.reasoning_tokens ?? o.thinking_tokens);
  return {
    tokens: input + cachedInput + cacheWrite + output,
    input,
    output,
    cachedInput,
    reasoningOutput,
    cacheWrite,
    cost: 0,
  };
}

function usageCost(usage, price) {
  if (!price) return 0;
  const u = usage || emptyUsage();
  const p = normalizePriceRow(price);
  // Separate-cache semantics: `u.input` is uncached input only.
  return (num(u.input) * p.input
    + num(u.output) * p.output
    + num(u.cachedInput) * p.cachedInput
    + num(u.cacheWrite) * p.cacheWrite) / 1e6;
}

function subUsage(a, b) {
  const out = {};
  for (const k of Object.keys(emptyUsage())) out[k] = Math.max(0, num(a[k]) - num(b[k]));
  return out;
}

function emptyDay() {
  return { ...emptyUsage(), msgs: 0 };
}

function addUsage(target, delta, messageDelta = 0) {
  for (const key of Object.keys(emptyUsage())) {
    const value = key === 'cost' && Number.isFinite(delta.cost) ? delta.cost : num(delta[key]);
    target[key] = num(target[key]) + value;
  }
  target.msgs = num(target.msgs) + messageDelta;
}

function createAntigravityMetering(options = {}) {
  const saveDelayMs = options.saveDelayMs || SAVE_DELAY_MS;
  const brainDirs = Array.isArray(options.brainDirs) && options.brainDirs.length
    ? options.brainDirs
    : options.brainDir ? [options.brainDir] : DEFAULT_BRAIN_DIRS;
  const stateDir = options.stateDir || STATE_DIR;
  const statePath = options.statePath || path.join(stateDir, 'antigravity-usage.json');
  const pricingPaths = {
    pricingCachePath: options.pricingCachePath || PRICING_CACHE_PATH,
    pricingOverridePath: options.pricingOverridePath || PRICING_OVERRIDE_PATH,
  };

  let instancePricing = loadPricing(pricingPaths.pricingCachePath, pricingPaths.pricingOverridePath);

  const state = {
    schemaVersion: SCHEMA_VERSION,
    files: {},          // filePath -> { offset, carry }
    steps: {},          // [convId, step_index] -> last normalized usage
    daily: {},
    hourlyByDay: {},
    hourlyCostByDay: {},
    byModelByDay: {},
    lifetime: emptyDay(),
    diagnostics: { lastScanTs: 0, scannedFiles: 0, events: 0, estimatedModels: {} },
  };
  const operations = createMeterQueue();
  let dirty = false;
  let scanChanged = true;
  let saveTimer = null;
  let timer = null;
  let loaded = false;

  function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (!raw || typeof raw !== 'object' || raw.schemaVersion !== SCHEMA_VERSION) return;
      state.files = raw.files && typeof raw.files === 'object' ? raw.files : {};
      state.steps = raw.steps && typeof raw.steps === 'object' ? raw.steps : {};
      state.daily = raw.daily && typeof raw.daily === 'object' ? raw.daily : {};
      state.hourlyByDay = raw.hourlyByDay && typeof raw.hourlyByDay === 'object' ? raw.hourlyByDay : {};
      state.hourlyCostByDay = raw.hourlyCostByDay && typeof raw.hourlyCostByDay === 'object' ? raw.hourlyCostByDay : {};
      state.byModelByDay = raw.byModelByDay && typeof raw.byModelByDay === 'object' ? raw.byModelByDay : {};
      state.lifetime = raw.lifetime && typeof raw.lifetime === 'object' ? { ...emptyDay(), ...raw.lifetime } : emptyDay();
      state.diagnostics = raw.diagnostics && typeof raw.diagnostics === 'object'
        ? { ...state.diagnostics, ...raw.diagnostics } : state.diagnostics;
    } catch {}
  }

  function saveNow() {
    dirty = false;
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const tmp = path.join(stateDir, `.antigravity-usage.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, statePath);
      try { fs.chmodSync(statePath, 0o600); } catch {}
    } catch { scanChanged = true; }
  }

  function saveAsync() {
    dirty = false;
    return writeJsonAtomicAsync(stateDir, statePath, 'antigravity-usage', state).catch(() => {
      dirty = true;
      scanChanged = true;
    });
  }

  function scheduleSave() {
    dirty = true;
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; if (dirty) saveAsync(); }, saveDelayMs);
    if (saveTimer.unref) saveTimer.unref();
  }

  function pruneDaily() {
    const cutoff = dayKey(Date.now() - BACKFILL_MS);
    const cutoffMs = Date.now() - BACKFILL_MS;
    for (const key of ['daily', 'hourlyByDay', 'hourlyCostByDay', 'byModelByDay']) {
      for (const day of Object.keys(state[key])) if (day < cutoff) delete state[key][day];
    }
    for (const [id, step] of Object.entries(state.steps)) {
      if (Number.isFinite(Number(step && step.ts)) && Number(step.ts) < cutoffMs) delete state.steps[id];
    }
  }

  async function listFiles() {
    const out = [];
    for (const root of brainDirs) {
      let entries;
      try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const tf = path.join(root, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const st = await fsp.stat(tf);
          if (st.isFile()) out.push({ file: tf, convId: entry.name });
        } catch {}
      }
    }
    return out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  }

  function record(ts, model, usage, stepKey) {
    if (!['input', 'output', 'cachedInput', 'reasoningOutput', 'cacheWrite']
      .some((field) => num(usage && usage[field]) > 0)) return;
    const prev = state.steps[stepKey];
    if (prev && !Object.keys(emptyUsage()).some((field) => num(usage[field]) > num(prev[field]))) return;
    if (prev) {
      usage = { ...usage };
      for (const field of ['input', 'output', 'cachedInput', 'reasoningOutput', 'cacheWrite']) {
        usage[field] = Math.max(num(usage[field]), num(prev[field]));
      }
      // Keep tokens strictly equal to the sum of its components so
      // panelRow().detailComplete always holds even when a retried step
      // shifts tokens between uncached input and cache_read.
      usage.tokens = num(usage.input) + num(usage.cachedInput) + num(usage.cacheWrite) + num(usage.output);
      ts = prev.ts || ts;
      model = prev.model || model;
    }
    const delta = prev ? subUsage(usage, prev) : usage;
    if (!Object.keys(emptyUsage()).some((field) => num(delta[field]) > 0)) return;

    const { row: p, exact } = priceFor(model, instancePricing);
    const totalCost = usageCost(usage, p);
    const cost = totalCost - num(prev && prev.cost);
    delta.cost = cost;

    const dayK = dayKey(ts);
    const day = (state.daily[dayK] = state.daily[dayK] || emptyDay());
    const messageDelta = prev ? 0 : 1;
    addUsage(day, delta, messageDelta);
    addUsage(state.lifetime, delta, messageDelta);

    const hour = new Date(ts).getHours();
    const hours = (state.hourlyByDay[dayK] = state.hourlyByDay[dayK] || new Array(24).fill(0));
    hours[hour] += delta.tokens;
    const hourCosts = (state.hourlyCostByDay[dayK] = state.hourlyCostByDay[dayK] || new Array(24).fill(0));
    hourCosts[hour] += cost;

    const models = (state.byModelByDay[dayK] = state.byModelByDay[dayK] || {});
    const modelKey = model || 'unknown';
    const row = (models[modelKey] = models[modelKey] || emptyDay());
    addUsage(row, delta, messageDelta);

    if (!exact) {
      const estimates = state.diagnostics.estimatedModels || (state.diagnostics.estimatedModels = {});
      estimates[modelKey] = num(estimates[modelKey]) + messageDelta;
    }

    state.steps[stepKey] = { ...usage, cost: totalCost, ts, model: modelKey };
    state.diagnostics.events = num(state.diagnostics.events) + 1;
  }

  function processObject(fileState, convId, o) {
    if (!o || typeof o !== 'object') return;
    if (o.type !== 'PLANNER_RESPONSE') return;
    const normalized = normalizeUsage(o);
    if (normalized.tokens <= 0) return;
    const model = typeof o.model === 'string' && o.model.trim() ? o.model.trim() : 'unknown';
    const stepId = o.step_index != null ? String(o.step_index) : String(o.created_at || '');
    const stepKey = JSON.stringify([convId, stepId]);
    const ts = parseTimestamp(o.created_at);
    if (fileState.replaying && ts < Date.now() - BACKFILL_MS) return;
    record(ts, model, normalized, stepKey);
  }

  async function scanFile({ file, convId }) {
    let stat;
    try { stat = await fsp.stat(file); } catch { return; }
    const fileState = state.files[file] || { offset: 0, carry: '' };
    if (fileState.offset > stat.size) {
      state.diagnostics.truncated = (state.diagnostics.truncated || 0) + 1;
      fileState.offset = 0;
      fileState.carry = '';
      fileState.replaying = true;
      scanChanged = true;
    }
    if (fileState.offset === stat.size) return;
    const stream = fs.createReadStream(file, { start: fileState.offset, encoding: 'utf8' });
    let carry = fileState.carry || '';
    try {
      for await (const chunk of stream) {
        const lines = (carry + chunk).split('\n');
        carry = lines.pop() || '';
        for (const line of lines) {
          if (!line || line.charCodeAt(0) !== 123) continue;
          let o;
          try { o = JSON.parse(line); } catch { continue; }
          try { processObject(fileState, convId, o); } catch {}
        }
      }
    } catch {}
    fileState.offset = stat.size;
    fileState.carry = carry;
    fileState.replaying = false;
    state.files[file] = fileState;
    scanChanged = true;
  }

  async function performScan() {
    load();
    try {
      const files = await listFiles();
      for (const item of files) {
        try { await scanFile(item); } catch {}
      }
      state.diagnostics.lastScanTs = Date.now();
      state.diagnostics.scannedFiles = files.length;
      pruneDaily();
      if (scanChanged) { scanChanged = false; scheduleSave(); }
    } catch {}
  }

  function scan() { return operations.scan(performScan); }

  function getStats() {
    const todayKey = dayKey(Date.now());
    const today = { ...emptyDay(), ...(state.daily[todayKey] || {}) };
    const byModel = {};
    if (state.byModelByDay[todayKey]) {
      for (const [k, v] of Object.entries(state.byModelByDay[todayKey])) {
        byModel[k] = {
          ...emptyDay(),
          ...v,
          cacheRead: v.cachedInput || 0,
          cacheWrite5m: v.cacheWrite || 0,
          cacheWrite1h: 0,
        };
      }
    }
    return {
      today,
      lifetime: { ...emptyDay(), ...state.lifetime },
      hourlyTok: (state.hourlyByDay[todayKey] || new Array(24).fill(0)).slice(),
      hourly: (state.hourlyCostByDay[todayKey] || new Array(24).fill(0)).slice(),
      daily: Object.fromEntries(Object.entries(state.daily).map(([key, value]) => [
        key, { ...emptyDay(), ...value },
      ])),
      byModel,
      byModelByDay: modelHistory(state.byModelByDay),
      diagnostics: {
        ...state.diagnostics,
        pricing: priceInfo(),
      },
    };
  }

  function priceInfo() {
    let live = false;
    let ts = 0;
    let source = 'builtin';
    let count = Object.keys(DEFAULT_PRICING).length - 1;
    const c = readJsonCached(pricingPaths.pricingCachePath);
    if (c && typeof c === 'object') {
      const total = ['openaiModels', 'otherModels', 'models']
        .reduce((n, t) => n + Object.keys((c[t] && typeof c[t] === 'object') ? c[t] : {}).length, 0);
      if (total > 0) {
        live = true;
        ts = Number(c.ts) || 0;
        source = 'models.dev';
        count = total;
      }
    }
    try { fs.accessSync(pricingPaths.pricingOverridePath); live = true; source = 'override'; } catch {}
    const stale = ts > 0 && Date.now() - ts > 48 * 60 * 60 * 1000;
    const estimated = Object.keys(state.diagnostics.estimatedModels || {}).length > 0;
    return { live, count, ts, source, stale, estimate: estimated };
  }

  function resetHistory() {
    state.files = {};
    state.steps = {};
    state.daily = {};
    state.hourlyByDay = {};
    state.hourlyCostByDay = {};
    state.byModelByDay = {};
    state.lifetime = emptyDay();
    state.diagnostics = { lastScanTs: 0, scannedFiles: 0, events: 0, estimatedModels: {} };
  }

  async function rebuild() {
    return operations.exclusive(async () => {
      load();
      if (!(await listFiles()).length) {
        saveNow();
        return getStats();
      }
      const oldLifetime = { ...state.lifetime };
      resetHistory();
      instancePricing = loadPricing(pricingPaths.pricingCachePath, pricingPaths.pricingOverridePath);
      await performScan();
      state.lifetime = mergeLifetime(oldLifetime, state.lifetime);
      saveNow();
      return getStats();
    });
  }

  function reloadPricing() {
    return rebuild();
  }

  function start(intervalMs = 30000) {
    load();
    scan();
    timer = createAdaptiveTimer(scan, {
      intervalMs,
      hasSource: () => brainDirs.some((dir) => {
        try { return fs.existsSync(dir); } catch { return false; }
      }),
    });
  }

  function stop() {
    if (timer) { timer.stop(); timer = null; }
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    saveNow();
  }

  const getHourlyHistory = () => hourlyHistory(state.hourlyByDay, state.hourlyCostByDay);
  return {
    start,
    stop,
    scan,
    rebuild,
    reloadPricing,
    getStats,
    getHourlyHistory,
    priceInfo,
    _state: state,
    _processObject: processObject,
  };
}

module.exports = {
  createAntigravityMetering,
  normalizeUsage,
  emptyUsage,
  usageCost,
  priceFor,
  normModelName,
  stripEffortSuffix,
  loadPricing,
  DEFAULT_PRICING,
};
