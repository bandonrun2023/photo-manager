// AI 助手界面：聊天面板（流式）、待确认清单、设置里的 AI 配置。
// 整段放在 try/catch 里：即使这里出错，也不会影响主界面的按钮。
(function () {
  const g = (id) => document.getElementById(id);
  const TOOL_NAMES = { search_photos: '搜索照片', get_photo: '读取照片信息', list_tags: '查看标签', set_list_filter: '设置左侧筛选', add_tags: '提议添加标签', remove_tags: '提议移除标签', set_note: '提议修改笔记', set_location: '提议设置地点', rename_photos: '提议批量重命名' };
  let cur = null, busy = false, plan = null;

  const log = g('agentLog');
  const scroll = () => { log.scrollTop = log.scrollHeight; };
  function addMsg(cls, text) { const d = document.createElement('div'); d.className = 'amsg ' + cls; d.textContent = text; log.appendChild(d); scroll(); return d; }
  function addTool(text, bad) { const d = document.createElement('div'); d.className = 'atool' + (bad ? ' bad' : ''); d.textContent = text; log.appendChild(d); scroll(); }
  function setBusy(b) { busy = b; g('agentSend').disabled = b; g('agentStop').hidden = !b; g('agentInput').disabled = b; if (!b) g('agentInput').focus(); renderPlanButtons(); }
  const selName = () => (S.sel ? String(S.sel).split(/[\\/]/).pop() : '');
  function updateCtx() { g('agentCtx').textContent = S.dir ? `上下文：${S.dir}${selName() ? ' ｜ 选中 ' + selName() : ''}` : '上下文：尚未选择目录'; g('agentCtx').title = g('agentCtx').textContent; }

  // ---- 待确认清单
  function renderPlan(p) {
    plan = p; const box = g('agentPlan'); box.innerHTML = '';
    if (!p || !p.items || !p.items.length) { box.hidden = true; return; }
    box.hidden = false;
    const title = document.createElement('div'); title.className = 'ptitle';
    title.textContent = `待确认的改动：${p.stats.files} 张照片${p.stats.renames ? '（含 ' + p.stats.renames + ' 个重命名）' : ''}。尚未写入，点「确认执行」才会生效。`;
    const list = document.createElement('div'); list.className = 'plist';
    p.items.slice(0, 200).forEach((it) => {
      const f = document.createElement('div'); f.className = 'pfile'; f.textContent = it.file; list.appendChild(f);
      it.changes.forEach((c) => {
        const l = document.createElement('div'); l.className = 'pchg';
        l.append(document.createTextNode(c.label + '：'));
        const o = document.createElement('span'); o.className = 'o'; o.textContent = c.old; const n = document.createElement('span'); n.className = 'n'; n.textContent = c.new;
        l.append(o, document.createTextNode(' → '), n); list.appendChild(l);
      });
    });
    if (p.items.length > 200) { const more = document.createElement('div'); more.className = 'muted'; more.textContent = `……另有 ${p.items.length - 200} 张照片未显示（确认时会一并执行）`; list.appendChild(more); }
    const btns = document.createElement('div'); btns.className = 'pbtn';
    const no = document.createElement('button'); no.id = 'planCancel'; no.type = 'button'; no.textContent = '取消全部';
    const ok = document.createElement('button'); ok.id = 'planOk'; ok.type = 'button'; ok.className = 'primary'; ok.textContent = '确认执行';
    no.onclick = async () => { await api.agentCancelPlan(); renderPlan(null); addMsg('sys', '已取消这批改动，没有写入任何内容。'); };
    ok.onclick = () => confirmPlan(p, ok, no);
    btns.append(no, ok); box.append(title, list, btns); renderPlanButtons();
  }
  function renderPlanButtons() { const ok = g('planOk'), no = g('planCancel'); if (ok) ok.disabled = busy; if (no) no.disabled = busy; }
  async function confirmPlan(p, ok, no) {
    ok.disabled = no.disabled = true; ok.textContent = '执行中…';
    let r; try { r = await api.agentConfirm(p.id); } catch (e) { r = { ok: false, errors: [String((e && e.message) || e)], renamed: [] }; }
    renderPlan(null);
    const bits = [`已执行 ${r.changed || 0} 项改动`]; if (r.renamed && r.renamed.length) bits.push(`其中重命名 ${r.renamed.length} 张`);
    addMsg(r.ok ? 'sys' : 'err', (r.ok ? '✅ ' : '⚠️ ') + bits.join('，') + '。' + (r.errors && r.errors.length ? '\n' + r.errors.slice(0, 10).join('\n') : ''));
    try {
      const map = new Map((r.renamed || []).map((x) => [x.old, x.new])); let sel = S.sel; if (sel && map.has(sel)) sel = map.get(sel);
      info = null; S.sel = sel; if (S.dir) { await openDir(S.dir, true); if (sel) await select(sel); }
    } catch (e) { pmLog(e); }
  }

  // ---- 事件
  function onEvent(e) {
    if (!e) return;
    if (e.type === 'delta') { if (!cur) cur = addMsg('bot', ''); cur.textContent += e.text; scroll(); }
    else if (e.type === 'assistant-break') { cur = null; }
    else if (e.type === 'tool') { cur = null; addTool(`${e.readonly ? '🔍' : '📝'} ${TOOL_NAMES[e.name] || e.name}：${e.summary}`, !e.ok); }
    else if (e.type === 'ui' && e.action && e.action.type === 'filter') {
      const a = e.action; S.filter = a.clear ? { tags: new Set(), note: false, gps: false } : { tags: new Set(a.tags || []), note: !!a.note, gps: !!a.gps };
      g('fNote').checked = S.filter.note; g('fGps').checked = S.filter.gps; renderFTags(); renderList();
    }
    else if (e.type === 'plan') renderPlan(e.plan);
    else if (e.type === 'error') { cur = null; addMsg('err', '❌ ' + e.message); }
    else if (e.type === 'stopped') { cur = null; addMsg('sys', '已停止。'); }
    else if (e.type === 'notice') { cur = null; addMsg('sys', e.text); }
    else if (e.type === 'done') { cur = null; setBusy(false); }
  }

  async function send() {
    const ta = g('agentInput'); const text = ta.value.trim(); if (!text || busy) return;
    await flush(); updateCtx();
    addMsg('user', text); ta.value = ''; cur = null; setBusy(true);
    const r = await api.agentSend({ text, dir: S.dir, sel: selName() });
    if (!r || !r.ok) { addMsg('err', '❌ ' + ((r && r.error) || '发送失败')); setBusy(false); }
  }

  // ---- 设置里的 AI 配置
  function fillAi(v) {
    g('aiBaseUrl').value = v.baseUrl || ''; g('aiModel').value = v.model || ''; g('aiTemp').value = v.temperature == null ? '' : v.temperature;
    g('aiKey').value = ''; g('aiKey').placeholder = v.hasKey ? '已保存（留空表示不修改）' : '尚未保存';
    window.__pmAiHasKey = !!v.hasKey;
    if (!v.encryptionAvailable) g('aiStatus').textContent = '⚠️ 当前系统不支持加密存储，无法保存 Key';
  }
  async function loadAi() { try { const v = await api.aiGet(); fillAi(v); return v; } catch (e) { pmLog(e); return null; } }
  const status = (t, bad) => { const s = g('aiStatus'); s.textContent = t; s.style.color = bad ? '#a32626' : ''; };

  function init() {
    g('agentBtn').onclick = async () => {
      const p = g('agentPanel'); p.hidden = !p.hidden; updateCtx();
      if (!p.hidden) { g('agentInput').focus(); const v = await loadAi(); if (v && !v.hasKey && !log.children.length) addMsg('sys', '还没有配置 API Key。请到「设置 → AI 配置」填写 Base URL、模型名和 API Key（默认 DeepSeek），然后就可以对话了。'); }
    };
    g('agentClose').onclick = () => { g('agentPanel').hidden = true; };
    g('agentClear').onclick = async () => { await api.agentClear(); log.innerHTML = ''; cur = null; renderPlan(null); setBusy(false); };
    g('agentSend').onclick = send;
    g('agentStop').onclick = () => api.agentStop();
    g('agentInput').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } };
    api.onAgentEvent(onEvent);
    g('settingsBtn').addEventListener('click', () => { status(''); loadAi(); });
    g('aiSave').onclick = async () => {
      const r = await api.aiSet({ baseUrl: g('aiBaseUrl').value, model: g('aiModel').value, temperature: g('aiTemp').value, apiKey: g('aiKey').value });
      if (r.ok) { fillAi(r.view); status('已保存'); } else status(r.error, true);
    };
    g('aiClearKey').onclick = async () => { const r = await api.aiClearKey(); fillAi(r.view); status('已清除 Key'); };
    g('aiTest').onclick = async () => { status('测试中…'); const r = await api.aiTest(); status(r.message, !r.ok); };
    setInterval(() => { if (!g('agentPanel').hidden) updateCtx(); }, 800);
    loadAi();
    window.__pmAgentReady = true;
  }
  try { init(); } catch (e) { try { pmLog(e); } catch { /* ignore */ } }
})();
