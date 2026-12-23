'use strict';
const assert = require('assert');
const config = require('../backend/config');
const { loadRenderer } = require('./dom-stub');
assert.strictEqual(config.sanitize({}).showStatus, true);
assert.strictEqual(config.sanitize({}).showCat, true);
assert.strictEqual(config.sanitize({ showStatus: 'true' }).showStatus, true);
assert.strictEqual(config.sanitize({}).showQuota, true);
assert.strictEqual(config.sanitize({}).showTokens, false);
assert.strictEqual(config.sanitize({}).showCost, true);
assert.strictEqual(config.sanitize({ showTokens: true }).showTokens, true);
assert.strictEqual(config.sanitize({ showCost: 'true' }).showCost, true);
const w = loadRenderer(['shared/i18n.js', 'shared/states.js', 'shared/pet-assets.js', 'shared/pet-insights.js', 'renderer/pet.js']);
const stats = { today: { tokens: 1234, cost: 0.123 }, sessions: [], bg: {}, idleMs: 1000,
  codexQuota: { status: 'ready', windows: { fiveHour: { remainingPercent: 20, resetsAt: 1800000000 }, weekly: { remainingPercent: 5 } } } };
w.handlers.stats(stats);
assert.strictEqual(w.elements('stage').classList.contains('cat-hidden'), false);
assert.strictEqual(w.elements('cat').getAttribute('aria-hidden'), 'false');
assert.strictEqual(w.elements('chip-tokens').hidden, true);
assert.strictEqual(w.elements('chip-cost').hidden, false);
assert.strictEqual(w.elements('chip-quota').children[0].textContent, '20%');
assert.strictEqual(w.elements('chip-quota').children[0].dataset.level, 'amber');
assert.strictEqual(w.elements('chip-quota').children[1].dataset.level, 'red');
assert.strictEqual(w.elements('chip-quota').children[1].textContent, '5%');
assert.strictEqual(w.elements('chip').title, '', 'the capsule must not use a native hover tooltip');
assert.strictEqual(w.elements('quota-popover').classList.contains('hidden'), true);
w.elements('chip-quota').dispatch('click');
assert.strictEqual(w.elements('quota-popover').classList.contains('hidden'), false);
assert.strictEqual(w.elements('quota-popover-rows').children.length, 2);
assert(w.elements('quota-popover-rows').children[0].children[0].children[3].textContent.includes('重置'), 'each row shows when it resets');
w.elements('chip-quota').dispatch('click');
assert.strictEqual(w.elements('quota-popover').classList.contains('hidden'), true);
w.handlers.stats({ ...stats, codexQuota: {
  status: 'ready',
  windows: { fiveHour: null, weekly: { remainingPercent: 80, usedPercent: 20, resetsAt: 1800000000 } },
  estimate: { tokens: 200000, cost: 1.25, samplePercent: 20, usedPercent: 20, estimatedTotalCost: 6.25, estimatedRemainingCost: 5 },
} });
assert.strictEqual(w.elements('chip-quota').children.length, 1,
  'a Pro-style weekly-only quota must hide the empty 5h badge');
assert.strictEqual(w.elements('chip-quota').children[0].dataset.period, '7d');
w.elements('chip-quota').dispatch('click');
assert.strictEqual(w.elements('quota-popover-rows').children.length, 1,
  'the weekly-only popover must hide the empty 5h row');
assert.strictEqual(w.elements('quota-popover-insight').hidden, false,
  'the quota popover must show the weekly usage estimate when available');
assert.strictEqual(w.elements('quota-popover-insight').children[1].className, 'quota-estimate-line');
assert.strictEqual(w.elements('quota-popover-insight').children[1].children[0].children[0].textContent, '≈ $6.25');
assert.strictEqual(w.elements('quota-popover-insight').children[1].children[1].children[0].textContent, '≈ $5.00');
w.handlers.stats({ ...stats, codexQuota: { ...stats.codexQuota,
  estimate: { tokens: 0, cost: 0, samplePercent: 0, estimatedTotalCost: null },
} });
assert.strictEqual(w.elements('quota-popover-insight').children[0].children[1].textContent, '记录中',
  'missing estimate must show collecting state instead of a zero-capacity card');
w.handlers.stats({ ...stats, codexQuota: { ...stats.codexQuota,
  estimate: { basis: 'cycle', cost: 7, usedPercent: 7, samplePercent: 7, estimatedTotalCost: 100, estimatedRemainingCost: 93 },
} });
assert.strictEqual(w.elements('quota-popover-insight').children[0].children[1].textContent, '动态参考');
assert(w.elements('quota-popover-insight').title.includes('已用 7%'), 'the basis moves into the tooltip');
assert.strictEqual(w.elements('quota-popover-insight').children[1].children[1].children[0].textContent, '≈ $93.00');
w.handlers.stats({ ...stats, codexQuota: { ...stats.codexQuota,
  estimate: { basis: 'cycle', confidence: 'early', cost: 1, usedPercent: 1, samplePercent: 1, estimatedTotalCost: 100, estimatedRemainingCost: 99 },
} });
assert.strictEqual(w.elements('quota-popover-insight').children[0].children[1].textContent, '初步估算');
assert.strictEqual(w.elements('quota-popover-insight').children[1].className, 'quota-estimate-line', '1% consumption already shows an estimate');
w.elements('chip-quota').dispatch('click');
const compactStats = { ...stats, sessions: [{ state: 'working', agent: 'codex', createdAt: 100 }],
  chipDisplay: { showCat: false, showStatus: true, showQuota: true, showTokens: false, showCost: false } };
w.handlers.stats(compactStats);
assert.strictEqual(w.elements('stage').classList.contains('cat-hidden'), true);
assert.strictEqual(w.elements('cat').getAttribute('aria-hidden'), 'true');
assert.strictEqual(w.elements('cat-img').hidden, true, 'hiding the companion suspends GIF rendering');
assert.strictEqual(w.elements('cat-img').src || '', '', 'hiding the companion clears cat-img src to stop GIF decoding');
assert.strictEqual(w.elements('chip-context').textContent.startsWith('干活中'), true,
  'the working state stays inside the capsule');
assert.strictEqual(w.elements('chip').dataset.context, 'active-working', 'the status dot colour follows the state');
w.window.innerWidth = 320;
w.elements('stage').getBoundingClientRect = () => ({ left: 0, top: 0, width: 320, height: 340 });
w.elements('chip').getBoundingClientRect = () => ({ left: 150, top: 300, width: 130, height: 21 });
w.elements('sessions').getBoundingClientRect = () => ({ left: 80, top: 275, width: 50, height: 21 });
w.handlers.event({ kind: 'operation', tool: 'Bash', icon: '⚙️', detail: '调用工具' });
assert.strictEqual(w.elements('prop').style.left, '45px',
  'the live tool icon must sit to the left of the first status dot');
w.elements('sessions').getBoundingClientRect = () => ({ left: 100, top: 275, width: 95, height: 21 });
w.handlers.stats({ ...compactStats, sessions: [
  { state: 'working', agent: 'codex', createdAt: 100 },
  { state: 'thinking', agent: 'claude', createdAt: 101 },
] });
assert.strictEqual(w.elements('prop').style.left, '65px',
  'the live tool icon must follow the first dot when parallel sessions change');
w.handlers.stats({ ...stats, chipDisplay: { showCat: true, showStatus: true, showQuota: true, showTokens: false, showCost: false } });
assert.strictEqual(w.elements('stage').classList.contains('cat-hidden'), false);
assert.strictEqual(w.elements('cat-img').hidden, false, 'restoring the companion resumes GIF rendering');
assert(Boolean(w.elements('cat-img').src), 'restoring the companion repopulates cat-img src');
w.handlers.stats({ ...stats, chipDisplay: { showStatus: false, showQuota: true, showTokens: false, showCost: false } });
assert.strictEqual(w.elements('chip-context').hidden, true);
assert.strictEqual(w.elements('chip-quota').hidden, false);
assert.strictEqual(w.elements('chip-tokens-sep').hidden, true);
w.handlers.stats({ ...stats, chipDisplay: { showStatus: false, showQuota: false, showTokens: false, showCost: true } });
assert.strictEqual(w.elements('chip-context').hidden, true);
assert.strictEqual(w.elements('chip-cost-sep').hidden, true);
assert.strictEqual(w.elements('chip-cost').hidden, false);
w.handlers.stats({ ...stats, codexQuota: { status: 'ready', windows: {
  fiveHour: { remainingPercent: 75, resetsAt: 1800003600 }, weekly: { remainingPercent: 60 },
} } });
assert.strictEqual(w.elements('chip-quota').children[0].textContent, '75%');
assert.strictEqual(w.elements('chip-quota').children[1].textContent, '60%');
assert.strictEqual(w.elements('chip-quota').children[0].dataset.level, 'normal');
w.handlers.stats({ ...stats, chipDisplay: { showQuota: false, showTokens: true, showCost: false } });
assert.strictEqual(w.elements('chip-quota').hidden, true);
assert.strictEqual(w.elements('chip-tokens').hidden, false);
assert.strictEqual(w.elements('chip-cost-sep').hidden, true);
assert(!w.elements('chip').title.includes('$'));
w.handlers.stats({ ...stats, codexQuota: { status: 'unavailable' } });
assert.strictEqual(w.elements('chip-quota').hidden, true,
  'unavailable quota must hide the quota badge instead of showing a dead 7d --');
assert.strictEqual(w.elements('chip-quota').children.length, 0);
assert.strictEqual(w.elements('chip-cost').hidden, false, 'other visible items remain unaffected');
assert.strictEqual(w.elements('chip-cost-sep').hidden, false, 'separator stays between status and cost');

// Tokens and cost only, companion and status text off.
const usageOnly = { showCat: false, showStatus: false, showQuota: false, showTokens: true, showCost: true };
const usageStats = (tokens, cost, extra = {}) => ({ ...stats, today: { tokens, cost }, chipDisplay: usageOnly, ...extra });
for (const [tokens, cost, tokenText, costText] of [
  [118435224, 57.268, '118M', '$57.27'], [1286400, 8.426, '1.29M', '$8.43'], [12860000, 99.996, '12.9M', '$100'],
  [999600, 314.79, '1.00M', '$315'], [999, 1234.5, '999', '$1,235'], [9996, 0, '10.0k', '$0.00'], [0, 0, '0', '$0.00'],
]) {
  w.handlers.stats(usageStats(tokens, cost));
  assert.strictEqual(w.elements('chip-tokens-value').textContent, tokenText);
  assert.strictEqual(w.elements('chip-cost').textContent, costText);
}
assert.strictEqual(w.elements('chip-lead').hidden, false, 'the status dot moves into the capsule');
assert.strictEqual(w.elements('chip-lead').textContent, '');
assert.strictEqual(w.elements('chip-cost-sep').hidden, true, 'the dot needs no separator');
assert.strictEqual(w.elements('chip-tokens-sep').hidden, false);
w.handlers.stats(usageStats(5000, 1, { sessions: [{ state: 'working', createdAt: 1 }, { state: 'thinking', createdAt: 2 }] }));
assert.strictEqual(w.elements('chip-lead').textContent, '2', 'parallel work shows its count');
w.handlers.stats(usageStats(5000, 1, { sessions: [{ state: 'waiting', createdAt: 1 }] }));
assert.strictEqual(w.elements('chip-lead').textContent, '需要你');
assert.strictEqual(w.elements('chip-tokens').hidden, true, 'attention replaces the secondary number');
assert.strictEqual(w.elements('chip-cost-sep').hidden, false);
w.handlers.stats(usageStats(5000, 1, { sessions: [{ state: 'waiting', createdAt: 1 }], chipDisplay: { ...usageOnly, showCost: false } }));
assert.strictEqual(w.elements('chip-tokens').hidden, false, 'the only number stays visible');
w.handlers.stats(usageStats(5000, 1, { chipDisplay: { ...usageOnly, showCat: true } }));
assert.strictEqual(w.elements('chip-lead').hidden, true, 'the companion keeps its own dots');

w.handlers.stats({
  ...stats,
  chipDisplay: { showCat: false, showStatus: false, showQuota: true, showTokens: false, showCost: false },
  codexQuota: { status: 'unavailable', windows: { fiveHour: null, weekly: null } },
});
assert.strictEqual(w.elements('chip-quota').hidden, true,
  'unavailable quota stays hidden even in quota-only mode');
assert.strictEqual(w.elements('chip-cost').hidden, false,
  'quota-only capsule falls back to today cost when quota is unavailable');
assert.strictEqual(w.elements('chip-cost').textContent, '$0.12');
assert.strictEqual(w.elements('chip-cost-sep').hidden, true,
  'fallback cost must not render a leading separator');

w.handlers.stats({
  ...stats,
  chipDisplay: { showCat: false, showStatus: false, showQuota: true, showTokens: false, showCost: false },
  codexQuota: { status: 'ready', windows: { fiveHour: { remainingPercent: 88 }, weekly: { remainingPercent: 91 } } },
});
assert.strictEqual(w.elements('chip-quota').hidden, false, 'quota reappears automatically when available');
assert.strictEqual(w.elements('chip-cost').hidden, true, 'fallback cost hides again once quota recovers');

for (const observedWindows of [['weekly'], ['fiveHour', 'weekly']]) {
  const quota = { status: 'unavailable', windows: { fiveHour: null, weekly: null }, observedWindows };
  w.handlers.stats({ ...stats, codexQuota: { ...quota, status: 'ready', windows: {
    fiveHour: null, weekly: { remainingPercent: 80 },
  } } });
  assert.strictEqual(w.elements('chip-quota').hidden, false);
  assert.strictEqual(w.elements('chip-quota').children.length, observedWindows.length,
    'a partial recovery retains this account’s observed windows');
  assert.strictEqual(w.elements('chip-quota').children.at(-1).textContent, '80%');
  w.elements('chip-quota').dispatch('click');
  assert.strictEqual(w.elements('quota-popover').classList.contains('hidden'), false);
  assert.strictEqual(w.elements('quota-popover-rows').children.length, observedWindows.length,
    'popover follows the same window-presence rule as the capsule');
  w.handlers.stats({ ...stats, codexQuota: quota });
  assert.strictEqual(w.elements('chip-quota').hidden, true,
    'a full outage hides the quota block instead of showing -- badges');
  assert.strictEqual(w.elements('quota-popover').classList.contains('hidden'), true,
    'an open quota popover closes when quota becomes unavailable');
}

// Details panel: hide Codex and Claude quota cards when neither has valid remaining windows.
{
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');
  const panelWorld = loadRenderer(['shared/i18n.js', 'renderer/quota-card.js']);
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.js'), 'utf8');
  const slice = src.slice(src.indexOf('function hasQuotaData'), src.indexOf('/* ---------- 此刻：任务'));
  const ctx = vm.createContext({ window: panelWorld.window, document: panelWorld.document, $: (id) => panelWorld.elements(id) });
  vm.runInContext(slice, ctx);
  ctx.renderQuota({ status: 'ready', account: { planType: 'free' }, windows: { fiveHour: null, weekly: null } });
  assert.strictEqual(panelWorld.elements('quota-block').hidden, true, 'Free Codex with no window values must hide');
  ctx.renderClaudeQuota({ status: 'idle', windows: {} });
  assert.strictEqual(panelWorld.elements('claude-quota-block').hidden, true, 'Idle Claude with no window values must hide');
  ctx.renderQuota({ status: 'ready', windows: { weekly: { remainingPercent: 80 } } });
  assert.strictEqual(panelWorld.elements('quota-block').hidden, false, 'Valid Codex quota must show');
  ctx.renderClaudeQuota({ status: 'ready', windows: { fiveHour: { remainingPercent: 65 } } });
  assert.strictEqual(panelWorld.elements('claude-quota-block').hidden, false, 'Valid Claude quota must show');
}
console.log('chip display checks passed');
process.exit(0);
