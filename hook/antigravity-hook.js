#!/usr/bin/env node
'use strict';

// AgentPaw lifecycle hook for Google Antigravity (~/.gemini/config/hooks.json).
//
// Antigravity invokes command hooks via `cmd /c` on Windows with a camelCase
// JSON payload on stdin and expects strict protojson on stdout. This script
// translates Antigravity's lifecycle events into AgentPaw's `/state` contract,
// always emits valid JSON on stdout so Antigravity never logs a parse error,
// and exits quickly (<= 250ms) so the agent loop is never held up.

const transport = require('../backend/transport');
const transcript = require('../backend/transcript');
const pidwalk = require('../backend/pidwalk');
const { detectEmotion } = require('../backend/emotion');
const { readStdin } = require('../backend/hook-common');

const SUPPORTED_EVENTS = new Set([
  'SessionStart',
  'PreInvocation',
  'PostInvocation',
  'PreToolUse',
  'PostToolUse',
  'Stop',
]);

// Map Antigravity's lowercase step tool names onto AgentPaw's normalized tool
// labels (used for icons and localized descriptions in backend/adapter.js).
const TOOL_MAP = Object.freeze({
  run_command: 'Bash',
  command_status: 'Bash',
  send_command_input: 'Bash',
  read_file: 'Read',
  view_file: 'Read',
  view_file_outline: 'Read',
  view_code_item: 'Read',
  list_dir: 'Read',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  write_file: 'Write',
  write_to_file: 'Write',
  grep_search: 'Grep',
  find_by_name: 'Glob',
  search_web: 'WebSearch',
  read_url_content: 'WebFetch',
  invoke_subagent: 'Agent',
  swarm: 'Agent',
  update_steps: 'TodoWrite',
});

const SUBAGENT_TOOLS = new Set(['invoke_subagent', 'swarm']);
const ELICITATION_TOOLS = new Set(['ask_question']);

function normalizeToolName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) return '';
  return TOOL_MAP[name.toLowerCase()] || name;
}

function cleanUserInput(text) {
  if (typeof text !== 'string') return '';
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
  return (match ? match[1] : text).trim();
}

function stdoutForEvent(event) {
  if (event === 'PreToolUse' || event === 'Stop') return '{"decision":"allow"}\n';
  return '{}\n';
}

function buildBody(event, payload = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const resolvedEvent = SUPPORTED_EVENTS.has(event)
    ? event
    : (typeof p.hookEventName === 'string' && SUPPORTED_EVENTS.has(p.hookEventName) ? p.hookEventName : null);
  if (!resolvedEvent) return null;

  const sid = typeof p.conversationId === 'string' && p.conversationId.trim()
    ? p.conversationId.trim()
    : (typeof p.session_id === 'string' && p.session_id.trim() ? p.session_id.trim() : '');
  if (!sid) return null;

  const cwd = (typeof p.cwd === 'string' && p.cwd.trim())
    ? p.cwd.trim()
    : (Array.isArray(p.workspacePaths) && typeof p.workspacePaths[0] === 'string' && p.workspacePaths[0].trim()
      ? p.workspacePaths[0].trim()
      : '');
  const transcriptPath = typeof p.transcriptPath === 'string' && p.transcriptPath.trim()
    ? p.transcriptPath.trim() : '';
  const rawModel = typeof p.modelName === 'string' ? p.modelName.trim() : '';
  const rawTool = p.toolCall && typeof p.toolCall === 'object' && typeof p.toolCall.name === 'string'
    ? p.toolCall.name.trim() : '';
  const toolLower = rawTool.toLowerCase();

  let state = 'idle';
  let outEvent = resolvedEvent;
  let notificationType = null;
  let apiErrorType = null;
  let backgroundTasksCount = 0;
  let runPidwalk = false;

  if (resolvedEvent === 'SessionStart') {
    state = 'idle';
    outEvent = 'SessionStart';
    runPidwalk = true;
  } else if (resolvedEvent === 'PreInvocation') {
    const invNum = Number(p.invocationNum);
    state = 'thinking';
    outEvent = invNum === 0 || !Number.isFinite(invNum) ? 'UserPromptSubmit' : 'PreInvocation';
    runPidwalk = outEvent === 'UserPromptSubmit';
  } else if (resolvedEvent === 'PostInvocation') {
    state = 'working';
    outEvent = 'PostToolUse';
  } else if (resolvedEvent === 'PreToolUse') {
    if (ELICITATION_TOOLS.has(toolLower)) {
      state = 'notification';
      outEvent = 'Elicitation';
      notificationType = 'elicitation_dialog';
    } else if (SUBAGENT_TOOLS.has(toolLower)) {
      state = 'juggling';
      outEvent = 'PreToolUse';
    } else {
      state = 'working';
      outEvent = 'PreToolUse';
    }
  } else if (resolvedEvent === 'PostToolUse') {
    if (typeof p.error === 'string' && p.error.trim()) {
      state = 'error';
      outEvent = 'PostToolUseFailure';
      apiErrorType = p.error.trim();
    } else {
      state = 'working';
      outEvent = 'PostToolUse';
    }
  } else if (resolvedEvent === 'Stop') {
    const reason = typeof p.terminationReason === 'string' ? p.terminationReason.trim().toUpperCase() : '';
    const errText = typeof p.error === 'string' ? p.error.trim() : '';
    if (reason === 'USER_CANCELED') {
      state = 'idle';
      outEvent = 'TurnAborted';
    } else if (errText || reason === 'ERROR' || reason === 'MAX_TOKEN_BUDGET_EXCEEDED'
      || reason === 'MAX_INVOCATIONS' || reason === 'MAX_FORCED_INVOCATIONS') {
      state = 'error';
      outEvent = 'StopFailure';
      apiErrorType = errText || reason.toLowerCase();
    } else {
      state = 'attention';
      outEvent = 'Stop';
      if (p.fullyIdle === false) backgroundTasksCount = 1;
    }
  }

  const body = {
    state,
    event: outEvent,
    session_id: sid,
    agent_id: 'antigravity',
    background_tasks_count: backgroundTasksCount,
    session_crons_count: 0,
  };
  if (notificationType) body.notification_type = notificationType;
  if (cwd) body.cwd = cwd;
  if (transcriptPath) body.transcript_path = transcriptPath;
  if (rawTool) body.tool_name = normalizeToolName(rawTool);
  if (rawModel && rawModel.toLowerCase() !== 'auto') body.model = rawModel;
  if (apiErrorType) body.api_error_type = apiErrorType;
  if (p.continuationActive === true) body.stop_hook_active = true;

  const entries = transcriptPath ? transcript.readTail(transcriptPath) : null;
  if (resolvedEvent === 'SessionStart') {
    body.session_source = transcript.antigravityHasHistory(entries) ? 'resume' : 'startup';
  }
  if (entries) {
    const ctx = transcript.antigravityContextUsage(entries);
    if (ctx) body.context_usage = ctx;
    if (!body.model) {
      const m = transcript.antigravityLatestModel(entries);
      if (m) body.model = m;
    }
    if (outEvent === 'Stop') {
      const text = transcript.antigravityLastAssistantText(entries);
      if (text) {
        body.assistant_last_output = text;
        const emo = detectEmotion(text, 'assistant');
        if (emo) body.assistant_emotion = emo;
      }
    }
  }

  if (outEvent === 'UserPromptSubmit' && typeof p.lastUserInput === 'string' && p.lastUserInput.trim()) {
    const prompt = cleanUserInput(p.lastUserInput);
    const title = transcript.promptTitle(prompt);
    if (title) body.session_title = title;
    const emo = detectEmotion(prompt, 'user');
    if (emo) body.user_emotion = emo;
  }

  if (runPidwalk) {
    try {
      const r = pidwalk.resolve(process.ppid, 10, `ag:${sid}`);
      if (r.sourcePid) body.source_pid = r.sourcePid;
      if (r.pidChain && r.pidChain.length) body.pid_chain = r.pidChain;
      if (r.editor) body.editor = r.editor;
      body.headless = r.headless === true;
    } catch {}
  }

  return body;
}

function runHook(event) {
  const out = stdoutForEvent(event);
  try { process.stdout.write(out); } catch {}
  if (!SUPPORTED_EVENTS.has(event)) process.exit(0);
  const eventTs = Date.now();
  readStdin(200).then((payload) => {
    let body = null;
    try { body = buildBody(event, payload || {}); } catch { body = null; }
    if (!body) process.exit(0);
    body.event_ts = eventTs;
    transport.postState(body, () => process.exit(0));
    setTimeout(() => process.exit(0), 250);
  }).catch(() => process.exit(0));
}

if (require.main === module) {
  runHook(process.argv[2]);
}

module.exports = {
  runHook,
  buildBody,
  stdoutForEvent,
  normalizeToolName,
  cleanUserInput,
  SUPPORTED_EVENTS,
};
