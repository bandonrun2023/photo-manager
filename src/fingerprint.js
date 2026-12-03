// 照片指纹与 md 文首（frontmatter）的“外科手术式”修改。只读照片，绝不写照片。
const fs = require('fs'), crypto = require('crypto');
const CHUNK = 64 * 1024;
const FP_PREFIX = 'fp1:';

// 快速内容指纹：sha256( 文件大小 + 前 64KB + 后 64KB )。同一份文件被移动/复制后不变。
// 局限：照片被编辑/旋转/重新保存后大小和内容都会变，指纹随之改变。
function readChunk(fd, pos, len) {
  const buf = Buffer.alloc(len); let got = 0;
  while (got < len) { const n = fs.readSync(fd, buf, got, len - got, pos + got); if (n <= 0) break; got += n; }
  return got === len ? buf : buf.subarray(0, got);
}
function fastHashSync(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const h = crypto.createHash('sha256');
    h.update(String(size) + '\0');
    const n = Math.min(CHUNK, size);
    if (n > 0) { h.update(readChunk(fd, 0, n)); h.update(readChunk(fd, Math.max(0, size - n), n)); }
    return { size, hash: FP_PREFIX + h.digest('hex') };
  } finally { fs.closeSync(fd); }
}

const q = (s) => JSON.stringify(String(s));
// updates: { key: 原样写入的值文本 | null(删除该行) }。已有同名行就替换，否则插到 tags: 之前（没有 tags 就放 frontmatter 末尾）。
// 其余内容（笔记正文、用户自己加的字段、换行风格）保持不变。
function patchFrontmatter(text, updates) {
  const m = /^(---\r?\n)([\s\S]*?)(\r?\n---)/.exec(text);
  if (!m) return text;
  const eol = m[1].endsWith('\r\n') ? '\r\n' : '\n';
  const lines = m[2].split(/\r?\n/);
  for (const [key, val] of Object.entries(updates)) {
    const re = new RegExp('^' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*:');
    const i = lines.findIndex((l) => re.test(l));
    if (val === null) { if (i >= 0) lines.splice(i, 1); continue; }
    const line = key + ': ' + val;
    if (i >= 0) lines[i] = line;
    else {
      const t = lines.findIndex((l) => /^tags\s*:/.test(l));
      if (t >= 0) lines.splice(t, 0, line); else lines.push(line);
    }
  }
  return m[1] + lines.join(eol) + m[3] + text.slice(m[0].length);
}

module.exports = { fastHashSync, patchFrontmatter, FP_PREFIX, q };
