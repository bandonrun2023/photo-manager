// AI 助手核心（不依赖 Electron，便于用 mock 模型测试）。
//  - streamChat：OpenAI 兼容 /chat/completions，SSE 流式，错误如实转成中文提示
//  - createAgent：工具层。只读工具直接执行；写操作（标签/笔记/地点/重命名）只登记到「待确认清单」，
//    用户在界面点「确认执行」后才由 applyPlan 真正写入。绝不修改图像像素/EXIF，重命名只改文件名。
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const MAX_ROUNDS = 8;          // 一次 agent 循环最多调用模型/工具的轮数
const MAX_FILES_PER_CALL = 500;
const MAX_TOOL_RESULT = 12000; // 单个工具结果回传给模型的最大字符数

class AgentError extends Error { constructor(msg, status) { super(msg); this.name = 'AgentError'; this.status = status; } }

const redact = (text, key) => {
  let s = String(text == null ? '' : text);
  if (key && key.length >= 6) s = s.split(key).join('***');
  return s;
};

function chatUrl(baseUrl) { return String(baseUrl || '').trim().replace(/\/+$/, '') + '/chat/completions'; }

function httpErrorMessage(status, bodyText, key) {
  let detail = '';
  try { const j = JSON.parse(bodyText); detail = (j.error && (j.error.message || j.error.code)) || j.message || ''; } catch { detail = String(bodyText || '').slice(0, 200); }
  detail = redact(String(detail).slice(0, 300), key);
  const tail = detail ? `（服务返回：${detail}）` : '';
  if (status === 401) return `认证失败（401）：API Key 无效、已过期或未填写。请在「设置 → AI 配置」中检查。${tail}`;
  if (status === 402) return `余额不足（402）：账户余额不够，请到模型服务商后台充值后重试。${tail}`;
  if (status === 403) return `没有权限（403）：Key 无权访问该模型或接口。${tail}`;
  if (status === 404) return `接口或模型不存在（404）：请检查 Base URL 和模型名。${tail}`;
  if (status === 400 || status === 422) return `请求被服务拒绝（${status}）：请检查模型名等参数。${tail}`;
  if (status === 429) return `请求过于频繁或额度用尽（429）：请稍后再试，或检查账户额度。${tail}`;
  if (status >= 500) return `模型服务暂时不可用（${status}）：请稍后重试。${tail}`;
  return `请求失败（HTTP ${status}）。${tail}`;
}

// 解析 SSE：兼容任意分块；累积 content 与 tool_calls
async function readStream(res, onDelta, key) {
  const out = { content: '', tool_calls: [], finish: '' };
  const calls = [];
  const apply = (j) => {
    const ch = j.choices && j.choices[0]; if (!ch) return;
    if (ch.finish_reason) out.finish = ch.finish_reason;
    const d = ch.delta || ch.message || {};
    if (d.content) { out.content += d.content; onDelta && onDelta(d.content); }
    for (const tc of d.tool_calls || []) {
      const i = tc.index != null ? tc.index : calls.length;
      const c = calls[i] || (calls[i] = { id: '', type: 'function', function: { name: '', arguments: '' } });
      if (tc.id) c.id = tc.id;
      if (tc.function) {
        if (tc.function.name) c.function.name += tc.function.name;
        if (tc.function.arguments) c.function.arguments += tc.function.arguments;
      }
    }
  };
  const ct = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
  if (/application\/json/i.test(ct) && !/event-stream/i.test(ct)) { apply(await res.json()); }
  else {
    const reader = res.body.getReader(); const dec = new TextDecoder('utf-8'); let buf = '';
    const feed = (line) => {
      line = line.trim(); if (!line.startsWith('data:')) return;
      const p = line.slice(5).trim(); if (!p || p === '[DONE]') return;
      let j; try { j = JSON.parse(p); } catch { return; }
      if (j.error) throw new AgentError('模型服务返回错误：' + redact(j.error.message || JSON.stringify(j.error), key));
      apply(j);
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl; while ((nl = buf.indexOf('\n')) >= 0) { feed(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    }
    buf += dec.decode(); if (buf.trim()) feed(buf);
  }
  out.tool_calls = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || 'call_' + i }));
  return out;
}

async function streamChat({ baseUrl, apiKey, model, temperature, messages, tools, signal, onDelta, fetchImpl }) {
  const f = fetchImpl || globalThis.fetch;
  if (!apiKey) throw new AgentError('还没有配置 API Key：请先在「设置 → AI 配置」里填写。');
  const body = { model, messages, stream: true };
  if (tools && tools.length) { body.tools = tools; body.tool_choice = 'auto'; }
  if (temperature != null && temperature !== '') body.temperature = Number(temperature);
  let res;
  try {
    res = await f(chatUrl(baseUrl), { method: 'POST', signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey }, body: JSON.stringify(body) });
  } catch (e) {
    if (e && (e.name === 'AbortError' || (signal && signal.aborted))) throw e;
    const code = (e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || '';
    let host = ''; try { host = new URL(baseUrl).host; } catch { /* ignore */ }
    throw new AgentError(`网络错误：无法连接到 ${host || '模型服务'}。请检查网络、代理或 Base URL。${code ? '（' + redact(code, apiKey) + '）' : ''}`);
  }
  if (!res.ok) {
    let t = ''; try { t = await res.text(); } catch { /* ignore */ }
    throw new AgentError(httpErrorMessage(res.status, t, apiKey), res.status);
  }
  try { return await readStream(res, onDelta, apiKey); }
  catch (e) {
    if (e && (e.name === 'AbortError' || (signal && signal.aborted))) throw e;
    if (e instanceof AgentError) throw e;
    throw new AgentError('读取模型响应时出错：' + redact(e && e.message, apiKey));
  }
}

// ------------------------------------------------------------------ 工具定义
const str = (d) => ({ type: 'string', description: d });
const strArr = (d) => ({ type: 'array', items: { type: 'string' }, description: d });
const FILTER_PROPS = {
  name_contains: str('文件名包含的文字（不区分大小写）'),
  tags_all: strArr('必须同时拥有的标签'),
  tags_any: strArr('拥有其中任意一个标签即可'),
  no_tags: { type: 'boolean', description: 'true 只要没有任何标签的照片' },
  has_note: { type: 'boolean', description: '是否有笔记' },
  note_contains: str('笔记里包含的文字'),
  has_location: { type: 'boolean', description: '是否有位置（EXIF 或手工）' },
  date_from: str('拍摄日期起，格式 YYYY-MM-DD（也可 YYYY-MM 或 YYYY）'),
  date_to: str('拍摄日期止（含），格式同上'),
  camera_contains: str('相机型号包含的文字'),
  recursive: { type: 'boolean', description: '是否包含子文件夹，默认 false' },
};
const TOOL_DEFS = [
  { name: 'search_photos', readonly: true, description: '在当前文件夹中按条件搜索照片，返回文件相对路径、拍摄时间、标签等摘要。', parameters: { type: 'object', properties: { ...FILTER_PROPS, limit: { type: 'integer', description: '最多返回条数，默认 50，最大 200' }, offset: { type: 'integer', description: '跳过前几条，用于翻页' } } } },
  { name: 'get_photo', readonly: true, description: '读取一张照片的完整信息（拍摄时间、相机、位置、标签、笔记）以及其 md 文件原文。', parameters: { type: 'object', properties: { file: str('照片相对路径') }, required: ['file'] } },
  { name: 'list_tags', readonly: true, description: '列出当前文件夹里已有的标签及使用次数。', parameters: { type: 'object', properties: { recursive: { type: 'boolean' } } } },
  { name: 'set_list_filter', readonly: true, description: '设置界面左侧列表的筛选（不改动任何文件）。tags 为必须同时具备的标签。', parameters: { type: 'object', properties: { tags: strArr('标签'), only_with_note: { type: 'boolean' }, only_with_location: { type: 'boolean' }, clear: { type: 'boolean', description: 'true 清除所有筛选' } } } },
  { name: 'add_tags', readonly: false, description: '【写操作，需用户确认】给若干照片添加标签。', parameters: { type: 'object', properties: { files: strArr('照片相对路径'), tags: strArr('要添加的标签') }, required: ['files', 'tags'] } },
  { name: 'remove_tags', readonly: false, description: '【写操作，需用户确认】从若干照片移除标签。', parameters: { type: 'object', properties: { files: strArr('照片相对路径'), tags: strArr('要移除的标签') }, required: ['files', 'tags'] } },
  { name: 'set_note', readonly: false, description: '【写操作，需用户确认】写入或修改一张照片的笔记。mode：replace 覆盖（默认，传空字符串表示清空）/ append 追加到末尾。', parameters: { type: 'object', properties: { file: str('照片相对路径'), note: str('笔记内容（Markdown）'), mode: { type: 'string', enum: ['replace', 'append'] } }, required: ['file', 'note'] } },
  { name: 'set_location', readonly: false, description: '【写操作，需用户确认】为若干照片设置手动地点（WGS84 经纬度），只写入 md（location_source: manual），不改原图。', parameters: { type: 'object', properties: { files: strArr('照片相对路径'), lat: { type: 'number', description: 'WGS84 纬度' }, lng: { type: 'number', description: 'WGS84 经度' }, address: str('可选地址文字') }, required: ['files', 'lat', 'lng'] } },
  { name: 'rename_photos', readonly: false, description: '【写操作，需用户确认】批量重命名照片（只改文件名，扩展名保持不变；重名自动加 _2、_3；笔记 md 同步更新）。两种用法：1) template 模板 + files；2) mapping 逐个指定新名字。模板变量：{yyyy}{MM}{dd}{HH}{mm}{ss}（拍摄时间）、{date}=yyyyMMdd、{time}=HHmmss、{seq}（序号）、{orig}（原文件名，不含扩展名）、{camera}、{tag}（第一个标签）。', parameters: { type: 'object', properties: { files: strArr('要重命名的照片相对路径（模板用法）'), template: str('如 {date}_{time}_{seq}'), start: { type: 'integer', description: '序号起始值，默认 1' }, pad: { type: 'integer', description: '序号补零位数，默认 3' }, sort: { type: 'string', enum: ['taken', 'name'], description: '序号按拍摄时间或文件名排序，默认 taken' }, mapping: { type: 'array', items: { type: 'object', properties: { file: { type: 'string' }, new_name: { type: 'string' } }, required: ['file', 'new_name'] }, description: '逐个指定新名字（不含扩展名也可）' } } } },
];
const toolSchemas = () => TOOL_DEFS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));

const p2 = (n) => String(n).padStart(2, '0');
const sameSet = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const clip = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
const dateFloor = (s) => { const m = /^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?/.exec(String(s || '').trim()); if (!m) return ''; return `${m[1]}-${p2(m[2] || 1)}-${p2(m[3] || 1)}`; };
const dateCeil = (s) => { const m = /^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?/.exec(String(s || '').trim()); if (!m) return ''; return `${m[1]}-${p2(m[2] || 12)}-${p2(m[3] || 31)}`; };
const safeStem = (s) => {
  let v = String(s == null ? '' : s).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(v)) v = '_' + v;
  if (v === '.' || v === '..') v = '';
  return v;
};

// ------------------------------------------------------------------ 工具层
// deps: { notes, sc, getCache(), photoInfo(abs), trashFn, saveCache(), addKnownTags(tags), getContext() -> {dir, sel}, emitUi(action) }
function createAgent(deps) {
  const { notes, sc } = deps;
  const imgOk = (n) => sc.isImg(n);
  let pending = new Map(); // abs -> { base:{tags,note,loc,name}, tagAdd:Set, tagDel:Set, note:null|{text}, loc:null|{lat,lng,address}, rename:null|{newAbs} }

  const ctx = () => deps.getContext() || {};
  const dirOf = () => { const d = ctx().dir; if (!d) throw new Error('尚未选择照片目录，请先点击「选择目录」。'); return d; };
  const rel = (abs) => path.relative(dirOf(), abs).split(path.sep).join('/');
  const underDir = (abs) => notes.pathKey(abs).startsWith(notes.pathKey(dirOf()) + (process.platform === 'win32' ? '\\' : path.sep));
  function resolve(file) {
    const dir = dirOf();
    const s = String(file == null ? '' : file).trim();
    if (!s) throw new Error('缺少文件名');
    const abs = path.resolve(dir, s);
    if (!underDir(abs)) throw new Error('只能操作当前文件夹内的照片：' + s);
    if (!imgOk(abs) || !fs.existsSync(abs)) throw new Error('找不到照片：' + s);
    return abs;
  }
  function resolveMany(files) {
    if (!Array.isArray(files) || !files.length) throw new Error('files 不能为空');
    if (files.length > MAX_FILES_PER_CALL) throw new Error(`一次最多处理 ${MAX_FILES_PER_CALL} 张照片`);
    const seen = new Set(), out = [], missing = [];
    for (const f of files) { try { const a = resolve(f); const k = notes.pathKey(a); if (!seen.has(k)) { seen.add(k); out.push(a); } } catch (e) { missing.push(e.message); } }
    return { files: out, missing };
  }
  const cacheOf = () => deps.getCache();
  async function ensureExif(recursive) {
    const dir = dirOf(); const cache = cacheOf();
    const abss = recursive ? sc.walk(dir) : sc.listDir(dir).files.map((n) => path.join(dir, n));
    if (abss.some((f) => !cache[f])) { await sc.scan(dir, cache); deps.saveCache && deps.saveCache(); }
    return abss;
  }
  function record(abs) {
    const n = notes.read(abs); const c = cacheOf()[abs] || {}; const loc = notes.effectiveLocation(n.meta, c);
    return { file: rel(abs), taken: c.taken || n.meta.taken || '', camera: c.camera || n.meta.camera || '', tags: n.tags, hasNote: !!n.note.trim(), hasLocation: !!loc, address: (loc && loc.address) || '', _note: n.note };
  }

  // ---- 只读
  async function searchPhotos(a) {
    const abss = await ensureExif(!!a.recursive);
    const nm = a.name_contains ? String(a.name_contains).toLowerCase() : '';
    const from = a.date_from ? dateFloor(a.date_from) : '', to = a.date_to ? dateCeil(a.date_to) : '';
    const cam = a.camera_contains ? String(a.camera_contains).toLowerCase() : '';
    const nc = a.note_contains ? String(a.note_contains).toLowerCase() : '';
    const all = Array.isArray(a.tags_all) ? a.tags_all : [], any = Array.isArray(a.tags_any) ? a.tags_any : [];
    const hits = [];
    for (const abs of abss) {
      const r = record(abs);
      if (nm && !r.file.toLowerCase().includes(nm)) continue;
      if (all.length && !all.every((t) => r.tags.includes(t))) continue;
      if (any.length && !any.some((t) => r.tags.includes(t))) continue;
      if (a.no_tags && r.tags.length) continue;
      if (a.has_note != null && r.hasNote !== !!a.has_note) continue;
      if (nc && !r._note.toLowerCase().includes(nc)) continue;
      if (a.has_location != null && r.hasLocation !== !!a.has_location) continue;
      if (from || to) { const d = String(r.taken).slice(0, 10); if (!d) continue; if (from && d < from) continue; if (to && d > to) continue; }
      if (cam && !r.camera.toLowerCase().includes(cam)) continue;
      const { _note, ...pub } = r; hits.push(pub);
    }
    const limit = Math.min(200, Math.max(1, Number(a.limit) || 50)), off = Math.max(0, Number(a.offset) || 0);
    return { total: hits.length, offset: off, returned: Math.min(limit, Math.max(0, hits.length - off)), items: hits.slice(off, off + limit) };
  }
  function getPhoto(a) {
    const abs = resolve(a.file); const info = deps.photoInfo(abs); const md = notes.findMd(abs);
    let mdText = ''; if (md) { try { mdText = fs.readFileSync(md, 'utf8').slice(0, 4000); } catch { /* ignore */ } }
    const v = pending.get(abs);
    return { file: rel(abs), taken: info.taken, camera: info.camera, tags: info.tags, note: info.note, location: info.lat != null ? { lat: info.lat, lng: info.lng, address: info.address, source: info.locationSource } : null, md: mdText || '（没有 md 文件）', pending_changes: v ? '该照片已有待确认的改动' : '' };
  }
  async function listTags(a) {
    const abss = await ensureExif(!!a.recursive); const cnt = new Map();
    for (const abs of abss) for (const t of notes.read(abs).tags) cnt.set(t, (cnt.get(t) || 0) + 1);
    return { tags: [...cnt.entries()].sort((x, y) => y[1] - x[1]).map(([tag, count]) => ({ tag, count })) };
  }
  function setListFilter(a) {
    deps.emitUi && deps.emitUi({ type: 'filter', clear: !!a.clear, tags: Array.isArray(a.tags) ? a.tags.map(String) : [], note: !!a.only_with_note, gps: !!a.only_with_location });
    return { ok: true };
  }

  // ---- 写操作：登记到待确认清单（尚未写入磁盘）
  function entry(abs) {
    let v = pending.get(abs);
    if (!v) {
      const n = notes.read(abs); const info = deps.photoInfo(abs);
      v = { base: { tags: [...n.tags], note: n.note, loc: info.lat != null ? { lat: info.lat, lng: info.lng, address: info.address || '' } : null, name: path.basename(abs) }, tagAdd: new Set(), tagDel: new Set(), note: null, loc: null, rename: null };
      pending.set(abs, v);
    }
    return v;
  }
  const finalTags = (base, v) => { const s = base.filter((t) => !v.tagDel.has(t)); for (const t of v.tagAdd) if (!s.includes(t)) s.push(t); return s; };
  const cleanTags = (tags) => [...new Set((Array.isArray(tags) ? tags : []).map((t) => String(t).trim()).filter(Boolean))];
  function tagChange(a, add) {
    const tags = cleanTags(a.tags); if (!tags.length) throw new Error('tags 不能为空');
    const { files, missing } = resolveMany(a.files);
    for (const abs of files) {
      const v = entry(abs);
      for (const t of tags) { if (add) { v.tagDel.delete(t); v.tagAdd.add(t); } else { v.tagAdd.delete(t); v.tagDel.add(t); } }
    }
    return queued(files.length, missing);
  }
  function setNote(a) {
    const abs = resolve(a.file); const v = entry(abs);
    const cur = v.note ? v.note.text : v.base.note; const text = String(a.note == null ? '' : a.note);
    v.note = { text: a.mode === 'append' ? (cur ? cur.replace(/\s+$/, '') + '\n\n' + text : text) : text };
    return queued(1, []);
  }
  function setLocation(a) {
    const lat = Number(a.lat), lng = Number(a.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) throw new Error('经纬度无效：需要 WGS84，纬度 -90~90，经度 -180~180');
    const { files, missing } = resolveMany(a.files);
    for (const abs of files) entry(abs).loc = { lat: +lat.toFixed(6), lng: +lng.toFixed(6), address: String(a.address || '').trim() };
    return queued(files.length, missing);
  }

  // 重命名：先把本批全部视为「将腾出旧名」，再逐个分配不冲突的新名
  const dirNames = new Map();
  const namesIn = (dir) => { if (!dirNames.has(dir)) { let s = new Set(); try { s = new Set(fs.readdirSync(dir).map((n) => notes.pathKey(path.join(dir, n)))); } catch { /* ignore */ } dirNames.set(dir, s); } return dirNames.get(dir); };
  function renameBatch(items) { // items: [{abs, stem}]
    dirNames.clear();
    for (const it of items) { const v = entry(it.abs); v.rename = null; }
    const vacating = new Set([...pending.entries()].filter(([, v]) => v.rename).map(([abs]) => notes.pathKey(abs)));
    for (const it of items) vacating.add(notes.pathKey(it.abs));
    const assigned = new Set([...pending.values()].filter((v) => v.rename).map((v) => notes.pathKey(v.rename.newAbs)));
    const result = [], skipped = [];
    for (const it of items) {
      const stem = safeStem(it.stem);
      if (!stem) { skipped.push(`${rel(it.abs)}：新文件名为空或无效`); continue; }
      const dir = path.dirname(it.abs), ext = path.extname(it.abs); const own = notes.pathKey(it.abs);
      let n = stem, k = 1, cand;
      for (;;) {
        cand = path.join(dir, n + ext); const key = notes.pathKey(cand);
        if (key === own) break;
        const busy = (namesIn(dir).has(key) && !vacating.has(key)) || assigned.has(key);
        if (!busy) { assigned.add(key); break; }
        k++; n = `${stem}_${k}`;
      }
      if (notes.pathKey(cand) === own) { skipped.push(`${rel(it.abs)}：名字未变`); continue; }
      entry(it.abs).rename = { newAbs: cand };
      result.push({ from: rel(it.abs), to: path.relative(dirOf(), cand).split(path.sep).join('/'), suffixed: n !== stem });
    }
    return { result, skipped };
  }
  function expandTemplate(tpl, abs, seq, pad, rec) {
    const t = rec.taken || ''; const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(t);
    const needsDate = /\{(yyyy|MM|dd|HH|mm|ss|date|time)\}/.test(tpl);
    if (needsDate && !m) return null;
    const vars = { yyyy: m ? m[1] : '', MM: m ? m[2] : '', dd: m ? m[3] : '', HH: m ? m[4] : '', mm: m ? m[5] : '', ss: m ? m[6] : '', date: m ? m[1] + m[2] + m[3] : '', time: m ? m[4] + m[5] + m[6] : '', seq: String(seq).padStart(pad, '0'), orig: path.basename(abs, path.extname(abs)), camera: (rec.camera || '').replace(/\s+/g, '-'), tag: (rec.tags && rec.tags[0]) || '' };
    return tpl.replace(/\{(\w+)\}/g, (all, k) => (k in vars ? vars[k] : all));
  }
  function renamePhotos(a) {
    const items = []; const notes_ = [];
    if (Array.isArray(a.mapping) && a.mapping.length) {
      if (a.mapping.length > MAX_FILES_PER_CALL) throw new Error(`一次最多处理 ${MAX_FILES_PER_CALL} 张照片`);
      for (const mp of a.mapping) { try { const abs = resolve(mp.file); let stem = String(mp.new_name || ''); const ext = path.extname(abs); if (ext && stem.toLowerCase().endsWith(ext.toLowerCase())) stem = stem.slice(0, -ext.length); items.push({ abs, stem }); } catch (e) { notes_.push(e.message); } }
    } else if (a.template) {
      const { files, missing } = resolveMany(a.files); notes_.push(...missing);
      const pad = Math.min(8, Math.max(1, Number(a.pad) || 3)); let seq = a.start != null && Number.isFinite(Number(a.start)) ? Number(a.start) : 1;
      const recs = files.map((abs) => ({ abs, rec: record(abs) }));
      if (a.sort === 'name') recs.sort((x, y) => x.rec.file.localeCompare(y.rec.file, 'zh', { numeric: true }));
      else recs.sort((x, y) => (x.rec.taken || '~').localeCompare(y.rec.taken || '~') || x.rec.file.localeCompare(y.rec.file, 'zh', { numeric: true }));
      for (const { abs, rec } of recs) {
        const stem = expandTemplate(String(a.template), abs, seq, pad, rec);
        if (stem == null) { notes_.push(`${rec.file}：没有拍摄时间，无法按日期命名，已跳过`); continue; }
        items.push({ abs, stem }); seq++;
      }
    } else throw new Error('需要提供 template + files，或 mapping');
    // 同一批里先确认该照片已被 entry 过：renameBatch 内会 entry
    const r = renameBatch(items);
    return { queued: true, 说明: '改名尚未执行，等待用户在界面点击「确认执行」。', will_rename: r.result.length, preview_first: r.result.slice(0, 20), skipped: [...notes_, ...r.skipped].slice(0, 30) };
  }
  function queued(n, missing) {
    const p = getPlan();
    return { queued: true, 说明: '改动已加入待确认清单，尚未写入；等待用户在界面点击「确认执行」。', 本次涉及照片: n, 清单中共有照片: p ? p.items.length : 0, 找不到的文件: missing.slice(0, 20) };
  }

  // ---- 待确认清单
  const fmtTags = (t) => (t.length ? t.join('、') : '（无）');
  const fmtLoc = (l) => (l ? `${l.lat}, ${l.lng}${l.address ? '（' + l.address + '）' : ''}` : '（无）');
  function getPlan() {
    const items = []; let renames = 0;
    for (const [abs, v] of pending) {
      const changes = [];
      const ft = finalTags(v.base.tags, v);
      if (!sameSet(ft.slice().sort(), v.base.tags.slice().sort())) changes.push({ kind: 'tags', label: '标签', old: fmtTags(v.base.tags), new: fmtTags(ft) });
      if (v.note && v.note.text.trim() !== v.base.note.trim()) changes.push({ kind: 'note', label: '笔记', old: clip(v.base.note, 80) || '（空）', new: clip(v.note.text, 80) || '（空，清空）' });
      if (v.loc && !(v.base.loc && v.base.loc.lat === v.loc.lat && v.base.loc.lng === v.loc.lng && (v.loc.address || '') === (v.base.loc.address || ''))) changes.push({ kind: 'location', label: '手动地点（WGS84）', old: fmtLoc(v.base.loc), new: fmtLoc(v.loc) });
      if (v.rename) { changes.push({ kind: 'rename', label: '文件名', old: v.base.name, new: path.basename(v.rename.newAbs) }); renames++; }
      if (changes.length) items.push({ file: rel(abs), changes });
    }
    if (!items.length) return null;
    const id = 'plan-' + crypto.createHash('md5').update(JSON.stringify(items)).digest('hex').slice(0, 12);
    return { id, items, stats: { files: items.length, renames } };
  }
  function clearPlan() { pending = new Map(); }

  async function applyPlan(id) {
    const plan = getPlan();
    if (!plan || plan.id !== id) return { ok: false, error: '没有可执行的改动清单（可能已执行或已取消）。' };
    const errors = []; let changed = 0; const renamed = []; const failed = new Set();
    const entries = [...pending.entries()];
    // 1) 标签 / 笔记 / 地点：写 md（沿用 notes.save；空标签+空笔记则回收 md）
    for (const [abs, v] of entries) {
      if (!v.tagAdd.size && !v.tagDel.size && !v.note && !v.loc) continue;
      try {
        if (!fs.existsSync(abs)) throw new Error('照片已不存在');
        const old = notes.read(abs); const i = deps.photoInfo(abs);
        let tags = old.tags; let note = old.note;
        if (v.tagAdd.size || v.tagDel.size) { tags = finalTags(old.tags, v); if (deps.addKnownTags) deps.addKnownTags([...v.tagAdd]); }
        if (v.note) {
          if (old.note.trim() !== v.base.note.trim()) throw new Error('笔记在预览后被改动过，已跳过（请重新让助手处理）');
          note = v.note.text;
        }
        const meta = { ...old.meta, taken: i.taken, latitude: i.lat, longitude: i.lng, address: i.address || old.meta.address, camera: i.camera };
        if (v.loc) { meta.latitude = v.loc.lat; meta.longitude = v.loc.lng; meta.location_source = 'manual'; if (v.loc.address) meta.address = v.loc.address; }
        await notes.save(abs, { tags, note, meta }, deps.trashFn);
        changed++;
      } catch (e) { failed.add(abs); errors.push(`${rel(abs)}：${e.message || e}`); }
    }
    // 2) 重命名：两阶段（先改成临时名，再改成目标名），避免互换/连环冲突；成功后同步 md 与缓存
    const rn = entries.filter(([abs, v]) => v.rename && !failed.has(abs)).map(([abs, v], idx) => ({ abs, newAbs: v.rename.newAbs, tmp: path.join(path.dirname(abs), `.pm-rn-${Date.now().toString(36)}-${idx}${path.extname(abs)}`) }));
    // 先把要改名的照片的 md 取出（暂存内容），文件改名成功后再写到新名字下；失败则写回原位
    for (const r of rn) { try { r.data = notes.takeMd(r.abs); } catch (e) { r.data = null; r.takeErr = e; } }
    const restore = async (r) => { if (r.data) { try { await notes.save(r.abs, { tags: r.data.tags, note: r.data.note, meta: r.data.meta }, deps.trashFn); } catch { /* 尽力 */ } } };
    const stage1 = [];
    for (const r of rn) {
      try { fs.renameSync(r.abs, r.tmp); stage1.push(r); } catch (e) { errors.push(`${rel(r.abs)}：重命名失败：${e.message || e}`); await restore(r); }
    }
    for (const r of stage1) {
      let moved = false;
      try {
        fs.renameSync(r.tmp, r.newAbs); moved = true;
        if (r.data) await notes.save(r.newAbs, { tags: r.data.tags, note: r.data.note, meta: r.data.meta }, deps.trashFn);
      } catch (e) {
        try { if (moved) fs.renameSync(r.newAbs, r.abs); else fs.renameSync(r.tmp, r.abs); } catch { /* 尽力回滚 */ }
        await restore(r);
        errors.push(`${rel(r.abs)}：重命名失败：${e.message || e}`); continue;
      }
      const cache = cacheOf(); if (cache[r.abs]) { cache[r.newAbs] = cache[r.abs]; delete cache[r.abs]; }
      renamed.push({ old: r.abs, new: r.newAbs }); changed++;
    }
    if (renamed.length && deps.saveCache) deps.saveCache();
    clearPlan();
    return { ok: errors.length === 0, changed, renamed, errors };
  }

  const execs = { search_photos: searchPhotos, get_photo: getPhoto, list_tags: listTags, set_list_filter: setListFilter,
    add_tags: (a) => tagChange(a, true), remove_tags: (a) => tagChange(a, false), set_note: setNote, set_location: setLocation, rename_photos: renamePhotos };

  async function execTool(name, args) {
    const fn = execs[name];
    if (!fn) return { error: '未知工具：' + name };
    try { return await fn(args || {}); } catch (e) { return { error: String((e && e.message) || e) }; }
  }
  const toolResultText = (obj) => { let s = JSON.stringify(obj); if (s.length > MAX_TOOL_RESULT) s = s.slice(0, MAX_TOOL_RESULT) + '…（结果过长已截断，请缩小条件或分页）'; return s; };

  // ---- 一次 agent 循环
  function systemPrompt() {
    const c = ctx();
    const selInfo = c.sel && c.dir ? (() => { try { const abs = path.resolve(c.dir, c.sel); const r = record(abs); return `当前选中照片：${r.file}（拍摄时间 ${r.taken || '未知'}，标签 ${r.tags.join('、') || '无'}，${r.hasNote ? '有笔记' : '无笔记'}，${r.hasLocation ? '有位置' : '无位置'}）`; } catch { return '当前选中照片：' + c.sel; } })() : '当前没有选中照片';
    return ['你是「图片管理器」里的 AI 助手，帮用户整理本地照片的标签、笔记、地点和文件名。请用中文简洁回答。',
      `当前照片目录：${c.dir || '（尚未选择）'}`, selInfo,
      '规则：1) 先用只读工具（search_photos、get_photo、list_tags）了解情况，再提出改动；不要凭空猜测文件名。',
      '2) 所有写操作（add_tags / remove_tags / set_note / set_location / rename_photos）都只会进入「待确认清单」，用户点击「确认执行」后才会写入；调用后请简要说明你提议了什么，并提醒用户查看清单。',
      '3) 不会也不能修改照片像素或 EXIF；重命名只改文件名，扩展名不变。地点一律用 WGS84 经纬度。',
      '4) 文件参数使用相对于当前目录的相对路径（与 search_photos 返回的 file 一致），一次改动不要超过 500 张。',
      `5) 一次对话最多进行 ${MAX_ROUNDS} 轮工具调用，请尽量用最少的调用完成任务。`].join('\n');
  }

  async function runTurn({ history, userText, cfg, signal, emit, fetchImpl }) {
    history.push({ role: 'user', content: userText });
    while (history.length > 60) { history.shift(); while (history.length && history[0].role !== 'user') history.shift(); }
    const tools = toolSchemas();
    let round = 0, finished = false;
    while (round < MAX_ROUNDS) {
      round++;
      const msgs = [{ role: 'system', content: systemPrompt() }, ...history];
      const res = await streamChat({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: cfg.model, temperature: cfg.temperature, messages: msgs, tools, signal, fetchImpl, onDelta: (t) => emit({ type: 'delta', text: t }) });
      const am = { role: 'assistant', content: res.content || '' };
      if (res.tool_calls.length) am.tool_calls = res.tool_calls;
      history.push(am);
      if (!res.tool_calls.length) { finished = true; break; }
      emit({ type: 'assistant-break' });
      for (const tc of res.tool_calls) {
        let args = {}; let result;
        try { args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { result = { error: '工具参数不是有效的 JSON' }; }
        if (!result) result = await execTool(tc.function.name, args);
        const def = TOOL_DEFS.find((t) => t.name === tc.function.name);
        emit({ type: 'tool', name: tc.function.name, readonly: def ? def.readonly : true, ok: !result.error, summary: result.error ? String(result.error).slice(0, 120) : summarize(tc.function.name, result) });
        history.push({ role: 'tool', tool_call_id: tc.id, content: toolResultText(result) });
      }
    }
    if (!finished) emit({ type: 'notice', text: `已达到本次最多 ${MAX_ROUNDS} 轮工具调用的上限，已停止。可以继续发消息让助手接着做。` });
    return { rounds: round, finished };
  }
  function summarize(name, r) {
    if (name === 'search_photos') return `找到 ${r.total} 张`;
    if (name === 'list_tags') return `${r.tags.length} 个标签`;
    if (name === 'get_photo') return r.file;
    if (name === 'set_list_filter') return '已设置左侧筛选';
    if (name === 'rename_photos') return `提议改名 ${r.will_rename} 张`;
    return `已加入待确认清单（${r.本次涉及照片} 张）`;
  }

  return { TOOL_DEFS, toolSchemas, execTool, getPlan, clearPlan, applyPlan, runTurn, systemPrompt, resolve };
}

module.exports = { MAX_ROUNDS, AgentError, streamChat, readStream, httpErrorMessage, createAgent, toolSchemas, TOOL_DEFS, chatUrl, redact, safeStem };
