// Electron 端到端测试（真实窗口，合成照片，隔离的 PM_USER_DATA）：
//   启动时笔记文件夹已被移动 → 提示并重新定位；照片被移到别的文件夹 → 确认后重新关联；不明确的情况只提示不处理。
// 运行：xvfb-run -a npx electron --no-sandbox test/e2e-relink.js <截图输出目录>
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto'), assert = require('assert');
const shotDir = process.argv[process.argv.length - 1];
fs.mkdirSync(shotDir, { recursive: true });
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-e2e-relink-'));
const ud = path.join(root, 'userdata'); fs.mkdirSync(ud);
const J = (...p) => path.join(root, ...p);
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 合成 JPEG（用 nativeImage 生成，内容各不相同）
function synth(file, i) {
  const { nativeImage } = require('electron');
  const w = 64, h = 48, buf = Buffer.alloc(w * h * 4);
  for (let k = 0; k < buf.length; k += 4) { buf[k] = (i * 37 + k) & 255; buf[k + 1] = (i * 91 + (k >> 3)) & 255; buf[k + 2] = (i * 17) & 255; buf[k + 3] = 255; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, nativeImage.createFromBitmap(buf, { width: w, height: h }).toJPEG(90));
}

async function main() {
  const A = J('照片库', '相册A'), B = J('照片库', '整理后'), C = J('照片库', '重复');
  const N0 = J('旧位置', '图片笔记'), N1 = J('照片库', '图片笔记');
  const photos = ['P1.jpg', 'P2.jpg', 'P3.jpg'].map((n, i) => { const f = path.join(A, n); synth(f, i + 1); return f; });
  // 用与应用相同的 notes 模块预先生成统一模式的笔记（合成数据）
  process.env.PM_USER_DATA = ud;
  const notes = require('../src/notes');
  fs.mkdirSync(N0, { recursive: true }); notes.configure({ mode: 'unified', unifiedDir: N0 }); notes.setMdCache({});
  await notes.save(photos[0], { tags: ['旅行'], note: '第一张的笔记', meta: {} }, async (p) => fs.unlinkSync(p));
  await notes.save(photos[1], { tags: ['美食'], note: '', meta: {} }, async (p) => fs.unlinkSync(p));
  const shas = Object.fromEntries(photos.map((p) => [p, sha(p)]));
  // 笔记文件夹在应用启动前就被移动了
  fs.mkdirSync(path.dirname(N1), { recursive: true }); fs.renameSync(N0, N1); fs.rmSync(path.dirname(N0), { recursive: true });
  fs.writeFileSync(path.join(ud, 'config.json'), JSON.stringify({ lastDir: A, knownTags: [], notesMode: 'unified', notesDir: N0 }));

  require('../src/main.js');
  await app.whenReady();
  while (!BrowserWindow.getAllWindows().length) await sleep(100);
  const w = BrowserWindow.getAllWindows()[0]; const ev = (s) => w.webContents.executeJavaScript(s);
  const waitFor = async (expr, label, ms = 15000) => { const t0 = Date.now(); for (;;) { if (await ev(expr)) return; if (Date.now() - t0 > ms) throw new Error('超时：' + label); await sleep(100); } };
  const shot = async (n) => fs.writeFileSync(path.join(shotDir, n), (await w.webContents.capturePage()).toPNG());
  const vis = (id) => `!document.getElementById('${id}').hidden`;
  await waitFor('window.__pmReady', 'ready');
  assert.deepStrictEqual(await ev('window.__pmErrors'), [], '启动无错误');

  // 1) 启动时笔记文件夹缺失：提示 + 横幅 + 建议位置；不新建空文件夹
  await waitFor(vis('notesMissingDlg'), '丢失提示');
  assert.ok(await ev(vis('notesBanner')), '横幅可见'); assert.strictEqual(await ev('window.__pmNotesMissing'), true);
  assert.ok((await ev("document.getElementById('nmOld').textContent")).includes(N0));
  const sugText = await ev("document.getElementById('nmSuggest').innerText"); assert.ok(sugText.includes(N1) && sugText.includes('2 个笔记'), sugText);
  assert.ok(!fs.existsSync(N0) && !fs.existsSync(path.dirname(N0)), '没有在旧位置新建文件夹');
  await shot('1-notes-missing.png');
  // 缺失时保存被拒绝，且不会新建文件夹
  const sv = await ev(`api.save(${JSON.stringify(photos[2])}, ['x'], 'n')`); assert.strictEqual(sv.ok, false); assert.strictEqual(sv.notesMissing, true);
  assert.ok(!fs.existsSync(N0), '保存被拒后也没有新建旧文件夹');
  // 暂不处理 → 关闭弹窗但横幅保留
  await ev("document.getElementById('nmLater').click()"); assert.ok(await ev(vis('notesBanner')));
  // 点横幅重新打开，使用建议位置（用户确认）
  await ev("document.getElementById('nmBannerBtn').click()"); await waitFor(vis('notesMissingDlg'), '再次打开');
  await ev("document.querySelector('#nmSuggest button').click()");
  await waitFor('!document.getElementById("notesMissingDlg").hidden === false && !!document.getElementById("notesBanner").hidden', '重新定位完成');
  const cfg = JSON.parse(fs.readFileSync(path.join(ud, 'config.json'), 'utf8')); assert.strictEqual(cfg.notesDir, N1, 'config 已指向新位置');
  const i1 = await ev(`api.info(${JSON.stringify(photos[0])})`); assert.deepStrictEqual(i1.tags, ['旅行']); assert.strictEqual(i1.note, '第一张的笔记');
  assert.ok(!fs.existsSync(N0), '旧位置仍不存在');
  // 现在保存可以写
  assert.strictEqual((await ev(`api.save(${JSON.stringify(photos[2])}, ['风景'], '')`)).ok, true);
  await shot('2-relocated.png');

  // 2) md 被挪进子文件夹后仍能读到
  fs.mkdirSync(path.join(N1, '归档'), { recursive: true });
  const mdName = fs.readdirSync(N1).find((n) => n.startsWith('P2.jpg')); fs.renameSync(path.join(N1, mdName), path.join(N1, '归档', mdName));
  await ev(`openDir(${JSON.stringify(A)})`);
  assert.deepStrictEqual((await ev(`api.info(${JSON.stringify(photos[1])})`)).tags, ['美食'], 'md 在子文件夹里也能找到');
  assert.ok(!await ev(vis('relinkDlg')), '没有失联项时不弹窗');

  // 3) 照片被移到别的文件夹 → 弹出确认列表，确认前不写入
  const P1new = path.join(B, 'P1.jpg'); fs.mkdirSync(B, { recursive: true }); fs.renameSync(photos[0], P1new);
  const P2new = path.join(B, '换了名字.jpg'); fs.renameSync(photos[1], P2new);
  const mdP1 = fs.readdirSync(N1).find((n) => n.startsWith('P1.jpg')); const mdP1Before = fs.readFileSync(path.join(N1, mdP1), 'utf8');
  await ev(`openDir(${JSON.stringify(B)})`); await waitFor(vis('relinkDlg'), '重新关联弹窗');
  const dlg = await ev("document.getElementById('relinkStrong').innerText");
  assert.ok(dlg.includes(photos[0]) && dlg.includes(P1new) && dlg.includes(P2new) && dlg.includes(photos[1]), dlg);
  assert.strictEqual(fs.readFileSync(path.join(N1, mdP1), 'utf8'), mdP1Before, '确认前 md 未改');
  assert.deepStrictEqual((await ev(`api.info(${JSON.stringify(P1new)})`)).tags, [], '确认前新路径没有笔记');
  await shot('3-relink-dialog.png');
  await ev("document.getElementById('relinkOk').click()"); await waitFor('document.getElementById("relinkDlg").hidden', '确认后关闭');
  const i2 = await ev(`api.info(${JSON.stringify(P1new)})`); assert.deepStrictEqual(i2.tags, ['旅行']); assert.strictEqual(i2.note, '第一张的笔记');
  assert.deepStrictEqual((await ev(`api.info(${JSON.stringify(P2new)})`)).tags, ['美食']);
  assert.ok(fs.readFileSync(path.join(N1, mdP1), 'utf8').includes(JSON.stringify(P1new)), 'md 的 path 已更新');
  await waitFor(`document.querySelectorAll('#fileList li .badge').length>0 && [...document.querySelectorAll('#fileList li .badge')].some(b=>b.textContent.includes('🏷'))`, '列表标签徽标');
  assert.ok((await ev('document.getElementById("saved").textContent')).includes('已重新关联'));
  assert.ok(!await ev(vis('relinkDlg')));
  await ev(`openDir(${JSON.stringify(B)})`); await sleep(800); assert.ok(!await ev(vis('relinkDlg')), '关联后不再提示');

  // 4) 不明确：两张相同内容的照片争同一份笔记
  const T = path.join(A, 'T.jpg'); synth(T, 9);
  await ev(`api.save(${JSON.stringify(T)}, ['重复'], '')`);
  const mdT = fs.readdirSync(N1).find((n) => n.startsWith('T.jpg')); const mdTBefore = fs.readFileSync(path.join(N1, mdT), 'utf8');
  fs.mkdirSync(C, { recursive: true }); fs.copyFileSync(T, path.join(C, 'T1.jpg')); fs.copyFileSync(T, path.join(C, 'T2.jpg')); fs.unlinkSync(T);
  await ev(`openDir(${JSON.stringify(C)})`); await waitFor(vis('relinkDlg'), '不明确提示');
  assert.ok(await ev("document.getElementById('relinkOk').hidden"), '没有可一键确认项');
  assert.ok(await ev('!document.getElementById("relinkAmbWrap").hidden'), '不明确区域可见');
  const amb = await ev("document.getElementById('relinkAmb').innerText"); assert.ok(amb.includes('T1.jpg') && amb.includes('T2.jpg') && amb.includes('无法判断'), amb);
  await shot('4-ambiguous.png');
  await ev("document.getElementById('relinkLater').click()");
  assert.strictEqual(fs.readFileSync(path.join(N1, mdT), 'utf8'), mdTBefore, '不明确时不改 md');

  // 5) 照片文件始终未被修改
  assert.strictEqual(sha(P1new), shas[photos[0]]); assert.strictEqual(sha(P2new), shas[photos[1]]); assert.strictEqual(sha(photos[2]), shas[photos[2]]);
  assert.deepStrictEqual(await ev('window.__pmErrors'), [], '全程无渲染错误');
  console.log('e2e-relink 通过');
}
main().then(() => { fs.rmSync(root, { recursive: true, force: true }); app.exit(0); }).catch((e) => { console.error(e); try { fs.rmSync(root, { recursive: true, force: true }); } catch {} app.exit(1); });
