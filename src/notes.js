// 每张照片一个 .md，存放在照片所在目录的 .图片笔记/ 下：<原文件名>.md
const fs = require('fs'), path = require('path');
const SIDE = '.图片笔记';
const mdPath = (photo) => path.join(path.dirname(photo), SIDE, path.basename(photo) + '.md');
const q = (s) => JSON.stringify(String(s));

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
function read(photo) {
  try { return parse(fs.readFileSync(mdPath(photo), 'utf8')); } catch { return { tags: [], note: '', meta: {} }; }
}
// info: {tags, note, meta:{拍摄时间,经度,纬度,地点,相机...}}
function write(photo, info) {
  const empty = !info.tags.length && !info.note.trim();
  const p = mdPath(photo);
  if (empty && !fs.existsSync(p)) return;
  const lines = ['---', 'file: ' + q(path.basename(photo))];
  const M = info.meta || {};
  for (const k of ['taken', 'latitude', 'longitude', 'address', 'camera']) {
    if (M[k] !== undefined && M[k] !== null && M[k] !== '') lines.push(k + ': ' + (typeof M[k] === 'number' ? M[k] : q(M[k])));
  }
  lines.push('tags: ' + JSON.stringify(info.tags), '---', '', info.note.trim(), '');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, lines.join('\n'), 'utf8');
}
module.exports = { SIDE, mdPath, parse, read, write };
