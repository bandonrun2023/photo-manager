// 每张照片一个 .md。两种保存位置：
//   sidecar（默认）：<照片目录>/.图片笔记/<原文件名>.md
//   unified：用户指定的统一文件夹；文件名为 <原文件名>.md，frontmatter 里用 path 记录照片绝对路径；
//             若统一文件夹里已有同名但 path 不同的文件，则写成 <原文件名>.<8位哈希>.md
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const SIDE = '.图片笔记';
const AUTO_META = new Set(['file', 'path', 'taken', 'latitude', 'longitude', 'camera']);
const q = (s) => JSON.stringify(String(s));

let mode = 'sidecar'; // 'sidecar' | 'unified'
let unifiedDir = '';
let index = null; // Map pathKey(photo) -> md 绝对路径
let indexDir = '';

function configure(opts = {}) {
  if (opts.mode === 'unified' || opts.mode === 'sidecar') mode = opts.mode;
  if (opts.unifiedDir != null) unifiedDir = String(opts.unifiedDir || '');
  index = null; indexDir = '';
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

function buildIndex() {
  index = new Map(); indexDir = unifiedDir;
  if (!unifiedDir || !fs.existsSync(unifiedDir)) return;
  let ents; try { ents = fs.readdirSync(unifiedDir); } catch { return; }
  for (const name of ents) {
    if (!name.toLowerCase().endsWith('.md')) continue;
    const fp = path.join(unifiedDir, name);
    try {
      const p = parse(fs.readFileSync(fp, 'utf8')).meta.path;
      if (p) index.set(pathKey(p), fp);
    } catch { /* skip unreadable */ }
  }
}
function ensureIndex() {
  if (mode === 'unified' && unifiedDir && (index == null || indexDir !== unifiedDir)) buildIndex();
}

function findMd(photo) {
  if (mode !== 'unified' || !unifiedDir) {
    const p = sidecarPath(photo);
    return fs.existsSync(p) ? p : null;
  }
  ensureIndex();
  const hit = index.get(pathKey(photo));
  if (hit && fs.existsSync(hit)) return hit;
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
  const order = ['taken', 'latitude', 'longitude', 'location_source', 'address', 'camera'];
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
  if (mode === 'unified' && unifiedDir) {
    ensureIndex();
    index.set(pathKey(photo), md);
  }
}
function forget(photo, md) {
  if (index) {
    if (photo) index.delete(pathKey(photo));
    if (md) for (const [k, v] of index) if (v === md) index.delete(k);
  }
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

async function save(photo, info, trashFn) {
  const dest = allocMd(photo);
  if (!shouldKeep(info)) {
    const existing = findMd(photo);
    if (existing) { await removeFile(existing, trashFn); forget(photo, existing); }
    return { trashed: !!existing, path: existing || dest, display: displayOf(existing || dest) };
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, render(photo, info), 'utf8');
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
    ensureIndex();
    const seen = new Set();
    for (const [key, md] of index) {
      if (!fs.existsSync(md) || seen.has(md)) continue;
      seen.add(md);
      try {
        const data = parse(fs.readFileSync(md, 'utf8'));
        const photo = data.meta.path || key;
        out.push({ photo, md, data });
      } catch { /* skip */ }
    }
    // 也扫一遍目录，收录尚未进索引的（例如缺 path 的文件）
    try {
      for (const name of fs.readdirSync(unifiedDir)) {
        if (!name.toLowerCase().endsWith('.md')) continue;
        const md = path.join(unifiedDir, name);
        if (seen.has(md)) continue;
        try { out.push({ photo: parse(fs.readFileSync(md, 'utf8')).meta.path || '', md, data: parse(fs.readFileSync(md, 'utf8')) }); } catch {}
      }
    } catch {}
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

module.exports = {
  takeMd, SIDE, parse, configure, getConfig, pathKey, shortHash, sidecarPath,
  findMd, allocMd, mdPath, read, save, shouldKeep, render,
  listScope, collectTags, countTag, removeTag, planMove, moveTo, displayOf,
  renamePhoto, effectiveLocation, num,
};
