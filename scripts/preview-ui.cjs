const { app, BrowserWindow, ipcMain, protocol, net } = require('electron');
const { pathToFileURL } = require('url');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const characterPack = process.env.AGENTPAW_PREVIEW_CHARACTER;
const builtinCharacter = require('../shared/pet-assets').BUILTIN_CHARACTERS[characterPack];
let characterStore;
protocol.registerSchemesAsPrivileged([{ scheme: 'agentpaw-asset', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
const out = path.join(root, '.inspect', 'ui-preview');
fs.mkdirSync(out, { recursive: true });
const logFile = path.join(out, 'preview.log');
fs.writeFileSync(logFile, '');
const log = (...values) => fs.appendFileSync(logFile, require('util').format(...values) + '\n');
const fail = (error) => {
  try { log(error && error.stack || error); } finally { app.exit(1); }
};
// Diagnostic tools must never leave modal Electron errors on the user's desktop.
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);
const deadline = setTimeout(() => fail(new Error('UI preview timed out after 180 seconds')), 180000);
app.on('will-quit', () => clearTimeout(deadline));
const version = require('../package.json').version;
const i18n = require('../shared/i18n');
let previewLanguage = i18n.normalizeLanguage(process.env.AGENTPAW_PREVIEW_LANGUAGE);
i18n.setLanguage(previewLanguage);
app.setPath('userData', path.join(out, 'electron-profile'));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const defaults = { showCat: true, showStatus: true, showQuota: true, showTokens: false, showCost: true };
let chipDisplay = { ...defaults };
const today = { cost: 8.426, tokens: 1286400, input: 362400, output: 86400, inputTotal: 1200000, cacheRead: 837600, messages: 42 };
const zhDemo = previewLanguage.startsWith('zh');
const demoText = (en, zh) => zhDemo ? zh : en;
const sessions = [
  { id: 'demo1', agent: 'codex', state: 'working', project: 'AgentPaw', op: demoText('Refine the details panel and settings', '调整详情面板与设置页面'), model: 'gpt-5.5', createdAt: Date.now(), turnStartedAt: Date.now()-124000, contextPercent: 32 },
  { id: 'demo2', agent: 'claude', state: 'thinking', project: 'Design system', op: demoText('Review components and interactions', '检查组件与交互细节'), model: 'claude-sonnet-4', createdAt: Date.now(), contextPercent: 18 },
];
const { createTaskCenter, projectKey } = require('../backend/task-center');
const workflowModel = require('../shared/workflow-preferences');
const taskCenter = createTaskCenter();
let workflow = { notifications: workflowModel.notifications(), shortcuts: workflowModel.shortcuts(), shortcutErrors: {} };
const workflowView = () => ({ ...workflow, projectCandidates: taskCenter.projects()
  .filter(row => !workflow.notifications.mutedProjects.some(item => item.key === row.key)) });
let petPreview = null;
sessions.forEach(row => { row.sessionId = row.id; row.focusable = true; row.projectKey = projectKey({ cwd: 'D:/preview/' + row.project }); });
const daily = {};
for (let i = 1; i < 30; i++) { const date = new Date(); date.setDate(date.getDate()-i); const key = `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`; daily[key] = { ...today, tokens: 400000 + ((i*137231)%1500000), cost: 2+(i*1.23)%9 }; }
const stats = { today, sessions, active: sessions[0], lifetime: { cost: 136.72, tokens: 22460000, messages: 628 },
  byModel: { 'gpt-5.5': { tokens: 824000, cost: 5.642 }, 'claude-sonnet-4': { tokens: 462400, cost: 2.784 } },
  hourlyTok: Array.from({length:24}, (_,i) => i<7 || i>21 ? 0 : 12000+(i*91317)%200000), hourly: Array.from({length:24}, (_,i) => i<7 || i>21 ? 0 : .12+(i*.371)%1.4), daily,
  lastOps: [{ icon:'◈', detail:demoText('Update interface styles', '更新界面样式'), project:'AgentPaw', ts:Date.now() },{ icon:'↗', detail:demoText('Check interaction behavior', '检查交互行为'), project:'AgentPaw', ts:Date.now()-13000 }],
  idleMs: 0, bg: {}, chipDisplay,
  codexQuota: { status:'ready', updatedAt:Date.now(), windows:{ fiveHour:{ remainingPercent:76, usedPercent:24, resetsAt:Math.floor(Date.now()/1000)+6200 }, weekly:{ remainingPercent:92,usedPercent:8,resetsAt:Math.floor(Date.now()/1000)+320000 } },
    forecast: { fiveHour: { status:'ready', ratePerHour:52, exhaustAt:Date.now()+5260e3, earlyMs:940e3, remainingAtReset:0 }, weekly: { status:'ready', ratePerHour:.4, exhaustAt:null, earlyMs:0, remainingAtReset:56 } } }
};
stats.claudeQuota = { enabled: true, status: 'ready', updatedAt: Date.now(), observedWindows: ['fiveHour', 'weekly'],
  windows: { fiveHour: { usedPercent: 38, remainingPercent: 62, resetsAt: Math.floor(Date.now()/1000)+8100 },
    weekly: { usedPercent: 27, remainingPercent: 73, resetsAt: Math.floor(Date.now()/1000)+410000 } } };
let claudeQuotaSetting = { ok: true, detected: true, enabled: true, wrapped: false };
const noop = () => {};
stats.usage = require('./panel-preview-data.cjs')().usage;
function refreshWorkflow() {
  Object.assign(stats, taskCenter.sync({ ...stats, sessions }, workflow.notifications));
  if (petPreview && !petPreview.isDestroyed()) petPreview.webContents.send('pet:stats', stats);
  return stats;
}
refreshWorkflow();
for (const [index, kind] of ['done', 'failed', 'attention'].entries()) {
  taskCenter.record({ ...sessions[index % 2], kind, eventKey: 'preview-' + index, ts: Date.now() });
}
refreshWorkflow();
let companion = { quietMinutes: 30, rest: { preferences: { ...require('../shared/rest-preferences').DEFAULTS }, pending: null,
  today: { usedMinutes: 312, streakMinutes: 52, prompts: 6, done: 3, skipped: 1 } }, // example values
  visibility: { visible: true, autoHideFullscreen: true, quietUntil: 0 } };
const report = { hooksEnabled:true, summary:{detected:4,ready:4,needsRepair:0,repairable:0}, integrations: ['Claude Code','Codex','WorkBuddy','opencode'].map((label,i)=>({label,detected:i<4,mode:i===1?'watcher':i===3?'plugin':'hook',state:i<4?'ready':'not-detected',lastEventAt:i<4?Date.now()-120000:null})) };
const handlers = {
  'language:get': () => previewLanguage,
  'language:set': (_event, value) => {
    if (!i18n.LANGUAGES.includes(value)) return { ok: false };
    previewLanguage = value; i18n.setLanguage(value);
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('language:changed', value);
    return { ok: true, language: value };
  },
  'workflow:get-preferences': () => workflowView(),
  'workflow:set-preferences': (_, patch) => {
    let mutedProjects = workflow.notifications.mutedProjects.filter(row => row.key !== patch.unmuteProject);
    const project = patch.muteProject && taskCenter.projects(200).find(row => row.key === patch.muteProject);
    if (project) mutedProjects = [...mutedProjects, project];
    workflow = { ...workflow, notifications: workflowModel.notifications({ ...workflow.notifications, ...patch.notifications, mutedProjects }),
      shortcuts: patch.shortcuts ? workflowModel.shortcuts(patch.shortcuts) : workflow.shortcuts };
    refreshWorkflow();
    return { ok: true, ...workflowView() };
  },
  'workflow:update-session': (_, id, patch) => { const result = taskCenter.update(id, patch); refreshWorkflow(); return result; },
  'workflow:mark-read': (_, ids) => { const ok = taskCenter.markRead(ids); refreshWorkflow(); return { ok }; },
  'workflow:clear-recent': () => { const ok = taskCenter.clear(); refreshWorkflow(); return { ok }; },
  'workflow:focus-recent': () => true,
  'focus-session': () => true,
  'companion:get-state': () => companion,
  'companion:set-preferences': (_, value) => {
    if (value.restReminders) companion.rest.preferences = { ...companion.rest.preferences, ...value.restReminders };
    if (typeof value.autoHideFullscreen === 'boolean') companion.visibility.autoHideFullscreen = value.autoHideFullscreen;
    if (value.quietMinutes) companion.quietMinutes = value.quietMinutes;
    return { ok: true, ...companion };
  },
  'rest:action': () => { companion.rest.pending = null; return { ok: true, ...companion }; },
  'get-stats': () => ({...stats,chipDisplay}),
  'get-auto-launch': () => ({ supported:true,enabled:true }),
  'set-auto-launch': (_,enabled) => ({ supported:true,enabled }),
  'privacy:get': () => ({ok:true,enabled:false}),
  'privacy:set': (_,enabled) => ({ok:true,enabled}),
  'chip:get-display': () => chipDisplay,
  'chip:set-display': (_,value) => ({ok:true,...(chipDisplay={...chipDisplay,...value})}),
  'integrations:get-health': () => report,
  'claude-quota:get': () => claudeQuotaSetting,
  'claude-quota:set': (_, enabled) => (claudeQuotaSetting = { ...claudeQuotaSetting, enabled: !!enabled }),
  'get-xiaban-schedule': () => ({lunch:'12:00',evening:'18:00'}),
  'set-xiaban-schedule': (_,schedule) => ({ok:true,schedule}),
  'get-pet-assets': () => characterStore ? characterStore.catalog() : require('../shared/pet-assets').defaultCatalog(),
  'pet-character:select': (_, id) => characterStore.select(id),
  'import-pet-gif': (_, slot, mode, options) => characterStore.importGif(path.join(root, 'assets/cat/cat-idle.gif'), slot, mode, options),
  'remove-pet-asset': (_, slot, id) => characterStore.removeAsset(slot, id),
  'reset-pet-slot': (_, slot) => characterStore.resetSlot(slot),
  'update:get-state': () => ({supported:true,autoCheck:true,currentVersion:version,latestVersion:version,phase:'not-available',mode:'installer'}),
  'get-win-pos': () => [0,0],
  'get-window-metrics': () => ({bounds:{x:0,y:0,width:520,height:520},workArea:{x:0,y:0,width:1920,height:1080},scaleFactor:1}),
};
Object.entries(handlers).forEach(([name,fn]) => ipcMain.handle(name,fn));
['set-panel-height','set-pet-size','set-ignore-mouse','quota-alert:shown','pet-blur','pet:hide-menu'].forEach(name=>ipcMain.on(name,noop));
let settingsOpenRequests = 0;
ipcMain.on('open-settings', () => { settingsOpenRequests++; });
const errors=[];
async function create(page,width,height) {
  const win = new BrowserWindow({width,height,show:false,frame:false,webPreferences:{additionalArguments:['--agentpaw-language='+previewLanguage],offscreen:true,preload:path.join(root,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
  win.webContents.on('paint', (_event, _dirty, bitmap) => { if (!bitmap.isEmpty()) { win.previewBitmap = bitmap; win.previewRevision = (win.previewRevision || 0) + 1; } });
  win.webContents.on('console-message',(_e,...args) => { const detail=args.length===1?args[0]:null; const level=detail?detail.level:args[0]; const message=detail?detail.message:args[1]; if(level===3 || level==='error') errors.push({page,message}); });
  win.webContents.on('render-process-gone',(_e,details)=>errors.push({page,details}));
  await win.loadFile(path.join(root,'renderer',page+'.html'));
  await new Promise(resolve=>setTimeout(resolve,700));
  return win;
}
async function capture(win, name) {
  log('capture', name);
  const before = win.previewRevision || 0;
  win.webContents.startPainting();
  await win.webContents.executeJavaScript(`document.body.style.opacity='.999';requestAnimationFrame(()=>{document.body.style.opacity='1'})`);
  for (let elapsed = 0; elapsed < 5000; elapsed += 100) {
    win.webContents.invalidate();
    await new Promise(resolve => setTimeout(resolve, 100));
    if (elapsed >= 800 && win.previewRevision > before) break;
  }
  if (!win.previewBitmap || !(win.previewRevision > before)) throw new Error('No fresh offscreen frame: ' + name);
  fs.writeFileSync(path.join(out, name + '.png'), win.previewBitmap.toPNG());
}
async function dimensions(win) { return win.webContents.executeJavaScript(`({width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth,panels:[...document.querySelectorAll('.settings-panel')].filter(x=>!x.hidden).map(x=>x.id),outside:[...document.querySelectorAll('button,input,.chip,.stat,.block,.asset-card,.asset-inspector')].filter(x=>x.getClientRects().length).filter(x=>{const r=x.getBoundingClientRect();return r.left<0 || r.right>innerWidth+1}).map(x=>x.id||x.className)})`); }
async function checkReadable(win) {
  const small = await win.webContents.executeJavaScript(`Array.from(document.querySelectorAll('*')).filter(el => el.getClientRects().length && Array.from(el.childNodes).some(node => node.nodeType === 3 && node.textContent.trim()) && parseFloat(getComputedStyle(el).fontSize) < 12).map(el => ({element:el.id || el.className, size:getComputedStyle(el).fontSize}))`);
  assert.equal(small.length, 0, 'text stays at least 12px: ' + JSON.stringify(small));
}
app.whenReady().then(async()=>{
  try {
    const result=[];
    if (characterPack) {
      const { PetCharacterStore } = require('../backend/pet-characters');
      characterStore = new PetCharacterStore({ rootDir: fs.mkdtempSync(path.join(out, 'character-test-')) });
      if (builtinCharacter) characterStore.select(characterPack);
      else await characterStore.importPack(path.resolve(characterPack));
      protocol.handle('agentpaw-asset', (request) => {
        const id = new URL(request.url).pathname.slice(1, -4);
        const file = characterStore.assetPath(id);
        return file ? net.fetch(pathToFileURL(file).href) : new Response('', { status: 404 });
      });
    }
    const settings=await create('settings',840,760);
    log('settings loaded');
    if (characterStore) {
      const mouseId = characterStore.activeId();
      await settings.webContents.executeJavaScript(`document.getElementById('tab-appearance').click(); window.confirm=()=>true; void 0;`);
      const addCard = await settings.webContents.executeJavaScript(`(() => {
        const cards = [...document.querySelectorAll('#character-list > button')];
        const add = document.getElementById('character-add'); add.click();
        return { index: cards.indexOf(add), images: add.querySelectorAll('img').length,
          focused: document.activeElement.id, active: assetCatalog.character.id };
      })()`);
      assert.equal(addCard.index, Object.keys(require('../shared/pet-assets').BUILTIN_CHARACTERS).length,
        'custom character entry follows all built-in roles');
      assert.equal(addCard.images, 0, 'custom entry never reuses a character thumbnail');
      assert.equal(addCard.focused, 'character-name', 'entry focuses the creation form');
      assert.equal(addCard.active, mouseId, 'opening the creation form keeps the current pet');
      const clickRole = async (id) => {
        await settings.webContents.executeJavaScript(`document.querySelector('[data-character-id="${id}"]').click()`);
        for (let i=0; i<100; i++) {
          if (await settings.webContents.executeJavaScript(`!assetBusy && assetCatalog.character.id === '${id}'`)) return;
          await new Promise(r=>setTimeout(r,50));
        }
        throw Error('Role did not switch');
      };
      await clickRole('salary-cat');
      assert.equal(characterStore.activeId(), 'salary-cat');
      await clickRole(mouseId);
      assert.equal(await settings.webContents.executeJavaScript(`document.getElementById('remove-bg-toggle').checked`), false);
      await settings.webContents.executeJavaScript(`selectedSlotId='working';renderAssets();`);
      await settings.webContents.executeJavaScript(`importExpression('append')`);
      assert.equal(characterStore.catalog().slots.working.active.length, 2);
      await settings.webContents.executeJavaScript(`resetSlot()`);
      assert.equal(characterStore.catalog().slots.working.active.length, 1);
      assert.equal(characterStore.catalog().slots.working.active[0].kind, builtinCharacter ? 'builtin' : 'preset');
      const bad = await settings.webContents.executeJavaScript(`[...document.querySelectorAll('.character-card img,.asset-card img')].filter(img=>!img.complete||!img.naturalWidth).map(img=>img.src)`);
      assert.deepEqual(bad, [], 'role and state GIFs decoded');
      log('Character switching, GIF append and reset passed');
    }
    for(const tab of ['general','workflow','appearance','companion','integrations']) {
      await settings.webContents.executeJavaScript(`document.getElementById('tab-${tab}').click()`);
      result.push({page:tab,...await dimensions(settings)});
      await checkReadable(settings);
      await capture(settings,'settings-'+tab);
    }
    // "Edit animations" is a subpage of Appearance with a back button.
    await settings.webContents.executeJavaScript(`document.getElementById('tab-appearance').click(); document.getElementById('edit-animations').click(); void 0;`);
    assert.equal(await settings.webContents.executeJavaScript(`[!document.getElementById('panel-expressions').hidden, document.getElementById('tab-appearance').getAttribute('aria-selected'), document.activeElement.id].join()`),
      'true,true,expressions-back', 'edit animations opens as a subpage of Appearance');
    result.push({page:'expressions',...await dimensions(settings)});
    await checkReadable(settings);
    await capture(settings,'settings-expressions');
    await settings.webContents.executeJavaScript(`document.getElementById('expressions-back').click(); void 0;`);
    assert.equal(await settings.webContents.executeJavaScript(`!document.getElementById('panel-appearance').hidden`), true, 'back returns to Appearance');
    await settings.webContents.executeJavaScript(`document.getElementById('tab-workflow').click(); document.getElementById('notify-attention').click();`);
    await new Promise(resolve => setTimeout(resolve,100));
    assert.equal(workflow.notifications.mode, 'attention');
    const muteKey = await settings.webContents.executeJavaScript(`(() => { const s=document.getElementById('mute-project-select'); const key=s.options[1]&&s.options[1].value; if (key) { s.value=key; s.dispatchEvent(new Event('change')); } return key||''; })()`);
    assert(muteKey, 'recent projects can be muted from Settings');
    await new Promise(resolve => setTimeout(resolve,100));
    assert(workflow.notifications.mutedProjects.some(row => row.key === muteKey && row.label), 'muted project keeps its observed name');
    const alertState = () => settings.webContents.executeJavaScript(`['alert-sound-toggle','alert-toast-toggle','alert-done-toggle'].map(id => document.getElementById(id).getAttribute('aria-checked')).join() + '|' + document.getElementById('alert-preview').hidden`);
    assert.equal(await alertState(),'true,true,false|false','alerts start with sound and notifications on, completions off');
    await settings.webContents.executeJavaScript(`document.getElementById('alert-sound-toggle').click()`);
    await new Promise(r=>setTimeout(r,80));
    assert.equal(await alertState(),'false,true,false|true','sound switch saves at once and hides the preview button');
    await settings.webContents.executeJavaScript(`document.getElementById('alert-sound-toggle').click()`);
    await new Promise(r=>setTimeout(r,80));
    assert.equal(await alertState(),'true,true,false|false','sound switch turns back on');
    await capture(settings,'settings-workflow-muted');
    assert.equal(await settings.webContents.executeJavaScript(`(() => {
      const input=document.getElementById('shortcut-peek'); input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'c',code:'KeyC',ctrlKey:true,bubbles:true}));
      return input.value==='' && document.getElementById('shortcut-peek-error').textContent.includes('Ctrl+Shift');
    })()`),true,'common copy shortcut cannot be registered');
    await settings.webContents.executeJavaScript(`document.getElementById('shortcut-peek').focus();document.getElementById('shortcut-peek').dispatchEvent(new KeyboardEvent('keydown',{key:' ',code:'Space',ctrlKey:true,shiftKey:true,bubbles:true}));`);
    await new Promise(resolve => setTimeout(resolve,100));
    assert.equal(workflow.shortcuts.peek, 'Ctrl+Shift+Space');
    await settings.webContents.executeJavaScript(`document.getElementById('shortcut-disable').scrollIntoView({block:'end'});void 0;`);
    await capture(settings,'settings-workflow-shortcuts');
    await settings.webContents.executeJavaScript(`document.getElementById('tab-companion').click(); for (const [id,v] of [['rest-water-minutes',35],['rest-snooze-minutes',7]]) { const el=document.getElementById(id); el.value=v; el.dispatchEvent(new Event('change')); }`);
    await new Promise(r=>setTimeout(r,100));
    assert.equal(companion.rest.preferences.waterMinutes,35,'custom water interval saved');
    assert.equal(companion.rest.preferences.snoozeMinutes,7,'custom reminder snooze saved');
    await settings.webContents.executeJavaScript(`document.getElementById('quiet-minutes').value=47; document.getElementById('quiet-minutes').dispatchEvent(new Event('change')); document.getElementById('fullscreen-toggle').click(); document.getElementById('settings-content').scrollTop=900;`);
    await new Promise(r=>setTimeout(r,100));
    assert.equal(companion.quietMinutes,47,'custom quiet duration saved');
    assert.equal(companion.visibility.autoHideFullscreen,false,'fullscreen can be disabled');
    await capture(settings,'settings-companion-lower');
    await settings.webContents.executeJavaScript(`document.getElementById('tab-appearance').click(); document.getElementById('fullscreen-toggle').scrollIntoView({block:'center'}); void 0;`);
    await capture(settings,'settings-appearance-lower');
    await settings.webContents.executeJavaScript(`document.getElementById('tab-appearance').click()`);
    for(const key of ['showCat','showStatus','showQuota','showTokens','showCost']) {
      const before=chipDisplay[key];
      await settings.webContents.executeJavaScript(`document.getElementById('${key}-toggle').click()`);
      await new Promise(r=>setTimeout(r,50));
      assert.equal(chipDisplay[key],!before,'toggle persists '+key);
      const field={showCat:'cat',showStatus:'status',showQuota:'quota',showTokens:'tokens',showCost:'cost'}[key];
      assert.equal(await settings.webContents.executeJavaScript(`document.getElementById('preview-${field}').hidden`),before,'preview follows '+key);
    }
    await settings.webContents.executeJavaScript(`document.getElementById('tab-appearance').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}))`);
    assert.equal(await settings.webContents.executeJavaScript('document.activeElement.id'),'tab-companion');
    await settings.webContents.executeJavaScript(`document.getElementById('tab-appearance').click()`);
    // Every supported combination must keep the preview within its card.
    for (let mask=0;mask<32;mask++) {
      const value=Object.fromEntries(Object.keys(defaults).map((key,index)=>[key,!!(mask & (1<<index))]));
      await settings.webContents.executeJavaScript(`renderChipPreview(${JSON.stringify(value)})`);
      assert(await settings.webContents.executeJavaScript(`(() => {const r=document.querySelector('.preview-compact').getBoundingClientRect();const p=document.querySelector('.capsule-preview').getBoundingClientRect();return r.width<=p.width-30})()`),'preview fits '+mask);
    }
    for (const tab of ['general','workflow','appearance','companion','integrations','expressions']) {
      settings.setSize(720,620);
      await settings.webContents.executeJavaScript(tab === 'expressions' ? `document.getElementById('edit-animations').click()` : `document.getElementById('tab-${tab}').click()`);
      result.push({page:tab+'-small',...await dimensions(settings)});
      await checkReadable(settings);
    }
    await capture(settings,'settings-small');
    await settings.webContents.executeJavaScript(`document.getElementById('asset-inspector').scrollIntoView({block:'start'});`);
    await capture(settings,'settings-small-inspector');
    result.push({page:'expressions-small-inspector',...await dimensions(settings)});
    settings.destroy();
    chipDisplay={...defaults};
    const panel=await create('panel',620,900);
    const js = code => panel.webContents.executeJavaScript(code);
    await capture(panel,'panel');
    result.push({page:'panel',...await dimensions(panel)});
    await checkReadable(panel);
    assert.equal(await js(`document.querySelectorAll('#sess-list .sess').length`),2,'live tasks are listed above the filters');
    assert.equal(await js(`document.getElementById('quota-block').hidden`),false,'Codex quota is shown on the first screen');
    assert.equal(await js(`document.querySelectorAll('#quota-rows .quota-note.warn').length`),1,'a window that runs out before its reset is flagged');
    await js(`document.getElementById('filterbar').scrollIntoView({block:'start'})`);
    await capture(panel,'panel-stats');
    await js(`document.getElementById('rank-block').scrollIntoView({block:'center'})`);
    await capture(panel,'panel-ranking');
    const lifetimeText = await js(`document.getElementById('lifetime').textContent`);
    for(const [range,bars] of [['today',24],['30d',30],['90d',90],['7d',7]]) {
      await js(`document.querySelector('[data-range="${range}"]').click()`);
      assert.equal(await js(`document.querySelectorAll('#chart g[data-i]').length`),bars,'one bar per bucket in '+range);
      assert.equal(await js(`document.getElementById('punch-block').hidden`),range==='today','active hours cover multi-day ranges: '+range);
      if (range==='today') {
        assert.equal(await js(`document.querySelector('#kpis .kpi-foot b') !== null`),true,'today compares with yesterday at the same time');
        assert.equal(await js(`document.getElementById('group-seg').parentElement.id`),'rank-controls','hourly buckets are per tool, so grouping moves to the ranking');
        await js(`document.getElementById('trend-block').scrollIntoView({block:'center'})`);
        await capture(panel,'panel-today');
      }
      if (range==='30d') {
        assert.equal(await js(`document.querySelectorAll('#punch .cell').length`),168,'weekday x hour grid');
        await js(`document.getElementById('punch-block').scrollIntoView({block:'center'})`);
        await capture(panel,'panel-hours');
      }
      assert.equal(await js(`document.getElementById('lifetime').textContent`),lifetimeText,'range filter never changes lifetime');
    }
    await js(`(() => { const svg = document.querySelector('#chart svg'); const r = svg.getBoundingClientRect(); svg.dispatchEvent(new MouseEvent('click', { clientX: r.left + r.width * .6, clientY: r.top + 60, bubbles: true })); })()`);
    assert.equal(await js(`document.querySelectorAll('#chips .chip').length`),1,'clicking a bar drills into that day');
    assert.equal(await js(`document.querySelectorAll('#chart g[data-i]').length`),24,'a drilled day shows its hours');
    await js(`document.getElementById('filterbar').scrollIntoView({block:'start'})`);
    await capture(panel,'panel-drill');
    await js(`document.querySelector('#chips .chip button').click()`);
    assert.equal(await js(`document.querySelectorAll('#chips .chip').length`),0,'the chip returns to the period');
    await js(`document.querySelector('#source-tabs [data-source="claude"]').click()`);
    assert.equal(await js(`document.querySelector('[data-group="source"]').disabled`),true,'a single tool ranks its models');
    await js(`document.getElementById('filterbar').scrollIntoView({block:'start'})`);
    await capture(panel,'panel-filter');
    await js(`document.querySelector('#source-tabs [data-source="all"]').click(); document.querySelector('[data-group="model"]').click(); document.querySelector('[data-metric="cost"]').click(); document.getElementById('trend-block').scrollIntoView({block:'start'})`);
    await capture(panel,'panel-model');
    await js(`document.querySelector('[data-group="source"]').click(); document.querySelector('[data-metric="tokens"]').click(); document.getElementById('filterbar').scrollIntoView({block:'start'}); document.getElementById('info-btn').click()`);
    assert.equal(await js(`document.getElementById('info-pop').hidden`),false,'definitions open from the info button');
    await capture(panel,'panel-info');
    await js(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`);
    assert.equal(await js(`document.getElementById('info-pop').hidden`),true,'Escape closes the definitions first');
    panel.setSize(420,700);
    await js(`window.scrollTo(0,0)`);
    result.push({page:'panel-small',...await dimensions(panel)});
    await capture(panel,'panel-small');
    await checkReadable(panel);
    await js(`document.getElementById('kpis').scrollIntoView({block:'start'})`);
    await capture(panel,'panel-small-stats');
    await checkReadable(panel);
    panel.destroy();
    const pet=await create('pet',520,420);
    petPreview = pet;
    if (characterStore) {
      for (const state of ['working','thinking','talking','juggling','sweeping','loafing','waiting','needsinput','happy','greet','error','sad','sleeping']) {
        await pet.webContents.executeJavaScript(`setState('${state}')`);
        await new Promise(r=>setTimeout(r,100));
        const decoded = await pet.webContents.executeJavaScript(`({url:catImg.src,width:catImg.naturalWidth,hidden:catImg.hidden})`);
        assert((builtinCharacter ? decoded.url.includes('/characters/'+characterPack+'/') : decoded.url.startsWith('agentpaw-asset:')) && decoded.width === 120 && !decoded.hidden, 'own animated GIF decodes: '+state);
      }
      await pet.webContents.executeJavaScript(`setState('working')`);
      await capture(pet,'pet-'+(builtinCharacter ? characterPack : 'custom')+'-working');
      log('All character states decoded at 120px in Electron');
    }
    pet.webContents.send('pet:stats',stats);
    await capture(pet,'pet');
    pet.setSize(520,740);
    await pet.webContents.executeJavaScript('openActionPop();void 0;');
    await capture(pet, 'pet-quick');
    assert.equal(await pet.webContents.executeJavaScript(`(() => {
      const buttons = [...document.querySelectorAll('#ac-settings, #ac-close')].filter(el => el.getClientRects().length && !el.closest('.hidden'));
      const rects = buttons.map(el => el.getBoundingClientRect());
      return buttons.length === 2 && rects.every(r => r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight)
        && rects.every((r, i) => rects.slice(i + 1).every(s => r.right <= s.left || s.right <= r.left || r.bottom <= s.top || s.bottom <= r.top));
    })()`), true, 'quick view header controls fit without overlapping');
    const beforeSettings = settingsOpenRequests;
    await pet.webContents.executeJavaScript(`document.querySelector('#ac-settings').click();void 0;`);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(settingsOpenRequests, beforeSettings + 1, 'settings entry dispatches once');
    assert.equal(await pet.webContents.executeJavaScript('actionPopOpen'), false);
    await pet.webContents.executeJavaScript('applyStats({...lastStats,chipDisplay:{...lastStats.chipDisplay,showCat:true}});void 0;');
    pet.setSize(520,740);
    await require('./check-ask-layout.cjs')(pet, { capture, log, language: previewLanguage });
    await pet.webContents.executeJavaScript(`openActionPop(); document.getElementById('ac-recent-toggle').click();void 0;`);
    await capture(pet,'pet-recent');
    assert.equal(await pet.webContents.executeJavaScript(`document.querySelectorAll('#ac-recent-list .ev').length`),3);
    assert.equal(await pet.webContents.executeJavaScript(`(() => {
      const button=document.querySelector('#ac-recent-list button.ev'); button.focus();
      const original=lastStats;
      applyStats({...original,recent:[{...original.recent[0],id:'review-new-record'},...original.recent]});
      const preserved=button.isConnected && document.activeElement===button;
      applyStats(original); return preserved;
    })()`),true,'incoming history keeps a focused row when nothing changed for it');
    await new Promise(resolve => setTimeout(resolve,100));
    assert(stats.recent.every(row => row.read), 'expanding history marks it read');
    assert.equal(await pet.webContents.executeJavaScript(`(() => {
      const original=lastStats;
      const choice={kind:'perm',permId:'review-permission',sessionId:'demo1',project:'Preview',agent:'codex',header:'Bash',question:'npm test',options:[{key:'allow',label:'允许'},{key:'deny',label:'拒绝'}]};
      const action={actionId:'review-permission',state:'waiting',notificationsMuted:true,choice};
      const pending={...original,waitingCount:1,actions:[action]};
      applyStats(pending);
      const button=document.querySelector('#ac-acts .needc .btn.primary'); button.focus();
      applyStats({...pending,actions:[action,{...action,actionId:'review-other',choice:{...choice,permId:'review-other'}}]});
      const preserved=button.isConnected && document.activeElement===button;
      showBubble('Do not cover this task');
      const uncovered=document.getElementById('bubble').classList.contains('hidden');
      applyStats(original);
      const removed=!button.isConnected;
      updateMouseHit(0,0);
      return preserved && uncovered && removed && mouseIgnoring;
    })()`),true,'permission refresh preserves focus, removes resolved cards and leaves blank pixels click-through');
    await pet.webContents.executeJavaScript(`document.querySelector('#ac-session-list .row-tools .icon-btn:nth-child(2)').click();document.querySelector('.sess-editor .inp').value='修登录';void 0;`);
    // Live statistics cannot erase a partially entered alias.
    pet.webContents.send('pet:stats', stats);
    await new Promise(resolve => setTimeout(resolve,100));
    assert.equal(await pet.webContents.executeJavaScript(`document.querySelector('.sess-editor .inp').value`),'修登录');
    pet.webContents.send('workflow:command','peek');
    await new Promise(resolve => setTimeout(resolve,100));
    assert.equal(await pet.webContents.executeJavaScript(`document.querySelector('.sess-editor .inp').value`),'修登录','the quick view shortcut cannot reset an in-progress alias');
    const languageSettings = await create('settings', 840, 760);
    const languagePanel = await create('panel', 620, 900);
    const initialLanguage = previewLanguage;
    for (const locale of i18n.LANGUAGES) {
      await languageSettings.webContents.executeJavaScript(`document.getElementById('language-select').value=${JSON.stringify(locale)};document.getElementById('language-select').dispatchEvent(new Event('change'));void 0;`);
      await new Promise(resolve => setTimeout(resolve, 100));
      for (const win of BrowserWindow.getAllWindows()) {
        assert.equal(await win.webContents.executeJavaScript('document.documentElement.lang'), locale, 'all windows follow the selected language');
      }
      assert.equal(await pet.webContents.executeJavaScript(`document.querySelector('.sess-editor .inp').value`),'修登录','language switching preserves an alias draft');
      await languageSettings.webContents.executeJavaScript(`document.getElementById('tab-general').click();void 0;`);
      await capture(languageSettings, 'language-' + locale);
    }
    handlers['language:set'](null, initialLanguage);
    await new Promise(resolve => setTimeout(resolve, 100));
    languageSettings.destroy(); languagePanel.destroy();
    await capture(pet,'pet-session-editor');
    await pet.webContents.executeJavaScript(`document.querySelector('.sess-editor .btn.primary').click();void 0;`);
    await new Promise(resolve => setTimeout(resolve,100));
    assert(stats.sessions.some(row=>row.alias==='修登录'));
    await pet.webContents.executeJavaScript(`document.querySelector('#ac-session-list .row-tools .icon-btn:first-child').click();void 0;`);
    await new Promise(resolve => setTimeout(resolve,100));
    assert(stats.sessions.some(row=>row.pinned));
    await capture(pet,'pet-sessions');
    assert.equal(await pet.webContents.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); document.getElementById('action-pop').classList.contains('hidden');`),true,'Escape closes the quick view');
    log('Quick view review: settings entry, stable permission/history focus, draft preservation, quiet bubbles and click-through passed');
    pet.setSize(520,420);
    await pet.webContents.executeJavaScript(`Object.defineProperty(document,'hidden',{configurable:true,value:false}); void 0;`);
    companion.rest.pending={id:'preview-rest-cat',kinds:['water','stretch'],createdAt:Date.now()};
    pet.webContents.send('companion:state',companion);
    await capture(pet,'pet-rest');
    assert.equal(await pet.webContents.executeJavaScript(`document.getElementById('rest-reminder').classList.contains('hidden')`),false,'rest reminder visible during agent work');
    await pet.webContents.executeJavaScript(`document.getElementById('rest-done').click()`);
    await new Promise(r=>setTimeout(r,100));

    await pet.webContents.executeJavaScript(`document.getElementById('chip-quota').click()`);
    await capture(pet,'pet-quota');
    result.push({page:'pet',...await dimensions(pet)});
    await pet.webContents.executeJavaScript(`document.getElementById('chip-quota').click()`);
    pet.webContents.send('pet:stats',{...stats,chipDisplay:{...defaults,showCat:false,showTokens:true}});
    await capture(pet,'pet-compact');
    // The usage-only capsule in both system themes and every status.
    const { nativeTheme } = require('electron');
    const previousTheme = nativeTheme.themeSource;
    const usageOnly = {...defaults,showCat:false,showStatus:false,showQuota:false,showTokens:true,showCost:true};
    const quiet = {...stats,sessions:[],recent:[],actions:[],waitingCount:0,needsinputCount:0,errorCount:0,workingCount:0,thinkingCount:0,jugglingCount:0,sweepingCount:0,loafingCount:0,chipDisplay:usageOnly};
    for (const theme of ['dark','light']) {
      nativeTheme.themeSource = theme;
      for (const [name, extra] of Object.entries({
        idle:{}, active:{workingCount:2}, waiting:{waitingCount:1},
        done:{recent:[{kind:'done',sessionId:'preview-done',read:false}]},
        full:{workingCount:2,chipDisplay:{...defaults,showCat:false,showTokens:true}},
      })) {
        pet.webContents.send('pet:stats',{...quiet,...extra});
        await capture(pet,`capsule-${theme}-${name}`);
      }
    }
    nativeTheme.themeSource = previousTheme;
    pet.webContents.send('pet:stats',{...stats,chipDisplay:{...defaults,showCat:false,showTokens:true}});
    await new Promise(resolve=>setTimeout(resolve,100));
    // Exercise the actual CSS at the minimum frame size: shrinking the window
    // alone cannot remove the gap left by the old absolute top position.
    pet.setSize(520,340);
    await pet.webContents.executeJavaScript(`window.previewScreenYDescriptor=Object.getOwnPropertyDescriptor(window,'screenY'); void 0;`);
    const checkCompactActionCenter = async (name, vertical, overflowing) => {
      await capture(pet,name);
      const layout = await pet.webContents.executeJavaScript(`(() => {
        const panel=actionPop.getBoundingClientRect(), row=compactRow.getBoundingClientRect();
        const below=stage.classList.contains('edge-below');
        const gap=below ? panel.top-row.bottom : row.top-panel.bottom;
        const scroll=actionPop.querySelector('.ac-scroll');
        const footer=actionPop.querySelector('.pop-foot').getBoundingClientRect();
        updateMouseHit(row.left+row.width/2,below ? row.bottom+gap/2 : row.top-gap/2);
        const gapPassesThrough=mouseIgnoring;
        updateMouseHit(panel.left+20,panel.top+20);
        return {below,gap,gapPassesThrough,panelInteractive:!mouseIgnoring,
          inBounds:panel.top>=0 && panel.bottom<=innerHeight && panel.left>=0 && panel.right<=innerWidth,
          footerVisible:footer.top>=panel.top && footer.bottom<=panel.bottom,
          overflowing:scroll.scrollHeight>scroll.clientHeight};
      })()`);
      assert.equal(layout.below,vertical==='below',name+': opens on the available side');
      assert(Math.abs(layout.gap-10)<=1,name+': panel stays close to the capsule: '+JSON.stringify(layout));
      assert(layout.inBounds && layout.footerVisible,name+': panel and footer remain inside the window');
      assert(layout.gapPassesThrough && layout.panelInteractive,name+': gap passes clicks through and panel accepts clicks');
      if (overflowing) assert(layout.overflowing,name+': long content scrolls inside the panel');
    };
    for (const vertical of ['above','below']) {
      await pet.webContents.executeJavaScript(`
        Object.defineProperty(window,'screenY',{configurable:true,value:${vertical==='above'?1000:0}});
        setStageEdgeLayout({vertical:'${vertical}',horizontal:'center'});
        applyStats({...lastStats,recent:[]});
        openActionPop(); document.getElementById('ac-recent-toggle').click(); void 0;
      `);
      await checkCompactActionCenter('pet-compact-actions-empty-'+vertical,vertical,false);
      await pet.webContents.executeJavaScript(`applyStats({...lastStats,recent:${JSON.stringify(stats.recent)}}); void 0;`);
      await checkCompactActionCenter('pet-compact-actions-history-'+vertical,vertical,true);
    }
    await pet.webContents.executeJavaScript(`applyStats({...lastStats,chipDisplay:{...lastStats.chipDisplay,showCat:true}}); void 0;`);
    await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(await pet.webContents.executeJavaScript(`Math.round(actionPop.getBoundingClientRect().top-compactRow.getBoundingClientRect().bottom)`),10,
      'visible pet quick view also clears the complete status stack');
    await pet.webContents.executeJavaScript(`applyStats({...lastStats,chipDisplay:{...lastStats.chipDisplay,showCat:false}}); void 0;`);
    await checkCompactActionCenter('pet-compact-actions-toggle','below',true);
    await pet.webContents.executeJavaScript(`closeActionPop(); Object.defineProperty(window,'screenY',window.previewScreenYDescriptor); delete window.previewScreenYDescriptor; void 0;`);
    pet.setSize(520,420);
    log('Compact quick view: both directions, empty and scrolling content, live visibility changes and click-through passed');
    pet.hide();
    assert.equal(await pet.webContents.executeJavaScript(`window.AgentPawAlertSound.play('attention')`),true,'alert tone plays from a hidden window');
    pet.show();
    await require('./check-hidden-companion.cjs')(pet,{capture,log});
    await pet.webContents.executeJavaScript(`applyStats({...lastStats,chipDisplay:{...lastStats.chipDisplay,...${JSON.stringify({...defaults,showCat:false,showTokens:true})}}}); void 0;`);
    await require('./check-notepad-layout.cjs')(pet,{stats,defaults,capture,log});
    companion.rest.pending={id:'preview-rest-capsule',kinds:['water'],createdAt:Date.now()};
    pet.webContents.send('companion:state',companion);
    await capture(pet,'pet-compact-rest');
    assert.equal(await pet.webContents.executeJavaScript(`document.getElementById('rest-reminder').classList.contains('hidden')`),false,'capsule shows rest reminder');
    assert.equal(await pet.webContents.executeJavaScript(`document.getElementById('rest-snooze').textContent`),i18n.text('{0} 分钟后',[7]),'configured snooze text');
    pet.webContents.send('pet:event',{kind:'waiting',choice:{kind:'perm',permId:'demo-perm',sessionId:'demo1',project:'AgentPaw',tool:'Bash',command:'npm test',options:[{label:'允许',key:'allow'}]}});
    await new Promise(r=>setTimeout(r,100));
    await capture(pet,'pet-compact-rest-pending');
    assert.equal(await pet.webContents.executeJavaScript(`document.getElementById('rest-pending').hidden`),false,'rest reminder stays visible beside waiting permission');
    assert.equal(await pet.webContents.executeJavaScript(`document.getElementById('rest-reminder').classList.contains('hidden')`),true,'permission form keeps priority');
    await pet.webContents.executeJavaScript(`document.getElementById('rest-pending').click()`);
    await new Promise(r=>setTimeout(r,100));
    assert.equal(await pet.webContents.executeJavaScript(`document.getElementById('ask').classList.contains('hidden')`),false,'snoozing rest never closes permission');

    await pet.webContents.executeJavaScript(`document.getElementById('rest-snooze').click()`);
    await new Promise(r=>setTimeout(r,100));

    const compact=await pet.webContents.executeJavaScript(`({hidden:document.getElementById('cat').getAttribute('aria-hidden'),width:document.getElementById('chip').getBoundingClientRect().width})`);
    assert.equal(compact.hidden,'true');
    await pet.webContents.debugger.attach('1.3');
    await pet.webContents.debugger.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
    await pet.webContents.executeJavaScript(`updateCapsuleState('error','异常');`);
    assert.equal(await pet.webContents.executeJavaScript(`document.getElementById('chip-context').getAnimations().length`),0,'reduced motion disables status animation');
    pet.destroy();
    fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({errors,result,completedAt:new Date().toISOString()},null,2));
    assert.equal(errors.length,0,JSON.stringify(errors));
    assert(result.every(x=>!x.overflow && x.outside.length===0),JSON.stringify(result));
    log(JSON.stringify({status:'passed',screenshots:out,checks:result.length,errors}));
  } catch(error) { log(error); process.exitCode=1; }
  clearTimeout(deadline);
  app.exit(process.exitCode || 0);
});
