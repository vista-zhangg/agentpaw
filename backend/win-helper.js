'use strict';

// Locates the compiled native Win32 helper binary (assets/bin/agentpaw-win-helper.exe)
// in both development checkouts and packaged Electron builds (including asarUnpack).
// Returns null when unavailable so callers can transparently fall back to PowerShell.

const fs = require('fs');
const path = require('path');

const HELPER_REL = path.join('assets', 'bin', 'agentpaw-win-helper.exe');

function resolveWinHelperPath(options = {}) {
  if (typeof options.helperPath === 'string') {
    return options.helperPath && fs.existsSync(options.helperPath) ? options.helperPath : null;
  }
  if (options.helperPath === null) return null;
  const baseDir = options.baseDir || path.resolve(__dirname, '..');
  const candidates = [];
  if (baseDir.includes('app.asar') && !baseDir.includes('app.asar.unpacked')) {
    candidates.push(path.join(baseDir.replace('app.asar', 'app.asar.unpacked'), HELPER_REL));
  }
  candidates.push(path.join(baseDir, HELPER_REL));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

module.exports = { resolveWinHelperPath, HELPER_REL };
