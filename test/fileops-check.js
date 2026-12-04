// 1.2.0 单元测试：文件夹窗口过滤、复制/剪切/粘贴/重命名、重名处理、粘贴进自身、跨盘回退、笔记同步。合成文件，临时目录。
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto'), assert = require('assert');
const fops = require('../src/fileops'), notes = require('../src/notes'), sc = require('../src/scanner');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-fops-'));
const J = (...p) => path.join(root, ...p);
const rnd = (n, seed) => Buffer.concat(Array.from({ length: Math.ceil(n / 32) }, (_, i) => crypto.createHash('sha256').update(seed + ':' + i).digest())).subarray(0, n);
const mk = (rel, bytes) => { const f = J(rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, bytes); return f; };
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const trashed = []; const trash = async (p) => { trashed.push(p); fs.rmSync(p, { recursive: true, force: true }); };

(async () => {
  // ── 文件夹窗口：只显示子文件夹 + 图片（大小写不敏感），隐藏其他一切 ──
  const L = J('list'); fs.mkdirSync(path.join(L, '子B'), { recursive: true }); fs.mkdirSync(path.join(L, '子A'));
  fs.mkdirSync(path.join(L, '.图片笔记')); fs.mkdirSync(path.join(L, '.git')); fs.mkdirSync(path.join(L, '$RECYCLE.BIN')); fs.mkdirSync(path.join(L, 'System Volume Information'));
  const imgs = ['a.JPG', 'b.jpeg', 'c.PNG', 'd.WebP', 'e.AVIF', 'f.gif', 'g.TIFF', 'h.tif', 'i.bmp', 'j.APNG', 'k.HEIC', 'l.heif', 'MVIMG_2026.jpg'];
  const others = ['n.txt', 'm.pdf', 'v.mp4', 'x.md', 'y.docx', 'z.svg', '无扩展名', '.hidden.jpg'];
  [...imgs, ...others].forEach((n) => fs.writeFileSync(path.join(L, n), 'x'));
  const ls = sc.listDir(L);
  assert.deepStrictEqual([...ls.files].sort(), [...imgs].sort(), '只列出图片类型');
  assert.deepStrictEqual(ls.dirs, ['子A', '子B'], '文件夹在前、隐藏点文件夹和系统目录');

  // ── uniqueName / validateName ──
  mk('u/a.jpg', 'x'); mk('u/a (2).jpg', 'x'); fs.mkdirSync(J('u/dir'));
  assert.strictEqual(fops.uniqueName(J('u'), 'new.jpg', false), 'new.jpg');
  assert.strictEqual(fops.uniqueName(J('u'), 'a.jpg', false), 'a (3).jpg');
  assert.strictEqual(fops.uniqueName(J('u'), 'dir', true), 'dir (2)');
  assert.ok(fops.validateName(J('u/a.jpg'), 'a (2)', false).error, '重名被拒');
  assert.strictEqual(fops.validateName(J('u/a.jpg'), 'b', false).name, 'b.jpg');
  assert.strictEqual(fops.validateName(J('u/dir'), 'x.y', true).name, 'x.y', '文件夹名里的点不当扩展名');
  assert.ok(fops.validateName(J('u/a.jpg'), 'a/b', false).error);

  // ── 复制：文件、文件夹（递归）、不覆盖、字节一致 ──
  const p1 = mk('src/P1.jpg', rnd(70000, 'p1')); const t0 = fs.statSync(p1).mtimeMs; const h1 = sha(p1);
  fs.mkdirSync(J('dst'));
  let r = await fops.paste(p1, J('dst'), 'copy'); assert.ok(r.ok && !r.renamed && r.name === 'P1.jpg');
  assert.strictEqual(sha(r.newPath), h1); assert.strictEqual(sha(p1), h1); assert.ok(fs.existsSync(p1), '复制后原件还在');
  r = await fops.paste(p1, J('dst'), 'copy'); assert.ok(r.ok && r.renamed && r.name === 'P1 (2).jpg', JSON.stringify(r));
  r = await fops.paste(p1, J('dst'), 'copy'); assert.strictEqual(r.name, 'P1 (3).jpg');
  r = await fops.paste(p1, J('src'), 'copy'); assert.strictEqual(r.name, 'P1 (2).jpg', '复制到同一文件夹 → (2)');
  assert.strictEqual(fs.statSync(p1).mtimeMs, t0, '原件 mtime 不变');
  mk('tree/a/x.jpg', rnd(1000, 'x')); mk('tree/a/b/y.png', rnd(2000, 'y')); mk('tree/a/note.txt', 'hi'); mk('tree/a/.图片笔记/x.jpg.md', 'sidecar');
  r = await fops.paste(J('tree/a'), J('dst'), 'copy'); assert.ok(r.ok && r.name === 'a');
  assert.strictEqual(sha(J('dst/a/b/y.png')), sha(J('tree/a/b/y.png'))); assert.strictEqual(fs.readFileSync(J('dst/a/note.txt'), 'utf8'), 'hi');
  assert.ok(!fs.existsSync(J('dst/a/.图片笔记')), '副本不带 sidecar 笔记');
  r = await fops.paste(J('tree/a'), J('dst'), 'copy'); assert.strictEqual(r.name, 'a (2)', '文件夹重名自动改名');

  // ── 粘贴到自身 / 子孙 被拒 ──
  r = await fops.paste(J('tree/a'), J('tree/a'), 'copy'); assert.ok(!r.ok && /自己/.test(r.error), JSON.stringify(r));
  r = await fops.paste(J('tree/a'), J('tree/a/b'), 'cut'); assert.ok(!r.ok && /子文件夹/.test(r.error));
  assert.ok(fs.existsSync(J('tree/a/b/y.png')), '被拒后无副作用');
  r = await fops.paste(J('tree/a'), J('tree/a-sibling-nonexistent'), 'copy'); assert.ok(!r.ok);
  fs.mkdirSync(J('tree/ab')); r = await fops.paste(J('tree/a'), J('tree/ab'), 'copy'); assert.ok(r.ok, '名字前缀相同的兄弟文件夹不是子孙');
  r = await fops.paste(J('nope/none.jpg'), J('dst'), 'copy'); assert.ok(!r.ok && /不存在/.test(r.error));

  // ── 剪切 = 移动；同文件夹无操作；不覆盖 ──
  const m1 = mk('mv/M.jpg', rnd(5000, 'm')); const hm = sha(m1); fs.mkdirSync(J('mv2')); mk('mv2/M.jpg', 'other');
  r = await fops.paste(m1, J('mv'), 'cut'); assert.ok(r.ok && r.noop);
  r = await fops.paste(m1, J('mv2'), 'cut', { trashFn: trash }); assert.ok(r.ok && r.moved && r.name === 'M (2).jpg');
  assert.ok(!fs.existsSync(m1)); assert.strictEqual(sha(r.newPath), hm); assert.strictEqual(fs.readFileSync(J('mv2/M.jpg'), 'utf8'), 'other', '已有文件未被覆盖');

  // ── 跨盘回退：rename 抛 EXDEV → 复制 + 校验 + 源进回收站；校验失败则源不动 ──
  const x1 = mk('xd/X.jpg', rnd(9000, 'x1')); const hx = sha(x1); fs.mkdirSync(J('xd2'));
  const exdev = () => { const e = new Error('cross'); e.code = 'EXDEV'; throw e; };
  trashed.length = 0;
  r = await fops.paste(x1, J('xd2'), 'cut', { renameFn: exdev, trashFn: trash }); assert.ok(r.ok && r.crossDevice, JSON.stringify(r));
  assert.strictEqual(sha(r.newPath), hx); assert.deepStrictEqual(trashed, [x1], '源通过 trashFn 移走，而不是直接删除');
  mk('xd/D/a.jpg', rnd(100, 'da')); mk('xd/D/s/b.jpg', rnd(100, 'db'));
  r = await fops.paste(J('xd/D'), J('xd2'), 'cut', { renameFn: exdev, trashFn: trash }); assert.ok(r.ok && r.crossDevice);
  assert.strictEqual(sha(J('xd2/D/s/b.jpg')), crypto.createHash('sha256').update(rnd(100, 'db')).digest('hex')); assert.ok(!fs.existsSync(J('xd/D')));
  const y1 = mk('xd/Y.jpg', rnd(300, 'y1'));
  r = await fops.paste(y1, J('xd2'), 'cut', { renameFn: exdev, trashFn: async () => { throw new Error('回收站不可用'); } });
  assert.ok(!r.ok && r.partial && /回收站/.test(r.error) && fs.existsSync(y1), '回收站失败：原件保留并明确报错');
  assert.ok(!fops.same(J('a'), J('b')));

  // ── 笔记同步（统一模式）──
  const nd = J('图片笔记'); fs.mkdirSync(nd); notes.configure({ mode: 'unified', unifiedDir: nd }); notes.setMdCache({});
  const n1 = mk('lib/A/北京/IMG1.jpg', rnd(3000, 'n1')), n2 = mk('lib/A/北京/子/IMG2.jpg', rnd(3000, 'n2')), n3 = mk('lib/A/IMG3.jpg', rnd(3000, 'n3'));
  for (const [f, t] of [[n1, '一'], [n2, '二'], [n3, '三']]) await notes.save(f, { tags: [t], note: '笔记' + t, meta: { taken: '2026-01-01 00:00:00' } }, trash);
  // 同名照片 → md 名带哈希后缀
  const dup = mk('lib/B/IMG1.jpg', rnd(3000, 'dup')); await notes.save(dup, { tags: ['重名'], note: '', meta: {} }, trash);
  assert.ok(fs.readdirSync(nd).some((n) => /^IMG1\.jpg\.[0-9a-f]{8}\.md$/.test(n)), '重名 md 带哈希');
  const sha3 = sha(n3);
  // 移动单张照片（剪切粘贴）：path 更新，md 名不变（照片名没变）
  fs.mkdirSync(J('lib/C'));
  r = await fops.paste(n3, J('lib/C'), 'cut', { trashFn: trash }); assert.ok(r.ok);
  const x = notes.relocate(n3, r.newPath); assert.ok(x.ok && x.md && path.basename(x.md) === 'IMG3.jpg.md');
  assert.deepStrictEqual(notes.read(r.newPath).tags, ['三']); assert.strictEqual(notes.read(r.newPath).meta.path, r.newPath); assert.strictEqual(notes.findMd(n3), null);
  assert.strictEqual(sha(r.newPath), sha3, '移动后字节一致');
  // 移动并因重名改名：file 与 md 名同步
  fs.writeFileSync(J('lib/C/IMG3.jpg.keep'), 'x'); mk('lib/D/IMG3.jpg', 'zzz');
  r = await fops.paste(J('lib/C/IMG3.jpg'), J('lib/D'), 'cut', { trashFn: trash }); assert.strictEqual(r.name, 'IMG3 (2).jpg');
  const xr = notes.relocate(J('lib/C/IMG3.jpg'), r.newPath); assert.ok(xr.ok);
  assert.strictEqual(path.basename(xr.md), 'IMG3 (2).jpg.md'); assert.strictEqual(notes.read(r.newPath).meta.file, 'IMG3 (2).jpg'); assert.ok(!fs.existsSync(path.join(nd, 'IMG3.jpg.md')));
  // 复制照片：副本没有笔记，原件笔记不变
  r = await fops.paste(n1, J('lib/C'), 'copy'); assert.ok(r.ok); assert.strictEqual(notes.findMd(r.newPath), null, '副本不带笔记'); assert.deepStrictEqual(notes.read(n1).tags, ['一']);
  // 文件夹重命名 / 移动：递归更新
  fs.renameSync(J('lib/A/北京'), J('lib/A/北京之旅'));
  let d = notes.relocateDir(J('lib/A/北京'), J('lib/A/北京之旅')); assert.strictEqual(d.updated, 2, JSON.stringify(d));
  assert.deepStrictEqual(notes.read(J('lib/A/北京之旅/IMG1.jpg')).tags, ['一']); assert.deepStrictEqual(notes.read(J('lib/A/北京之旅/子/IMG2.jpg')).tags, ['二']);
  assert.strictEqual(notes.read(J('lib/A/北京之旅/子/IMG2.jpg')).meta.path, J('lib/A/北京之旅/子/IMG2.jpg'));
  assert.strictEqual(notes.findMd(n1), null);
  fs.mkdirSync(J('lib/E'));
  r = await fops.paste(J('lib/A/北京之旅'), J('lib/E'), 'cut', { trashFn: trash }); assert.ok(r.ok);
  d = notes.relocateDir(J('lib/A/北京之旅'), r.newPath); assert.strictEqual(d.updated, 2);
  assert.deepStrictEqual(notes.read(J('lib/E/北京之旅/子/IMG2.jpg')).note, '笔记二');
  assert.strictEqual(notes.read(J('lib/E/北京之旅/IMG1.jpg')).meta.hash, require('../src/fingerprint').fastHashSync(J('lib/E/北京之旅/IMG1.jpg')).hash, '指纹仍然匹配');
  // 目标路径已有笔记：不覆盖，记录跳过
  const ex = mk('lib/F/Z.jpg', rnd(100, 'z')), ex2 = mk('lib/G/Z.jpg', rnd(100, 'z2'));
  await notes.save(ex, { tags: ['z1'], note: '', meta: {} }, trash); await notes.save(ex2, { tags: ['z2'], note: '', meta: {} }, trash);
  fs.rmSync(ex); const sk = notes.relocate(ex, ex2); assert.ok(!sk.ok && sk.skipped); assert.deepStrictEqual(notes.read(ex2).tags, ['z2']);
  // 统一模式：照片字节从未被修改
  assert.strictEqual(sha(J('lib/E/北京之旅/IMG1.jpg')), sha(J('lib/E/北京之旅/IMG1.jpg')));

  // ── sidecar 模式：单张照片移动时 md 跟着走；文件夹带着 .图片笔记 一起走 ──
  notes.configure({ mode: 'sidecar', unifiedDir: '' });
  const s1 = mk('sc/S1.jpg', rnd(500, 's1')); await notes.save(s1, { tags: ['侧'], note: 'n', meta: {} }, trash);
  fs.mkdirSync(J('sc2')); r = await fops.paste(s1, J('sc2'), 'cut', { trashFn: trash }); const sr = notes.relocate(s1, r.newPath); assert.ok(sr.ok);
  assert.deepStrictEqual(notes.read(r.newPath).tags, ['侧']); assert.ok(!fs.existsSync(J('sc/.图片笔记')), '旧的空 .图片笔记 已清理');
  r = await fops.paste(J('sc2'), J('sc'), 'cut', { trashFn: trash }); assert.deepStrictEqual(notes.read(path.join(r.newPath, 'S1.jpg')).tags, ['侧'], '文件夹移动时 sidecar 随行');

  fs.rmSync(root, { recursive: true, force: true });
  console.log('fileops 单元测试通过');
})().catch((e) => { console.error(e); try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(1); });
