// 文件夹窗口里的 复制 / 剪切 / 粘贴 / 重命名。纯 Node，无 Electron 依赖，便于单测。
// 原则：绝不覆盖已有文件（重名自动加 (2)）；只做字节级复制/移动，不改照片内容和 EXIF；
// 跨盘移动＝复制 + 校验 + 把源移到回收站（trashFn），永远不直接永久删除。
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const SIDE = '.图片笔记';
const same = (a, b) => { let x = path.resolve(a), y = path.resolve(b); if (process.platform === 'win32' || process.platform === 'darwin') { x = x.toLowerCase(); y = y.toLowerCase(); } return x === y; };
function isSubPath(child, parent) {
  let c = path.resolve(child), p = path.resolve(parent);
  if (process.platform === 'win32' || process.platform === 'darwin') { c = c.toLowerCase(); p = p.toLowerCase(); }
  if (c === p) return true;
  return c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}
const isDirSync = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// "name.jpg" 已存在 → "name (2).jpg"；文件夹 "dir" → "dir (2)"
function uniqueName(dir, name, isDir) {
  if (!fs.existsSync(path.join(dir, name))) return name;
  const ext = isDir ? '' : path.extname(name);
  let stem = ext ? name.slice(0, -ext.length) : name;
  stem = stem.replace(/ \(\d+\)$/, '');
  for (let n = 2; n < 100000; n++) {
    const cand = stem + ' (' + n + ')' + ext;
    if (!fs.existsSync(path.join(dir, cand))) return cand;
  }
  throw new Error('无法生成不重名的文件名');
}

function fileHash(f) {
  const h = crypto.createHash('sha256'); const fd = fs.openSync(f, 'r'); const buf = Buffer.alloc(1 << 20);
  try { for (;;) { const n = fs.readSync(fd, buf, 0, buf.length, null); if (n <= 0) break; h.update(buf.subarray(0, n)); } } finally { fs.closeSync(fd); }
  return h.digest('hex');
}
function copyFileExact(src, dest, verify) {
  fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL); // 目标已存在则报错，不覆盖
  try { const st = fs.statSync(src); fs.utimesSync(dest, st.atime, st.mtime); } catch { /* 时间戳尽力保留 */ }
  const a = fs.statSync(src), b = fs.statSync(dest);
  if (a.size !== b.size) throw new Error('复制后大小不一致：' + dest);
  if (verify && fileHash(src) !== fileHash(dest)) throw new Error('复制后内容校验失败：' + dest);
}
// 递归复制；skipSide=true 时不复制 .图片笔记（副本不带笔记）。返回 {files, skipped}
function copyTree(src, dest, opts = {}, stat = { files: 0, skipped: [] }) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) { stat.skipped.push(src); return stat; }
  if (st.isDirectory()) {
    fs.mkdirSync(dest);
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      if (opts.skipSide && e.isDirectory() && e.name === SIDE) continue;
      copyTree(path.join(src, e.name), path.join(dest, e.name), opts, stat);
    }
    try { const s = fs.statSync(src); fs.utimesSync(dest, s.atime, s.mtime); } catch { /* ignore */ }
  } else { copyFileExact(src, dest, opts.verify); stat.files++; }
  return stat;
}
function verifyTree(src, dest, opts = {}) {
  const a = fs.lstatSync(src);
  if (a.isSymbolicLink()) return;
  if (a.isDirectory()) {
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      if (opts.skipSide && e.isDirectory() && e.name === SIDE) continue;
      verifyTree(path.join(src, e.name), path.join(dest, e.name), opts);
    }
  } else {
    if (!fs.existsSync(dest) || fs.statSync(dest).size !== a.size || fileHash(src) !== fileHash(dest)) throw new Error('校验失败：' + dest);
  }
}

function checkPaste(src, destDir, op) {
  if (!src || !fs.existsSync(src)) return { error: '要粘贴的文件或文件夹已经不存在：' + (src || '') };
  if (!isDirSync(destDir)) return { error: '目标文件夹不存在：' + destDir };
  const dir = isDirSync(src);
  if (dir && isSubPath(destDir, src)) return { error: '不能把文件夹粘贴到它自己或它的子文件夹里：' + src };
  return { dir };
}

// op: 'copy' | 'cut'。返回 { ok, newPath, name, renamed, noop, crossDevice }。
// opts.renameFn / opts.trashFn 可注入（测试跨盘回退用）。
async function paste(src, destDir, op, opts = {}) {
  const chk = checkPaste(src, destDir, op); if (chk.error) return { ok: false, error: chk.error };
  const isDir = chk.dir; const base = path.basename(src);
  if (op === 'cut' && same(path.dirname(src), destDir)) return { ok: true, noop: true, newPath: src, name: base, message: '已经在这个文件夹里，无需移动' };
  const name = uniqueName(destDir, base, isDir); const dest = path.join(destDir, name);
  const renamed = name !== base;
  try {
    if (op === 'copy') {
      copyTree(src, dest, { skipSide: true });
      return { ok: true, newPath: dest, name, renamed, op };
    }
    const renameFn = opts.renameFn || fs.renameSync;
    try { renameFn(src, dest); return { ok: true, newPath: dest, name, renamed, op, moved: true }; }
    catch (e) { if (!(e && e.code === 'EXDEV')) throw e; }
    // 跨盘：复制 → 校验 → 源进回收站
    if (!opts.trashFn) throw new Error('跨盘移动需要回收站支持');
    try { copyTree(src, dest, { verify: true }); verifyTree(src, dest); }
    catch (e) { try { if (fs.existsSync(dest)) await opts.trashFn(dest); } catch { /* ignore */ } throw new Error('跨盘移动失败，源文件保持不变：' + e.message); }
    try { await opts.trashFn(src); }
    catch (e) { return { ok: false, partial: true, newPath: dest, name, error: '已复制到新位置，但无法把原文件移到回收站（原文件仍在原处）：' + (e.message || e) }; }
    if (fs.existsSync(src)) return { ok: false, partial: true, newPath: dest, name, error: '已复制到新位置，但原文件仍在原处' };
    return { ok: true, newPath: dest, name, renamed, op, moved: true, crossDevice: true };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

function validateName(oldPath, raw, isDir) {
  let stem = String(raw || '').trim();
  const ext = isDir ? '' : path.extname(oldPath);
  if (!stem) return { error: '名称不能为空' };
  if (ext && stem.toLowerCase().endsWith(ext.toLowerCase())) stem = stem.slice(0, -ext.length);
  if (!stem) return { error: '名称不能为空' };
  if (/[\\/:*?"<>|]/.test(stem) || /[\x00-\x1f]/.test(stem)) return { error: '名称不能包含 \\ / : * ? " < > | 等字符' };
  if (stem === '.' || stem === '..') return { error: '无效的名称' };
  if (/[. ]$/.test(stem)) return { error: '名称不能以空格或点结尾' };
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) return { error: '不能使用系统保留名称' };
  const name = stem + ext; const dest = path.join(path.dirname(oldPath), name);
  if (!same(dest, oldPath) && fs.existsSync(dest)) return { error: '已存在同名的' + (isDir ? '文件夹' : '文件') + '，未做修改' };
  return { name, path: dest };
}

module.exports = { SIDE, same, isSubPath, uniqueName, copyTree, verifyTree, copyFileExact, fileHash, paste, validateName, isDirSync };
