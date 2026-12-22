'use strict';

// Guards the Route-B efficiency optimizations:
// 1. Native Win32 helper (presence/pidwalk/focus) compiles and matches wire contracts.
// 2. Codex ledger prunes records older than 95 days while preserving lifetime and dedup via prunedThrough.
// 3. readJsonCached avoids redundant parses and invalidates when file size/mtime changes.
// 4. codex-watch skips tail probes on unchanged old rollouts but still catches appended bytes.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { buildWinHelper } = require('../scripts/build-win-helper');
const { resolveWinHelperPath } = require('../backend/win-helper');
const { parsePresenceLine } = require('../backend/desktop-presence');
const { readJsonCached } = require('../backend/metering-common');
const { createCodexMetering } = require('../backend/codex-metering');
const { createCodexWatch } = require('../backend/codex-watch');
const { createCore } = require('../backend/core');

async function testNativeWinHelper() {
  if (process.platform !== 'win32') return;
  const built = buildWinHelper({ quiet: true });
  assert.strictEqual(built.ok, true, 'Win32 helper should build cleanly via built-in csc.exe');
  const helper = resolveWinHelperPath();
  assert.ok(helper && fs.existsSync(helper), 'resolveWinHelperPath must find compiled helper');

  // 1) pidwalk returns our own PID first
  const walk = spawnSync(helper, ['pidwalk', String(process.pid), '5'], {
    encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  assert.strictEqual(walk.status, 0, 'pidwalk exits 0');
  const lines = walk.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length >= 1, 'pidwalk emits at least one process row');
  const [firstPid, firstName] = lines[0].split('|');
  assert.strictEqual(Number(firstPid), process.pid, 'first pidwalk row matches current pid');
  assert.ok(/node/i.test(firstName), `expected node process name, got ${firstName}`);

  // 2) focus on non-existent PID returns none cleanly
  const focus = spawnSync(helper, ['focus', '99999999'], {
    encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  assert.strictEqual(focus.status, 0, 'focus exits 0');
  assert.strictEqual(focus.stdout.trim(), 'none');

  // 3) presence emits valid JSON heartbeat within 3s
  const heartbeat = await new Promise((resolve, reject) => {
    const child = spawn(helper, ['presence', String(process.pid), '500'], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buf = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error('presence helper did not emit a heartbeat within 3s'));
    }, 3000);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        const line = buf.slice(0, nl).trim();
        try { child.kill(); } catch {}
        resolve(line);
      }
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
  const parsed = parsePresenceLine(heartbeat);
  assert.ok(parsed && typeof parsed.fullscreen === 'boolean', `invalid presence line: ${heartbeat}`);
  console.log('  ✓ native Win32 helper (pidwalk / focus / presence)');
}

async function testCodexRecordPruning() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpaw-prune-'));
  const sessionsDir = path.join(root, 'sessions', '2025', '01', '01');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(sessionsDir, { recursive: true });
  try {
    const oldTs = Date.now() - 120 * 24 * 60 * 60 * 1000; // 120 days ago (> 95 days)
    const recentTs = Date.now() - 1000;
    const oldFile = path.join(sessionsDir, 'rollout-old.jsonl');
    const recentFile = path.join(sessionsDir, 'rollout-recent.jsonl');
    const row = (ts, total, last) => JSON.stringify({
      timestamp: new Date(ts).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: total, output_tokens: 0, total_tokens: total },
          last_token_usage: { input_tokens: last, output_tokens: 0, total_tokens: last },
        },
      },
    });
    fs.writeFileSync(oldFile, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'old-session' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4' } }),
      row(oldTs, 500, 500),
    ].join('\n') + '\n');
    fs.writeFileSync(recentFile, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'recent-session' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4' } }),
      row(recentTs, 200, 200),
    ].join('\n') + '\n');

    const meter = createCodexMetering({ sessionsDir: path.join(root, 'sessions'), stateDir });
    await meter.scan();
    assert.strictEqual(meter.getStats().lifetime.tokens, 700, 'lifetime includes both old and recent usage');
    assert.strictEqual(Object.keys(meter._state.records).length, 1, 'old record (>95d) is pruned from state.records');
    assert.ok(meter._state.prunedThrough >= oldTs, 'prunedThrough watermark advances to cover pruned record');
    meter.stop();

    // Simulate archived/reappearing old rollout under a new filename after restart
    fs.copyFileSync(oldFile, path.join(sessionsDir, 'rollout-old-reappeared.jsonl'));
    const restarted = createCodexMetering({ sessionsDir: path.join(root, 'sessions'), stateDir });
    await restarted.scan();
    assert.strictEqual(restarted.getStats().lifetime.tokens, 700, 'reappearing old rollout is never double-counted');
    assert.strictEqual(Object.keys(restarted._state.records).length, 1, 'old record is not re-inserted into state.records');
    restarted.stop();
    console.log('  ✓ codex-metering prunes >95d records while preserving lifetime and deduplication');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testReadJsonCached() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpaw-jcache-'));
  const file = path.join(root, 'cache.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ v: 1 }));
    const a = readJsonCached(file);
    const b = readJsonCached(file);
    assert.strictEqual(a, b, 'unchanged file returns cached object reference');
    fs.writeFileSync(file, JSON.stringify({ v: 2, extra: 'changed' }));
    const c = readJsonCached(file);
    assert.strictEqual(c.v, 2, 'modified file invalidates cache');
    fs.unlinkSync(file);
    assert.strictEqual(readJsonCached(file), null, 'deleted file returns null');
    console.log('  ✓ readJsonCached caches hits and invalidates on change/delete');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testCodexWatchSkipUnchanged() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpaw-watch-skip-'));
  const oldDir = path.join(root, '2025', '01', '01');
  fs.mkdirSync(oldDir, { recursive: true });
  try {
    const file = path.join(oldDir, 'rollout-stale.jsonl');
    const oldTime = new Date(Date.now() - 3 * 60 * 60 * 1000);
    fs.writeFileSync(file, JSON.stringify({
      timestamp: oldTime.toISOString(),
      type: 'session_meta',
      payload: { id: 'stale-sess', cwd: root },
    }) + '\n');
    fs.utimesSync(file, oldTime, oldTime);

    const core = createCore();
    const watch = createCodexWatch({ core, sessionsDir: root, pollMs: 60000 });
    watch.tick(); // boot: records EOF cursor
    assert.strictEqual(watch._trackers.size, 0, 'old file not tracked on boot');
    assert.ok(watch._cursors.has(file), 'cursor recorded for old file');

    // Now append a brand new event with current timestamp, then force mtime back to stale
    fs.appendFileSync(file, JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'event_msg',
      payload: { type: 'task_started' },
    }) + '\n');
    fs.utimesSync(file, oldTime, oldTime);

    // Run until next full sweep (12 ticks)
    for (let i = 0; i < 12; i++) watch.tick();
    assert.strictEqual(watch._trackers.size, 1, 'appended bytes on stale-mtime file are still discovered');
    console.log('  ✓ codex-watch skips unchanged old rollouts without missing stale-mtime appends');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

(async () => {
  await testNativeWinHelper();
  await testCodexRecordPruning();
  testReadJsonCached();
  testCodexWatchSkipUnchanged();
  console.log('efficiency optimizations checks passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
