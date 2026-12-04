const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net, nativeImage, safeStorage } = require('electron');
const path = require('path'), fs = require('fs'), crypto = require('crypto'), { pathToFileURL } = require('url');
const { execFile } = require('child_process');
const notes = require('./notes'), sc = require('./scanner'), { wgs84ToGcj02 } = require('./gcj');
const agentMod = require('./agent'), aiconfig = require('./aiconfig'), fops = require('./fileops');

protocol.registerSchemesAsPrivileged([{ scheme: 'pm', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
if (process.env.PM_USER_DATA) app.setPath('userData', process.env.PM_USER_DATA);

let mdCacheFile, hashCacheFile, hashCache = {}, hashDirty = false, backfilling = false;
let win, cfgFile, cacheFile, cfg = { lastDir: '', knownTags: [], notesMode: 'sidecar', notesDir: '' }, cache = {};
const loadJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const saveCfg = () => fs.writeFileSync(cfgFile, JSON.stringify(cfg));
const saveCache = () => fs.writeFileSync(cacheFile, JSON.stringify(cache));
const applyNotesCfg = () => notes.configure({ mode: cfg.notesMode === 'unified' && cfg.notesDir ? 'unified' : 'sidecar', unifiedDir: cfg.notesDir || '' });

async function trashFn(p) {
  const abs = path.resolve(p);
  try { await shell.trashItem(abs); }
  catch (e) {
    try { fs.unlinkSync(abs); } catch (e2) { throw e; }
  }
}


function execp(cmd, args) {
  return new Promise((resolve, reject) => execFile(cmd, args, { windowsHide: true }, (err) => err ? reject(err) : resolve()));
}

async function openInViewer(file) {
  if (!file || !fs.existsSync(file)) return { ok: false, error: '文件不存在' };
  const err = await shell.openPath(file);
  if (!err) return { ok: true };
  if (process.platform === 'win32') {
    const rundll = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe');
    try { await execp(rundll, ['shell32.dll,OpenAs_RunDLL', file]); return { ok: true, prompted: true }; }
    catch (e) { return { ok: false, error: err || String(e) }; }
  }
  if (process.platform === 'darwin') {
    try { await execp('open', [file]); return { ok: true }; } catch { /* 再让用户选应用 */ }
    const r = await dialog.showOpenDialog(win, { title: '选择用来打开图片的应用程序', defaultPath: '/Applications', properties: ['openFile'], filters: [{ name: '应用程序', extensions: ['app'] }] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, cancelled: true };
    try { await execp('open', ['-a', r.filePaths[0], file]); return { ok: true }; }
    catch (e) { return { ok: false, error: String(e) }; }
  }
  return { ok: false, error: err };
}


function attachDiag(win) {
  const dir = process.env.PM_DIAG;
  const lines = [];
  const log = (s) => {
    const line = '[' + new Date().toISOString() + '] ' + s;
    lines.push(line);
    console.log(line);
    if (!dir) return;
    try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'diag.log'), line + '\n'); } catch { /* ignore */ }
  };
  win.webContents.on('preload-error', (_e, pth, err) => log('PRELOAD_ERROR ' + pth + ' ' + err));
  win.webContents.on('render-process-gone', (_e, d) => log('RENDER_GONE ' + JSON.stringify(d)));
  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    if (level >= 2 || /图片管理器|PRELOAD|api=|Uncaught/i.test(String(message))) log('CONSOLE L' + level + ' ' + message + ' @' + sourceId + ':' + line);
  });
  win.webContents.on('did-finish-load', async () => {
    const started = Date.now();
    let report = { ready: false, errors: ['diag 未取到渲染状态'] };
    try {
      while (Date.now() - started < 20000) {
        report = await win.webContents.executeJavaScript(`({
          ready: !!window.__pmReady,
          errors: window.__pmErrors || [],
          hasApi: typeof window.api === 'object' && !!window.api.pickDir,
          hasPickHandler: !!(document.getElementById('pickDirBtn') && document.getElementById('pickDirBtn').onclick),
          curPath: (document.getElementById('curPath') && document.getElementById('curPath').textContent) || '',
          listCount: document.querySelectorAll('#fileList li').length,
          emptyHidden: !!(document.getElementById('empty') && document.getElementById('empty').hidden),
          lastDir: window.__pmLastDir || '',
          hasBatchUi: !!(document.getElementById('batchBtn') || document.getElementById('batchDlg') || document.getElementById('fmBatch')),
          hasBatchApi: !!(window.api && window.api.batchEdit),
          hasAgentUi: !!(document.getElementById('agentPanel') && document.getElementById('agentBtn') && document.getElementById('agentBtn').onclick && document.getElementById('agentInput') && document.getElementById('agentSend')),
          hasAgentApi: !!(window.api && window.api.agentSend && window.api.agentConfirm && window.api.aiGet && window.api.aiSet),
          hasAiSettings: !!(document.getElementById('aiBaseUrl') && document.getElementById('aiModel') && document.getElementById('aiKey') && document.getElementById('aiTemp')),
          navUpText: (document.getElementById('up') && document.getElementById('up').textContent) || '',
          hasNav: !!(document.getElementById('up') && document.getElementById('fwd')),
          fwdDisabled: !!(document.getElementById('fwd') && document.getElementById('fwd').disabled),
          hasCtxMenu: !!(document.getElementById('fmCopy') && document.getElementById('fmCut') && document.getElementById('fmPaste') && document.getElementById('fmRename') && document.getElementById('fmReveal')),
          hasPasteApi: !!(window.api && window.api.fsPaste),
          dirRows: document.querySelectorAll('#fileList li.dir').length,
          nonImageRows: [...document.querySelectorAll('#fileList li.file')].filter((li) => !/\\.(jpe?g|png|gif|webp|bmp|heic|heif|tiff?|avif|apng)$/i.test(li.dataset.name || '')).length,
          hasRelinkUi: !!(document.getElementById('relinkDlg') && document.getElementById('relinkOk') && document.getElementById('notesMissingDlg') && document.getElementById('nmPick') && document.getElementById('relinkCheckBtn')),
          hasRelinkApi: !!(window.api && window.api.relinkScan && window.api.relinkApply && window.api.notesRelocate),
          notesMissing: !!window.__pmNotesMissing,
          agentReady: !!window.__pmAgentReady,
          aiHasKey: !!window.__pmAiHasKey
        })`);
        if (report && report.ready) break;
        await new Promise((r) => setTimeout(r, 250));
      }
    } catch (e) { report = { ready: false, errors: [String(e)] }; }
    report.elapsedMs = Date.now() - started;
    report.console = lines.slice(-80);
    log('PM_DIAG_RESULT ' + JSON.stringify(report));
    if (dir) {
      try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'diag.json'), JSON.stringify(report, null, 2)); } catch (e) { log('write diag failed ' + e); }
    }
    if (process.env.PM_DIAG_QUIT) setTimeout(() => app.quit(), 400);
  });
}

function createWindow() {
  win = new BrowserWindow({ width: 1400, height: 880, title: '图片管理器', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true } });
  win.setMenu(null);
  attachDiag(win);
  win.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(() => {
  cfgFile = path.join(app.getPath('userData'), 'config.json');
  cacheFile = path.join(app.getPath('userData'), 'scan-cache.json');
  cfg = { lastDir: '', knownTags: [], notesMode: 'sidecar', notesDir: '', ...loadJson(cfgFile, {}) };
  if (cfg.notesMode !== 'unified') cfg.notesMode = 'sidecar';
  cache = loadJson(cacheFile, {});
  mdCacheFile = path.join(app.getPath('userData'), 'md-index-cache.json');
  hashCacheFile = path.join(app.getPath('userData'), 'hash-cache.json');
  hashCache = loadJson(hashCacheFile, {});
  notes.setMdCache(loadJson(mdCacheFile, {}));
  applyNotesCfg();
  const thumbDir = path.join(app.getPath('userData'), 'thumbs'); fs.mkdirSync(thumbDir, { recursive: true });

  protocol.handle('pm', async (req) => {
    const u = new URL(req.url); const p = decodeURIComponent(u.searchParams.get('p') || '');
    if (u.hostname === 'full') return net.fetch(pathToFileURL(p).toString());
    try {
      const st = fs.statSync(p);
      const key = crypto.createHash('md5').update(p + st.mtimeMs + st.size).digest('hex');
      const tf = path.join(thumbDir, key + '.jpg');
      if (!fs.existsSync(tf)) {
        const img = nativeImage.createFromPath(p);
        if (img.isEmpty()) return net.fetch(pathToFileURL(p).toString());
        const sz = img.getSize(); const w = 200;
        fs.writeFileSync(tf, (sz.width > w ? img.resize({ width: w, quality: 'good' }) : img).toJPEG(70));
      }
      return net.fetch(pathToFileURL(tf).toString());
    } catch { return new Response('', { status: 404 }); }
  });

  const locOf = (file) => notes.effectiveLocation(notes.read(file).meta, cache[file] || {});
  const photoInfo = (file) => {
    const n = notes.read(file); const c = cache[file] || {}; const loc = locOf(file);
    return { path: file, name: path.basename(file), tags: n.tags, note: n.note, taken: c.taken || n.meta.taken || '', lat: loc ? loc.lat : undefined, lng: loc ? loc.lng : undefined, address: (loc && loc.address) || '', locationSource: loc ? loc.source : '', camera: c.camera || n.meta.camera || '', hasExifGps: c.lat !== undefined };
  };
  const allTags = (dir, items) => {
    const s = new Set(cfg.knownTags || []);
    for (const t of notes.collectTags(dir)) s.add(t);
    (items || []).forEach((i) => (i.tags || []).forEach((t) => s.add(t)));
    return [...s];
  };

  const flushIndexCaches = () => {
    const c = notes.takeMdCacheIfDirty();
    if (c) { try { fs.writeFileSync(mdCacheFile, JSON.stringify(c)); } catch { /* 缓存写失败不影响使用 */ } }
    if (hashDirty) { hashDirty = false; try { fs.writeFileSync(hashCacheFile, JSON.stringify(hashCache)); } catch { /* ignore */ } }
  };
  // 照片指纹缓存：按 路径+mtime+大小 失效，只在需要比对时才计算
  const hashOf = (f) => {
    const st = fs.statSync(f); const c = hashCache[f];
    if (c && c.m === st.mtimeMs && c.s === st.size && c.h) return { size: st.size, hash: c.h };
    const r = notes.fingerprintOf(f); hashCache[f] = { m: st.mtimeMs, s: st.size, h: r.hash }; hashDirty = true;
    return r;
  };
  // 统一笔记文件夹是否丢了；丢了就给出“建议位置”（仅建议，需用户确认）
  const notesState = (nearDir) => {
    if (!notes.notesDirMissing()) return { notesMissing: false, notesSuggest: [] };
    let near = nearDir || cfg.lastDir || '';
    return { notesMissing: true, notesSuggest: notes.suggestNotesDirs(cfg.notesDir, near) };
  };
  const startBackfill = () => {
    if (backfilling || !notes.getConfig().unifiedDir || notes.getConfig().mode !== 'unified') return;
    backfilling = true;
    notes.backfillFingerprints({ shouldStop: () => !win || win.isDestroyed() }).catch(() => {}).finally(() => { backfilling = false; flushIndexCaches(); });
  };

  ipcMain.handle('init', () => {
    const lastDir = cfg.lastDir && fs.existsSync(cfg.lastDir) ? cfg.lastDir : '';
    return { lastDir, notesMode: cfg.notesMode || 'sidecar', notesDir: cfg.notesDir || '', ...notesState(cfg.lastDir) };
  });
  ipcMain.handle('notes-relocate', async (_e, dir, force) => {
    let d = String(dir || '').trim();
    try { if (!d || !fs.statSync(d).isDirectory()) return { ok: false, error: '所选文件夹不存在' }; } catch { return { ok: false, error: '所选文件夹不存在' }; }
    // 选到了上一级：若其中有名为「图片笔记」的子文件夹，且自己没有 md，就用那个子文件夹
    const child = path.join(d, '图片笔记');
    if (path.basename(d) !== '图片笔记' && notes.countMd(d) === 0 && fs.existsSync(child)) d = child;
    if (!force && notes.countMd(d) === 0) return { ok: false, empty: true, dir: d };
    cfg.notesMode = 'unified'; cfg.notesDir = d; saveCfg(); applyNotesCfg(); notes.refreshIndex(); flushIndexCaches();
    startBackfill();
    return { ok: true, dir: d, mdCount: notes.countMd(d) };
  });
  ipcMain.handle('relink-scan', async (_e, dir) => {
    try {
      if (!dir || notes.getConfig().mode !== 'unified' || notes.notesDirMissing()) return { ok: true, strong: [], weak: [], ambiguous: [] };
      const { files } = sc.listDir(dir);
      const r = await notes.findRelinks(files.map((n) => path.join(dir, n)), { hashOf, takenOf: (f) => (cache[f] && cache[f].taken) || '' });
      flushIndexCaches();
      return { ok: true, ...r };
    } catch (e) { return { ok: false, error: String((e && e.message) || e), strong: [], weak: [], ambiguous: [] }; }
  });
  ipcMain.handle('relink-apply', async (_e, pairs) => {
    try {
      const clean = (Array.isArray(pairs) ? pairs : []).map((p) => ({ md: String(p.md || ''), newPath: String(p.newPath || ''), weak: !!p.weak }));
      const r = await notes.applyRelinks(clean); flushIndexCaches();
      return { ok: true, ...r };
    } catch (e) { return { ok: false, error: String((e && e.message) || e), done: [], failed: [] }; }
  });
  ipcMain.handle('settings', () => ({ notesMode: cfg.notesMode || 'sidecar', notesDir: cfg.notesDir || '' }));
  ipcMain.handle('pick-dir', async () => { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] }); return r.canceled ? '' : r.filePaths[0]; });
  ipcMain.handle('list', (_e, dir) => {
    let listing;
    try { listing = sc.listDir(dir); } catch (e) { return { error: '无法打开文件夹：' + dir + '（' + ((e && e.message) || e) + '）' }; }
    cfg.lastDir = dir; saveCfg();
    const nst = notesState(dir);
    if (!nst.notesMissing && notes.getConfig().mode === 'unified') { notes.refreshIndex(); flushIndexCaches(); startBackfill(); }
    const { files, dirs } = listing;
    const items = files.map((n) => {
      const f = path.join(dir, n); const m = notes.read(f); const c = cache[f];
      return { name: n, tags: m.tags, hasNote: !!m.note.trim(), hasGps: !!notes.effectiveLocation(m.meta, c || {}) };
    });
    return { items, dirs: dirs.length, dirNames: dirs, parent: path.dirname(dir) !== dir ? path.dirname(dir) : '', tags: allTags(dir, items), notesMode: cfg.notesMode, notesDir: cfg.notesDir, ...nst };
  });
  ipcMain.handle('info', async (_e, file) => {
    const c = cache[file];
    if (!c) { const st = fs.statSync(file); cache[file] = { m: st.mtimeMs, s: st.size, ...(await sc.readExif(file)) }; }
    return photoInfo(file);
  });
  ipcMain.handle('save', async (_e, file, tags, note) => {
    const old = notes.read(file); const i = photoInfo(file);
    for (const t of tags) if (!(cfg.knownTags || []).includes(t)) { cfg.knownTags = cfg.knownTags || []; cfg.knownTags.push(t); }
    saveCfg();
    let r;
    try { r = await notes.save(file, { tags, note, meta: { ...old.meta, taken: i.taken, latitude: i.lat, longitude: i.lng, address: i.address || old.meta.address, camera: i.camera } }, trashFn); }
    catch (e) { if (e && e.code === 'NOTES_DIR_MISSING') return { ok: false, notesMissing: true, error: e.message, ...notesState(path.dirname(file)) }; throw e; }
    flushIndexCaches();
    return { ok: true, trashed: r.trashed, display: r.display, path: r.path };
  });
  ipcMain.handle('scan', async (_e, root) => {
    const r = await sc.scan(root, cache, (d, t) => win && win.webContents.send('scan-progress', d, t));
    saveCache();
    const pts = [];
    for (const f of r.all) {
      const loc = locOf(f);
      if (loc) { const [gl, gt] = wgs84ToGcj02(loc.lng, loc.lat); pts.push({ path: f, name: path.basename(f), lat: gt, lng: gl, source: loc.source }); }
    }
    return { total: r.all.length, points: pts };
  });
  ipcMain.handle('delete', async (_e, file) => {
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['取消', '移到回收站'], defaultId: 0, cancelId: 0, title: '删除照片', message: '确定要删除这张照片吗？', detail: path.basename(file) + '\n照片将被移到回收站，可从回收站恢复。' });
    if (r.response !== 1) return false;
    await shell.trashItem(file);
    const md = notes.findMd(file); if (md && fs.existsSync(md)) await trashFn(md);
    delete cache[file]; saveCache();
    return true;
  });
  ipcMain.handle('export', async (_e, dir) => {
    const { files } = sc.listDir(dir); const parts = [`# 图片笔记导出\n\n> 文件夹：${dir}\n> 导出时间：${new Date().toLocaleString('zh-CN')}\n`];
    let n = 0;
    for (const nme of files) {
      const f = path.join(dir, nme); const m = notes.read(f);
      if (!m.tags.length && !m.note.trim()) continue; n++;
      const c = cache[f] || {};
      parts.push(`\n## ${nme}\n`);
      if (m.meta.taken || c.taken) parts.push(`- 拍摄时间：${c.taken || m.meta.taken}`);
      if (c.lat !== undefined) parts.push(`- 位置：${c.lat}, ${c.lng}${m.meta.address ? '（' + m.meta.address + '）' : ''}`);
      if (m.tags.length) parts.push(`- 标签：${m.tags.map((t) => '#' + t.replace(/\s+/g, '_')).join(' ')}`);
      if (m.note.trim()) parts.push('\n' + m.note.trim());
    }
    const r = await dialog.showSaveDialog(win, { defaultPath: path.join(dir, '图片笔记导出.md'), filters: [{ name: 'Markdown', extensions: ['md'] }] });
    if (r.canceled) return { ok: false };
    fs.writeFileSync(r.filePath, parts.join('\n') + '\n', 'utf8');
    return { ok: true, path: r.filePath, count: n };
  });
  ipcMain.handle('delete-tag', async (_e, tag, dir) => {
    const count = notes.countTag(dir, tag);
    const r = await dialog.showMessageBox(win, {
      type: 'warning', buttons: ['取消', '删除标签'], defaultId: 0, cancelId: 0, title: '从所有图片删除标签',
      message: `确定从所有图片中删除标签「${tag}」吗？`,
      detail: count ? `将从当前笔记保存位置中的 ${count} 张照片里移除该标签，并从标签列表中删除。\n（默认模式下只影响当前文件夹的 .图片笔记；统一文件夹模式则影响该文件夹内全部笔记。）` : '当前保存位置没有照片使用此标签，将仅从标签列表中删除。',
    });
    if (r.response !== 1) return { ok: false, cancelled: true };
    const changed = await notes.removeTag(dir, tag, trashFn);
    cfg.knownTags = (cfg.knownTags || []).filter((t) => t !== tag);
    saveCfg();
    return { ok: true, count: changed };
  });
  ipcMain.handle('apply-settings', async (_e, next, openDir) => {
    const mode = next.notesMode === 'unified' ? 'unified' : 'sidecar';
    const notesDir = mode === 'unified' ? String(next.notesDir || '').trim() : '';
    if (mode === 'unified' && (!notesDir || !fs.existsSync(notesDir))) {
      return { ok: false, error: '请先选择一个已存在的统一保存文件夹。' };
    }
    const same = (cfg.notesMode || 'sidecar') === mode && (cfg.notesDir || '') === notesDir;
    if (same) return { ok: true, moved: 0 };
    const fromLabel = (cfg.notesMode === 'unified' && cfg.notesDir) ? cfg.notesDir : '各照片目录下的 .图片笔记';
    const toLabel = mode === 'unified' ? notesDir : '各照片目录下的 .图片笔记';
    let move = false;
    if (openDir && fs.existsSync(openDir)) {
      const planned = notes.planMove(openDir, mode, notesDir);
      const msg = planned.length
        ? { type: 'question', buttons: ['取消', '不移动（留在原处）', '移动并保存'], defaultId: 2, cancelId: 0,
            title: '更改笔记保存位置',
            message: `要将已有的 ${planned.length} 个笔记文件移动到新位置吗？`,
            detail: `当前位置：${fromLabel}\n新位置：${toLabel}\n\n只处理当前打开文件夹里的笔记。若选择「不移动」，旧文件会留在原处，切换回来之前这里将看不到它们的标签和笔记。` }
        : { type: 'info', buttons: ['取消', '保存'], defaultId: 1, cancelId: 0,
            title: '更改笔记保存位置',
            message: '当前打开的文件夹没有可移动的笔记文件。',
            detail: `将改为保存到：${toLabel}\n之后新增的标签和笔记会写到新位置。` };
      const r = await dialog.showMessageBox(win, msg);
      if (r.response === 0) return { ok: false, cancelled: true };
      move = planned.length > 0 && r.response === 2;
    }
    let moved = 0;
    if (move) {
      const r = await notes.moveTo(openDir, mode, notesDir, trashFn);
      moved = r.moved;
    }
    cfg.notesMode = mode; cfg.notesDir = notesDir; saveCfg(); applyNotesCfg();
    return { ok: true, moved };
  });

  ipcMain.handle('open-file', (_e, file) => openInViewer(file));
  ipcMain.handle('reveal', (_e, file) => { if (file && fs.existsSync(file)) shell.showItemInFolder(file); return true; });
  const moveCacheKeys = (oldP, newP, isDir) => {
    for (const store of [cache, hashCache]) {
      for (const k of Object.keys(store)) {
        if (k === oldP) { store[newP] = store[k]; delete store[k]; }
        else if (isDir && notes.isUnder(k, oldP)) { store[path.join(newP, path.relative(oldP, k))] = store[k]; delete store[k]; }
      }
    }
    hashDirty = true; try { saveCache(); } catch { /* ignore */ }
  };
  ipcMain.handle('rename', async (_e, oldPath, raw) => {
    if (!oldPath || !fs.existsSync(oldPath)) return { ok: false, error: '文件不存在' };
    const isDir = fops.isDirSync(oldPath);
    const v = fops.validateName(oldPath, raw, isDir);
    if (v.error) return { ok: false, error: v.error };
    if (v.name === path.basename(oldPath)) return { ok: true, path: oldPath, name: path.basename(oldPath), unchanged: true, isDir };
    try { fs.renameSync(oldPath, v.path); }
    catch (e) { return { ok: false, error: '重命名失败：' + (e.message || e) }; }
    let noteInfo = null;
    try {
      if (isDir) noteInfo = notes.relocateDir(oldPath, v.path);
      else notes.renamePhoto(oldPath, v.path);
    } catch (e) {
      try { fs.renameSync(v.path, oldPath); } catch { /* 尽力回滚 */ }
      return { ok: false, error: '笔记文件同步失败：' + (e.message || e) };
    }
    moveCacheKeys(oldPath, v.path, isDir); flushIndexCaches();
    return { ok: true, path: v.path, name: v.name, isDir, notes: noteInfo };
  });
  // 复制 / 剪切 + 粘贴（用户从右键菜单触发）。重名自动加 (2)，不覆盖；跨盘移动＝复制校验后把原件移到回收站。
  ipcMain.handle('fs-paste', async (_e, src, op, destDir) => {
    if (op !== 'copy' && op !== 'cut') return { ok: false, error: '未知操作' };
    const isDir = fops.isDirSync(src);
    const r = await fops.paste(src, destDir, op, { trashFn });
    if (!r.ok || r.noop || op === 'copy') return { ...r, isDir };
    let noteInfo = { updated: 0, skipped: [] };
    try {
      if (isDir) noteInfo = notes.relocateDir(src, r.newPath);
      else { const x = notes.relocate(src, r.newPath); if (x.ok) noteInfo.updated = x.md ? 1 : 0; else noteInfo.skipped.push(x.error); }
    } catch (e) { noteInfo.skipped.push('笔记同步出错：' + ((e && e.message) || e)); }
    moveCacheKeys(src, r.newPath, isDir); flushIndexCaches();
    return { ...r, isDir, notes: noteInfo };
  });

  ipcMain.handle('clear-manual-location', async (_e, file) => {
    if (!file || !fs.existsSync(file)) return { ok: false, error: '文件不存在' };
    const old = notes.read(file);
    const meta = { ...old.meta };
    delete meta.location_source;
    const c = cache[file] || {};
    if (c.lat !== undefined) { meta.latitude = c.lat; meta.longitude = c.lng; }
    else { delete meta.latitude; delete meta.longitude; }
    await notes.save(file, { tags: old.tags, note: old.note, meta }, trashFn);
    return { ok: true, info: photoInfo(file) };
  });

  // ------------------------------------------------------------ AI 助手（OpenAI 兼容接口）
  // API Key 只在主进程里解密使用：不写 md、不写日志、不进 diag、不返回给界面。
  const ai = aiconfig.create({ file: path.join(app.getPath('userData'), 'ai.json'), safeStorage });
  const chat = { history: [], ctl: null, busy: false, ctx: { dir: '', sel: '' } };
  const sendAgent = (evt) => { try { if (win && !win.isDestroyed()) win.webContents.send('agent-event', evt); } catch { /* ignore */ } };
  const agent = agentMod.createAgent({
    notes, sc, getCache: () => cache, photoInfo, trashFn, saveCache: () => saveCache(),
    addKnownTags: (tags) => { cfg.knownTags = cfg.knownTags || []; for (const t of tags) if (!cfg.knownTags.includes(t)) cfg.knownTags.push(t); saveCfg(); },
    getContext: () => chat.ctx,
    emitUi: (action) => sendAgent({ type: 'ui', action }),
  });
  ipcMain.handle('ai-get', () => ai.publicView());
  ipcMain.handle('ai-set', (_e, p) => { try { return { ok: true, view: ai.save(p || {}) }; } catch (e) { return { ok: false, error: String(e.message || e) }; } });
  ipcMain.handle('ai-clear-key', () => ({ ok: true, view: ai.clearKey() }));
  ipcMain.handle('ai-test', async () => {
    const rt = ai.getRuntime();
    if (!rt.apiKey) return { ok: false, message: '还没有保存 API Key。' };
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 15000);
    try {
      const res = await net.fetch(rt.baseUrl.replace(/\/+$/, '') + '/models', { headers: { Authorization: 'Bearer ' + rt.apiKey }, signal: ctl.signal });
      if (res.ok) return { ok: true, message: '连接成功（Key 有效）。模型名请按服务商文档填写。' };
      let body = ''; try { body = await res.text(); } catch { /* ignore */ }
      if (res.status === 404) return { ok: true, message: '服务可连接，但该服务没有 /models 接口（不影响聊天），Key 是否有效需要发一条消息验证。' };
      return { ok: false, message: agentMod.httpErrorMessage(res.status, body, rt.apiKey) };
    } catch (e) {
      return { ok: false, message: ctl.signal.aborted ? '连接超时（15 秒）。请检查网络、代理或 Base URL。' : '网络错误：无法连接到 ' + rt.baseUrl + '。' };
    } finally { clearTimeout(timer); }
  });
  ipcMain.handle('agent-send', async (_e, p) => {
    if (chat.busy) return { ok: false, error: '上一条消息还在处理中' };
    const text = String((p && p.text) || '').trim(); if (!text) return { ok: false, error: '消息为空' };
    chat.ctx = { dir: (p && p.dir) || '', sel: (p && p.sel) || '' };
    chat.busy = true; chat.ctl = new AbortController();
    const before = chat.history.length;
    (async () => {
      try {
        const rt = ai.getRuntime();
        await agent.runTurn({ history: chat.history, userText: text, cfg: rt, signal: chat.ctl.signal, emit: sendAgent, fetchImpl: (u, i) => net.fetch(u, i) });
      } catch (e) {
        chat.history.length = before; // 丢弃这一轮不完整的记录，下次可重新发送
        if (e && (e.name === 'AbortError' || chat.ctl.signal.aborted)) sendAgent({ type: 'stopped' });
        else sendAgent({ type: 'error', message: String((e && e.message) || e) });
      } finally {
        chat.busy = false; chat.ctl = null;
        sendAgent({ type: 'plan', plan: agent.getPlan() });
        sendAgent({ type: 'done' });
      }
    })();
    return { ok: true };
  });
  ipcMain.handle('agent-stop', () => { if (chat.ctl) chat.ctl.abort(); return true; });
  ipcMain.handle('agent-clear', () => { if (chat.ctl) chat.ctl.abort(); chat.history = []; agent.clearPlan(); return true; });
  ipcMain.handle('agent-cancel-plan', () => { agent.clearPlan(); return true; });
  ipcMain.handle('agent-confirm', async (_e, id) => {
    if (chat.busy) return { ok: false, errors: ['助手还在处理中，请稍后再确认'], renamed: [] };
    const r = await agent.applyPlan(id);
    if (r.error) return { ok: false, errors: [r.error], renamed: [] };
    return r;
  });

  ipcMain.handle('leaflet-base',

 () => pathToFileURL(path.join(__dirname, '..', 'node_modules')).toString());
  createWindow();
});
app.on('window-all-closed', () => { try { saveCache(); } catch {} app.quit(); });

// 自动化冒烟测试（仅设置 PM_SHOT 时启用）：PM_SHOT=输出目录
if (process.env.PM_SHOT) app.whenReady().then(() => setTimeout(async () => {
  const w = BrowserWindow.getAllWindows()[0]; const ev = (s) => w.webContents.executeJavaScript(s);
  const shot = async (n) => fs.writeFileSync(path.join(process.env.PM_SHOT, n), (await w.webContents.capturePage()).toPNG());
  await new Promise((r) => setTimeout(r, 3000)); await shot('list.png');
  await ev(`document.querySelector('#tagChips .chip')||(document.getElementById('newTag').value='测试标签',document.getElementById('addTag').click())`);
  await ev(`document.getElementById('note').value='烟测笔记';document.getElementById('note').dispatchEvent(new Event('input'))`);
  await new Promise((r) => setTimeout(r, 1500));
  await ev(`document.getElementById('vMap').click()`); await new Promise((r) => setTimeout(r, 4000));
  await ev(`document.querySelector('.pm-cluster').click()`); await new Promise((r) => setTimeout(r, 1500)); await shot('map.png');
  console.log('SHOT_DONE ' + await ev(`document.getElementById('mTitle').textContent+' | '+document.getElementById('mapStatus').textContent`));
  app.quit();
}, 500));
