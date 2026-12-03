const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net, nativeImage } = require('electron');
const path = require('path'), fs = require('fs'), crypto = require('crypto'), { pathToFileURL } = require('url');
const notes = require('./notes'), sc = require('./scanner'), { wgs84ToGcj02 } = require('./gcj');

protocol.registerSchemesAsPrivileged([{ scheme: 'pm', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
if (process.env.PM_USER_DATA) app.setPath('userData', process.env.PM_USER_DATA);

let win, cfgFile, cacheFile, cfg = { lastDir: '', knownTags: [] }, cache = {};
const loadJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const saveCfg = () => fs.writeFileSync(cfgFile, JSON.stringify(cfg));
const saveCache = () => fs.writeFileSync(cacheFile, JSON.stringify(cache));

function createWindow() {
  win = new BrowserWindow({ width: 1400, height: 880, title: '图片管理器', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true } });
  win.setMenu(null);
  win.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(() => {
  cfgFile = path.join(app.getPath('userData'), 'config.json');
  cacheFile = path.join(app.getPath('userData'), 'scan-cache.json');
  cfg = { ...cfg, ...loadJson(cfgFile, {}) }; cache = loadJson(cacheFile, {});
  const thumbDir = path.join(app.getPath('userData'), 'thumbs'); fs.mkdirSync(thumbDir, { recursive: true });

  protocol.handle('pm', async (req) => {
    const u = new URL(req.url); const p = decodeURIComponent(u.searchParams.get('p') || '');
    if (u.hostname === 'full') return net.fetch(pathToFileURL(p).toString());
    // thumb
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

  const photoInfo = (file) => {
    const n = notes.read(file); const c = cache[file] || {};
    return { path: file, name: path.basename(file), tags: n.tags, note: n.note, taken: c.taken || n.meta.taken || '', lat: c.lat ?? n.meta.latitude, lng: c.lng ?? n.meta.longitude, address: n.meta.address || '', camera: c.camera || n.meta.camera || '' };
  };
  const knownTagsFrom = (files) => { const s = new Set(cfg.knownTags); for (const f of files) for (const t of notes.read(f).tags) s.add(t); return [...s]; };

  ipcMain.handle('init', () => ({ lastDir: cfg.lastDir && fs.existsSync(cfg.lastDir) ? cfg.lastDir : '' }));
  ipcMain.handle('pick-dir', async () => { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] }); return r.canceled ? '' : r.filePaths[0]; });
  ipcMain.handle('list', (_e, dir) => {
    cfg.lastDir = dir; saveCfg();
    const { files, dirs } = sc.listDir(dir);
    const items = files.map((n) => {
      const f = path.join(dir, n); const m = notes.read(f); const c = cache[f];
      return { name: n, tags: m.tags, hasNote: !!m.note.trim(), hasGps: c ? c.lat !== undefined : null };
    });
    const all = new Set(cfg.knownTags); items.forEach((i) => i.tags.forEach((t) => all.add(t)));
    return { items, dirs: dirs.length, parent: path.dirname(dir) !== dir ? path.dirname(dir) : '', tags: [...all] };
  });
  ipcMain.handle('info', async (_e, file) => {
    const c = cache[file];
    if (!c) { const st = fs.statSync(file); cache[file] = { m: st.mtimeMs, s: st.size, ...(await sc.readExif(file)) }; }
    return photoInfo(file);
  });
  ipcMain.handle('save', (_e, file, tags, note) => {
    const old = notes.read(file); const i = photoInfo(file);
    for (const t of tags) if (!cfg.knownTags.includes(t)) cfg.knownTags.push(t);
    saveCfg();
    notes.write(file, { tags, note, meta: { taken: i.taken, latitude: i.lat, longitude: i.lng, address: i.address || old.meta.address, camera: i.camera } });
    return true;
  });
  ipcMain.handle('scan', async (_e, root) => {
    const r = await sc.scan(root, cache, (d, t) => win && win.webContents.send('scan-progress', d, t));
    saveCache();
    const pts = [];
    for (const f of r.all) { const c = cache[f]; if (c && c.lat !== undefined) { const [gl, gt] = wgs84ToGcj02(c.lng, c.lat); pts.push({ path: f, name: path.basename(f), lat: gt, lng: gl }); } }
    return { total: r.all.length, points: pts };
  });
  ipcMain.handle('delete', async (_e, file) => {
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['取消', '移到回收站'], defaultId: 0, cancelId: 0, title: '删除照片', message: '确定要删除这张照片吗？', detail: path.basename(file) + '\n照片将被移到回收站，可从回收站恢复。' });
    if (r.response !== 1) return false;
    await shell.trashItem(file);
    const md = notes.mdPath(file); if (fs.existsSync(md)) await shell.trashItem(md);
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
  ipcMain.handle('leaflet-base', () => pathToFileURL(path.join(__dirname, '..', 'node_modules')).toString());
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
