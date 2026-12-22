'use strict';

// Merge-safe Google Antigravity hook installer (~/.gemini/config/hooks.json).
//
// Antigravity's hooks.json namespaces hooks by top-level key, so AgentPaw owns
// only the `"agentpaw"` key and leaves every other user/plugin hook untouched.
// PreToolUse and PostToolUse use grouped `{ matcher, hooks }` entries; flat
// lifecycle events (SessionStart, PreInvocation, Stop) use handler arrays.

const fs = require('fs');
const os = require('os');
const path = require('path');
const hookRuntime = require('./hook-runtime');

const HOOK_KEY = 'agentpaw';
const MARKER = 'antigravity-hook.js';
const FLAT_EVENTS = Object.freeze(['SessionStart', 'PreInvocation', 'Stop']);
const TOOL_EVENTS = Object.freeze(['PreToolUse', 'PostToolUse']);
const ALL_EVENTS = Object.freeze([...FLAT_EVENTS, ...TOOL_EVENTS]);
const TIMEOUT_S = 5;

function createInstaller(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const SETTINGS_PATH = options.settingsPath || path.join(homeDir, '.gemini', 'config', 'hooks.json');
  const DETECT_PATHS = options.detectPaths || [
    path.join(homeDir, '.gemini', 'antigravity'),
    path.join(homeDir, '.gemini', 'antigravity-cli'),
    path.join(homeDir, '.gemini', 'antigravity-ide'),
  ];
  const DETECT_PATH = DETECT_PATHS[0];
  const HOOK_SCRIPT = options.hookScript || hookRuntime.runtimeHookPath('antigravity-hook.js', homeDir);

  function isDetected() {
    return DETECT_PATHS.some((dir) => {
      try { return fs.existsSync(dir); } catch { return false; }
    });
  }

  function readHooksFile() {
    try {
      const raw = fs.readFileSync(SETTINGS_PATH, 'utf8');
      const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      if (!text.trim()) return {};
      const obj = JSON.parse(text);
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw new Error(`read ${path.basename(SETTINGS_PATH)}: ${err.message}`);
    }
  }

  function writeAtomic(obj) {
    fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
    const tmp = path.join(path.dirname(SETTINGS_PATH), `.${path.basename(SETTINGS_PATH)}.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, SETTINGS_PATH);
  }

  function handlerFor(event, runtime) {
    return {
      type: 'command',
      command: hookRuntime.buildCmdHookCommand(HOOK_SCRIPT, event, runtime),
      timeout: TIMEOUT_S,
    };
  }

  function desiredEntry(runtime) {
    const entry = { enabled: true };
    for (const event of FLAT_EVENTS) {
      entry[event] = [handlerFor(event, runtime)];
    }
    for (const event of TOOL_EVENTS) {
      entry[event] = [{ matcher: '*', hooks: [handlerFor(event, runtime)] }];
    }
    return entry;
  }

  function registerHooks() {
    const runtime = hookRuntime.readHookRuntime(homeDir);
    if (!runtime) throw new Error('portable hook runtime is not staged');
    const all = readHooksFile();
    const desired = desiredEntry(runtime);
    const prev = all[HOOK_KEY];
    if (prev && JSON.stringify(prev) === JSON.stringify(desired)) {
      return { added: 0, updated: 0, skipped: ALL_EVENTS.length, runner: runtime.executable };
    }
    all[HOOK_KEY] = desired;
    writeAtomic(all);
    return {
      added: prev ? 0 : ALL_EVENTS.length,
      updated: prev ? ALL_EVENTS.length : 0,
      skipped: 0,
      runner: runtime.executable,
    };
  }

  function unregisterHooks(opts = {}) {
    let all;
    try { all = readHooksFile(); } catch { return { removed: 0 }; }
    if (!Object.prototype.hasOwnProperty.call(all, HOOK_KEY)) return { removed: 0 };
    let backupPath = null;
    if (opts.backup) {
      try {
        backupPath = `${SETTINGS_PATH}.pet-backup-${Date.now()}.bak`;
        fs.copyFileSync(SETTINGS_PATH, backupPath);
      } catch { backupPath = null; }
    }
    delete all[HOOK_KEY];
    writeAtomic(all);
    return { removed: ALL_EVENTS.length, backupPath };
  }

  function hooksCurrent() {
    try {
      const runtime = hookRuntime.readHookRuntime(homeDir);
      if (!runtime) return false;
      const all = readHooksFile();
      const current = all[HOOK_KEY];
      if (!current || typeof current !== 'object' || current.enabled === false) return false;
      return JSON.stringify(current) === JSON.stringify(desiredEntry(runtime));
    } catch {
      return false;
    }
  }

  return {
    registerHooks,
    unregisterHooks,
    hooksCurrent,
    isDetected,
    SETTINGS_PATH,
    HOOK_SCRIPT,
    MARKER,
    HOOK_KEY,
    COMMAND_EVENTS: ALL_EVENTS,
    INTEGRATION_ID: 'antigravity',
    INTEGRATION_LABEL: 'Antigravity',
    DETECT_PATH,
    DETECT_PATHS,
  };
}

const defaultInstaller = createInstaller();

if (require.main === module) {
  if (process.argv.includes('--uninstall')) {
    console.log(defaultInstaller.unregisterHooks({ backup: true }));
  } else {
    hookRuntime.stageHookRuntime();
    console.log(defaultInstaller.registerHooks());
  }
}

module.exports = {
  ...defaultInstaller,
  createInstaller,
};
