'use strict';

// Structural checks for the reduced pet surface. The cat keeps its state,
// radial menu, ask card and quick view; the removed session window, language
// switcher, audio path, and old territory/loot visuals must not come back
// accidentally.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const css = read('renderer/pet.css');
const popovers = read('renderer/popovers.css');
const capsule = read('renderer/capsule.css');
const js = read('renderer/pet.js');
const html = read('renderer/pet.html');
const main = read('main.js');
const preload = read('preload.js');
const config = read('backend/config.js');
const i18n = read('shared/i18n.js');
const panel = read('renderer/panel.js');
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

assert(/const POPUP_W = 520;/.test(js), 'popup measurement width must remain stable');
assert(/const ASK_VIEWPORT_MAX_H = 520;/.test(js), 'ask measurement must retain its height cap');
assert(/function fitPopup[\s\S]*el === askEl[\s\S]*ASK_VIEWPORT_MAX_H/.test(js), 'ask popup must keep dynamic sizing');
assert(/\.ask\s*\{[^}]*background:\s*var\(--ui-background\)/.test(css), 'the ask card uses the panel material');
assert(/\.rest-card\s*\{[^}]*background:\s*var\(--ui-background\)/.test(css), 'the rest card uses the panel material');
assert(/\.action-pop\s*\{/.test(css) && /id="action-pop" class="action-pop pop/.test(html), 'the quick view must use the shared popover material');
assert(/id="ask"/.test(html) && /id="sessions"/.test(html), 'ask card and status dots must remain');
assert(!/id="peek"|\.peek\b|openPeek|closePeek/.test(html + css + js), 'the retired peek must not come back beside the quick view');
assert(/\.sess \.name\s*\{[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis/s.test(popovers), 'long session titles must stay inside their row');
assert(/\.sess \.op\s*\{[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis/s.test(popovers), 'session details must stay inside their row');
assert(/\.bubble\.hidden\s*\{[\s\S]*?display:\s*none;/.test(css), 'hidden completion bubbles must leave the flex layout');
assert(/\.chip\s*\{[\s\S]*?flex:\s*0 0 auto;[\s\S]*?min-height:\s*28px;/.test(capsule), 'resting capsule must keep its full height');
assert(/function handleCatClick\(\) \{[\s\S]*?openActionPop\(\);\r?\n\}/.test(js), 'a short cat click always opens the quick view');
assert(/const HIT_SEL = '[^']*#action-pop/.test(js), 'the quick view must participate in transparent-window hit testing');
assert(/if \(!g\.moved && Math\.abs\(dx\) \+ Math\.abs\(dy\) > 4\) g\.moved = true/.test(js), 'drag threshold must remain ahead of click dispatch');

const sessionPopupRefs = /sesslist|sl-(?:rows|sub|title|back|session-view|loot|search|filters|archived-toggle|new|panel)|sessListOpen|toggleSessList|openSessList|closeSessList|renderSessList|setSessionPrefs|set-session-prefs/;
assert(!sessionPopupRefs.test(js + css + html + main + preload + config), 'session popup code and IPC must be removed');
assert(!/左键短按[^\n]*会话|会话列表 HUD/.test(js + css + html), 'cat click must not mention the removed session window');

// Task notification muting is independent of the retired audio subsystem.
const soundRefs = /toggleMute|toggle-mute|AudioContext|webkitAudioContext|\bSOUND\b|\bbeep\s*\(/;
assert(!soundRefs.test(js + main + preload + config), 'sound playback and audio mute controls must be removed');
assert(!/\.(?:mp3|wav|ogg|m4a)\b/i.test(walk(path.join(root, 'assets')).join('\n')), 'audio assets must be removed');


assert(/#stage\.edge-below\s*\{[^}]*justify-content\s*:\s*flex-start\s*;/s.test(css), 'top-edge layout must remain');
assert(/anchoredLayoutPayload/.test(js) && /choosePopupLayout/.test(js), 'popup sizing must preserve the visible pet anchor');
assert(!/radial|cornerMenuLayout|getWindowMetrics/i.test(js + css + html + preload),
  'the retired radial menu and its geometry bridge must not come back');
assert(/openPetMenu:\s*\(\)\s*=>\s*ipcRenderer\.send\(IPC\.OPEN_PET_MENU\)/.test(preload)
  && /ipcMain\.on\(IPC\.OPEN_PET_MENU/.test(main), 'right-click must open the native pet menu');
const petMenuSource = main.match(/function petMenuItems\(win\) \{[\s\S]*?\n\}/)?.[0] || '';
assert.strictEqual((petMenuSource.match(/openPanel\(/g) || []).length, 1, 'pet menu must keep one detail entry');
assert(/type: 'checkbox', checked: config\.get\(\)\.privacyMode === true/.test(petMenuSource),
  'pet menu must show privacy as a checked switch');
assert(!/app\.quit/.test(petMenuSource), 'pet menu must leave whole-app quit in the tray');
assert(/\.sessions\s*\{[\s\S]*?min-width:\s*120px;/.test(css), 'session dots must retain a centred minimum width');
assert(/#stage\.cat-hidden #compact-row \.sessions\s*\{\s*display:\s*none;/.test(css),
  'the capsule carries the status dot when the companion is hidden');
assert(/#stage\.edge-(?:left|right) \.chip[\s\S]*?justify-content:\s*center/.test(css), 'edge token chip must stay centred under the cat');
// 单宠时代（2026-08-07 起）：不再有 per-tool 名牌，agent-tag 样式必须整体移除
assert(!/agent-tag/.test(css), 'per-tool agent tag styles must be gone (single unified pet)');
assert(/function positionProp\(\)[\s\S]*propEl\.style\.left/.test(js), 'action prop must use the visible cat geometry');
assert(!/#stage\.edge-right \.prop/.test(css), 'action prop must not use a fixed edge offset');
assert(/function pointerScreenX\(e\)/.test(js) && /function pointerScreenY\(e\)/.test(js), 'dragging must normalize pointer coordinates');
assert(/g !== gesture \|\| gesture\.win/.test(js), 'stale async window-position results must not cross drag gestures');
assert(/grabX:\s*pointerClientX\(e\)/.test(js) && /grabY:\s*pointerClientY\(e\)/.test(js),
  'dragging must preserve the in-window grab point');
assert(/screen\.getCursorScreenPoint\(\)/.test(main),
  'the main process must resolve drag movement from the authoritative OS cursor');
assert(/if \(nextX === b\.x && nextY === b\.y\) return/.test(main),
  'the main process must stop same-position BrowserWindow feedback');
assert(/lastEndedDragId === dragId/.test(main) && /IPC\.END_WIN_DRAG/.test(main),
  'released drag sessions must reject late move frames');
assert(/setWinPos:\s*\(x, y, dragOffset\)/.test(preload),
  'the preload bridge must forward the stable drag offset');
assert(/function queueDragMove[\s\S]*requestAnimationFrame/.test(js),
  'renderer drag messages must coalesce to one latest move per paint frame');
assert(/document\.addEventListener\('keydown',[\s\S]*e\.key !== 'Escape'[\s\S]*window\.pet\.closePanel\(\)/.test(panel), 'detail panel must close on Escape');

console.log('popup style checks passed');
