// AI 助手工具层 / 待确认清单 / SSE / 错误处理 / Key 存储 的测试。全部使用 mock 模型，不访问网络。
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert'), crypto = require('crypto');
const notes = require('../src/notes'), sc = require('../src/scanner');
const A = require('../src/agent'), aiconfig = require('../src/aiconfig');

const sha = (f) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');
const KEY = 'sk-test-SECRET-1234567890';

function sseResponse(events, status = 200, chunk = 7) {
  const text = events.map((e) => (e === '[DONE]' ? 'data: [DONE]\n\n' : 'data: ' + JSON.stringify(e) + '\n\n')).join('');
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += chunk) c.enqueue(bytes.slice(i, i + chunk)); c.close(); } });
  return new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } });
}
const textTurn = (s) => () => sseResponse([...s.match(/[\s\S]{1,3}/g).map((p) => ({ choices: [{ delta: { content: p } }] })), { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]']);
const toolTurn = (name, args, id = 'call_1') => () => {
  const a = JSON.stringify(args); const h = Math.ceil(a.length / 2);
  return sseResponse([{ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: a.slice(0, h) } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: a.slice(h) } }] }, finish_reason: 'tool_calls' }] }, '[DONE]']);
};
function scripted(turns, log = []) {
  let i = 0;
  const f = async (url, init) => {
    if (init.signal && init.signal.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
    log.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const t = turns[Math.min(i, turns.length - 1)]; i++; return t();
  };
  f.log = log; return f;
}

module.exports = async function run({ srcPhotos, trashRoot }) {
  // ---------- 准备：把测试图复制到临时目录，避免污染
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-agent-'));
  const dir = path.join(work, 'photos'); fs.mkdirSync(dir);
  const names = fs.readdirSync(srcPhotos).filter((n) => sc.isImg(n)).sort().slice(0, 14);
  for (const n of names) fs.copyFileSync(path.join(srcPhotos, n), path.join(dir, n));
  const hashes = Object.fromEntries(names.map((n) => [n, sha(path.join(dir, n))]));
  const trashDir = path.join(trashRoot, 'agent'); fs.rmSync(trashDir, { recursive: true, force: true }); fs.mkdirSync(trashDir, { recursive: true });
  const trashFn = async (p) => { fs.renameSync(p, path.join(trashDir, path.basename(p) + '.' + Math.random().toString(16).slice(2))); };
  notes.configure({ mode: 'sidecar', unifiedDir: '' });
  const cache = {}; await sc.scan(dir, cache);
  const known = [];
  const photoInfo = (file) => { const n = notes.read(file); const c = cache[file] || {}; const loc = notes.effectiveLocation(n.meta, c);
    return { path: file, name: path.basename(file), tags: n.tags, note: n.note, taken: c.taken || n.meta.taken || '', lat: loc ? loc.lat : undefined, lng: loc ? loc.lng : undefined, address: (loc && loc.address) || '', locationSource: loc ? loc.source : '', camera: c.camera || n.meta.camera || '' }; };
  let sel = names[0]; const uiActions = [];
  const agent = A.createAgent({ notes, sc, getCache: () => cache, photoInfo, trashFn, saveCache() {}, addKnownTags: (t) => known.push(...t), getContext: () => ({ dir, sel }), emitUi: (a) => uiActions.push(a) });
  const cfg = { baseUrl: 'https://api.deepseek.com/', apiKey: KEY, model: 'deepseek-chat', temperature: 0.3 };
  const turn = async (turns, text) => { const events = [], history = []; const f = scripted(turns); await agent.runTurn({ history, userText: text, cfg, emit: (e) => events.push(e), fetchImpl: f, signal: new AbortController().signal }); return { events, history, f }; };

  // ---------- 1) SSE 分块解析 + 只读工具直接执行 + 写操作只进清单
  const some = names.slice(0, 3);
  const r1 = await turn([toolTurn('search_photos', { name_contains: '上海', limit: 3 }), toolTurn('add_tags', { files: some, tags: ['旅行', '  ', '北京游'] }, 'call_2'), textTurn('好的，已把改动加入待确认清单。')], '给前三张加标签');
  assert.strictEqual(r1.f.log.length, 3, '3 次模型请求');
  assert.strictEqual(r1.f.log[0].url, 'https://api.deepseek.com/chat/completions');
  assert.strictEqual(r1.f.log[0].headers.Authorization, 'Bearer ' + KEY);
  assert.ok(r1.f.log[0].body.stream === true && r1.f.log[0].body.tools.length === 9 && r1.f.log[0].body.temperature === 0.3, 'body: stream/tools/temperature');
  assert.ok(r1.f.log[0].body.messages[0].content.includes(dir), '系统提示带当前目录');
  assert.ok(r1.f.log[0].body.messages[0].content.includes(names[0]), '系统提示带当前选中照片');
  assert.strictEqual(r1.events.filter((e) => e.type === 'delta').map((e) => e.text).join(''), '好的，已把改动加入待确认清单。');
  const toolMsg = r1.f.log[1].body.messages.find((m) => m.role === 'tool'); assert.ok(JSON.parse(toolMsg.content).total >= 1, '搜索结果回传给模型: ' + toolMsg.content.slice(0, 200));
  assert.ok(r1.events.some((e) => e.type === 'tool' && e.name === 'search_photos' && e.readonly), '只读工具事件');
  assert.ok(!fs.existsSync(path.join(dir, notes.SIDE)), '确认前不得写入任何 md');
  let plan = agent.getPlan(); assert.ok(plan && plan.items.length === 3);
  assert.deepStrictEqual(plan.items[0].changes[0], { kind: 'tags', label: '标签', old: '（无）', new: '旅行、北京游' }, '预览是 旧→新');
  assert.ok(!JSON.stringify([r1.events, r1.history]).includes(KEY), 'Key 不进事件/历史');
  // 取消：整体放弃，磁盘无任何变化
  agent.clearPlan(); assert.strictEqual(agent.getPlan(), null); assert.ok(!fs.existsSync(path.join(dir, notes.SIDE)), '取消后无 md');
  // 重新提议并确认
  await turn([toolTurn('add_tags', { files: some, tags: ['旅行'] }), textTurn('ok')], '再来');
  plan = agent.getPlan(); const stale = plan.id;
  assert.strictEqual((await agent.applyPlan('plan-bogus')).ok, false, '错误的 id 不执行');
  assert.ok(!fs.existsSync(path.join(dir, notes.SIDE)));
  let res = await agent.applyPlan(plan.id); assert.ok(res.ok, JSON.stringify(res));
  for (const n of some) assert.deepStrictEqual(notes.read(path.join(dir, n)).tags, ['旅行']);
  assert.ok(known.includes('旅行'));
  assert.strictEqual((await agent.applyPlan(stale)).ok, false, '已执行的清单不可重复执行');
  for (const n of names) assert.strictEqual(sha(path.join(dir, n)), hashes[n], '原图字节不变: ' + n);

  // ---------- 2) 笔记追加 / 手动地点 / 空标签+空笔记回收 md
  await turn([toolTurn('set_note', { file: names[0], note: '第一段' }), toolTurn('set_note', { file: names[0], note: '第二段', mode: 'append' }, 'c2'),
    toolTurn('set_location', { files: [names[5]], lat: 39.9042, lng: 116.4074, address: '天安门' }, 'c3'), toolTurn('set_location', { files: [names[5]], lat: 999, lng: 1 }, 'c4'), textTurn('done')], '写笔记');
  plan = agent.getPlan(); const it0 = plan.items.find((x) => x.file === names[0]);
  assert.ok(it0.changes.some((c) => c.kind === 'note' && c.new.includes('第一段') && c.new.includes('第二段')));
  const it5 = plan.items.find((x) => x.file === names[5]); assert.ok(it5.changes.some((c) => c.kind === 'location' && c.new.includes('39.9042') && c.new.includes('天安门')));
  res = await agent.applyPlan(plan.id); assert.ok(res.ok, JSON.stringify(res));
  assert.strictEqual(notes.read(path.join(dir, names[0])).note, '第一段\n\n第二段');
  const md5 = fs.readFileSync(notes.mdPath(path.join(dir, names[5])), 'utf8');
  assert.ok(md5.includes('location_source: "manual"') && md5.includes('latitude: 39.9042') && md5.includes('longitude: 116.4074'), 'WGS84 manual md');
  assert.strictEqual(notes.effectiveLocation(notes.read(path.join(dir, names[5])).meta, cache[path.join(dir, names[5])] || {}).source, 'manual');
  // 清空：remove 全部标签 + 清空笔记 → md 被回收
  const f2 = path.join(dir, some[1]); assert.ok(notes.findMd(f2));
  await turn([toolTurn('remove_tags', { files: [some[1]], tags: ['旅行'] }), textTurn('ok')], '去标签'); res = await agent.applyPlan(agent.getPlan().id); assert.ok(res.ok);
  assert.strictEqual(notes.findMd(f2), null, '空标签+空笔记 → md 被移入回收站'); assert.ok(fs.readdirSync(trashDir).length >= 1);

  // ---------- 3) 搜索
  const s = await agent.execTool('search_photos', { tags_all: ['旅行'] }); assert.strictEqual(s.total, 2);
  const s2 = await agent.execTool('search_photos', { date_from: '2026-05', date_to: '2026-05-31', has_location: true, limit: 2 }); assert.ok(s2.total >= 2 && s2.items.length === 2 && s2.items[0].taken.startsWith('2026-05'));
  assert.strictEqual((await agent.execTool('search_photos', { date_from: '2030' })).total, 0);
  assert.ok((await agent.execTool('search_photos', { camera_contains: 'testcam' })).total >= 1);
  const nt = await agent.execTool('search_photos', { no_tags: true }); assert.ok(nt.total >= 1 && nt.items.every((x) => x.tags.length === 0));
  assert.ok((await agent.execTool('get_photo', { file: names[0] })).md.includes('第一段'));
  assert.ok((await agent.execTool('get_photo', { file: '../etc/passwd' })).error, '越界路径被拒绝');
  assert.ok((await agent.execTool('get_photo', { file: 'nope.jpg' })).error);
  assert.ok((await agent.execTool('set_location', { files: [names[1]], lat: 91, lng: 0 })).error);
  assert.ok((await agent.execTool('nope', {})).error);
  await agent.execTool('set_list_filter', { tags: ['旅行'], only_with_note: true }); assert.deepStrictEqual(uiActions.pop(), { type: 'filter', clear: false, tags: ['旅行'], note: true, gps: false });
  assert.strictEqual(agent.getPlan(), null, '只读工具不产生改动清单');

  // ---------- 4) 批量重命名：模板、重名后缀、与现有文件冲突、互换、md 同步
  const dup = names.slice(6, 9); // 模板不含序号 → 三张目标名相同 → 自动 _2、_3
  let r = await agent.execTool('rename_photos', { files: dup, template: '同名测试' });
  assert.strictEqual(r.will_rename, 3); const tos = r.preview_first.map((x) => x.to); assert.strictEqual(new Set(tos.map((t) => t.toLowerCase())).size, 3, '目标名互不重复'); assert.ok(tos.some((t) => /_2\.jpg$/i.test(t)), '重名自动加 _2');
  agent.clearPlan();
  // 与一个不在批量里的现有文件冲突
  const [a, b, c] = [names[9], names[10], names[11]];
  const stemB = path.basename(b, path.extname(b));
  r = await agent.execTool('rename_photos', { mapping: [{ file: a, new_name: stemB }] }); assert.strictEqual(r.preview_first[0].to, stemB + '_2' + path.extname(a), '与现有文件冲突则加后缀'); agent.clearPlan();
  // 互换 a<->b，并给两者写标签，md 要跟着换
  for (const [f, t] of [[a, 'A标签'], [b, 'B标签']]) await notes.save(path.join(dir, f), { tags: [t], note: '', meta: {} }, trashFn);
  const ha = sha(path.join(dir, a)), hb = sha(path.join(dir, b));
  r = await agent.execTool('rename_photos', { mapping: [{ file: a, new_name: stemB }, { file: b, new_name: path.basename(a, path.extname(a)) + '.jpg' }] });
  assert.strictEqual(r.will_rename, 2); assert.strictEqual(r.preview_first[0].to, b); assert.strictEqual(r.preview_first[1].to, a);
  plan = agent.getPlan(); assert.ok(plan.items.every((x) => x.changes.some((ch) => ch.kind === 'rename')));
  assert.ok(fs.existsSync(path.join(dir, a)) && fs.existsSync(path.join(dir, b)), '确认前文件名不变');
  res = await agent.applyPlan(plan.id); assert.ok(res.ok, JSON.stringify(res)); assert.strictEqual(res.renamed.length, 2);
  assert.strictEqual(sha(path.join(dir, b)), ha, '内容随新名字走，字节不变'); assert.strictEqual(sha(path.join(dir, a)), hb);
  assert.deepStrictEqual(notes.read(path.join(dir, b)).tags, ['A标签']); assert.deepStrictEqual(notes.read(path.join(dir, a)).tags, ['B标签']);
  assert.ok(fs.readFileSync(notes.mdPath(path.join(dir, b)), 'utf8').includes('file: ' + JSON.stringify(b)), 'md 的 file 字段同步');
  assert.ok(!fs.readdirSync(dir).some((n) => n.startsWith('.pm-rn-')), '无临时文件残留');
  // 模板 + 序号 + 按拍摄时间排序；无拍摄时间的跳过并说明
  const tpl = names.slice(2, 5);
  r = await agent.execTool('rename_photos', { files: tpl, template: '{yyyy}-{MM}-{dd}_{HH}{mm}{ss}_{seq}', start: 7, pad: 3 });
  assert.ok(r.preview_first.length >= 1 && /^2026-05-\d\d_\d{6}_00[789]\.jpg$/i.test(r.preview_first[0].to), r.preview_first[0].to);
  res = await agent.applyPlan(agent.getPlan().id); assert.ok(res.ok, JSON.stringify(res));
  for (const x of res.renamed) { assert.ok(fs.existsSync(x.new) && !fs.existsSync(x.old)); }
  const bare = 'NO_EXIF_BARE.png'; fs.writeFileSync(path.join(dir, bare), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')); await sc.scan(dir, cache);
  { const rr = await agent.execTool('rename_photos', { files: [bare], template: '{date}_{seq}' }); assert.ok(rr.skipped.length === 1 && rr.skipped[0].includes('拍摄时间') && rr.will_rename === 0, JSON.stringify(rr)); agent.clearPlan(); }
  // 统一文件夹模式：改名后 md 的 path 字段同步
  const uni = path.join(work, 'unified'); fs.mkdirSync(uni); notes.configure({ mode: 'unified', unifiedDir: uni });
  const u = names[12]; await notes.save(path.join(dir, u), { tags: ['统一'], note: 'n', meta: {} }, trashFn);
  await agent.execTool('rename_photos', { mapping: [{ file: u, new_name: 'renamed-unified' }] }); res = await agent.applyPlan(agent.getPlan().id); assert.ok(res.ok, JSON.stringify(res));
  const newU = path.join(dir, 'renamed-unified' + path.extname(u)); const mdU = notes.findMd(newU); assert.ok(mdU, '统一模式 md 跟随');
  assert.ok(fs.readFileSync(mdU, 'utf8').includes('path: ' + JSON.stringify(newU)), 'path 字段同步'); assert.strictEqual(notes.findMd(path.join(dir, u)), null);
  notes.configure({ mode: 'sidecar', unifiedDir: '' });
  assert.ok((await agent.execTool('rename_photos', { mapping: [{ file: names[13], new_name: '' }] })).skipped.length === 1, '空新名被拒绝'); agent.clearPlan();
  assert.strictEqual(A.safeStem('a/b:c?'), 'a_b_c_'); assert.strictEqual(A.safeStem('con'), '_con');

  // ---------- 5) 最大工具调用轮数
  const loop = await turn([toolTurn('get_photo', { file: names[0] })], '死循环');
  assert.strictEqual(loop.f.log.length, A.MAX_ROUNDS, '达到最大轮数后停止'); assert.ok(loop.events.some((e) => e.type === 'notice' && e.text.includes(String(A.MAX_ROUNDS))));

  // ---------- 6) 错误如实显示，且不泄露 Key
  const errFetch = (status, body) => async () => new Response(JSON.stringify(body), { status });
  const expectErr = async (f, re) => { try { await A.streamChat({ baseUrl: cfg.baseUrl, apiKey: KEY, model: 'm', messages: [], fetchImpl: f }); assert.fail('应当抛错'); } catch (e) { assert.ok(re.test(e.message), e.message); assert.ok(!e.message.includes(KEY), '错误信息不含 Key'); return e; } };
  await expectErr(errFetch(401, { error: { message: 'Authentication Fails, your api key: ' + KEY + ' is invalid' } }), /401.*Key/);
  await expectErr(errFetch(402, { error: { message: 'Insufficient Balance' } }), /余额不足（402）/);
  await expectErr(errFetch(429, { error: { message: 'rate' } }), /429/); await expectErr(errFetch(503, {}), /不可用（503）/); await expectErr(errFetch(404, {}), /404.*模型/);
  await expectErr(async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ENOTFOUND' }; throw e; }, /网络错误.*api\.deepseek\.com.*ENOTFOUND/);
  await assert.rejects(() => A.streamChat({ baseUrl: cfg.baseUrl, apiKey: '', model: 'm', messages: [] }), /API Key/);
  const ac = new AbortController(); ac.abort(); await assert.rejects(() => A.streamChat({ baseUrl: cfg.baseUrl, apiKey: KEY, model: 'm', messages: [], fetchImpl: scripted([textTurn('x')]), signal: ac.signal }), (e) => e.name === 'AbortError');
  const nonStream = await A.streamChat({ baseUrl: cfg.baseUrl, apiKey: KEY, model: 'm', messages: [], fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: '非流式' } }] }), { headers: { 'content-type': 'application/json' } }) });
  assert.strictEqual(nonStream.content, '非流式');
  assert.strictEqual(A.chatUrl('https://x.com/v1/'), 'https://x.com/v1/chat/completions');

  // ---------- 7) Key 加密存储
  const store = { available: true }; const fakeSS = { isEncryptionAvailable: () => store.available, encryptString: (s) => Buffer.from([...Buffer.from(s)].map((b) => b ^ 0x5a)), decryptString: (b) => Buffer.from([...b].map((x) => x ^ 0x5a)).toString() };
  const cf = path.join(work, 'ai.json'); const ai = aiconfig.create({ file: cf, safeStorage: fakeSS });
  assert.deepStrictEqual(ai.publicView(), { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', temperature: null, hasKey: false, encryptionAvailable: true });
  const pv = ai.save({ baseUrl: 'https://api.deepseek.com/', model: 'my-model-x', temperature: '0.7', apiKey: KEY });
  assert.ok(pv.hasKey && pv.model === 'my-model-x' && pv.temperature === 0.7 && !JSON.stringify(pv).includes(KEY));
  assert.ok(!fs.readFileSync(cf, 'utf8').includes(KEY), '文件里没有明文 Key'); assert.strictEqual(ai.getKey(), KEY);
  ai.save({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', temperature: '', apiKey: '' }); assert.strictEqual(ai.getKey(), KEY, '留空不改 Key'); assert.strictEqual(ai.publicView().temperature, null);
  assert.strictEqual(aiconfig.create({ file: cf, safeStorage: fakeSS }).getKey(), KEY, '重启后可解密');
  assert.throws(() => ai.save({ baseUrl: 'ftp://x', model: 'm' }), /http/); assert.throws(() => ai.save({ baseUrl: 'https://x.com', model: 'm', temperature: '5' }), /温度/);
  ai.clearKey(); assert.ok(!ai.publicView().hasKey && ai.getKey() === '');
  store.available = false; assert.throws(() => ai.save({ baseUrl: 'https://x.com', model: 'm', apiKey: KEY }), /加密/); assert.ok(!fs.readFileSync(cf, 'utf8').includes(KEY));
  // 源码卫生：不得把 Key 打到日志/diag
  const mainSrc = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  assert.ok(!/console\.(log|error|warn)\([^)]*apiKey/.test(mainSrc), 'main 不打印 apiKey');
  fs.rmSync(work, { recursive: true, force: true });
  console.log('agent 测试通过');
};
