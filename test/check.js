// 无界面检查：node test/check.js （需先用 make-images.py 生成 /tmp/pm-test/photos）
const fs = require('fs'), path = require('path'), assert = require('assert');
const notes = require('../src/notes'), sc = require('../src/scanner'), { wgs84ToGcj02, gcj02ToWgs84 } = require('../src/gcj');

const trashDir = '/tmp/pm-test/trash';
function resetTrash() { fs.rmSync(trashDir, { recursive: true, force: true }); fs.mkdirSync(trashDir, { recursive: true }); }
async function trash(p) {
  fs.mkdirSync(trashDir, { recursive: true });
  const dest = path.join(trashDir, path.basename(p) + '.' + Date.now() + '-' + Math.random().toString(16).slice(2));
  fs.renameSync(p, dest);
}

(async () => {
  const [lng, lat] = wgs84ToGcj02(116.4074, 39.9042); assert(Math.abs(lng - 116.4137) < 0.003 && Math.abs(lat - 39.9059) < 0.003, 'gcj');
  const [backLng, backLat] = gcj02ToWgs84(lng, lat);
  assert(Math.abs(backLng - 116.4074) < 2e-5 && Math.abs(backLat - 39.9042) < 2e-5, 'gcj inverse');

  // 手工位置优先于 EXIF
  const man = notes.effectiveLocation({ latitude: 31.2, longitude: 121.4, location_source: 'manual', address: '外滩' }, { lat: 39.9, lng: 116.4 });
  assert.strictEqual(man.source, 'manual'); assert.strictEqual(man.lat, 31.2); assert.strictEqual(man.address, '外滩');
  const ex = notes.effectiveLocation({ latitude: 31.2, longitude: 121.4 }, { lat: 39.9, lng: 116.4 });
  assert.strictEqual(ex.source, 'exif'); assert.strictEqual(ex.lat, 39.9);
  assert.ok(notes.shouldKeep({ tags: [], note: '', meta: { location_source: 'manual', latitude: 31.2, longitude: 121.4 } }), 'manual loc keeps md');

  const dir = process.argv[2] || '/tmp/pm-test/photos';
  const cache = {};
  const r = await sc.scan(dir, cache); const gps = Object.values(cache).filter((c) => c.lat !== undefined);
  console.log('扫描', r.all.length, '带GPS', gps.length); assert(gps.length === r.all.length - 1);

  notes.configure({ mode: 'sidecar', unifiedDir: '' });
  // 清掉上次测试留下的笔记
  fs.rmSync(path.join(dir, notes.SIDE), { recursive: true, force: true });
  resetTrash();

  const f = path.join(dir, 'IMG_北京_000.jpg');
  const meta = { taken: cache[f].taken, latitude: cache[f].lat, longitude: cache[f].lng, camera: cache[f].camera };
  let s = await notes.save(f, { tags: ['旅行', '北京'], note: '天安门\n第二行', meta }, trash);
  assert.strictEqual(s.trashed, false);
  const txt = fs.readFileSync(notes.mdPath(f), 'utf8'); console.log(txt);
  const b = notes.read(f); assert.deepStrictEqual(b.tags, ['旅行', '北京']); assert.strictEqual(b.note, '天安门\n第二行');

  // 清空笔记但仍有标签：保留 md
  s = await notes.save(f, { tags: ['旅行', '北京'], note: '', meta }, trash);
  assert.strictEqual(s.trashed, false); assert.ok(fs.existsSync(notes.findMd(f)));

  // 去掉最后一个标签且笔记为空：md 进回收站
  s = await notes.save(f, { tags: [], note: '', meta }, trash);
  assert.strictEqual(s.trashed, true, 'empty note+tags should trash md');
  assert.strictEqual(notes.findMd(f), null);
  assert.ok(fs.readdirSync(trashDir).length >= 1, 'trashed file exists');
  assert.ok(!fs.existsSync(path.join(dir, notes.SIDE, 'IMG_北京_000.jpg.md')));

  // 有手工 address 时即使笔记和标签都空也保留
  s = await notes.save(f, { tags: ['x'], note: 'n', meta: { ...meta, address: '北京市东城区' } }, trash);
  s = await notes.save(f, { tags: [], note: '', meta: { ...meta, address: '北京市东城区' } }, trash);
  assert.strictEqual(s.trashed, false);
  const kept = notes.read(f); assert.strictEqual(kept.meta.address, '北京市东城区');
  assert.ok(fs.existsSync(notes.findMd(f)));
  await notes.save(f, { tags: [], note: '', meta }, trash); // 去掉 address，应变空并回收
  assert.strictEqual(notes.findMd(f), null);

  // 统一文件夹 + 同名碰撞
  const uni = '/tmp/pm-test/unified-notes';
  const other = '/tmp/pm-test/other-album';
  fs.rmSync(uni, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
  fs.mkdirSync(other, { recursive: true });
  fs.copyFileSync(f, path.join(other, 'IMG_北京_000.jpg'));
  notes.configure({ mode: 'unified', unifiedDir: uni });
  // 1.1.1：统一文件夹不存在时不再默默新建
  await assert.rejects(() => notes.save(f, { tags: ['x'], note: 'n', meta }, trash), (e) => e.code === 'NOTES_DIR_MISSING');
  assert.ok(!fs.existsSync(uni), '不应在旧位置新建空文件夹');
  fs.mkdirSync(uni, { recursive: true });
  const f2 = path.join(other, 'IMG_北京_000.jpg');
  await notes.save(f, { tags: ['旅行'], note: 'A 目录', meta }, trash);
  await notes.save(f2, { tags: ['其他'], note: 'B 目录', meta }, trash);
  const p1 = notes.findMd(f), p2 = notes.findMd(f2);
  assert.ok(p1 && p2 && p1 !== p2, 'same basename, different md files');
  assert.ok(path.basename(p1) === 'IMG_北京_000.jpg.md' || path.basename(p2) === 'IMG_北京_000.jpg.md');
  assert.ok(/IMG_北京_000\.jpg\.[0-9a-f]{8}\.md$/.test(path.basename(p1)) || /IMG_北京_000\.jpg\.[0-9a-f]{8}\.md$/.test(path.basename(p2)));
  assert.strictEqual(notes.read(f).note, 'A 目录');
  assert.strictEqual(notes.read(f2).note, 'B 目录');
  const t1 = fs.readFileSync(p1, 'utf8'); const t2 = fs.readFileSync(p2, 'utf8');
  assert.ok(t1.includes('path: ') && t2.includes('path: '), 'path field present');
  assert.ok(notes.collectTags(dir).includes('旅行') && notes.collectTags(dir).includes('其他'), 'tags from whole unified store');

  // 按 path 查找：重读索引
  notes.configure({ mode: 'unified', unifiedDir: uni });
  assert.strictEqual(notes.read(f).note, 'A 目录');
  assert.strictEqual(notes.read(f2).tags[0], '其他');

  // 删除标签：作用范围为整个统一存储
  const n = await notes.removeTag(dir, '旅行', trash);
  assert.strictEqual(n, 1);
  assert.deepStrictEqual(notes.read(f).tags, []);
  assert.strictEqual(notes.read(f).note, 'A 目录'); // 还有笔记，文件保留
  assert.deepStrictEqual(notes.read(f2).tags, ['其他']);

  // 清空 A 的笔记：回收
  await notes.save(f, { tags: [], note: '', meta }, trash);
  assert.strictEqual(notes.findMd(f), null);

  // sidecar ↔ unified 迁移（当前打开目录）
  notes.configure({ mode: 'sidecar', unifiedDir: '' });
  fs.rmSync(path.join(dir, notes.SIDE), { recursive: true, force: true });
  const f3 = path.join(dir, 'IMG_北京_001.jpg');
  await notes.save(f3, { tags: ['迁移'], note: 'sidecar 原文', meta: { taken: cache[f3] && cache[f3].taken } }, trash);
  const oldMd = notes.findMd(f3);
  const planned = notes.planMove(dir, 'unified', uni);
  assert.ok(planned.some((it) => it.photo === f3 || path.basename(it.photo) === 'IMG_北京_001.jpg'));
  const mv = await notes.moveTo(dir, 'unified', uni, trash);
  assert.ok(mv.moved >= 1);
  assert.strictEqual(notes.getConfig().mode, 'unified');
  const after = notes.read(f3);
  assert.strictEqual(after.note, 'sidecar 原文');
  assert.deepStrictEqual(after.tags, ['迁移']);
  assert.ok(!fs.existsSync(oldMd), 'old sidecar file removed');
  assert.ok(fs.existsSync(notes.findMd(f3)));
  assert.ok(fs.readFileSync(notes.findMd(f3), 'utf8').includes('path: '));

  // 再迁回 sidecar
  const uniMd = notes.findMd(f3);
  await notes.moveTo(dir, 'sidecar', '', trash);
  assert.strictEqual(notes.getConfig().mode, 'sidecar');
  assert.strictEqual(notes.read(f3).note, 'sidecar 原文');
  assert.ok(notes.findMd(f3).includes(notes.SIDE));
  assert.ok(!fs.existsSync(uniMd), 'unified file removed after move back');

  // 只从单张照片移除标签，不影响其他照片
  notes.configure({ mode: 'sidecar', unifiedDir: '' });
  const fa = path.join(dir, 'IMG_上海_000.jpg'), fb = path.join(dir, 'IMG_上海_001.jpg');
  await notes.save(fa, { tags: ['夜景', '城市'], note: 'A', meta: {} }, trash);
  await notes.save(fb, { tags: ['夜景'], note: 'B', meta: {} }, trash);
  await notes.save(fa, { tags: ['城市'], note: 'A', meta: {} }, trash);
  assert.deepStrictEqual(notes.read(fa).tags, ['城市']);
  assert.deepStrictEqual(notes.read(fb).tags, ['夜景']);

  // 重命名：sidecar 同步 md 文件名
  const f4 = path.join(dir, 'IMG_北京_002.jpg');
  await notes.save(f4, { tags: ['改名'], note: 'rename me', meta: {} }, trash);
  const oldMd4 = notes.findMd(f4);
  const f4b = path.join(dir, 'IMG_北京_002_renamed.jpg');
  fs.renameSync(f4, f4b);
  notes.renamePhoto(f4, f4b);
  assert.ok(!fs.existsSync(oldMd4), 'old sidecar md removed');
  assert.ok(notes.findMd(f4b) && notes.findMd(f4b).endsWith('IMG_北京_002_renamed.jpg.md'));
  assert.strictEqual(notes.read(f4b).note, 'rename me');

  // 重命名：unified 更新 path 与 file
  notes.configure({ mode: 'unified', unifiedDir: uni });
  await notes.save(f4b, { tags: ['改名'], note: 'uni rename', meta: {} }, trash);
  const oldUni = notes.findMd(f4b);
  const f4c = path.join(dir, 'IMG_北京_002_again.jpg');
  fs.renameSync(f4b, f4c);
  notes.renamePhoto(f4b, f4c);
  const newUni = notes.findMd(f4c);
  assert.ok(newUni);
  assert.strictEqual(notes.read(f4c).note, 'uni rename');
  const uniTxt = fs.readFileSync(newUni, 'utf8');
  assert.ok(uniTxt.includes('IMG_北京_002_again.jpg'));
  assert.ok(uniTxt.includes('path: '));
  if (oldUni && oldUni !== newUni) assert.ok(!fs.existsSync(oldUni), 'old unified md removed');

  // CSS：长文件名应省略
  const css = fs.readFileSync(path.join(__dirname, '../src/style.css'), 'utf8');
  assert.ok(css.includes('text-overflow:ellipsis') || css.includes('text-overflow: ellipsis'), 'ellipsis in css');
  const html = fs.readFileSync(path.join(__dirname, '../src/index.html'), 'utf8');
  assert.ok(html.includes('打开图片') && html.includes('选择目录') && html.includes('从这张图片移除') && html.includes('从所有图片删除'));
  assert.ok(html.includes('tagHelpBtn') && html.includes('id="tagHelp"') && !html.includes('hint muted'), 'tag help popover, no always-visible hint');
  assert.ok(html.includes('清除手工位置') && html.includes('filter-wrap'));
  assert.ok(!html.includes('批量编辑') && !html.includes('batchDlg') && !html.includes('batchBtn') && !html.includes('fmBatch'), 'batch edit UI removed');
  const mainSrc = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  const preSrc = fs.readFileSync(path.join(__dirname, '../src/preload.js'), 'utf8');
  const rendSrc = fs.readFileSync(path.join(__dirname, '../src/renderer.js'), 'utf8');
  assert.ok(!mainSrc.includes("handle('batch-edit'") && !preSrc.includes('batchEdit') && !rendSrc.includes('openBatch'), 'batch-edit IPC/UI code removed');
  assert.ok(preSrc.includes('clearManualLocation') && rendSrc.includes('clearManualLocation'), 'single-photo clear manual location kept');
  assert.ok(css.includes('calc(100% + 6px)') && !css.includes('top:84px'), 'filter popover below button');

  // 手工位置写入 md 并覆盖读取
  notes.configure({ mode: 'sidecar', unifiedDir: '' });
  const f5 = path.join(dir, 'NOGPS_001.jpg');
  await notes.save(f5, { tags: ['手工'], note: '', meta: { latitude: 31.2304, longitude: 121.4737, location_source: 'manual', address: '上海' } }, trash);
  const txt5 = fs.readFileSync(notes.mdPath(f5), 'utf8');
  assert.ok(txt5.includes('location_source: "manual"') || txt5.includes("location_source: 'manual'") || txt5.includes('location_source: "manual"'));
  const loc5 = notes.effectiveLocation(notes.read(f5).meta, { lat: 1, lng: 2 });
  assert.strictEqual(loc5.source, 'manual'); assert.strictEqual(loc5.address, '上海');



  const preloadSrc = fs.readFileSync(path.join(__dirname, '../src/preload.js'), 'utf8');
  const preloadReqs = [...preloadSrc.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
  const badReqs = preloadReqs.filter((r) => r !== 'electron');
  assert.deepStrictEqual(badReqs, [], 'sandboxed preload may only require electron, got ' + preloadReqs.join(','));
  assert.ok(!preloadSrc.includes("require('./gcj')"), 'preload must not require ./gcj');
  const htmlSrc = fs.readFileSync(path.join(__dirname, '../src/index.html'), 'utf8');
  assert.ok(htmlSrc.includes('src="gcj.js"'), 'index.html must load gcj.js in the renderer');
  assert.ok(fs.readFileSync(path.join(__dirname, '../src/renderer.js'), 'utf8').includes('__pmReady'), 'renderer must set window.__pmReady');
  assert.ok(fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8').includes('PM_DIAG_RESULT'), 'main must support PM_DIAG');

  await require('./agent-check')({ srcPhotos: dir, trashRoot: path.dirname(trashDir) });

  assert.ok(html.includes('id="agentPanel"') && html.includes('id="agentBtn"') && html.includes('id="aiBaseUrl"') && html.includes('id="aiKey"') && html.includes('src="agent-ui.js"') && html.includes('type="password"'), 'agent UI + AI settings present');
  assert.ok(fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8').includes('hasAgentUi'), 'diag checks agent UI');
  console.log('OK');
})().catch((e) => { console.error(e); process.exit(1); });
