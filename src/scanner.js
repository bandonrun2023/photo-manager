const fs = require('fs'), path = require('path');
const exifr = require('exifr');
const { SIDE } = require('./notes');
const IMG = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.heic', '.heif', '.tif', '.tiff', '.avif', '.apng']);
const isImg = (n) => IMG.has(path.extname(n).toLowerCase());
// 文件夹窗口里不显示的目录：点开头（如 .图片笔记）、Windows 系统目录
const hiddenName = (n) => n.startsWith('.') || n.startsWith('$') || n === 'System Volume Information';
const natural = new Intl.Collator('zh-CN', { numeric: true });

function listDir(dir) {
  const files = [], dirs = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (hiddenName(e.name)) continue;
    if (e.isDirectory()) dirs.push(e.name);
    else if (e.isFile() && isImg(e.name)) files.push(e.name);
  }
  files.sort(natural.compare); dirs.sort(natural.compare);
  return { files, dirs };
}
function walk(root, out = []) {
  let ents; try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (e.name.startsWith('.') || e.name === SIDE) continue;
    const p = path.join(root, e.name);
    if (e.isDirectory()) walk(p, out); else if (e.isFile() && isImg(e.name)) out.push(p);
  }
  return out;
}
async function readExif(file) {
  try {
    const d = await exifr.parse(file, { gps: true, pick: ['DateTimeOriginal', 'CreateDate', 'Make', 'Model', 'latitude', 'longitude', 'GPSLatitude', 'GPSLongitude'] });
    if (!d) return {};
    const t = d.DateTimeOriginal || d.CreateDate;
    const r = {};
    if (t instanceof Date && !isNaN(t)) r.taken = fmt(t);
    if (typeof d.latitude === 'number' && typeof d.longitude === 'number' && (d.latitude || d.longitude)) { r.lat = +d.latitude.toFixed(6); r.lng = +d.longitude.toFixed(6); }
    const cam = [d.Make, d.Model].filter(Boolean).join(' ').trim(); if (cam) r.camera = cam;
    return r;
  } catch { return {}; }
}
// exifr 返回的是本地时间构造的 Date（无时区），按本地时间格式化
const p2 = (n) => String(n).padStart(2, '0');
const fmt = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;

// cache: {path: {m, s, ...exif}}
async function scan(root, cache, onProgress) {
  const all = walk(root);
  let done = 0, pending = 0;
  const queue = all.slice();
  const worker = async () => {
    while (queue.length) {
      const f = queue.pop();
      let st; try { st = fs.statSync(f); } catch { continue; }
      const c = cache[f];
      if (!c || c.m !== st.mtimeMs || c.s !== st.size) { cache[f] = { m: st.mtimeMs, s: st.size, ...(await readExif(f)) }; pending++; }
      if (++done % 50 === 0) onProgress && onProgress(done, all.length);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  onProgress && onProgress(all.length, all.length);
  return { all, changed: pending };
}
module.exports = { hiddenName, listDir, scan, readExif, isImg, walk };
