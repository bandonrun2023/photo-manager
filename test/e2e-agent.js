// Electron 端到端测试（真实窗口 + 本地 mock 的 OpenAI 兼容服务，不访问外网、不用真实 Key）。
// 运行：npx electron --no-sandbox test/e2e-agent.js <照片目录> <截图输出目录>
const { app, BrowserWindow, safeStorage } = require('electron');
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert'), os = require('os');
const photos = process.argv[process.argv.length - 2], shotDir = process.argv[process.argv.length - 1];
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-e2e-ud-'));
fs.writeFileSync(path.join(ud, 'config.json'), JSON.stringify({ lastDir: photos, knownTags: [], notesMode: 'sidecar', notesDir: '' }));
process.env.PM_USER_DATA = ud;
const KEY = 'sk-e2e-SECRET-9876543210';
const seen = []; let mode = 'script', step = 0;
const sse = (res, events, delay = 0) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); let i = 0; const next = () => { if (i >= events.length) return res.end('data: [DONE]\n\n'); res.write('data: ' + JSON.stringify(events[i++]) + '\n\n'); setTimeout(next, delay); }; next(); };
const textEv = (s) => s.match(/[\s\S]{1,2}/g).map((x) => ({ choices: [{ delta: { content: x } }] }));
const toolEv = (name, args, id) => [{ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] }];
const server = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
    if (req.url === '/models') { res.writeHead(req.headers.authorization === 'Bearer ' + KEY ? 200 : 401, { 'content-type': 'application/json' }); return res.end('{"data":[]}'); }
    const j = JSON.parse(body || '{}'); seen.push({ url: req.url, auth: req.headers.authorization, body: j });
    if (mode === '401') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Authentication Fails"}}'); }
    if (mode === '402') { res.writeHead(402, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Insufficient Balance"}}'); }
    if (mode === 'slow') return sse(res, textEv('这是一段很长很长很长很长很长很长的回答，用来测试停止按钮是否有效。'.repeat(3)), 120);
    const s = step++;
    if (s === 0) return sse(res, toolEv('search_photos', { name_contains: '上海', limit: 5 }, 'c1'));
    if (s === 1) { const hits = JSON.parse(j.messages.filter((m) => m.role === 'tool').pop().content); return sse(res, toolEv('add_tags', { files: hits.items.map((x) => x.file), tags: ['旅行'] }, 'c2')); }
    if (s === 2) return sse(res, textEv('已把这几张上海的照片加上「旅行」标签，请确认清单。'));
    if (s === 3) return sse(res, toolEv('rename_photos', { files: ['IMG_上海_000.jpg', 'IMG_上海_001.jpg'], template: '上海行-{seq}', start: 1, pad: 2 }, 'c3'));
    return sse(res, textEv('改名已加入清单。'));
  });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); const port = server.address().port;
  require('../src/main.js');
  await app.whenReady();
  // 无钥匙串的 Linux 测试盒：仅在测试进程里允许明文后端（Windows/macOS 正式版走 DPAPI/Keychain）
  if (!safeStorage.isEncryptionAvailable() && safeStorage.setUsePlainTextEncryption) safeStorage.setUsePlainTextEncryption(true); while (!BrowserWindow.getAllWindows().length) await sleep(100);
  const w = BrowserWindow.getAllWindows()[0]; const ev = (s) => w.webContents.executeJavaScript(s);
  const waitFor = async (expr, label, ms = 15000) => { const t0 = Date.now(); for (;;) { if (await ev(expr)) return; if (Date.now() - t0 > ms) throw new Error('超时：' + label); await sleep(100); } };
  await waitFor('window.__pmReady && window.__pmAgentReady', 'ready');
  assert.deepStrictEqual(await ev('window.__pmErrors'), [], '启动无错误');
  assert.ok(await ev('document.querySelectorAll("#fileList li").length') > 5, '列表已恢复');
  // 配置：保存 Key（safeStorage 加密），再测试连接
  const set = await ev(`api.aiSet({ baseUrl: 'http://127.0.0.1:${port}', model: 'deepseek-chat', temperature: '', apiKey: '${KEY}' })`);
  assert.ok(set.ok, JSON.stringify(set)); assert.ok(set.view.hasKey && !JSON.stringify(set).includes(KEY), '返回值不含 Key');
  assert.ok((await ev('api.aiTest()')).ok, '测试连接');
  const aiFile = fs.readFileSync(path.join(ud, 'ai.json'), 'utf8'); assert.ok(!aiFile.includes(KEY), 'ai.json 没有明文 Key');
  await ev('document.getElementById("agentBtn").click()'); assert.strictEqual(await ev('document.getElementById("agentPanel").hidden'), false, '面板可打开');
  const say = async (text) => { await ev(`(() => { const t = document.getElementById('agentInput'); t.value = ${JSON.stringify(text)}; document.getElementById('agentSend').click(); })()`); };
  const idle = () => waitFor('!document.getElementById("agentInput").disabled', '空闲', 30000);
  // 1) 流式 + 只读工具 + 提议标签：确认前磁盘没有 md
  await say('把名字里带“上海”的照片都加上标签旅行'); await idle();
  assert.ok(!fs.existsSync(path.join(photos, '.图片笔记')) || !fs.readdirSync(path.join(photos, '.图片笔记')).some((n) => n.includes('上海')), '确认前没有写 md');
  assert.ok(await ev('!!document.getElementById("planOk")'), '出现确认按钮');
  const logText = await ev('document.getElementById("agentLog").innerText'); assert.ok(logText.includes('搜索照片') && logText.includes('已把这几张上海'), logText);
  const planText = await ev('document.getElementById("agentPlan").innerText'); assert.ok(planText.includes('旅行') && planText.includes('IMG_上海_000.jpg') && planText.includes('→'), planText);
  assert.ok(seen.every((s) => s.auth === 'Bearer ' + KEY && s.body.stream === true), '请求带 Key 且为流式');
  await w.webContents.capturePage().then((img) => fs.writeFileSync(path.join(shotDir, 'agent-plan.png'), img.toPNG()));
  await ev('document.getElementById("planOk").click()'); await waitFor('!document.getElementById("planOk")', '执行完毕');
  const md = fs.readFileSync(path.join(photos, '.图片笔记', 'IMG_上海_000.jpg.md'), 'utf8'); assert.ok(md.includes('"旅行"'), md);
  // 2) 批量重命名 → 确认 → 文件与 md 同步
  await say('把前两张上海照片按“上海行-序号”重命名'); await idle();
  const planText2 = await ev('document.getElementById("agentPlan").innerText'); assert.ok(planText2.includes('上海行-01.jpg') && planText2.includes('上海行-02.jpg'), planText2);
  assert.ok(fs.existsSync(path.join(photos, 'IMG_上海_000.jpg')), '确认前未改名');
  await ev('document.getElementById("planOk").click()'); await waitFor('!document.getElementById("planOk")', '改名完毕');
  assert.ok(fs.existsSync(path.join(photos, '上海行-01.jpg')) && !fs.existsSync(path.join(photos, 'IMG_上海_000.jpg')));
  assert.ok(fs.existsSync(path.join(photos, '.图片笔记', '上海行-01.jpg.md')) && !fs.existsSync(path.join(photos, '.图片笔记', 'IMG_上海_000.jpg.md')), 'md 跟着改名');
  await waitFor('[...document.querySelectorAll("#fileList li .name")].some((n) => n.textContent === "上海行-01.jpg")', '列表刷新');
  // 3) 错误如实显示
  mode = '401'; await say('你好'); await idle(); assert.ok((await ev('document.getElementById("agentLog").innerText')).includes('401'), '401');
  mode = '402'; await say('你好'); await idle(); assert.ok((await ev('document.getElementById("agentLog").innerText')).includes('余额不足'), '402');
  // 4) 停止
  mode = 'slow'; await say('慢慢说'); await waitFor('!document.getElementById("agentStop").hidden', '停止按钮出现'); await sleep(400);
  await ev('document.getElementById("agentStop").click()'); await idle(); assert.ok((await ev('document.getElementById("agentLog").innerText')).includes('已停止'), '已停止');
  // 5) 清空对话
  await ev('document.getElementById("agentClear").click()'); await sleep(300); assert.strictEqual(await ev('document.getElementById("agentLog").children.length'), 0);
  await w.webContents.capturePage().then((img) => fs.writeFileSync(path.join(shotDir, 'agent-after.png'), img.toPNG()));
  // Key 不在 userData 任何文件（除加密形式外）出现
  for (const f of fs.readdirSync(ud)) { const p = path.join(ud, f); if (fs.statSync(p).isFile()) assert.ok(!fs.readFileSync(p).includes(KEY), '明文 Key 出现在 ' + f); }
  assert.deepStrictEqual(await ev('window.__pmErrors'), [], '全程无渲染错误');
  console.log('E2E_OK');
}
main().then(() => process.exit(0), (e) => { console.error('E2E_FAIL', e && e.stack || e); process.exit(1); });
