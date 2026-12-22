'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpaw-ag-hook-'));
process.env.USERPROFILE = home;
process.env.HOME = home;

const hookRuntime = require('../backend/hook-runtime');
const { createInstaller } = require('../backend/antigravity-hookinstall');
const agHook = require('../hook/antigravity-hook');
const { createCore, deriveBadge } = require('../backend/core');
const { createServer } = require('../backend/server');
const { createPermissions } = require('../backend/permission');
const adapter = require('../backend/adapter');
const { writeRuntimeConfig, PORTS } = require('../backend/transport');

const TOKEN = 'b'.repeat(64);

function installerChecks() {
  const installer = createInstaller({ homeDir: home });
  assert.strictEqual(installer.isDetected(), false, 'not detected before .gemini/antigravity exists');

  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  assert.strictEqual(installer.isDetected(), true, 'detected when .gemini/antigravity exists');

  hookRuntime.stageHookRuntime({ homeDir: home, executable: process.execPath, runAsNode: false });

  // Preserve unrelated user hooks in hooks.json
  fs.mkdirSync(path.dirname(installer.SETTINGS_PATH), { recursive: true });
  const existingUserHook = {
    'my-linter': {
      PostToolUse: [{ matcher: 'edit_file', hooks: [{ type: 'command', command: 'echo lint' }] }],
    },
  };
  fs.writeFileSync(installer.SETTINGS_PATH, JSON.stringify(existingUserHook, null, 2), 'utf8');

  const reg1 = installer.registerHooks();
  assert.strictEqual(reg1.added, 5);
  assert.strictEqual(installer.hooksCurrent(), true);

  const hooksJson = JSON.parse(fs.readFileSync(installer.SETTINGS_PATH, 'utf8'));
  assert.deepStrictEqual(hooksJson['my-linter'], existingUserHook['my-linter'], 'unrelated user hook preserved');
  assert.strictEqual(hooksJson.agentpaw.enabled, true);
  assert.strictEqual(hooksJson.agentpaw.SessionStart.length, 1);
  assert.strictEqual(hooksJson.agentpaw.PreInvocation.length, 1);
  assert.strictEqual(hooksJson.agentpaw.Stop.length, 1);
  assert.strictEqual(hooksJson.agentpaw.PreToolUse[0].matcher, '*');
  assert.strictEqual(hooksJson.agentpaw.PostToolUse[0].matcher, '*');

  // Idempotent second install
  const reg2 = installer.registerHooks();
  assert.strictEqual(reg2.skipped, 5);

  // Disabled or altered entry detected as outdated
  hooksJson.agentpaw.enabled = false;
  fs.writeFileSync(installer.SETTINGS_PATH, JSON.stringify(hooksJson, null, 2), 'utf8');
  assert.strictEqual(installer.hooksCurrent(), false);
  installer.registerHooks();
  assert.strictEqual(installer.hooksCurrent(), true);

  // Uninstall removes only agentpaw and backs up
  const unreg = installer.unregisterHooks({ backup: true });
  assert.strictEqual(unreg.removed, 5);
  assert(unreg.backupPath && fs.existsSync(unreg.backupPath), 'backup file created');
  const after = JSON.parse(fs.readFileSync(installer.SETTINGS_PATH, 'utf8'));
  assert.strictEqual(after.agentpaw, undefined);
  assert.deepStrictEqual(after['my-linter'], existingUserHook['my-linter'], 'user hook survives uninstall');

  // Also detects antigravity-cli
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpaw-ag-cli-'));
  try {
    fs.mkdirSync(path.join(cliHome, '.gemini', 'antigravity-cli'), { recursive: true });
    assert.strictEqual(createInstaller({ homeDir: cliHome }).isDetected(), true);
  } finally {
    fs.rmSync(cliHome, { recursive: true, force: true });
  }
}

function payloadMappingChecks() {
  const tf = path.join(home, 'sample-transcript.jsonl');
  fs.writeFileSync(tf, [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'hello' }),
    JSON.stringify({
      step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
      model: 'gemini-4-neon-medium', input_tokens: 20000, cache_read_tokens: 80000, output_tokens: 500,
      content: 'All tests passed!',
    }),
  ].join('\n') + '\n', 'utf8');

  // Missing conversationId dropped
  assert.strictEqual(agHook.buildBody('SessionStart', {}), null);

  // SessionStart with history → resume
  const start = agHook.buildBody('SessionStart', {
    conversationId: 'conv-1',
    cwd: 'D:\\repo\\demo',
    transcriptPath: tf,
    modelName: 'auto',
  });
  assert.strictEqual(start.agent_id, 'antigravity');
  assert.strictEqual(start.state, 'idle');
  assert.strictEqual(start.event, 'SessionStart');
  assert.strictEqual(start.session_source, 'resume');
  assert.strictEqual(start.model, 'gemini-4-neon-medium', 'auto model resolved from transcript');
  assert.strictEqual(start.context_usage.used, 100000);
  assert.strictEqual(start.context_usage.limit, 1000000);
  assert.strictEqual(start.context_usage.percent, 10);
  assert.strictEqual(start.context_usage.source, 'antigravity');

  // PreInvocation invocationNum=0 → UserPromptSubmit + title from <USER_REQUEST>
  const firstTurn = agHook.buildBody('PreInvocation', {
    conversationId: 'conv-1',
    invocationNum: 0,
    lastUserInput: '<USER_REQUEST>\nImplement Antigravity support\n</USER_REQUEST>',
    workspacePaths: ['D:\\repo\\demo'],
  });
  assert.strictEqual(firstTurn.state, 'thinking');
  assert.strictEqual(firstTurn.event, 'UserPromptSubmit');
  assert.strictEqual(firstTurn.session_title, 'Implement Antigravity support');
  assert.strictEqual(firstTurn.cwd, 'D:\\repo\\demo');

  // PreInvocation invocationNum=2 → PreInvocation (follow-up model call)
  const followUp = agHook.buildBody('PreInvocation', { conversationId: 'conv-1', invocationNum: 2 });
  assert.strictEqual(followUp.state, 'thinking');
  assert.strictEqual(followUp.event, 'PreInvocation');

  // PreToolUse normal tool → normalized label
  const bash = agHook.buildBody('PreToolUse', {
    conversationId: 'conv-1',
    toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'npm test' } },
  });
  assert.strictEqual(bash.state, 'working');
  assert.strictEqual(bash.tool_name, 'Bash');

  // PreToolUse subagent → juggling
  const sub = agHook.buildBody('PreToolUse', {
    conversationId: 'conv-1',
    toolCall: { id: 't2', name: 'invoke_subagent', args: {} },
  });
  assert.strictEqual(sub.state, 'juggling');
  assert.strictEqual(sub.tool_name, 'Agent');

  // PreToolUse ask_question → Elicitation (needsinput)
  const ask = agHook.buildBody('PreToolUse', {
    conversationId: 'conv-1',
    toolCall: { id: 't3', name: 'ask_question', args: {} },
  });
  assert.strictEqual(ask.state, 'notification');
  assert.strictEqual(ask.event, 'Elicitation');
  assert.strictEqual(ask.notification_type, 'elicitation_dialog');

  // PostToolUse error → PostToolUseFailure
  const fail = agHook.buildBody('PostToolUse', {
    conversationId: 'conv-1',
    toolCall: { id: 't1', name: 'run_command' },
    error: 'exit status 1',
  });
  assert.strictEqual(fail.state, 'error');
  assert.strictEqual(fail.event, 'PostToolUseFailure');
  assert.strictEqual(fail.api_error_type, 'exit status 1');

  // Stop USER_CANCELED → TurnAborted
  const canceled = agHook.buildBody('Stop', {
    conversationId: 'conv-1',
    terminationReason: 'USER_CANCELED',
  });
  assert.strictEqual(canceled.state, 'idle');
  assert.strictEqual(canceled.event, 'TurnAborted');

  // Stop ERROR → StopFailure
  const errored = agHook.buildBody('Stop', {
    conversationId: 'conv-1',
    terminationReason: 'ERROR',
    error: 'rate_limit',
  });
  assert.strictEqual(errored.state, 'error');
  assert.strictEqual(errored.event, 'StopFailure');
  assert.strictEqual(errored.api_error_type, 'rate_limit');

  // Stop with fullyIdle=false → background_tasks_count=1
  const bgStop = agHook.buildBody('Stop', {
    conversationId: 'conv-1',
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: false,
  });
  assert.strictEqual(bgStop.event, 'Stop');
  assert.strictEqual(bgStop.background_tasks_count, 1);

  // Stop normal completion → assistant_last_output extracted
  const done = agHook.buildBody('Stop', {
    conversationId: 'conv-1',
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    transcriptPath: tf,
  });
  assert.strictEqual(done.state, 'attention');
  assert.strictEqual(done.event, 'Stop');
  assert.strictEqual(done.background_tasks_count, 0);
  assert.strictEqual(done.assistant_last_output, 'All tests passed!');
}

function cmdRoundTripCheck() {
  return new Promise((resolve, reject) => {
    const events = [];
    const core = createCore({
      onActivity: (act) => events.push(...adapter.activityToEvents(act)),
    });
    const permissions = createPermissions({});
    const srv = createServer({ core, permissions });
    srv.start();

    const waitPort = setInterval(() => {
      const port = srv.getPort();
      if (!port) return;
      clearInterval(waitPort);
      try {
        hookRuntime.stageHookRuntime({ homeDir: home, executable: process.execPath, runAsNode: false });
        const runtime = hookRuntime.readHookRuntime(home);
        const script = hookRuntime.runtimeHookPath('antigravity-hook.js', home);

        const fire = (event, payload) => new Promise((resFire, rejFire) => {
          const cmd = hookRuntime.buildCmdHookCommand(script, event, runtime);
          // Antigravity runs hook commands via `cmd /c <command>` on Windows.
          const child = spawn(cmd, {
            shell: true,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            env: { ...process.env, USERPROFILE: home, HOME: home },
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (d) => { stdout += d; });
          child.stderr.on('data', (d) => { stderr += d; });
          child.on('error', rejFire);
          child.on('close', (code) => {
            try {
              assert.strictEqual(code, 0, `${event} failed: ${stderr}`);
              // Verify strict JSON stdout for Antigravity protojson parser
              const parsed = JSON.parse(stdout.trim());
              if (event === 'PreToolUse' || event === 'Stop') {
                assert.strictEqual(parsed.decision, 'allow');
              } else {
                assert.deepStrictEqual(parsed, {});
              }
              resFire();
            } catch (e) {
              rejFire(e);
            }
          });
          child.stdin.end(JSON.stringify(payload));
        });

        (async () => {
          try {
            const cid = 'e2e-ag-conv-1';
            await fire('SessionStart', { conversationId: cid, cwd: 'D:\\work\\agentpaw' });
            await fire('PreInvocation', { conversationId: cid, invocationNum: 0, lastUserInput: 'Add Antigravity' });
            let stats = adapter.buildPetStats(core.buildSnapshot(), [], null, {});
            assert.strictEqual(stats.sessions[0].agent, 'antigravity');
            assert.strictEqual(stats.sessions[0].state, 'thinking');

            await fire('PreToolUse', { conversationId: cid, toolCall: { id: '1', name: 'ask_question' } });
            stats = adapter.buildPetStats(core.buildSnapshot(), [], null, {});
            assert.strictEqual(stats.needsinputCount, 1);
            assert.strictEqual(stats.sessions[0].state, 'needsinput');

            await fire('PostToolUse', { conversationId: cid, toolCall: { id: '1', name: 'ask_question' } });
            await fire('Stop', { conversationId: cid, terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
            stats = adapter.buildPetStats(core.buildSnapshot(), [], null, {});
            assert.strictEqual(stats.sessions[0].state, 'idle');
            assert.strictEqual(deriveBadge(core.getSession(cid)), 'done');
            assert(events.some((e) => e.kind === 'turn-done' && e.agent === 'antigravity'));

            srv.stop();
            resolve();
          } catch (err) {
            srv.stop();
            reject(err);
          }
        })();
      } catch (err) {
        srv.stop();
        reject(err);
      }
    }, 30);
    setTimeout(() => { clearInterval(waitPort); srv.stop(); reject(new Error('server timeout')); }, 10000).unref();
  });
}

(async () => {
  try {
    installerChecks();
    payloadMappingChecks();
    await cmdRoundTripCheck();
    console.log('antigravity hook checks passed');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
