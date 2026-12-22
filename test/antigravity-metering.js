'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createAntigravityMetering,
  normalizeUsage,
  usageCost,
  priceFor,
  normModelName,
  stripEffortSuffix,
} = require('../backend/antigravity-metering');
const { buildPanelUsage, panelRow } = require('../backend/panel-stats');
const { mergeUsageRows } = require('../backend/usage-stats');
const Analytics = require('../shared/usage-analytics');

function writeTranscript(brainDir, convId, rows) {
  const file = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return file;
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpaw-ag-meter-'));
  try {
    // 1. Model normalization & effort suffix stripping
    assert.strictEqual(normModelName('google/gemini-4-neon-medium'), 'gemini-4-neon-medium');
    assert.strictEqual(stripEffortSuffix('gemini-4-neon-medium'), 'gemini-4-neon');
    assert.strictEqual(stripEffortSuffix('gemini-4-hydrogen-tiered-high'), 'gemini-4-hydrogen');
    assert.strictEqual(stripEffortSuffix('claude-opus-5-5-low'), 'claude-opus-5-5');
    assert.strictEqual(stripEffortSuffix('gemini-4-neon-xhigh'), 'gemini-4-neon');

    // 2. Token normalization (separate-cache semantics)
    const u = normalizeUsage({
      input_tokens: 6118,
      cache_read_tokens: 32203,
      output_tokens: 1526,
    });
    assert.strictEqual(u.input, 6118);
    assert.strictEqual(u.cachedInput, 32203);
    assert.strictEqual(u.output, 1526);
    assert.strictEqual(u.tokens, 6118 + 32203 + 1526);

    // 3. Pricing lookup against pricing-cache.json + exact cost math
    const cachePath = path.join(root, 'pricing-cache.json');
    const overridePath = path.join(root, 'antigravity-pricing.json');
    fs.writeFileSync(cachePath, JSON.stringify({
      ts: Date.now(),
      source: 'models.dev',
      models: {
        'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5 },
      },
      openaiModels: {},
      otherModels: {
        'gemini-4-neon': { input: 3, output: 15, cachedInput: 0.15, cacheRead: 0.15, cacheWrite5m: 3.75 },
        'gemini-4-hydrogen': { input: 1.5, output: 7.5, cachedInput: 0.075, cacheRead: 0.075, cacheWrite5m: 1.875 },
      },
    }), 'utf8');

    const neonCost = usageCost(u, { input: 3, output: 15, cachedInput: 0.15, cacheWrite: 3.75 });
    const expectedNeonCost = (6118 * 3 + 1526 * 15 + 32203 * 0.15) / 1e6;
    assert(Math.abs(neonCost - expectedNeonCost) < 1e-12, 'separate-cache cost formula must match exact USD');

    // 4. Multi-root scan, dedup/high-water mark, non-planner rows ignored
    const appBrain = path.join(root, 'antigravity', 'brain');
    const cliBrain = path.join(root, 'antigravity-cli', 'brain');
    const stateDir = path.join(root, 'state');
    const nowIso = new Date().toISOString();

    const tf1 = writeTranscript(appBrain, 'conv-1', [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'hello' },
      {
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING',
        created_at: nowIso, model: 'gemini-4-neon-medium',
        input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 200,
      },
      // Same step_index updated with final output tokens AND shifted cache/input:
      // only delta should be counted, msgs stays 1, and tokens === input+cached+output
      {
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
        created_at: nowIso, model: 'gemini-4-neon-medium',
        input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 500,
      },
      {
        step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'ERROR',
        created_at: nowIso, model: 'gemini-4-neon-medium',
        input_tokens: 500, cache_read_tokens: 1000, output_tokens: 100,
      },
      // Retried step_index 3 with cache miss (higher input, lower cache_read):
      // high-water merge must keep tokens === input + cachedInput + output (detailComplete=true)
      {
        step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
        created_at: nowIso, model: 'gemini-4-neon-medium',
        input_tokens: 1500, cache_read_tokens: 0, output_tokens: 100,
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: nowIso, content: 'tool output' },
    ]);
    writeTranscript(cliBrain, 'conv-2', [
      {
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
        created_at: nowIso, model: 'claude-opus-5-5-low',
        input_tokens: 2000, cache_read_tokens: 8000, output_tokens: 1000,
      },
    ]);

    const meter = createAntigravityMetering({
      brainDirs: [appBrain, cliBrain],
      stateDir,
      pricingCachePath: cachePath,
      pricingOverridePath: overridePath,
      saveDelayMs: 60000,
    });
    await meter.scan();
    const stats = meter.getStats();

    assert.strictEqual(stats.today.msgs, 3, 'duplicate step_index must count as one message');
    assert.strictEqual(stats.today.input, 4500);
    assert.strictEqual(stats.today.cachedInput, 13000);
    assert.strictEqual(stats.today.output, 1600);
    assert.strictEqual(stats.today.tokens, 19100);

    const expectedTotalCost =
      (1000 * 3 + 500 * 15 + 4000 * 0.15) / 1e6 +
      (1500 * 3 + 100 * 15 + 1000 * 0.15) / 1e6 +
      (2000 * 4 + 1000 * 20 + 8000 * 0.2) / 1e6;
    assert(Math.abs(stats.today.cost - expectedTotalCost) < 1e-12, `cost mismatch: ${stats.today.cost} vs ${expectedTotalCost}`);
    assert.strictEqual(stats.byModel['gemini-4-neon-medium'].cacheRead, 5000);
    assert.strictEqual(stats.byModel['claude-opus-5-5-low'].msgs, 1);
    assert.strictEqual(stats.diagnostics.pricing.live, true);
    assert.strictEqual(stats.diagnostics.pricing.source, 'models.dev');
    assert.strictEqual(stats.diagnostics.pricing.estimate, false, 'all models matched models.dev exactly');

    // 5. Integration with usage-stats, panel-stats, and usage-analytics
    const pRow = panelRow('antigravity', stats.today);
    assert.strictEqual(pRow.inputTotal, 17500);
    assert.strictEqual(pRow.cacheRead, 13000);
    assert.strictEqual(pRow.tokens, 19100);
    assert.strictEqual(pRow.detailComplete, true, 'antigravity row must be detailComplete for cache rate');

    const merged = mergeUsageRows([['antigravity', stats.today]]);
    assert.strictEqual(merged.inputTotal, 17500);
    assert.strictEqual(merged.cacheRead, 13000);
    assert.strictEqual(merged.tokens, 19100);

    const panelUsage = buildPanelUsage([['antigravity', stats]], Date.now());
    const sel = Analytics.selection(panelUsage, { range: 'today', source: 'antigravity' });
    assert.strictEqual(sel.current.tokens, 19100);
    assert(Math.abs(sel.current.cacheRate - (13000 / 17500 * 100)) < 1e-9, `unexpected cache hit rate: ${sel.current.cacheRate}`);

    // 6. User pricing override + rebuild repricing + lifetime monotonic guard
    fs.writeFileSync(overridePath, JSON.stringify({
      models: { 'gemini-4-neon': { input: 6, output: 30, cachedInput: 0.3, cacheWrite: 7.5 } },
    }), 'utf8');
    const repriced = await meter.reloadPricing();
    const expectedRepriced =
      (1000 * 6 + 500 * 30 + 4000 * 0.3) / 1e6 +
      (1500 * 6 + 100 * 30 + 1000 * 0.3) / 1e6 +
      (2000 * 4 + 1000 * 20 + 8000 * 0.2) / 1e6;
    assert(Math.abs(repriced.today.cost - expectedRepriced) < 1e-12, 'override price must apply on reloadPricing');
    assert.strictEqual(repriced.diagnostics.pricing.source, 'override');

    // Truncate transcript 1 and verify rebuild keeps lifetime >= previous
    fs.writeFileSync(tf1, '', 'utf8');
    const afterTruncate = await meter.rebuild();
    assert.strictEqual(afterTruncate.lifetime.tokens, 19100, 'rebuild must preserve lifetime when source shrinks');

    // Offline fallback check
    const offline = priceFor('gemini-4-hydrogen-tiered-high');
    assert.strictEqual(offline.exact, false);
    assert.strictEqual(offline.row.input, 1.5);

    meter.stop();
    console.log('antigravity metering checks passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
