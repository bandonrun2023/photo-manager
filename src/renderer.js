const $ = (id) => document.getElementById(id);
const S = { dir: '', items: [], tags: [], sel: null, view: 'list', filter: { tags: new Set(), note: false, gps: false }, points: [], map: null, cluster: null, scanned: '', notesMode: 'sidecar', notesDir: '' };
const join = (d, n) => d + (d.endsWith(api.sep) ? '' : api.sep) + n;
const full = (p) => 'pm://full/?p=' + encodeURIComponent(p);
const thumb = (p) => 'pm://thumb/?p=' + encodeURIComponent(p);
const dirOf = (p) => p.slice(0, Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')));
const typing = (el) => { const t = (el && el.tagName || '').toLowerCase(); return t === 'input' || t === 'textarea' || !!(el && el.isContentEditable); };
let info = null, saveTimer = null, menuTag = null, menuFile = null, renaming = false;

function filtered() {
  const f = S.filter;
  return S.items.filter((i) => (!f.tags.size || [...f.tags].every((t) => i.tags.includes(t))) && (!f.note || i.hasNote) && (!f.gps || i.hasGps));
}
async function openDir(dir, keepSel) {
  S.dir = dir; const r = await api.list(dir);
  S.items = r.items; S.tags = r.tags; S.parent = r.parent; S.nDirs = r.dirs;
  if (r.notesMode) S.notesMode = r.notesMode; if (r.notesDir != null) S.notesDir = r.notesDir;
  $('curPath').textContent = dir; $('dirPath').textContent = dir; $('dirPath').title = dir;
  $('empty').hidden = true; renderList();
  const fl = filtered(); if (!keepSel && fl.length) select(join(dir, fl[0].name)); else if (!fl.length) { $('big').hidden = true; $('empty').hidden = false; $('empty').textContent = '此目录没有图片'; }
  scanDir(dir);
}
async function scanDir(dir) {
  $('mapStatus').textContent = '正在扫描…';
  S.scanning = true; const r = await api.scan(dir); S.scanning = false;
  if (dir !== S.dir) return;
  S.points = r.points; S.scanned = dir;
  $('mapStatus').textContent = `扫描完成，找到 ${r.points.length} 张带位置的照片`;
  const gps = new Set(r.points.map((p) => p.path)); S.items.forEach((i) => { i.hasGps = gps.has(join(S.dir, i.name)); });
  renderList(); if (S.view === 'map') drawMap();
}
api.onProgress((d, t) => { if (!S.scanning) return; $('mapStatus').textContent = `正在扫描… ${d} / ${t}`; });

function renderList() {
  const fl = filtered(); const ul = $('fileList'); ul.innerHTML = '';
  $('count').textContent = `共 ${S.items.length} 张图片，${S.nDirs || 0} 个文件夹` + (fl.length !== S.items.length ? `（筛选后 ${fl.length}）` : '');
  const frag = document.createDocumentFragment();
  fl.forEach((i) => {
    const li = document.createElement('li'); li.dataset.name = i.name;
    const name = document.createElement('span'); name.className = 'name'; name.textContent = i.name; name.title = i.name;
    const badge = document.createElement('span'); badge.className = 'badge'; badge.textContent = (i.tags.length ? '🏷' : '') + (i.hasNote ? '📝' : '');
    li.append(name, badge);
    if (S.sel === join(S.dir, i.name)) li.className = 'sel';
    frag.appendChild(li);
  });
  ul.appendChild(frag); $('up').disabled = !S.parent;
  updateCounter();
}
$('fileList').onclick = (e) => { if (e.target.closest('input.rename')) return; const li = e.target.closest('li'); if (li) select(join(S.dir, li.dataset.name)); };
$('fileList').ondblclick = (e) => { if (e.target.closest('input.rename')) return; const li = e.target.closest('li'); if (li) openCurrent(join(S.dir, li.dataset.name)); };
$('fileList').oncontextmenu = (e) => {
  const li = e.target.closest('li'); if (!li || e.target.closest('input.rename')) return;
  e.preventDefault(); hideMenus();
  const p = join(S.dir, li.dataset.name); if (S.sel !== p) select(p);
  menuFile = p; const m = $('fileMenu'); m.hidden = false;
  m.style.left = Math.min(e.clientX, innerWidth - 200) + 'px';
  m.style.top = Math.min(e.clientY, innerHeight - 90) + 'px';
};
$('up').onclick = () => S.parent && openDir(S.parent);
function updateCounter() {
  const fl = filtered(); const idx = S.sel ? fl.findIndex((i) => join(S.dir, i.name) === S.sel) : -1;
  $('counter').textContent = fl.length ? `${idx + 1} / ${fl.length}` : '';
}
function step(d) {
  const fl = filtered(); if (!fl.length) return; const idx = fl.findIndex((i) => join(S.dir, i.name) === S.sel);
  const n = Math.min(fl.length - 1, Math.max(0, idx + d)); select(join(S.dir, fl[n].name));
}
$('prev').onclick = () => step(-1); $('next').onclick = () => step(1);
addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key === 'ArrowLeft') { e.preventDefault(); step(-1); return; }
  if (e.ctrlKey && e.key === 'ArrowRight') { e.preventDefault(); step(1); return; }
  if (typing(e.target) || e.ctrlKey || e.altKey || e.metaKey) return;
  if (!$('modal').hidden || !$('settings').hidden || !$('tagMenu').hidden || !$('fileMenu').hidden || renaming) return;
  if (e.key === 'ArrowUp') { e.preventDefault(); step(-1); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); step(1); }
});

async function select(p) {
  await flush();
  S.sel = p; const d = dirOf(p);
  if (d !== S.dir && S.view === 'list') { return openDir(d, true).then(() => select(p)); }
  $('big').hidden = false; $('big').src = full(p); $('empty').hidden = true;
  document.querySelectorAll('#fileList li.sel').forEach((x) => (x.className = ''));
  const li = [...document.querySelectorAll('#fileList li')].find((x) => join(S.dir, x.dataset.name) === p);
  if (li) { li.className = 'sel'; li.scrollIntoView({ block: 'nearest' }); }
  updateCounter();
  info = await api.info(p); if (S.sel !== p) return;
  $('noSel').hidden = true; $('infoBody').hidden = false;
  $('miniPrev').style.display = S.view === 'map' ? 'block' : 'none'; $('miniPrev').src = full(p);
  $('iName').textContent = info.name; $('iTime').textContent = info.taken || '未知';
  $('iLoc').textContent = info.lat !== undefined && info.lat !== null ? (info.address || `${info.lat.toFixed(5)}, ${info.lng.toFixed(5)}`) : '无 GPS 信息';
  $('iCamRow').hidden = !info.camera; $('iCam').textContent = info.camera;
  $('note').value = info.note; $('saved').textContent = ''; renderChips();
}
function renderChips() {
  const box = $('tagChips'); box.innerHTML = '';
  const mine = info ? [...info.tags] : [];
  const rest = S.tags.filter((t) => !mine.includes(t));
  [...mine, ...rest].forEach((t) => {
    const on = mine.includes(t);
    const c = document.createElement('span'); c.className = 'chip' + (on ? ' on' : ''); c.dataset.tag = t;
    c.title = on ? '属于当前照片。点 × 可从这张图片移除' : '尚未加到当前照片，点击添加';
    const lab = document.createElement('span'); lab.textContent = t;
    c.appendChild(lab);
    if (on) {
      const x = document.createElement('button'); x.className = 'x'; x.type = 'button'; x.textContent = '×'; x.title = '从这张图片移除';
      x.onclick = (e) => { e.stopPropagation(); removeTagFromThis(t); };
      c.appendChild(x);
    }
    c.onclick = () => {
      if (!info) return;
      if (on) return; // 当前照片的标签用 × / 右键移除，避免和「从所有图片删除」混淆
      info.tags.push(t); renderChips(); persist();
    };
    c.oncontextmenu = (e) => { e.preventDefault(); openTagMenu(t, on, e.clientX, e.clientY); };
    box.appendChild(c);
  });
}
function removeTagFromThis(tag) {
  hideMenus(); if (!info) return;
  const i = info.tags.indexOf(tag); if (i < 0) return;
  info.tags.splice(i, 1); renderChips(); persist();
}
function addTag() { const t = $('newTag').value.trim(); if (!t || !info) return; if (!S.tags.includes(t)) S.tags.push(t); if (!info.tags.includes(t)) info.tags.push(t); $('newTag').value = ''; renderChips(); persist(); }
$('addTag').onclick = addTag; $('newTag').onkeydown = (e) => e.key === 'Enter' && addTag();
$('note').oninput = () => { info.note = $('note').value; clearTimeout(saveTimer); saveTimer = setTimeout(() => persist(), 600); };
async function persist() {
  clearTimeout(saveTimer); saveTimer = null; if (!info) return;
  const r = await api.save(info.path, info.tags, info.note);
  const it = S.items.find((i) => join(S.dir, i.name) === info.path);
  if (it) { it.tags = [...info.tags]; it.hasNote = !!info.note.trim(); }
  if (r && r.trashed) $('saved').textContent = '笔记和标签已清空，已将 md 文件移到回收站';
  else $('saved').textContent = '已保存到 ' + ((r && r.display) || ('.图片笔记/' + info.name + '.md'));
  renderList();
}
async function flush() { if (saveTimer) await persist(); }
$('del').onclick = async () => {
  if (!info) return; const p = info.path; const ok = await api.del(p); if (!ok) return;
  const fl = filtered(); const idx = fl.findIndex((i) => join(S.dir, i.name) === p);
  S.items = S.items.filter((i) => join(S.dir, i.name) !== p); S.points = S.points.filter((x) => x.path !== p); info = null; S.sel = null; saveTimer = null;
  $('infoBody').hidden = true; $('noSel').hidden = false; renderList();
  const nf = filtered(); if (nf.length) select(join(S.dir, nf[Math.min(idx, nf.length - 1)].name)); else { $('big').hidden = true; $('empty').hidden = false; $('empty').textContent = '没有图片了'; }
  if (S.view === 'map') drawMap();
};

async function deleteTagFromAll(tag) {
  hideMenus(); await flush();
  const r = await api.deleteTag(tag, S.dir);
  if (!r || !r.ok) return;
  S.tags = S.tags.filter((t) => t !== tag);
  S.filter.tags.delete(tag);
  S.items.forEach((i) => { i.tags = (i.tags || []).filter((t) => t !== tag); });
  if (info) info.tags = info.tags.filter((t) => t !== tag);
  if (S.dir) {
    const list = await api.list(S.dir);
    S.items = list.items; S.tags = list.tags;
  }
  renderChips(); renderFTags(); renderList();
  $('saved').textContent = r.count ? `已从 ${r.count} 张照片中删除标签「${tag}」` : `已从标签列表中删除「${tag}」`;
}

function openTagMenu(tag, on, x, y) {
  hideMenus(); menuTag = tag;
  $('tmRemove').hidden = !on; $('tmAdd').hidden = on;
  const m = $('tagMenu'); m.hidden = false;
  m.style.left = Math.min(x, innerWidth - 220) + 'px';
  m.style.top = Math.min(y, innerHeight - 110) + 'px';
}
function hideMenus() { $('tagMenu').hidden = true; $('fileMenu').hidden = true; menuTag = null; menuFile = null; }
$('tmRemove').onclick = () => { const t = menuTag; hideMenus(); if (t) removeTagFromThis(t); };
$('tmAdd').onclick = () => { const t = menuTag; hideMenus(); if (!t || !info || info.tags.includes(t)) return; info.tags.push(t); renderChips(); persist(); };
$('tmDeleteAll').onclick = () => { const t = menuTag; if (t) deleteTagFromAll(t); };

// 筛选
$('filterBtn').onclick = () => { $('filterPanel').hidden = !$('filterPanel').hidden; renderFTags(); };
function renderFTags() { const b = $('fTags'); b.innerHTML = ''; S.tags.forEach((t) => { const c = document.createElement('span'); c.className = 'chip' + (S.filter.tags.has(t) ? ' on' : ''); c.textContent = t;
  c.onclick = () => { S.filter.tags.has(t) ? S.filter.tags.delete(t) : S.filter.tags.add(t); renderFTags(); renderList(); }; b.appendChild(c); }); if (!S.tags.length) b.textContent = '（暂无标签）'; }
$('fNote').onchange = (e) => { S.filter.note = e.target.checked; renderList(); };
$('fGps').onchange = (e) => { S.filter.gps = e.target.checked; renderList(); };
$('fClear').onclick = () => { S.filter = { tags: new Set(), note: false, gps: false }; $('fNote').checked = $('fGps').checked = false; renderFTags(); renderList(); };

// 视图切换 / 打开 / 选择目录
function setView(v) {
  S.view = v; $('vList').className = v === 'list' ? 'on' : ''; $('vMap').className = v === 'map' ? 'on' : '';
  $('listView').hidden = v !== 'list'; $('mapView').hidden = v !== 'map';
  if (v === 'map') drawMap();
}
$('vList').onclick = () => setView('list'); $('vMap').onclick = () => setView('map');
async function chooseDir() { const d = await api.pickDir(); if (d) openDir(d); }
$('pickDirBtn').onclick = chooseDir;
$('empty').onclick = () => { if (!S.dir) chooseDir(); };
async function openCurrent(p) {
  const file = p || (info && info.path) || S.sel;
  if (!file) { alert('请先选择一张图片'); return; }
  await flush();
  const r = await api.openFile(file);
  if (r && r.error) alert('无法打开图片：' + r.error);
}
$('openBtn').onclick = () => openCurrent();

$('fmRename').onclick = () => { const p = menuFile; hideMenus(); if (p) startRename(p); };
$('fmReveal').onclick = () => { const p = menuFile; hideMenus(); if (p) api.reveal(p); };
addEventListener('mousedown', (e) => {
  if (!$('tagMenu').hidden && !e.target.closest('#tagMenu')) hideMenus();
  else if (!$('fileMenu').hidden && !e.target.closest('#fileMenu')) hideMenus();
});

async function startRename(filePath) {
  await flush();
  if (S.sel !== filePath) await select(filePath);
  const li = [...document.querySelectorAll('#fileList li')].find((x) => join(S.dir, x.dataset.name) === filePath);
  if (!li) return;
  const span = li.querySelector('.name'); if (!span) return;
  const oldName = span.textContent;
  const dot = oldName.lastIndexOf('.'); const stem = dot > 0 ? oldName.slice(0, dot) : oldName;
  const input = document.createElement('input'); input.className = 'rename'; input.value = stem;
  span.replaceWith(input); renaming = true; input.focus(); input.select();
  let done = false;
  const cancel = () => { if (done) return; done = true; renaming = false; input.replaceWith(span); };
  const finish = async () => {
    if (done) return; done = true; renaming = false;
    const raw = input.value;
    if (raw.trim() === stem || raw.trim() === oldName) { input.replaceWith(span); return; }
    const r = await api.rename(filePath, raw);
    if (!r.ok) { alert(r.error || '重命名失败'); input.replaceWith(span); return; }
    if (r.unchanged) { input.replaceWith(span); return; }
    applyRenamed(filePath, r.path, r.name);
  };
  input.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); finish(); } else if (e.key === 'Escape') { e.preventDefault(); cancel(); } };
  input.onblur = () => finish();
}
function applyRenamed(oldPath, newPath, newName) {
  const it = S.items.find((i) => join(S.dir, i.name) === oldPath);
  if (it) it.name = newName;
  S.points.forEach((p) => { if (p.path === oldPath) { p.path = newPath; p.name = newName; } });
  if (S.sel === oldPath) S.sel = newPath;
  if (info && info.path === oldPath) { info.path = newPath; info.name = newName; $('iName').textContent = newName; }
  renderList();
}

// 设置
async function openSettings() {
  const s = await api.settings();
  S.notesMode = s.notesMode || 'sidecar'; S.notesDir = s.notesDir || '';
  $('locSidecar').checked = S.notesMode !== 'unified';
  $('locUnified').checked = S.notesMode === 'unified';
  $('notesDir').value = S.notesDir;
  $('settings').hidden = false;
}
$('settingsBtn').onclick = () => openSettings();
$('exportBtn').onclick = async () => {
  if (!S.dir) { alert('请先选择一个图片文件夹'); return; }
  await flush(); const r = await api.exportNotes(S.dir);
  if (r && r.ok) alert(`已导出 ${r.count} 张照片的笔记：\n${r.path}`);
};

$('setClose').onclick = $('setCancel').onclick = () => { $('settings').hidden = true; };
$('settings').onclick = (e) => { if (e.target.id === 'settings') $('settings').hidden = true; };
$('pickNotesDir').onclick = async () => { const d = await api.pickDir(); if (d) { $('notesDir').value = d; $('locUnified').checked = true; } };
$('setSave').onclick = async () => {
  await flush();
  const notesMode = $('locUnified').checked ? 'unified' : 'sidecar';
  const notesDir = $('notesDir').value.trim();
  if (notesMode === 'unified' && !notesDir) { alert('请先选择一个统一保存文件夹。'); return; }
  const r = await api.applySettings({ notesMode, notesDir }, S.dir);
  if (!r || r.cancelled) return;
  if (r.error) { alert(r.error); return; }
  $('settings').hidden = true;
  S.notesMode = notesMode; S.notesDir = notesDir;
  if (S.dir) await openDir(S.dir, true);
  if (S.sel) await select(S.sel);
  $('saved').textContent = r.moved ? `已改保存位置，并移动了 ${r.moved} 个笔记文件` : '已更新保存位置';
};

// 地图
function drawMap() {
  if (!S.map) {
    S.map = L.map('map', { zoomControl: true }).setView([35, 105], 4);
    L.tileLayer('https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}', { subdomains: '1234', maxZoom: 18, attribution: '© 高德地图' }).addTo(S.map);
  }
  setTimeout(() => S.map.invalidateSize(), 50);
  if (S.cluster) S.map.removeLayer(S.cluster);
  S.cluster = L.markerClusterGroup({ showCoverageOnHover: false, spiderfyOnMaxZoom: false, zoomToBoundsOnClick: false, maxClusterRadius: 60,
    iconCreateFunction: (c) => { const n = c.getChildCount(); const s = n < 10 ? 34 : n < 100 ? 42 : 52;
      return L.divIcon({ html: `<div class="pm-cluster" style="width:${s}px;height:${s}px">${n}</div>`, className: '', iconSize: [s, s] }); } });
  S.cluster.on('clusterclick', (e) => openModal(e.layer.getAllChildMarkers().map((m) => m.options.pm)));
  const ms = S.points.map((p) => L.marker([p.lat, p.lng], { pm: p, icon: L.divIcon({ html: '<div class="pm-cluster" style="width:28px;height:28px">1</div>', className: '', iconSize: [28, 28] }) }).on('click', () => openModal([p])));
  S.cluster.addLayers(ms); S.map.addLayer(S.cluster);
  if (ms.length) S.map.fitBounds(S.cluster.getBounds().pad(0.1), { maxZoom: 15 });
}
let mItems = [], mPage = 0; const PER = 24;
function openModal(list) { mItems = list.slice().sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true })); mPage = 0; $('modal').hidden = false; renderModal(); }
function renderModal() {
  const pages = Math.max(1, Math.ceil(mItems.length / PER)); $('mTitle').textContent = `共 ${mItems.length} 张照片`;
  $('pNum').textContent = `${mPage + 1} / ${pages}`; $('pPrev').disabled = mPage <= 0; $('pNext').disabled = mPage >= pages - 1;
  const g = $('grid'); g.innerHTML = '';
  mItems.slice(mPage * PER, (mPage + 1) * PER).forEach((p) => {
    const c = document.createElement('div'); c.className = 'cell'; const im = document.createElement('img'); im.loading = 'lazy'; im.src = thumb(p.path);
    const n = document.createElement('div'); n.textContent = p.name; c.append(im, n);
    c.onclick = () => { $('modal').hidden = true; select(p.path); }; g.appendChild(c);
  });
}
$('pPrev').onclick = () => { mPage--; renderModal(); }; $('pNext').onclick = () => { mPage++; renderModal(); }; $('mClose').onclick = () => ($('modal').hidden = true);
$('modal').onclick = (e) => { if (e.target.id === 'modal') $('modal').hidden = true; };

(async () => {
  const r = await api.init();
  S.notesMode = r.notesMode || 'sidecar'; S.notesDir = r.notesDir || '';
  if (r.lastDir) openDir(r.lastDir); else { $('curPath').textContent = '未选择目录'; $('empty').hidden = false; }
})();
addEventListener('beforeunload', () => { if (saveTimer) persist(); });
