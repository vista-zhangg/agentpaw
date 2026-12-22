'use strict';

// Persistent WorkBuddy token ledger + pricing (read-only, from transcripts).
//
// WorkBuddy writes one JSONL transcript per session under
//   ~/.workbuddy/projects/<encoded-cwd>/<session-id>.jsonl
// Model responses, including function_call rows without an assistant role,
// carry token usage inside `providerData.usage` (OpenAI-style camelCase):
//   { inputTokens, outputTokens, totalTokens,
//     inputTokensDetails:  [{ cached_tokens }],
//     outputTokensDetails: [{ reasoning_tokens }] }
// The model id lives in `providerData.model` (e.g. "hy3"); a stable per-message
// dedup key is `providerData.messageId`.
//
// Multiple output rows can share a model messageId. Count usage once per
// message, including streamed corrections, regardless of the output row type.
//
// Pricing policy (per product decision): use the EXACT prices found in the
// models.dev price source — if a model has a price there, use it; if not, do NOT
// estimate, just report tokens (cost 0). The source cache carries explicitly
// extracted maps (models / openaiModels / otherModels).

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { STATE_DIR } = require('./paths');
const { SAVE_DELAY_MS, createAdaptiveTimer, writeJsonAtomicAsync, num, dayKey, modelHistory, hourlyHistory, parseTimestamp, mergeLifetime } = require('./metering-common');
const { createMeterQueue } = require('./meter-queue');

const PROJECTS_DIR = path.join(os.homedir(), '.workbuddy', 'projects');
const PRICING_CACHE_PATH = path.join(STATE_DIR, 'pricing-cache.json'); // models.dev sync cache
const PRICING_OVERRIDE_PATH = path.join(STATE_DIR, 'workbuddy-pricing.json'); // user override
// v8: rescan tool-call usage skipped by the former assistant-only filter.
const SCHEMA_VERSION = 8;
const DAILY_KEEP_DAYS = 95;
const BACKFILL_MS = DAILY_KEEP_DAYS * 24 * 60 * 60 * 1000;

// Minimal fallback so normalizePriceRow always has a row to merge onto.
// Unused for real billing (exactOnly pricing returns null for unknown models).
const DEFAULT_PRICING = {
  default: { input: 1, output: 5, cachedInput: 0.1, cacheWrite: 1.25 },
};

function normModelName(model) {
  const s = String(model || '').toLowerCase().trim();
  if (!s) return '';
  // Strip version dates and provider prefixes, keep the bare id.
  return s.replace(/-\d{4}\d{2}\d{2}\b/g, '').replace(/@.*$/, '').split('/').pop() || s;
}

function normalizePriceRow(row, fallback = DEFAULT_PRICING.default) {
  const input = Number.isFinite(row && row.input) ? row.input : fallback.input;
  const output = Number.isFinite(row && row.output) ? row.output : fallback.output;
  const cachedInput = Number.isFinite(row && row.cachedInput)
    ? row.cachedInput
    // models.dev 的 Claude 模型行用 cacheRead 命名缓存读取价
    : Number.isFinite(row && row.cacheRead) ? row.cacheRead
    : input * 0.1;
  // 缓存写入价（Anthropic 5m 写 ≈ 1.25×输入）；OpenAI 系无缓存写入费（用不到该字段）
  const cacheWrite = Number.isFinite(row && row.cacheWrite)
    ? row.cacheWrite
    : Number.isFinite(row && row.cacheWrite5m) ? row.cacheWrite5m
    : input * 1.25;
  return { input, output, cachedInput, cacheWrite };
}

// Merge every extracted model price map present in the models.dev cache
// (claude models + openaiModels + otherModels) into one flat lookup.
// User override wins.
function loadPricing(pricingCachePath = PRICING_CACHE_PATH, pricingOverridePath = PRICING_OVERRIDE_PATH) {
  const out = JSON.parse(JSON.stringify(DEFAULT_PRICING));
  out._models = {};
  const SKIP = new Set(['ts', 'source', 'url', 'pricing']);
  try {
    const c = JSON.parse(fs.readFileSync(pricingCachePath, 'utf8'));
    for (const [k, v] of Object.entries(c)) {
      if (SKIP.has(k)) continue;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [id, row] of Object.entries(v)) {
          if (row && typeof row === 'object' && Number.isFinite(row.input)) {
            out._models[normModelName(id)] = normalizePriceRow(row);
          }
        }
      }
    }
  } catch {}
  try {
    const raw = JSON.parse(fs.readFileSync(pricingOverridePath, 'utf8'));
    for (const [key, row] of Object.entries(raw)) {
      if (key === 'models' && row && typeof row === 'object') {
        for (const [id, r] of Object.entries(row)) {
          const k = normModelName(id);
          if (r && typeof r === 'object') out._models[k] = normalizePriceRow(r, out._models[k] || DEFAULT_PRICING.default);
        }
      } else if (row && typeof row === 'object') {
        out[key] = normalizePriceRow(row, out[key] || DEFAULT_PRICING.default);
      }
    }
  } catch {}
  return out;
}

function usageCost(usage, price) {
  if (!price) return 0; // no source price → don't count cost
  const u = usage || emptyUsage();
  const p = normalizePriceRow(price);
  // input 为统一后的 OpenAI 语义（含缓存读取与缓存写入），计费时全部拆开：
  // 普通输入按 input 价、缓存读取按 cachedInput 价、缓存写入按 cacheWrite 价。
  const regularInput = Math.max(0, num(u.input) - num(u.cachedInput) - num(u.cacheWrite));
  return (regularInput * p.input + num(u.output) * p.output
    + num(u.cachedInput) * p.cachedInput + num(u.cacheWrite) * p.cacheWrite) / 1e6;
}

function emptyUsage() {
  return { tokens: 0, input: 0, output: 0, cachedInput: 0, reasoningOutput: 0, cacheWrite: 0, cost: 0 };
}

// Map WorkBuddy's usage onto the normalized token shape. Two shapes exist in
// the wild: providerData.usage (OpenAI camelCase, cached/reasoning nested in
// details arrays) and message.usage (Anthropic shape: input_tokens /
// cache_creation_input_tokens / cache_read_input_tokens). Handle both.
//
// input includes cache reads/writes; cachedInput and cacheWrite are subsets.
function normalizeUsage(raw) {
  const u = raw && typeof raw === 'object' ? raw : {};
  const isAnthropicShape = u.inputTokens == null && u.input_tokens != null;
  const baseInput = num(u.inputTokens ?? u.input_tokens);
  const output = num(u.outputTokens ?? u.output_tokens);
  const total = num(u.totalTokens ?? u.total_tokens);
  // 缓存读取（cache read）
  const cachedInput = num(u.cachedInputTokens ?? u.cached_input_tokens)
    || num(u.cache_read_input_tokens ?? u.cacheReadInputTokens)
    || (Array.isArray(u.inputTokensDetails)
      ? u.inputTokensDetails.reduce((s, d) => s + num(d && d.cached_tokens), 0)
      : 0);
  // 缓存写入（cache creation）——与读取严格分开，不再混进 cachedInput
  const cacheWrite = num(u.cacheWriteInputTokens ?? u.cache_write_input_tokens)
    || num(u.cache_creation_input_tokens ?? u.cacheCreationInputTokens);
  const reasoningOutput = num(u.reasoningOutputTokens ?? u.reasoning_output_tokens)
    || (Array.isArray(u.outputTokensDetails)
      ? u.outputTokensDetails.reduce((s, d) => s + num(d && d.reasoning_tokens), 0)
      : 0);
  // Anthropic 的 input_tokens 不含缓存部分，折算成含缓存的统一口径；
  // OpenAI 形状的 inputTokens 本就含 cached 子集，直接用。
  const input = isAnthropicShape ? baseInput + cachedInput + cacheWrite : baseInput;
  return {
    tokens: total || input + output,
    input, output, cachedInput, reasoningOutput, cacheWrite, cost: 0,
  };
}

// Positive component-wise delta (for streaming-correctness / re-scan safety).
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

function createWorkbuddyMetering(options = {}) {
  const saveDelayMs = options.saveDelayMs || SAVE_DELAY_MS;
  const projectsDir = options.projectsDir || PROJECTS_DIR;
  const stateDir = options.stateDir || STATE_DIR;
  const statePath = options.statePath || path.join(stateDir, 'workbuddy-usage.json');
  const pricingPaths = {
    pricingCachePath: options.pricingCachePath || PRICING_CACHE_PATH,
    pricingOverridePath: options.pricingOverridePath || PRICING_OVERRIDE_PATH,
  };

  // Keep pricing instance-scoped so isolated callers use their own paths.
  let instancePricing = loadPricing(pricingPaths.pricingCachePath, pricingPaths.pricingOverridePath);
  function priceForInstance(model, table = instancePricing) {
    const models = (table && table._models) || {};
    const norm = normModelName(model);
    if (norm && models[norm]) return normalizePriceRow(models[norm]);
    return null;
  }

  const state = {
    schemaVersion: SCHEMA_VERSION,
    files: {},          // filePath -> { offset, carry }
    messages: {},       // messageId -> last normalized usage (dedup / streaming)
    daily: {},
    hourlyByDay: {},    // tokens per hour
    hourlyCostByDay: {},// cost per hour
    byModelByDay: {},
    lifetime: emptyDay(),
    diagnostics: { lastScanTs: 0, scannedFiles: 0, events: 0 },
  };
  let migrationPending = false;
  const operations = createMeterQueue();
  let dirty = false;
  // Only a scan that ingested something rewrites the ledger; bumping the scan
  // clock alone must not cost a full JSON write every 30 seconds. The first
  // scan of a run always saves, and a failed save stays pending for the next.
  let scanChanged = true;
  let saveTimer = null;
  let timer = null;
  let loaded = false;

  function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (raw.schemaVersion !== SCHEMA_VERSION && raw.schemaVersion !== 7) return;
        migrationPending = raw.schemaVersion === 7;
        state.files = raw.files && typeof raw.files === 'object' ? raw.files : {};
        state.messages = raw.messages && typeof raw.messages === 'object' ? raw.messages : {};
        state.daily = raw.daily && typeof raw.daily === 'object' ? raw.daily : {};
        state.hourlyByDay = raw.hourlyByDay && typeof raw.hourlyByDay === 'object' ? raw.hourlyByDay : {};
        state.hourlyCostByDay = raw.hourlyCostByDay && typeof raw.hourlyCostByDay === 'object' ? raw.hourlyCostByDay : {};
        state.byModelByDay = raw.byModelByDay && typeof raw.byModelByDay === 'object' ? raw.byModelByDay : {};
        state.lifetime = raw.lifetime && typeof raw.lifetime === 'object' ? { ...emptyDay(), ...raw.lifetime } : emptyDay();
        state.diagnostics = raw.diagnostics && typeof raw.diagnostics === 'object'
          ? { ...state.diagnostics, ...raw.diagnostics } : state.diagnostics;
      }
    } catch {}
  }

  function saveNow() {
    // Keep the previous ledger intact until its source can be rescanned.
    if (migrationPending) return;
    dirty = false;
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const tmp = path.join(stateDir, `.workbuddy-usage.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, statePath);
    } catch { scanChanged = true; }
  }

  function saveAsync() {
    if (migrationPending) return Promise.resolve();
    dirty = false;
    return writeJsonAtomicAsync(stateDir, statePath, 'workbuddy-usage', state).catch(() => {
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
    for (const key of ['daily', 'hourlyByDay', 'hourlyCostByDay', 'byModelByDay']) {
      for (const day of Object.keys(state[key])) if (day < cutoff) delete state[key][day];
    }
    for (const [id, message] of Object.entries(state.messages)) {
      if (Number.isFinite(Number(message && message.ts))
        && Number(message.ts) < Date.now() - BACKFILL_MS) delete state.messages[id];
    }
  }

  async function listFiles(dir = projectsDir, out = []) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return out; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await listFiles(full, out);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
    }
    return out;
  }

  function record(ts, model, usage, messageId) {
    if (!['input', 'output', 'cachedInput', 'reasoningOutput', 'cacheWrite']
      .some((field) => num(usage && usage[field]) > 0)) return;
    const key = messageId || `${model}@${ts}`;
    const prev = state.messages[key];
    if (prev && !Object.keys(emptyUsage()).some((field) => num(usage[field]) > num(prev[field]))) return;
    if (prev) {
      // Retain the high-water mark if an older partial message is replayed.
      usage = { ...usage };
      for (const field of Object.keys(emptyUsage())) usage[field] = Math.max(num(usage[field]), num(prev[field]));
      ts = prev.ts || ts;
      model = prev.model || model;
    }
    const delta = prev ? subUsage(usage, prev) : usage;
    // A provider can revise the cache/reasoning breakdown without changing the
    // reported total. Keep those component corrections instead of dropping the
    // row solely because delta.tokens is zero.
    if (!Object.keys(emptyUsage()).some((field) => num(delta[field]) > 0)) return;
    const p = priceForInstance(model);
    // Cache can be filled in after input tokens: charge the revised whole
    // message minus its previous cost, allowing a cheaper cache correction.
    const totalCost = p ? usageCost(usage, p) : 0;
    const cost = totalCost - num(prev && prev.cost);
    delta.cost = cost;

    const dayK = dayKey(ts);
    const day = (state.daily[dayK] = state.daily[dayK] || emptyDay());
    // Streaming updates and parallel tool/text outputs sharing a messageId
    // contribute deltas to one model call.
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

    state.messages[key] = { ...usage, cost: totalCost, ts, model: model || (prev && prev.model) || 'unknown' };
    state.diagnostics.events++;
  }

  function processObject(fileState, file, o) {
    if (!o || (o.role !== 'assistant' && o.type !== 'assistant' && o.type !== 'function_call')) return;
    const pd = o.providerData && typeof o.providerData === 'object' ? o.providerData : {};
    // Prefer providerData.usage (richer: carries cached_tokens / reasoning_tokens
    // details); fall back to message.usage (Anthropic shape) only if absent.
    const usageRaw = pd.usage || (o.message && o.message.usage);
    if (!usageRaw || typeof usageRaw !== 'object') return;
    const normalized = normalizeUsage(usageRaw);
    if (normalized.tokens <= 0) return;
    const model = pd.model || (o.message && o.message.model) || o.model || 'unknown';
    const id = pd.messageId || (o.message && o.message.id) || o.id || `${o.requestId || ''}:${o.timestamp || ''}`;
    const messageId = JSON.stringify([o.sessionId || file, id]);
    const ts = parseTimestamp(o.timestamp);
    if (fileState.replaying && ts < Date.now() - BACKFILL_MS) return;
    record(ts, model, normalized, messageId);
  }

  async function scanFile(file) {
    let stat;
    try { stat = await fsp.stat(file); } catch { return; }
    const fileState = state.files[file] || { offset: 0, carry: '' };
    if (fileState.offset > stat.size) {
      state.diagnostics.truncated = (state.diagnostics.truncated || 0) + 1;
      // JSONL transcripts are rotated by WorkBuddy. Keep the message ledger
      // for deduplication, but restart the byte cursor so rows written after
      // the rotation are not permanently skipped.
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
          try { processObject(fileState, file, o); } catch {}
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
      const files = (await listFiles()).sort();
      let oldLifetime;
      if (migrationPending) {
        if (!files.length) return;
        // Preserve a recovery copy, including days no longer in the source.
        const backupPath = `${statePath}.before-v8.bak`;
        try { fs.copyFileSync(statePath, backupPath, fs.constants.COPYFILE_EXCL); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        oldLifetime = { ...state.lifetime };
        resetHistory();
        migrationPending = false;
        scanChanged = true;
      }
      for (const file of files) {
        try { await scanFile(file); } catch {}
      }
      if (oldLifetime) state.lifetime = mergeLifetime(oldLifetime, state.lifetime);
      state.diagnostics.lastScanTs = Date.now();
      state.diagnostics.scannedFiles = files.length;
      pruneDaily();
      if (scanChanged) { scanChanged = false; scheduleSave(); }
    } catch {
    }
  }

  function scan() { return operations.scan(performScan); }

  function getStats() {
    const todayKey = dayKey(Date.now());
    const today = { ...emptyDay(), ...(state.daily[todayKey] || {}) };
    const byModel = state.byModelByDay[todayKey] ? { ...state.byModelByDay[todayKey] } : {};
    for (const key of Object.keys(byModel)) byModel[key] = { ...emptyDay(), ...byModel[key] };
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
      diagnostics: { ...state.diagnostics },
    };
  }

  function priceInfo() {
    let live = false;
    let ts = 0;
    let source = 'builtin';
    const count = Object.keys(instancePricing._models || {}).length;
    try {
      const c = JSON.parse(fs.readFileSync(pricingPaths.pricingCachePath, 'utf8'));
      if (c && c.pricing && typeof c.pricing === 'object') {
        live = true; source = 'models.dev'; ts = Number(c.ts) || 0;
      }
    } catch {}
    try { fs.accessSync(pricingPaths.pricingOverridePath); live = true; source = 'override'; } catch {}
    const stale = ts > 0 && Date.now() - ts > 48 * 60 * 60 * 1000;
    // exactOnly: we never estimate, so report estimate:false honestly.
    return { live, count, ts, source, stale, estimate: false };
  }

  // A price refresh must also update already persisted aggregates. The raw
  // message ledger is the source of truth, so rescan it with the new table.
  function reloadPricing() {
    return rebuild();
  }

  function resetHistory() {
    state.files = {};
    state.messages = {};
    state.daily = {};
    state.hourlyByDay = {};
    state.hourlyCostByDay = {};
    state.byModelByDay = {};
    state.lifetime = emptyDay();
    state.diagnostics = { lastScanTs: 0, scannedFiles: 0, events: 0 };
  }

  async function rebuild() {
    return operations.exclusive(async () => {
      load();
      if (migrationPending) {
        instancePricing = loadPricing(pricingPaths.pricingCachePath, pricingPaths.pricingOverridePath);
        await performScan();
        saveNow();
        return getStats();
      }
      // A missing transcript tree is a valid offline/deleted-source case, not
      // evidence that the user's accumulated ledger should be reset.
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

  function start(intervalMs = 30000) {
    load();
    scan();
    timer = createAdaptiveTimer(scan, { intervalMs, hasSource: () => fs.existsSync(projectsDir) });
  }

  function stop() {
    if (timer) { timer.stop(); timer = null; }
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    saveNow();
  }

  const getHourlyHistory = () => hourlyHistory(state.hourlyByDay, state.hourlyCostByDay);
  return { start, stop, scan, rebuild, getStats, getHourlyHistory, priceInfo, reloadPricing, _state: state, _processObject: processObject };
}

module.exports = { createWorkbuddyMetering, normalizeUsage, usageCost };
