// 1.1.1 单元测试：指纹、照片被移动后重新关联、md 被挪进子文件夹、笔记文件夹被移动、不明确/弱匹配。
// 运行：node test/relink-check.js   （全部使用临时目录里随机生成的“合成照片”，不碰任何真实文件）
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto'), assert = require('assert');
const notes = require('../src/notes'), fpr = require('../src/fingerprint');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-relink-'));
const J = (...p) => path.join(root, ...p);
const mk = (rel, bytes) => { const f = J(rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, bytes); return f; };
const rnd = (n, seed) => crypto.createHash('sha256').update('seed' + seed).digest().length && Buffer.concat(Array.from({ length: Math.ceil(n / 32) }, (_, i) => crypto.createHash('sha256').update(seed + ':' + i).digest())).subarray(0, n);
const trash = async (p) => fs.unlinkSync(p);
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const fresh = () => { const d = J('图片笔记'); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); notes.configure({ mode: 'unified', unifiedDir: d }); notes.setMdCache({}); return d; };

(async () => {
  // ── 指纹 ──
  const a = mk('相册A/IMG_1.jpg', rnd(300000, 'a'));
  const a2 = mk('拷贝/IMG_1.jpg', fs.readFileSync(a));
  const b = mk('相册A/IMG_2.jpg', rnd(300000, 'b'));
  assert.strictEqual(fpr.fastHashSync(a).hash, fpr.fastHashSync(a2).hash, '同内容同指纹（与路径无关）');
  assert.notStrictEqual(fpr.fastHashSync(a).hash, fpr.fastHashSync(b).hash);
  assert.strictEqual(fpr.fastHashSync(a).size, 300000);
  assert.ok(fpr.fastHashSync(mk('tiny.jpg', Buffer.alloc(0))).hash.startsWith('fp1:'), '空文件也能算');

  // patchFrontmatter：只改指定行，保留正文/自定义字段/CRLF
  const txt = '---\r\nfile: "x.jpg"\r\npath: "/a/x.jpg"\r\ncustom: "保留"\r\ntags: ["t"]\r\n---\r\n\r\n正文 路径 path: 不动\r\n';
  const p1 = fpr.patchFrontmatter(txt, { path: fpr.q('/b/x.jpg'), size: '5', hash: fpr.q('fp1:z') });
  assert.ok(p1.includes('path: "/b/x.jpg"') && p1.includes('custom: "保留"') && p1.includes('正文 路径 path: 不动') && p1.includes('\r\nsize: 5\r\nhash: "fp1:z"\r\ntags:'), p1);
  assert.strictEqual(fpr.patchFrontmatter('没有 frontmatter', { a: '1' }), '没有 frontmatter');

  // ── 保存时写指纹，且不改照片 ──
  let nd = fresh();
  const mtimeBefore = fs.statSync(a).mtimeMs, shaBefore = sha(a);
  await notes.save(a, { tags: ['旅行'], note: '第一张', meta: { taken: '2026-05-01 10:00:00' } }, trash);
  const mdA = notes.findMd(a); assert.ok(mdA);
  const rd = notes.read(a); assert.strictEqual(rd.meta.size, 300000); assert.strictEqual(rd.meta.hash, fpr.fastHashSync(a).hash);
  assert.ok(!notes.shouldKeep({ tags: [], note: '', meta: { size: 1, hash: 'x', path: 'p', file: 'f' } }), '指纹字段不应让空笔记被保留');
  assert.strictEqual(fs.statSync(a).mtimeMs, mtimeBefore); assert.strictEqual(sha(a), shaBefore, '照片未被修改');

  // ── 照片被移动到别的文件夹 → 强匹配 → 确认后重新关联 ──
  await notes.save(b, { tags: ['风景'], note: '第二张', meta: {} }, trash);
  const newDir = J('整理后/北京');
  const a3 = path.join(newDir, 'IMG_1.jpg'); fs.mkdirSync(newDir, { recursive: true }); fs.renameSync(a, a3);
  assert.strictEqual(notes.findMd(a3), null, '移动后当前路径找不到 md');
  let r = await notes.findRelinks([a3]);
  assert.strictEqual(r.strong.length, 1, JSON.stringify(r)); assert.strictEqual(r.weak.length + r.ambiguous.length, 0);
  assert.strictEqual(r.strong[0].oldPath, a); assert.strictEqual(r.strong[0].newPath, a3);
  assert.strictEqual(notes.read(a3).tags.length, 0, '确认前不写入');
  assert.ok(fs.readFileSync(mdA, 'utf8').includes(JSON.stringify(a)), '确认前 md 未改');
  const ap = await notes.applyRelinks([{ md: r.strong[0].md, newPath: a3 }]);
  assert.strictEqual(ap.done.length, 1, JSON.stringify(ap));
  assert.deepStrictEqual(notes.read(a3).tags, ['旅行']); assert.strictEqual(notes.read(a3).note, '第一张');
  assert.strictEqual(notes.read(a3).meta.path, a3); assert.strictEqual(notes.read(a3).meta.taken, '2026-05-01 10:00:00');
  assert.strictEqual(notes.findMd(a), null, '旧路径不再关联');
  assert.deepStrictEqual((await notes.findRelinks([a3])), { strong: [], weak: [], ambiguous: [] }, '已关联后不再提示');
  // 改名 + 移动：文件名不同但内容相同，仍是强匹配
  const b2 = J('整理后/风景/DSC_换名.jpg'); fs.mkdirSync(path.dirname(b2), { recursive: true }); fs.renameSync(b, b2);
  r = await notes.findRelinks([b2]); assert.strictEqual(r.strong.length, 1, '改名后也能靠指纹找回'); await notes.applyRelinks([{ md: r.strong[0].md, newPath: b2 }]);
  assert.strictEqual(notes.read(b2).meta.file, 'DSC_换名.jpg'); assert.deepStrictEqual(notes.read(b2).tags, ['风景']);
  // 应用前再次校验：照片内容与指纹不符 → 拒绝
  const fake = mk('假的/IMG_3.jpg', rnd(1000, 'fake')); await notes.save(fake, { tags: ['x'], note: '', meta: {} }, trash);
  const fake2 = mk('假的2/IMG_3.jpg', rnd(1000, 'other')); fs.unlinkSync(fake);
  const bad = await notes.applyRelinks([{ md: notes.findMd(fake2) || [...fs.readdirSync(nd)].map((n) => path.join(nd, n)).find((x) => x.includes('IMG_3')), newPath: fake2 }]);
  assert.strictEqual(bad.done.length, 0); assert.ok(/不一致/.test(bad.failed[0].error), JSON.stringify(bad));

  // ── 不明确：两份相同内容的照片 + 一个 orphan md ──
  nd = fresh();
  const o = mk('src/IMG_9.jpg', rnd(5000, 'dup')); await notes.save(o, { tags: ['dup'], note: 'n', meta: {} }, trash);
  const c1 = mk('x1/IMG_9.jpg', fs.readFileSync(o)), c2 = mk('x2/IMG_9.jpg', fs.readFileSync(o)); fs.unlinkSync(o);
  r = await notes.findRelinks([c1]); assert.strictEqual(r.strong.length, 1, '只有一张候选时可确认');
  r = await notes.findRelinks([c1, c2]);
  assert.strictEqual(r.strong.length, 0); assert.strictEqual(r.ambiguous.length, 2, '两张相同照片抢同一个 md → 都不确认'); assert.ok(r.ambiguous[0].reason);
  // 两个 orphan md 指纹相同（重复照片各有一份笔记）
  nd = fresh();
  const d1 = mk('d1/P.jpg', rnd(4000, 'same')), d2 = mk('d2/P.jpg', fs.readFileSync(d1));
  await notes.save(d1, { tags: ['一'], note: '', meta: {} }, trash); await notes.save(d2, { tags: ['二'], note: '', meta: {} }, trash);
  fs.unlinkSync(d1); fs.unlinkSync(d2); const d3 = mk('d3/P.jpg', rnd(4000, 'same') );
  r = await notes.findRelinks([d3]); assert.strictEqual(r.strong.length, 0); assert.strictEqual(r.ambiguous.length, 1); assert.strictEqual(r.ambiguous[0].candidates.length, 2);
  assert.strictEqual((await notes.applyRelinks([])).done.length, 0);

  // ── 弱匹配：老 md 没有指纹；仅同名 ──
  nd = fresh();
  const legacyPhoto = mk('旧/老.jpg', rnd(2000, 'legacy'));
  fs.writeFileSync(path.join(nd, '老.jpg.md'), '---\nfile: "老.jpg"\npath: ' + JSON.stringify(legacyPhoto) + '\ntags: ["老"]\n---\n\n老笔记\n');
  fs.unlinkSync(legacyPhoto);
  const moved = mk('新/老.jpg', rnd(2000, 'legacy')); const diffName = mk('新/别的名字.jpg', rnd(2000, 'legacy'));
  r = await notes.findRelinks([moved, diffName]);
  assert.strictEqual(r.strong.length, 0, '没有指纹不能算强匹配'); assert.strictEqual(r.weak.length, 1); assert.strictEqual(r.weak[0].newPath, moved); assert.ok(/指纹/.test(r.weak[0].reason));
  assert.ok(!r.weak.concat(r.ambiguous).some((x) => x.newPath === diffName), '名字都不同则不提示');
  // 照片被编辑过（指纹不一致但同名同大小）
  nd = fresh();
  const e0 = mk('e/E.jpg', rnd(6000, 'e0')); await notes.save(e0, { tags: ['e'], note: '', meta: {} }, trash); fs.unlinkSync(e0);
  const e1 = mk('e2/E.jpg', rnd(6000, 'e1'));
  r = await notes.findRelinks([e1]); assert.strictEqual(r.strong.length, 0); assert.strictEqual(r.weak.length, 1); assert.ok(/编辑/.test(r.weak[0].reason));
  const wr = await notes.applyRelinks([{ md: r.weak[0].md, newPath: e1, weak: true }]); assert.strictEqual(wr.done.length, 1, '弱匹配经用户逐条确认后可关联');
  assert.strictEqual(notes.read(e1).meta.hash, fpr.fastHashSync(e1).hash, '确认后指纹更新为现在这张');

  // ── 老 md 懒补指纹（照片仍在原路径），且只改 md 两行 ──
  nd = fresh();
  const l = mk('lazy/L.jpg', rnd(3000, 'lazy'));
  const legacyText = '---\nfile: "L.jpg"\npath: ' + JSON.stringify(l) + '\ncamera: "X"\ntags: ["懒"]\n---\n\n我的笔记\n';
  fs.writeFileSync(path.join(nd, 'L.jpg.md'), legacyText);
  const lsha = sha(l);
  const bf = await notes.backfillFingerprints(); assert.strictEqual(bf.updated, 1);
  const nt = fs.readFileSync(path.join(nd, 'L.jpg.md'), 'utf8');
  assert.ok(nt.includes('size: 3000') && nt.includes('hash: "fp1:') && nt.includes('camera: "X"') && nt.endsWith('我的笔记\n'), nt);
  assert.strictEqual(sha(l), lsha); assert.strictEqual((await notes.backfillFingerprints()).updated, 0, '已有指纹的不重复写');
  // 补完指纹后，照片被移走 → 强匹配
  const l2 = mk('lazy2/改名后.jpg', fs.readFileSync(l)); fs.unlinkSync(l);
  r = await notes.findRelinks([l2]); assert.strictEqual(r.strong.length, 1);

  // ── md 被挪进子文件夹，仍能找到（递归扫描）──
  nd = fresh();
  const s1 = mk('s/S.jpg', rnd(2500, 's')); await notes.save(s1, { tags: ['子'], note: '', meta: {} }, trash);
  const mdS = notes.findMd(s1); fs.mkdirSync(path.join(nd, '归档/2026'), { recursive: true });
  const mdS2 = path.join(nd, '归档/2026', path.basename(mdS)); fs.renameSync(mdS, mdS2);
  assert.strictEqual(notes.findMd(s1), mdS2, '挪进子文件夹后仍能关联'); assert.deepStrictEqual(notes.read(s1).tags, ['子']);
  assert.ok(notes.collectTags('').includes('子'));
  await notes.save(s1, { tags: ['子', '二'], note: '', meta: {} }, trash);
  assert.strictEqual(notes.findMd(s1), mdS2, '再次保存写回原位置，不新建重复 md'); assert.ok(!fs.existsSync(mdS));

  // ── 「图片笔记」文件夹被移动 ──
  nd = fresh();
  const m1 = mk('m/M1.jpg', rnd(2200, 'm1')), m2 = mk('m/M2.jpg', rnd(2200, 'm2'));
  await notes.save(m1, { tags: ['甲'], note: '甲笔记', meta: {} }, trash); await notes.save(m2, { tags: ['乙'], note: '', meta: {} }, trash);
  notes.refreshIndex();
  const movedNotes = J('整理后/图片笔记'); fs.mkdirSync(path.dirname(movedNotes), { recursive: true }); fs.renameSync(nd, movedNotes);
  assert.ok(notes.notesDirMissing(), '旧位置不存在 → 视为丢失');
  assert.strictEqual(notes.findMd(m1), null);
  await assert.rejects(() => notes.save(m1, { tags: ['甲'], note: 'x', meta: {} }, trash), (e) => e.code === 'NOTES_DIR_MISSING');
  assert.ok(!fs.existsSync(nd), '不会在旧位置新建空文件夹');
  assert.deepStrictEqual(await notes.applyRelinks([]).catch((e) => e.code), 'NOTES_DIR_MISSING');
  const sug = notes.suggestNotesDirs(nd, J('整理后/北京'));
  assert.strictEqual(sug.length, 1, JSON.stringify(sug)); assert.strictEqual(sug[0].dir, movedNotes); assert.strictEqual(sug[0].mdCount, 2);
  assert.strictEqual(notes.suggestNotesDirs(nd, J('完全无关')).length, 0, '找不到就不建议');
  // 用户确认新位置后：照片没动，path 仍有效，关联自动恢复
  notes.configure({ mode: 'unified', unifiedDir: movedNotes });
  assert.ok(!notes.notesDirMissing()); assert.deepStrictEqual(notes.read(m1).tags, ['甲']); assert.strictEqual(notes.read(m1).note, '甲笔记');
  assert.deepStrictEqual(notes.collectTags('').sort(), ['乙', '甲']);
  // 笔记文件夹移动 + 照片也移动：两个问题叠加
  const m1n = mk('另一个盘/M1.jpg', fs.readFileSync(m1)); fs.unlinkSync(m1);
  r = await notes.findRelinks([m1n]); assert.strictEqual(r.strong.length, 1); await notes.applyRelinks([{ md: r.strong[0].md, newPath: m1n }]);
  assert.deepStrictEqual(notes.read(m1n).tags, ['甲']);

  // ── 性能：3000 个 md / 照片，缓存后重扫很快；大小不同的照片不会被计算指纹 ──
  nd = fresh();
  const big = J('big'); fs.mkdirSync(big, { recursive: true });
  const files = [];
  for (let i = 0; i < 3000; i++) { const f = path.join(big, 'P' + i + '.jpg'); fs.writeFileSync(f, rnd(200 + (i % 50), 'p' + i)); files.push(f); }
  let t0 = Date.now(); for (const f of files) fs.writeFileSync(path.join(nd, path.basename(f) + '.md'), '---\nfile: ' + JSON.stringify(path.basename(f)) + '\npath: ' + JSON.stringify(f) + '\ntags: ["b"]\n---\n\n');
  notes.setMdCache({}); t0 = Date.now(); notes.refreshIndex(); const cold = Date.now() - t0;
  t0 = Date.now(); notes.refreshIndex(); const warm = Date.now() - t0;
  t0 = Date.now(); const bfr = await notes.backfillFingerprints(); const bft = Date.now() - t0;
  assert.strictEqual(bfr.updated, 3000);
  const newDirBig = J('big2'); fs.mkdirSync(newDirBig); const mv = files.slice(0, 300).map((f) => { const n = path.join(newDirBig, path.basename(f)); fs.renameSync(f, n); return n; });
  let hashed = 0; t0 = Date.now();
  r = await notes.findRelinks(mv, { hashOf: (f) => { hashed++; return fpr.fastHashSync(f); } }); const ft = Date.now() - t0;
  assert.strictEqual(r.strong.length, 300, '300 张被移走的照片全部找回'); assert.ok(hashed <= 300 * 12, '只对大小相同的候选算指纹，hashed=' + hashed);
  const res = await notes.applyRelinks(r.strong.map((x) => ({ md: x.md, newPath: x.newPath }))); assert.strictEqual(res.done.length, 300);
  console.log(`性能(3000 md)：冷索引 ${cold}ms，热索引 ${warm}ms，补指纹 ${bft}ms，找回 300 张 ${ft}ms（算指纹 ${hashed} 次）`);
  assert.ok(warm < 1500 && cold < 8000, '索引耗时');

  fs.rmSync(root, { recursive: true, force: true });
  console.log('relink 单元测试通过');
})().catch((e) => { console.error(e); try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(1); });
