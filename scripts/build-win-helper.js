'use strict';

// Compiles native/win-helper/AgentPawWinHelper.cs into assets/bin/agentpaw-win-helper.exe
// using the .NET Framework C# compiler built into every Windows installation.
// Zero external toolchain dependencies; skips quietly on non-Windows hosts.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const sourcePath = path.join(root, 'native', 'win-helper', 'AgentPawWinHelper.cs');
const outDir = path.join(root, 'assets', 'bin');
const outPath = path.join(outDir, 'agentpaw-win-helper.exe');

function findCsc() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    path.win32.join(sysRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.win32.join(sysRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function isUpToDate() {
  try {
    const srcStat = fs.statSync(sourcePath);
    const outStat = fs.statSync(outPath);
    return outStat.size > 0 && outStat.mtimeMs >= srcStat.mtimeMs;
  } catch {
    return false;
  }
}

function buildWinHelper({ force = false, quiet = false } = {}) {
  if (process.platform !== 'win32') return { ok: true, skipped: true, reason: 'non-win32' };
  if (!force && isUpToDate()) return { ok: true, skipped: true, path: outPath };
  const csc = findCsc();
  if (!csc) {
    if (!quiet) console.warn('build-win-helper: csc.exe not found; runtime will fall back to PowerShell');
    return { ok: false, reason: 'no-csc' };
  }
  fs.mkdirSync(outDir, { recursive: true });
  const tmpPath = `${outPath}.${process.pid}.tmp`;
  const result = spawnSync(csc, [
    '/nologo',
    '/optimize+',
    '/target:exe',
    '/platform:anycpu',
    '/r:System.dll',
    `/out:${tmpPath}`,
    sourcePath,
  ], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0 || !fs.existsSync(tmpPath)) {
    try { fs.unlinkSync(tmpPath); } catch {}
    const detail = (result.stdout || result.stderr || '').trim();
    throw new Error(`Failed to compile AgentPawWinHelper.cs (exit ${result.status}): ${detail}`);
  }
  fs.renameSync(tmpPath, outPath);
  if (!quiet) {
    const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
    console.log(`Built ${path.relative(root, outPath)} (${kb} KB)`);
  }
  return { ok: true, path: outPath };
}

if (require.main === module) {
  const force = process.argv.includes('--force');
  buildWinHelper({ force });
}

module.exports = { buildWinHelper, findCsc, sourcePath, outPath };
