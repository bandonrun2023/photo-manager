// 每张照片一个 .md。两种保存位置：
//   sidecar（默认）：<照片目录>/.图片笔记/<原文件名>.md
//   unified：用户指定的统一文件夹；文件名为 <原文件名>.md，frontmatter 里用 path 记录照片绝对路径；
//             若统一文件夹里已有同名但 path 不同的文件，则写成 <原文件名>.<8位哈希>.md
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const fpr = require('./fingerprint');

const SIDE = '.图片笔记';
const AUTO_META = new Set(['file', 'path', 'taken', 'latitude', 'longitude', 'camera', 'size', 'hash']);
const q = (s) => JSON.stringify(String(s));

let mode = 'sidecar'; // 'sidecar' | 'unified'
let unifiedDir = '';
// 索引：递归扫描统一文件夹，记录每个 md 的 path / 指纹。byPath: pathKey(photo) -> md；recs: md -> 记录
let recs = null, byPath = null, indexDir = '';
let mdCache = {}; // md 绝对路径 -> {mt, sz, rec}，由 main 持久化，避免每次打开都重新解析上千个 md
let mdCacheDirty = false;

function configure(opts = {}) {
  if (opts.mode === 'unified' || opts.mode === 'sidecar') mode = opts.mode;
  if (opts.unifiedDir != null) unifiedDir = String(opts.unifiedDir || '');
  recs = null; byPath = null; indexDir = '';
}
function getConfig() { return { mode, unifiedDir }; }

function pathKey(p) {
  let n = path.normalize(String(p || ''));
  if (process.platform === 'win32') n = n.replace(/\//g, '\\').toLowerCase();
  return n;
}
function shortHash(p) { return crypto.createHash('md5').update(pathKey(p)).digest('hex').slice(0, 8); }
function sidecarPath(photo) { return path.join(path.dirname(photo), SIDE, path.basename(photo) + '.md'); }
function isUnder(file, root) {
  const a = pathKey(file), b = pathKey(root);
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + (process.platform === 'win32' ? '\\' : path.sep));
}

function parse(text) {
  const out = { tags: [], note: '', meta: {} };
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) { out.note = text; return out; }
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':'); if (i < 0) continue;
    const k = line.slice(0, i).trim(); const v = line.slice(i + 1).trim();
    let val; try { val = JSON.parse(v); } catch { val = v; }
    if (k === 'tags') out.tags = Array.isArray(val) ? val.map(String) : [];
    else out.meta[k] = val;
  }
  out.note = m[2].replace(/^\r?\n/, '').replace(/\s+$/, '');
  return out;
}

function num(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
// 手工写在 md 里的位置优先于照片 EXIF
function effectiveLocation(meta = {}, exif = {}) {
  const mlat = num(meta.latitude), mlng = num(meta.longitude);
  const elat = num(exif.lat != null ? exif.lat : exif.latitude);
  const elng = num(exif.lng != null ? exif.lng : exif.longitude);
  const addr = meta.address ? String(meta.address) : '';
  if (meta.location_source === 'manual' && mlat != null && mlng != null) return { lat: mlat, lng: mlng, address: addr, source: 'manual' };
  if (elat != null && elng != null) return { lat: elat, lng: elng, address: addr, source: 'exif' };
  if (mlat != null && mlng != null) return { lat: mlat, lng: mlng, address: addr, source: 'md' };
  return null;
}

function shouldKeep(info) {
  if ((info.tags && info.tags.length) || (info.note && info.note.trim())) return true;
  const M = info.meta || {};
  if (M.address !== undefined && M.address !== null && String(M.address).trim() !== '') return true;
  for (const [k, v] of Object.entries(M)) {
    if (AUTO_META.has(k) || k === 'address') continue;
    if (v !== undefined && v !== null && String(v).trim() !== '') return true;
  }
  return false;
}

function setMdCache(obj) { mdCache = obj && typeof obj === 'object' ? obj : {}; mdCacheDirty = false; }
function takeMdCacheIfDirty() { if (!mdCacheDirty) return null; mdCacheDirty = false; return mdCache; }
function unifiedUsable() { return mode === 'unified' && !!unifiedDir && fs.existsSync(unifiedDir); }
function notesDirMissing() { return mode === 'unified' && !!unifiedDir && !fs.existsSync(unifiedDir); }

// 递归列出 md（跳过以 . 开头的目录和 node_modules），支持用户把 md 挪进子文件夹
function walkMd(dir, depth, out) {
  if (depth > 8) return out;
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const fp = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name.startsWith('.') || e.name === 'node_modules') continue; walkMd(fp, depth + 1, out); }
    else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(fp);
  }
  return out;
}
function recOf(md, data) {
  const M = data.meta || {};
  return {
    md, path: M.path ? String(M.path) : '', file: M.file ? String(M.file) : '',
    size: num(M.size), hash: M.hash ? String(M.hash) : '', taken: M.taken ? String(M.taken) : '',
    tags: data.tags || [],
  };
}
function addRec(rec) {
  recs.set(rec.md, rec);
  if (rec.path) byPath.set(pathKey(rec.path), rec.md);
}
function buildIndex() {
  recs = new Map(); byPath = new Map(); indexDir = unifiedDir;
  if (!unifiedUsable()) return;
  const alive = new Set();
  for (const fp of walkMd(unifiedDir, 0, [])) {
    alive.add(fp);
    let st; try { st = fs.statSync(fp); } catch { continue; }
    const c = mdCache[fp];
    if (c && c.mt === st.mtimeMs && c.sz === st.size) { addRec(c.rec); continue; }
    try {
      const rec = recOf(fp, parse(fs.readFileSync(fp, 'utf8')));
      mdCache[fp] = { mt: st.mtimeMs, sz: st.size, rec }; mdCacheDirty = true;
      addRec(rec);
    } catch { /* skip unreadable */ }
  }
  for (const k of Object.keys(mdCache)) if (!alive.has(k) && isUnder(k, unifiedDir)) { delete mdCache[k]; mdCacheDirty = true; }
}
function ensureIndex() {
  if (mode === 'unified' && unifiedDir && (recs == null || indexDir !== unifiedDir)) buildIndex();
}
// 打开文件夹时强制重扫（用户可能在外面移动/改过 md），有缓存所以很快
function refreshIndex() { recs = null; ensureIndex(); }
function reindexOne(md) {
  ensureIndex(); if (!recs) return;
  const old = recs.get(md);
  if (old && old.path && byPath.get(pathKey(old.path)) === md) byPath.delete(pathKey(old.path));
  recs.delete(md);
  try {
    const st = fs.statSync(md);
    const rec = recOf(md, parse(fs.readFileSync(md, 'utf8')));
    mdCache[md] = { mt: st.mtimeMs, sz: st.size, rec }; mdCacheDirty = true;
    addRec(rec);
  } catch { delete mdCache[md]; mdCacheDirty = true; }
}

function findMd(photo) {
  if (mode !== 'unified' || !unifiedDir) {
    const p = sidecarPath(photo);
    return fs.existsSync(p) ? p : null;
  }
  if (!unifiedUsable()) return null;
  ensureIndex();
  let hit = byPath.get(pathKey(photo));
  if (hit && fs.existsSync(hit)) return hit;
  if (hit) { refreshIndex(); hit = byPath.get(pathKey(photo)); if (hit && fs.existsSync(hit)) return hit; } // md 被挪走了
  const candidate = path.join(unifiedDir, path.basename(photo) + '.md');
  if (fs.existsSync(candidate)) {
    try {
      const p = parse(fs.readFileSync(candidate, 'utf8')).meta.path;
      if (!p || pathKey(p) === pathKey(photo)) return candidate;
    } catch { return candidate; }
  }
  return null;
}
function allocMd(photo) {
  const existing = findMd(photo);
  if (existing) return existing;
  if (mode !== 'unified' || !unifiedDir) return sidecarPath(photo);
  const candidate = path.join(unifiedDir, path.basename(photo) + '.md');
  if (!fs.existsSync(candidate)) return candidate;
  return path.join(unifiedDir, path.basename(photo) + '.' + shortHash(photo) + '.md');
}
function mdPath(photo) { return findMd(photo) || allocMd(photo); }

function read(photo) {
  const p = findMd(photo);
  if (!p) return { tags: [], note: '', meta: {} };
  try { return parse(fs.readFileSync(p, 'utf8')); } catch { return { tags: [], note: '', meta: {} }; }
}

function render(photo, info) {
  const lines = ['---', 'file: ' + q(path.basename(photo))];
  if (mode === 'unified') lines.push('path: ' + q(photo));
  const M = Object.assign({}, info.meta || {});
  if (mode !== 'unified') delete M.path;
  const order = ['taken', 'latitude', 'longitude', 'location_source', 'address', 'camera', 'size', 'hash'];
  const seen = new Set(['file', 'path', 'tags']);
  for (const k of order) {
    const v = M[k];
    if (v !== undefined && v !== null && v !== '') lines.push(k + ': ' + (typeof v === 'number' ? v : q(v)));
    seen.add(k);
  }
  for (const [k, v] of Object.entries(M)) {
    if (seen.has(k) || v === undefined || v === null || v === '') continue;
    lines.push(k + ': ' + (typeof v === 'number' ? v : q(v)));
  }
  lines.push('tags: ' + JSON.stringify(info.tags || []), '---', '', (info.note || '').trim(), '');
  return lines.join('\n');
}

function remember(photo, md) {
  if (mode === 'unified' && unifiedDir) reindexOne(md);
}
function forget(photo, md) {
  if (!recs) return;
  if (md) {
    const old = recs.get(md);
    if (old && old.path && byPath.get(pathKey(old.path)) === md) byPath.delete(pathKey(old.path));
    recs.delete(md); delete mdCache[md]; mdCacheDirty = true;
  }
  if (photo) byPath.delete(pathKey(photo));
}

async function removeFile(p, trashFn) {
  if (!p || !fs.existsSync(p)) return;
  if (trashFn) await trashFn(p);
  else fs.unlinkSync(p);
  if (fs.existsSync(p)) throw new Error('未能移除笔记文件：' + p);
  const dir = path.dirname(p);
  if (path.basename(dir) === SIDE) {
    try { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch { /* ignore */ }
  }
}

// 统一文件夹缺失时绝不默默新建，以免在旧位置生成一个空的笔记文件夹
class NotesDirMissing extends Error { constructor(d) { super('笔记文件夹不存在：' + d + '。请在设置里重新选择「图片笔记」的新位置。'); this.code = 'NOTES_DIR_MISSING'; } }
function assertWritable() { if (notesDirMissing()) throw new NotesDirMissing(unifiedDir); }

// 统一模式下给 md 补上照片指纹（只读照片）。照片读不到就不写。
function withFingerprint(photo, meta) {
  if (mode !== 'unified') return meta;
  try { const f = fpr.fastHashSync(photo); return Object.assign({}, meta, { size: f.size, hash: f.hash }); }
  catch { return meta; }
}

async function save(photo, info, trashFn) {
  assertWritable();
  const dest = allocMd(photo);
  if (!shouldKeep(info)) {
    const existing = findMd(photo);
    if (existing) { await removeFile(existing, trashFn); forget(photo, existing); }
    return { trashed: !!existing, path: existing || dest, display: displayOf(existing || dest) };
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, render(photo, Object.assign({}, info, { meta: withFingerprint(photo, info.meta || {}) })), 'utf8');
  remember(photo, dest);
  return { trashed: false, path: dest, display: displayOf(dest) };
}

function displayOf(md) {
  if (!md) return '';
  if (mode === 'unified') return path.join(path.basename(unifiedDir) || '统一文件夹', path.basename(md));
  return path.join(SIDE, path.basename(md));
}

function listScope(openDir) {
  const out = [];
  if (mode === 'unified' && unifiedDir) {
    if (!unifiedUsable()) return out;
    ensureIndex();
    for (const [md, rec] of recs) {
      if (!fs.existsSync(md)) continue;
      try { const data = parse(fs.readFileSync(md, 'utf8')); out.push({ photo: data.meta.path || '', md, data }); } catch { /* skip */ }
    }
    return out;
  }
  if (!openDir) return out;
  const dir = path.join(openDir, SIDE);
  let ents; try { ents = fs.readdirSync(dir); } catch { return out; }
  for (const name of ents) {
    if (!name.toLowerCase().endsWith('.md')) continue;
    const md = path.join(dir, name);
    try {
      const data = parse(fs.readFileSync(md, 'utf8'));
      const photo = data.meta.path || path.join(openDir, name.replace(/\.md$/i, ''));
      out.push({ photo, md, data });
    } catch { /* skip */ }
  }
  return out;
}

function collectTags(openDir) {
  const s = new Set();
  if (mode === 'unified' && unifiedDir) {
    if (unifiedUsable()) { ensureIndex(); for (const rec of recs.values()) rec.tags.forEach((t) => s.add(String(t))); }
    return [...s];
  }
  for (const it of listScope(openDir)) (it.data.tags || []).forEach((t) => s.add(String(t)));
  return [...s];
}

function countTag(openDir, tag) {
  return listScope(openDir).filter((it) => (it.data.tags || []).includes(tag)).length;
}

async function removeTag(openDir, tag, trashFn) {
  let changed = 0;
  for (const it of listScope(openDir)) {
    if (!(it.data.tags || []).includes(tag)) continue;
    const tags = it.data.tags.filter((t) => t !== tag);
    await save(it.photo, { tags, note: it.data.note, meta: it.data.meta }, trashFn);
    changed++;
  }
  return changed;
}

function planMove(openDir, newMode, newDir) {
  const items = listScope(openDir).filter((it) => {
    if (!it.photo) return false;
    if (!openDir) return true;
    return isUnder(it.photo, openDir);
  });
  return items;
}

async function moveTo(openDir, newMode, newDir, trashFn) {
  const items = planMove(openDir, newMode, newDir);
  configure({ mode: newMode, unifiedDir: newDir || '' });
  let moved = 0;
  for (const it of items) {
    const dest = allocMd(it.photo);
    if (pathKey(dest) === pathKey(it.md)) { moved++; continue; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, render(it.photo, { tags: it.data.tags, note: it.data.note, meta: it.data.meta }), 'utf8');
    remember(it.photo, dest);
    if (fs.existsSync(it.md) && pathKey(it.md) !== pathKey(dest)) await removeFile(it.md, trashFn);
    moved++;
  }
  return { moved, total: items.length };
}


// 照片重命名后同步笔记文件：改 sidecar 文件名，或改统一文件夹中的 file/path 并视情况重命名 md。
function renamePhoto(oldPhoto, newPhoto) {
  if (pathKey(oldPhoto) === pathKey(newPhoto)) return { ok: true, path: newPhoto, md: findMd(oldPhoto) };
  const md = findMd(oldPhoto);
  if (!md) return { ok: true, path: newPhoto, md: null };
  const data = read(oldPhoto);
  forget(oldPhoto, md);
  const dest = allocMd(newPhoto);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const text = render(newPhoto, { tags: data.tags, note: data.note, meta: data.meta });
  if (pathKey(dest) === pathKey(md)) {
    fs.writeFileSync(md, text, 'utf8');
    remember(newPhoto, md);
    return { ok: true, path: newPhoto, md };
  }
  fs.writeFileSync(dest, text, 'utf8');
  remember(newPhoto, dest);
  if (fs.existsSync(md) && pathKey(md) !== pathKey(dest)) {
    try { fs.unlinkSync(md); } catch { /* 旧 md 已写出到 dest，删除失败也不回滚照片 */ }
    const dir = path.dirname(md);
    if (path.basename(dir) === SIDE) {
      try { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch { /* ignore */ }
    }
  }
  return { ok: true, path: newPhoto, md: dest };
}

// 批量重命名用：取出并移除某张照片的 md（返回其内容），改名完成后再用 save 写到新名字下，避免互换时互相覆盖。
function takeMd(photo) {
  const md = findMd(photo); if (!md) return null;
  let data; try { data = parse(fs.readFileSync(md, 'utf8')); } catch { return null; }
  forget(photo, md);
  fs.unlinkSync(md);
  const dir = path.dirname(md);
  if (path.basename(dir) === SIDE) { try { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch { /* ignore */ } }
  return data;
}


// ───────────── 照片被移动后重新关联 md ─────────────
const sameName = (a, b) => path.basename(String(a)).toLowerCase() === path.basename(String(b)).toLowerCase();

function orphanRecords() {
  ensureIndex();
  const out = [];
  if (!recs) return out;
  for (const rec of recs.values()) {
    if (!rec.path) continue;
    let ok = false; try { ok = fs.existsSync(rec.path); } catch { /* 当作不存在 */ }
    if (!ok) out.push(rec);
  }
  return out;
}

// files: 当前文件夹里的照片绝对路径；opts.hashOf(file) -> {size, hash}（可带缓存）；opts.takenOf(file) -> 拍摄时间
// 返回 { strong, weak, ambiguous }。只读，不写任何文件。
//   strong    指纹一致且双向唯一，可一键确认
//   weak      没有指纹可比（老 md）或指纹不一致，仅文件名等线索一致；需要逐条手动确认
//   ambiguous 一对多/多对一，不处理，只提示
async function findRelinks(files, opts = {}) {
  const res = { strong: [], weak: [], ambiguous: [] };
  if (!unifiedUsable()) return res;
  refreshIndex();
  const unmatched = [];
  for (const f of files) {
    if (byPath.get(pathKey(f)) && fs.existsSync(byPath.get(pathKey(f)))) continue;
    let st; try { st = fs.statSync(f); } catch { continue; }
    if (!st.isFile()) continue;
    unmatched.push({ f, size: st.size, name: path.basename(f), taken: opts.takenOf ? (opts.takenOf(f) || '') : '' });
  }
  if (!unmatched.length) return res;
  const orphans = orphanRecords();
  if (!orphans.length) return res;
  const hashOf = opts.hashOf || ((f) => fpr.fastHashSync(f));

  const strongOf = new Map(), weakOf = new Map(); // photo f -> recs[]
  for (const P of unmatched) {
    const sizeCands = orphans.filter((r) => r.size != null && r.size === P.size && r.hash);
    let h = null;
    if (sizeCands.length) { try { h = (await hashOf(P.f)).hash; } catch { h = null; } }
    const strong = h ? sizeCands.filter((r) => r.hash === h) : [];
    if (strong.length) { strongOf.set(P.f, strong); continue; }
    const weak = orphans.filter((r) => {
      if (!sameName(r.path || r.file, P.name)) return false;
      const legacy = !r.hash;
      const sizeEq = r.size != null && r.size === P.size;
      const takenEq = !!r.taken && !!P.taken && r.taken === P.taken;
      if (r.size != null && r.size !== P.size && !takenEq) return false;
      return legacy || sizeEq || takenEq;
    });
    if (weak.length) weakOf.set(P.f, weak);
  }
  const claimCount = (map) => { const m = new Map(); for (const rs of map.values()) for (const r of rs) m.set(r.md, (m.get(r.md) || 0) + 1); return m; };
  const sc = claimCount(strongOf), wc = claimCount(weakOf);
  const mk = (kind, f, r, reason) => ({ kind, md: r.md, mdName: path.basename(r.md), oldPath: r.path, newPath: f, name: path.basename(f), reason });
  for (const [f, rs] of strongOf) {
    if (rs.length === 1 && sc.get(rs[0].md) === 1) res.strong.push(mk('strong', f, rs[0], '内容指纹一致'));
    else res.ambiguous.push({ kind: 'ambiguous', newPath: f, name: path.basename(f), candidates: rs.map((r) => ({ md: r.md, oldPath: r.path })), reason: '多份内容完全相同的照片/笔记，无法判断对应哪一个，已跳过' });
  }
  for (const [f, rs] of weakOf) {
    if (rs.length === 1 && wc.get(rs[0].md) === 1 && !(strongOf.has(f))) {
      const r = rs[0];
      res.weak.push(mk('weak', f, r, r.hash ? '文件名相符，但内容指纹不一致（照片可能被编辑或重新保存过）' : '文件名相符，但这份笔记还没有内容指纹，无法确认是同一张照片'));
    } else res.ambiguous.push({ kind: 'ambiguous', newPath: f, name: path.basename(f), candidates: rs.map((r) => ({ md: r.md, oldPath: r.path })), reason: '只有文件名相同的线索，且对应不唯一，已跳过' });
  }
  return res;
}

// pairs: [{ md, newPath, weak }]。由用户点击「确认执行」后才调用。只改 md 的 path/file/指纹，不动照片。
async function applyRelinks(pairs) {
  const done = [], failed = [];
  assertWritable();
  if (!unifiedUsable()) return { done, failed: pairs.map((p) => ({ md: p.md, error: '统一笔记文件夹不可用' })) };
  refreshIndex();
  for (const p of pairs || []) {
    try {
      const rec = recs.get(p.md);
      if (!rec) throw new Error('笔记文件已不存在或已被移动，请重新检查');
      if (!p.newPath || !fs.existsSync(p.newPath) || !fs.statSync(p.newPath).isFile()) throw new Error('新位置的照片不存在');
      if (rec.path && fs.existsSync(rec.path)) throw new Error('原路径的照片仍然存在，已跳过');
      const cur = byPath.get(pathKey(p.newPath));
      if (cur && cur !== p.md && fs.existsSync(cur)) throw new Error('这张照片已经有一份笔记了，已跳过');
      const f = fpr.fastHashSync(p.newPath);
      if (!p.weak && rec.hash && rec.hash !== f.hash) throw new Error('照片内容与笔记指纹不一致，已取消');
      const text = fs.readFileSync(p.md, 'utf8');
      const next = fpr.patchFrontmatter(text, { file: fpr.q(path.basename(p.newPath)), path: fpr.q(p.newPath), size: String(f.size), hash: fpr.q(f.hash) });
      const tmp = p.md + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, next, 'utf8'); fs.renameSync(tmp, p.md);
      reindexOne(p.md);
      done.push({ md: p.md, oldPath: rec.path, newPath: p.newPath });
    } catch (e) { failed.push({ md: p.md, error: String((e && e.message) || e) }); }
  }
  return { done, failed };
}

// 给「照片仍在记录路径」、但 md 里还没有指纹的老笔记补写指纹（只读照片，只改 md 的两行）。
// shouldStop 返回 true 时尽快结束；每处理一批让出事件循环。
async function backfillFingerprints(opts = {}) {
  let n = 0, scanned = 0;
  if (!unifiedUsable()) return { updated: 0 };
  ensureIndex();
  const todo = [...recs.values()].filter((r) => r.path && (!r.hash || r.size == null));
  for (const rec of todo) {
    if (opts.shouldStop && opts.shouldStop()) break;
    if (++scanned % 20 === 0) await new Promise((r) => setImmediate(r));
    try {
      if (!fs.existsSync(rec.path)) continue;
      const f = fpr.fastHashSync(rec.path);
      const text = fs.readFileSync(rec.md, 'utf8');
      const next = fpr.patchFrontmatter(text, { size: String(f.size), hash: fpr.q(f.hash) });
      if (next === text) continue;
      fs.writeFileSync(rec.md, next, 'utf8'); reindexOne(rec.md); n++;
    } catch { /* 读不到就留给下次 */ }
  }
  return { updated: n };
}

// ───────────── 「图片笔记」文件夹被移动后的定位 ─────────────
function countMd(dir) { try { return walkMd(dir, 0, []).length; } catch { return 0; } }
function looksLikeNotesDir(dir) {
  try { if (!fs.statSync(dir).isDirectory()) return 0; } catch { return 0; }
  const list = walkMd(dir, 0, []).slice(0, 50); let hit = 0;
  for (const fp of list) { try { if (parse(fs.readFileSync(fp, 'utf8')).meta.path) hit++; } catch { /* skip */ } }
  return hit;
}
// 只做“建议”：在当前照片文件夹及其各级上层找名为「图片笔记」的文件夹，Windows 再试其他盘符下的原路径。不会自动采用。
function suggestNotesDirs(oldDir, nearDir, name = '图片笔记') {
  const seen = new Set(), out = [];
  const add = (d) => {
    if (!d) return; const k = pathKey(d); if (seen.has(k)) return; seen.add(k);
    if (oldDir && pathKey(d) === pathKey(oldDir)) return;
    const n = looksLikeNotesDir(d); if (n > 0) out.push({ dir: d, mdCount: countMd(d) });
  };
  let cur = nearDir;
  for (let i = 0; cur && i < 12; i++) { add(path.join(cur, name)); const up = path.dirname(cur); if (up === cur) break; cur = up; }
  if (process.platform === 'win32' && oldDir && /^[A-Za-z]:/.test(oldDir)) {
    for (let c = 65; c <= 90; c++) { const L = String.fromCharCode(c); if (L.toLowerCase() === oldDir[0].toLowerCase()) continue; add(L + oldDir.slice(1)); }
  }
  if (oldDir) { const base = path.basename(oldDir); if (base && base !== name) add(path.join(path.dirname(nearDir || oldDir), base)); }
  return out;
}


// ───────────── 应用内移动 / 重命名 / 粘贴后同步笔记（1.2.0）─────────────
const derivedMd = (mdBase, photoBase) => mdBase === photoBase + '.md' || (mdBase.startsWith(photoBase + '.') && /^\.[0-9a-f]{8}\.md$/i.test(mdBase.slice(photoBase.length)));

// 单张照片：旧路径 → 新路径（照片已经在磁盘上完成移动/改名）。只改 md 的 path/file，
// 若 md 文件名由旧照片名派生则一并改名；绝不覆盖已有 md。
function relocate(oldPhoto, newPhoto) {
  if (pathKey(oldPhoto) === pathKey(newPhoto) && path.basename(oldPhoto) === path.basename(newPhoto)) return { ok: true, md: null };
  if (mode !== 'unified' || !unifiedDir) {
    const from = sidecarPath(oldPhoto); if (!fs.existsSync(from)) return { ok: true, md: null };
    const to = sidecarPath(newPhoto);
    if (pathKey(from) === pathKey(to)) return { ok: true, md: to };
    if (fs.existsSync(to) && pathKey(to) !== pathKey(from)) return { ok: false, skipped: true, error: '目标位置已有同名笔记：' + to };
    fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(from, to);
    const d = path.dirname(from);
    if (path.basename(d) === SIDE) { try { if (fs.readdirSync(d).length === 0) fs.rmdirSync(d); } catch { /* ignore */ } }
    return { ok: true, md: to };
  }
  if (!unifiedUsable()) return { ok: false, skipped: true, error: '统一笔记文件夹不可用，笔记未同步' };
  const md = findMd(oldPhoto); if (!md) return { ok: true, md: null };
  const other = findMd(newPhoto);
  if (other && other !== md) return { ok: false, skipped: true, error: '目标路径已有一份笔记，未覆盖：' + newPhoto };
  const text = fs.readFileSync(md, 'utf8');
  const next = fpr.patchFrontmatter(text, { file: fpr.q(path.basename(newPhoto)), path: fpr.q(newPhoto) });
  let dest = md;
  const ob = path.basename(oldPhoto), nb = path.basename(newPhoto), mb = path.basename(md);
  if (ob !== nb && derivedMd(mb, ob)) {
    dest = path.join(path.dirname(md), nb + '.md');
    if (fs.existsSync(dest) && pathKey(dest) !== pathKey(md)) dest = path.join(path.dirname(md), nb + '.' + shortHash(newPhoto) + '.md');
  }
  const tmp = md + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, next, 'utf8'); fs.renameSync(tmp, md);
  if (pathKey(dest) !== pathKey(md)) { fs.renameSync(md, dest); }
  forget(oldPhoto, md); reindexOne(dest);
  return { ok: true, md: dest };
}

// 文件夹被移动/改名（已在磁盘上完成）：统一模式下递归更新所有位于旧文件夹下的笔记。sidecar 模式的 md 随文件夹一起走，无需处理。
function relocateDir(oldDir, newDir) {
  const res = { updated: 0, skipped: [] };
  if (mode !== 'unified' || !unifiedUsable()) return res;
  refreshIndex();
  const todo = [...recs.values()].filter((r) => r.path && isUnder(r.path, oldDir) && pathKey(r.path) !== pathKey(oldDir));
  for (const r of todo) {
    const rel = path.relative(path.resolve(oldDir), path.resolve(r.path));
    const np = path.join(newDir, rel);
    try { const x = relocate(r.path, np); if (x.ok) { if (x.md) res.updated++; } else res.skipped.push(x.error); }
    catch (e) { res.skipped.push(String((e && e.message) || e)); }
  }
  return res;
}

module.exports = {
  takeMd, SIDE, parse, configure, getConfig, pathKey, shortHash, sidecarPath,
  findMd, allocMd, mdPath, read, save, shouldKeep, render,
  listScope, collectTags, countTag, removeTag, planMove, moveTo, displayOf,
  renamePhoto, effectiveLocation, num,
  relocate, relocateDir, isUnder,
  setMdCache, takeMdCacheIfDirty, notesDirMissing, refreshIndex, findRelinks, applyRelinks, backfillFingerprints,
  fingerprintOf: (f) => fpr.fastHashSync(f), suggestNotesDirs, looksLikeNotesDir, countMd, NotesDirMissing,
};
