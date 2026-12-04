// 1.2.0 Electron 端到端：文件夹窗口、←/→ 导航、非图片过滤、右键 复制/剪切/粘贴/重命名、重名、粘贴进自身、md 同步。
// 运行：xvfb-run -a npx electron --no-sandbox test/e2e-nav.js <截图目录>
const { app, BrowserWindow, nativeImage } = require('electron');
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto'), assert = require('assert');
const shotDir = process.argv[process.argv.length - 1]; fs.mkdirSync(shotDir, { recursive: true });
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-e2e-nav-')); const ud = path.join(root, 'ud'); fs.mkdirSync(ud);
const J = (...p) => path.join(root, ...p);
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function synth(file, i) {
  const w = 64, h = 48, buf = Buffer.alloc(w * h * 4);
  for (let k = 0; k < buf.length; k += 4) { buf[k] = (i * 37 + k) & 255; buf[k + 1] = (i * 91 + (k >> 3)) & 255; buf[k + 2] = (i * 17) & 255; buf[k + 3] = 255; }
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, nativeImage.createFromBitmap(buf, { width: w, height: h }).toJPEG(90));
}
async function main() {
  const L = J('lib'), A = J('lib', 'A'), N = J('lib', '图片笔记');
  const aJ = path.join(A, 'a.JPG'), nJ = path.join(A, 'n.jpg'), cJ = path.join(A, 'B', 'c.jpg');
  synth(aJ, 1); synth(nJ, 2); synth(cJ, 3); synth(path.join(A, 'z.png'), 4);
  fs.writeFileSync(path.join(A, 'x.TIFF'), 'fake'); fs.writeFileSync(path.join(A, 'p.AVIF'), 'fake');
  for (const n of ['notes.txt', 'doc.pdf', 'v.mp4', 'readme.md']) fs.writeFileSync(path.join(A, n), 'x');
  fs.mkdirSync(path.join(A, '.hidden')); fs.mkdirSync(path.join(A, 'E')); fs.writeFileSync(path.join(A, 'B', 'd.txt'), 'x');
  process.env.PM_USER_DATA = ud;
  const notes = require('../src/notes'); fs.mkdirSync(N); notes.configure({ mode: 'unified', unifiedDir: N }); notes.setMdCache({});
  const trash = async (p) => fs.unlinkSync(p);
  await notes.save(aJ, { tags: ['甲'], note: 'a的笔记', meta: {} }, trash); await notes.save(nJ, { tags: ['乙'], note: 'n的笔记', meta: {} }, trash); await notes.save(cJ, { tags: ['丙'], note: 'c的笔记', meta: {} }, trash);
  const shaA = sha(aJ), shaC = sha(cJ);
  fs.writeFileSync(path.join(ud, 'config.json'), JSON.stringify({ lastDir: A, knownTags: [], notesMode: 'unified', notesDir: N }));
  require('../src/main.js'); await app.whenReady();
  while (!BrowserWindow.getAllWindows().length) await sleep(100);
  const w = BrowserWindow.getAllWindows()[0]; const ev = (s) => w.webContents.executeJavaScript(s);
  const waitFor = async (expr, label, ms = 15000) => { const t0 = Date.now(); for (;;) { if (await ev('!!(' + expr + ')')) return; if (Date.now() - t0 > ms) throw new Error('超时：' + label + ' | status=' + await ev("document.getElementById('saved').textContent") + ' | alerts=' + JSON.stringify(await ev('window.__alerts')) + ' | errs=' + JSON.stringify(await ev('window.__pmErrors'))); await sleep(100); } };
  const shot = async (n) => fs.writeFileSync(path.join(shotDir, n), (await w.webContents.capturePage()).toPNG());
  await waitFor('window.__pmReady', 'ready'); assert.deepStrictEqual(await ev('window.__pmErrors'), []);
  await ev('window.__alerts = []; window.alert = (m) => { window.__alerts.push(String(m)); }; window.confirm = () => true; 0');
  const rows = () => ev(`[...document.querySelectorAll('#fileList li')].map(li => (li.classList.contains('dir') ? '[D]' : '') + li.querySelector('.name').textContent)`);
  const cur = () => ev(`document.getElementById('curPath').textContent`);
  const press = (key, extra = {}) => ev(`window.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ key: ${JSON.stringify(key)}, bubbles: true }, ${JSON.stringify(extra)})))`);
  const liOf = (name) => `[...document.querySelectorAll('#fileList li')].find(li => li.querySelector('.name') && li.querySelector('.name').textContent === ${JSON.stringify(name)})`;
  const ctx = async (name) => ev(`(() => { const t = ${name == null ? "document.getElementById('fileList')" : liOf(name)}; t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 })); })()`);
  const menuBtns = () => ev(`['fmCopy','fmCut','fmPaste','fmRename','fmReveal'].filter(id => !document.getElementById(id).hidden)`);
  const click = (id) => ev(`document.getElementById(${JSON.stringify(id)}).click()`);
  const dbl = (name) => ev(`${liOf(name)}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  const status = () => ev(`document.getElementById('saved').textContent`);
  const alerts = () => ev('window.__alerts');
  const mdOf = (photoBase) => { for (const n of fs.readdirSync(N)) { const t = fs.readFileSync(path.join(N, n), 'utf8'); if (t.includes('file: ' + JSON.stringify(photoBase))) return { name: n, text: t }; } return null; };

  // 1) 文件夹窗口：文件夹在前、只有图片、隐藏点文件夹
  let r = await rows();
  assert.deepStrictEqual(r, ['[D]B', '[D]E', 'a.JPG', 'n.jpg', 'p.AVIF', 'x.TIFF', 'z.png'], JSON.stringify(r));
  assert.strictEqual(await ev("document.getElementById('up').textContent"), '←'); assert.strictEqual(await ev("document.getElementById('fwd').textContent"), '→');
  assert.strictEqual(await ev("document.getElementById('fwd').disabled"), true, '没有可前进时禁用');
  // 键盘 ↑↓ 跨文件夹与图片
  await waitFor(`document.querySelector('#fileList li.sel')`, '首张选中');
  const selName = () => ev(`(document.querySelector('#fileList li.sel .name')||{}).textContent`);
  assert.strictEqual(await selName(), 'a.JPG');
  await press('ArrowUp'); assert.strictEqual(await selName(), 'E'); await press('ArrowUp'); assert.strictEqual(await selName(), 'B');
  await press('ArrowUp'); assert.strictEqual(await selName(), 'B', '到顶不越界');
  await press('ArrowDown'); await press('ArrowDown'); await waitFor(`(document.querySelector('#fileList li.sel .name')||{}).textContent==='a.JPG'`, '回到图片');
  await press('ArrowUp'); await press('ArrowUp'); await press('Enter'); await waitFor(`document.getElementById('curPath').textContent.endsWith('B')`, 'Enter 进入文件夹');
  assert.deepStrictEqual(await rows(), ['c.jpg'], 'B 里只显示图片（d.txt 被隐藏）');
  await press('Backspace'); await waitFor(`document.getElementById('curPath').textContent===${JSON.stringify(A)}`, 'Backspace 返回');
  assert.strictEqual(await ev("document.getElementById('fwd').disabled"), false);
  await shot('1-folder-window.png');

  // 2) ←/→ 与前进历史
  await click('fwd'); await waitFor(`document.getElementById('curPath').textContent.endsWith('B')`, '→ 回到 B');
  assert.strictEqual(await ev("document.getElementById('fwd').disabled"), true);
  await click('up'); await click('up'); await waitFor(`document.getElementById('curPath').textContent===${JSON.stringify(L)}`, '上两层');
  await click('fwd'); await waitFor(`document.getElementById('curPath').textContent===${JSON.stringify(A)}`, '→ 到 A');
  await click('fwd'); await waitFor(`document.getElementById('curPath').textContent.endsWith('B')`, '→ 到 B'); assert.strictEqual(await ev("document.getElementById('fwd').disabled"), true);
  await click('up'); await waitFor(`document.getElementById('curPath').textContent===${JSON.stringify(A)}`, 'A');
  await dbl('E'); await waitFor(`document.getElementById('curPath').textContent.endsWith('E')`, '双击进入 E');
  assert.strictEqual(await ev("document.getElementById('fwd').disabled"), true, '双击进入后前进历史被清空');
  await click('up'); await waitFor(`document.getElementById('curPath').textContent===${JSON.stringify(A)}`, 'A'); await click('fwd'); await waitFor(`document.getElementById('curPath').textContent.endsWith('E')`, '→ 到 E');
  await click('up'); await waitFor(`document.getElementById('curPath').textContent===${JSON.stringify(A)}`, 'A');
  await ev(`(async()=>{await openDir(${JSON.stringify(A)}); })()`); assert.strictEqual(await ev("document.getElementById('fwd').disabled"), false, '刷新同一文件夹不清空历史');
  await dbl('B'); await waitFor(`document.getElementById('curPath').textContent.endsWith('B')`, 'B'); await click('up'); await waitFor(`document.getElementById('curPath').textContent===${JSON.stringify(A)}`, 'A');

  // 3) 右键菜单项
  await ctx('B'); assert.deepStrictEqual(await menuBtns(), ['fmCopy', 'fmCut', 'fmPaste', 'fmRename'], '文件夹：复制/剪切/粘贴/重命名');
  assert.strictEqual(await ev("document.getElementById('fmPaste').disabled"), true, '剪贴板为空时粘贴置灰');
  await ev("document.body.dispatchEvent(new MouseEvent('mousedown', {bubbles:true}))"); await press('Escape');
  await ctx('n.jpg'); assert.deepStrictEqual(await menuBtns(), ['fmCopy', 'fmCut', 'fmPaste', 'fmRename', 'fmReveal'], '图片多一个「在文件夹中显示」');
  await press('Escape'); await ctx(null); assert.deepStrictEqual(await menuBtns(), ['fmPaste'], '空白处只有粘贴');
  await shot('2-blank-menu.png'); await press('Escape');

  // 4) 复制图片 → 粘贴到文件夹 E；再粘贴到当前文件夹（重名自动改名）
  await ctx('a.JPG'); await sleep(300); await click('fmCopy'); await waitFor(`document.getElementById('saved').textContent.includes('已复制')`, '已复制提示');
  await ctx('E'); assert.strictEqual(await ev("document.getElementById('fmPaste').disabled"), false); await click('fmPaste');
  await waitFor(`document.getElementById('saved').textContent.includes('已复制到「E」')`, '粘贴到 E');
  assert.ok(fs.existsSync(path.join(A, 'E', 'a.JPG'))); assert.strictEqual(sha(path.join(A, 'E', 'a.JPG')), shaA);
  await ctx('n.jpg'); await click('fmPaste'); await waitFor(`document.getElementById('saved').textContent.includes('自动改名')`, '重名改名');
  assert.ok(fs.existsSync(path.join(A, 'a (2).JPG'))); assert.strictEqual(sha(path.join(A, 'a (2).JPG')), shaA);
  await ctx('a.JPG'); await click('fmPaste'); await waitFor(`${liOf('a (3).JPG')}`, '再粘贴 → a (3).JPG');
  assert.deepStrictEqual((await ev(`api.info(${JSON.stringify(path.join(A, 'a (2).JPG'))})`)).tags, [], '副本不带笔记');
  assert.deepStrictEqual((await ev(`api.info(${JSON.stringify(aJ)})`)).tags, ['甲'], '原件笔记不变');

  // 5) 剪切图片 → 粘贴进文件夹 B：md 的 path 同步
  await ctx('a.JPG'); await click('fmCut'); await ctx('B'); await click('fmPaste');
  await waitFor(`document.getElementById('saved').textContent.includes('已移动到「B」')`, '移动到 B');
  assert.ok(!fs.existsSync(aJ)); const aNew = path.join(A, 'B', 'a.JPG'); assert.strictEqual(sha(aNew), shaA, '移动后字节一致');
  let md = mdOf('a.JPG'); assert.ok(md && md.text.includes(JSON.stringify(aNew)), md && md.text);
  assert.deepStrictEqual((await ev(`api.info(${JSON.stringify(aNew)})`)).tags, ['甲']);
  assert.ok(!(await rows()).includes('a.JPG'), '列表里已消失');

  // 6) 剪切文件夹 B → 粘贴进 E：递归更新 md
  await ctx('B'); await click('fmCut'); await ctx('E'); await click('fmPaste');
  await waitFor(`document.getElementById('saved').textContent.includes('已移动到「E」')`, 'B 移到 E');
  assert.ok(!fs.existsSync(path.join(A, 'B'))); const cNew = path.join(A, 'E', 'B', 'c.jpg'); assert.strictEqual(sha(cNew), shaC);
  md = mdOf('c.jpg'); assert.ok(md && md.text.includes(JSON.stringify(cNew)), md && md.text);
  assert.ok(mdOf('a.JPG').text.includes(JSON.stringify(path.join(A, 'E', 'B', 'a.JPG'))), '文件夹内另一张也同步');
  assert.ok(fs.existsSync(path.join(A, 'E', 'B', 'd.txt')), '文件夹里的非图片文件随文件夹一起走');
  assert.deepStrictEqual((await ev(`api.info(${JSON.stringify(cNew)})`)).tags, ['丙']);

  // 7) 重命名文件夹 E → E2、重命名有笔记的图片 n.jpg → renamed
  await ctx('E'); await click('fmRename'); await waitFor(`document.querySelector('#fileList input.rename')`, '重命名输入框');
  await ev(`(() => { const i = document.querySelector('#fileList input.rename'); i.value = 'E2'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  await waitFor(`${liOf('E2')}`, '文件夹改名'); assert.ok(fs.existsSync(path.join(A, 'E2', 'B', 'c.jpg')) && !fs.existsSync(path.join(A, 'E')));
  md = mdOf('c.jpg'); assert.ok(md.text.includes(JSON.stringify(path.join(A, 'E2', 'B', 'c.jpg'))), md.text);
  assert.deepStrictEqual((await ev(`api.info(${JSON.stringify(path.join(A, 'E2', 'B', 'c.jpg'))})`)).tags, ['丙']);
  await ctx('n.jpg'); await click('fmRename'); await waitFor(`document.querySelector('#fileList input.rename')`, '输入框2');
  await ev(`(() => { const i = document.querySelector('#fileList input.rename'); i.value = 'renamed'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  await waitFor(`${liOf('renamed.jpg')}`, '图片改名'); assert.ok(fs.existsSync(path.join(md ? A : A, 'renamed.jpg')));
  assert.ok(fs.existsSync(path.join(N, 'renamed.jpg.md')) && !fs.existsSync(path.join(N, 'n.jpg.md')), 'md 文件名随照片名改变');
  assert.ok(fs.readFileSync(path.join(N, 'renamed.jpg.md'), 'utf8').includes('file: "renamed.jpg"'));
  assert.deepStrictEqual((await ev(`api.info(${JSON.stringify(path.join(A, 'renamed.jpg'))})`)).tags, ['乙']);
  // 重命名重名被拒（文件夹改成已有的文件名 renamed.jpg）
  await ctx('E2'); await click('fmRename'); await waitFor(`document.querySelector('#fileList input.rename')`, '输入框3');
  await ev(`(() => { const i = document.querySelector('#fileList input.rename'); i.value = 'renamed.jpg'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  await waitFor(`window.__alerts.some(a => a.includes('已存在同名'))`, '重名被拒提示'); assert.ok(fs.existsSync(path.join(A, 'E2', 'B', 'c.jpg')), '重名时没有改动');
  await waitFor(`${liOf('E2')}`, '仍叫 E2');
  const alertsBefore = (await alerts()).length;

  // 8) 粘贴进自身 / 子孙 被拒
  await ctx('E2'); await click('fmCopy'); await ctx('E2'); await click('fmPaste');
  await waitFor(`window.__alerts.length > ${alertsBefore}`, '拒绝提示'); assert.ok((await alerts())[alertsBefore].includes('不能把文件夹粘贴到它自己'), (await alerts())[alertsBefore]);
  await dbl('E2'); await waitFor(`document.getElementById('curPath').textContent.endsWith('E2')`, '进入 E2');
  await ctx('B'); await click('fmCut'); await dbl('B'); await waitFor(`document.getElementById('curPath').textContent.endsWith('B')`, '进入 B');
  await ctx(null); await click('fmPaste'); await waitFor(`window.__alerts.length > ${alertsBefore + 1}`, '拒绝提示2'); assert.ok((await alerts())[alertsBefore + 1].includes('不能把文件夹粘贴到它自己'), (await alerts())[alertsBefore + 1]);
  assert.ok(fs.existsSync(path.join(A, 'E2', 'B', 'c.jpg')), '被拒后原位置未动');
  assert.deepStrictEqual(await ev('window.__pmErrors'), [], '全程无渲染错误');
  assert.strictEqual(sha(path.join(A, 'E2', 'B', 'c.jpg')), shaC); assert.strictEqual(sha(path.join(A, 'E2', 'B', 'a.JPG')), shaA);
  console.log('e2e-nav 通过');
}
main().then(() => { fs.rmSync(root, { recursive: true, force: true }); app.exit(0); }).catch((e) => { console.error(e); try { fs.rmSync(root, { recursive: true, force: true }); } catch {} app.exit(1); });
