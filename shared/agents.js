'use strict';

// Single source of truth for the AI-coding tools PET can monitor.
//
// Each tool produces sessions in core with a stable `agentId` (the value the
// hook/server stamps on every event). The renderer, tray menu, and event
// routing talk in SHORT KEYS (claude / codex / workbuddy). This module
// is the ONLY place that maps between the two, so adding a tool = adding one
// row here + a hook script + an installer.
//
// `label` is the human tool name; `short` is the compact label used in the
// panel/session row. The product now has one shared pet, so per-agent display
// names do not belong in this table.
//
// UMD-ish: module.exports for Node, window.AgentPawAgents for the renderer (<script>).

// 产品决定（2026-08-07）：对外只有一只「打工伙伴」，不再按工具分出独立桌宠。
const AGENTS = {
  claude: {
    id: 'claude-code',          // session agentId stamped by agentpaw-hook.js
    label: 'Claude Code',
    short: 'Claude',
  },
  codex: {
    id: 'codex',                // session agentId stamped by codex-watch.js
    label: 'Codex',
    short: 'Codex',
  },
  workbuddy: {
    id: 'workbuddy',            // session agentId stamped by workbuddy-hook.js
    label: 'WorkBuddy',
    short: 'WorkBuddy',
  },
  opencode: {
    id: 'opencode',             // session agentId stamped by opencode-plugin.js
    label: 'opencode',
    short: 'opencode',
  },
  antigravity: {
    id: 'antigravity',          // session agentId stamped by antigravity-hook.js
    label: 'Antigravity',
    short: 'Antigravity',
  },
};

const SHORT_KEYS = Object.keys(AGENTS);

// session agentId (e.g. 'claude-code') → short key (e.g. 'claude').
// Unknown / legacy values fall back to 'claude' for backward compatibility.
function shortKey(agentId) {
  if (!agentId) return 'claude';
  for (const k of SHORT_KEYS) {
    if (AGENTS[k].id === agentId) return k;
  }
  return 'claude';
}

// short key → full session agentId.
function agentId(key) {
  return AGENTS[key] ? AGENTS[key].id : 'claude-code';
}

function isKnownAgentId(id) {
  if (!id) return false;
  return SHORT_KEYS.some((k) => AGENTS[k].id === id);
}

function isKnownKey(key) {
  return Object.prototype.hasOwnProperty.call(AGENTS, key);
}

function label(key) {
  return AGENTS[key] ? AGENTS[key].label : (key || 'Claude');
}

function shortLabel(key) {
  return AGENTS[key] ? AGENTS[key].short : (key || 'Claude');
}

const agentRegistry = {
  AGENTS,
  SHORT_KEYS,
  shortKey,
  agentId,
  isKnownAgentId,
  isKnownKey,
  label,
  shortLabel,
};

if (typeof module !== 'undefined' && module.exports) module.exports = agentRegistry;
if (typeof window !== 'undefined') window.AgentPawAgents = agentRegistry;
