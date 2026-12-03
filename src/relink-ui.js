// 照片被移动后重新关联 / 「图片笔记」文件夹被移动后重新定位 的界面。
// 所有写入都要用户点按钮确认；这里只调用 api.relinkApply / api.notesRelocate。
(function () {
  const $ = (id) => document.getElementById(id);
  const dismissed = new Set();
  let missingDismissed = '';
  let cur = null; // 最近一次扫描结果

  const item = (cls) => { const d = document.createElement('div'); d.className = 'rl-item ' + (cls || ''); return d; };
  const line = (parent, text, cls) => { const d = document.createElement('div'); if (cls) d.className = cls; d.textContent = text; parent.appendChild(d); return d; };

  function renderRelink() {
    const r = cur || { strong: [], weak: [], ambiguous: [] };
    $('relinkStrong').innerHTML = $('relinkWeak').innerHTML = $('relinkAmb').innerHTML = '';
    $('relinkStrongWrap').hidden = !r.strong.length; $('relinkWeakWrap').hidden = !r.weak.length; $('relinkAmbWrap').hidden = !r.ambiguous.length;
    r.strong.forEach((it, i) => {
      const d = item(); const lb = document.createElement('label');
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true; cb.dataset.i = String(i); cb.className = 'rl-cb';
      const box = document.createElement('div');
      line(box, '旧路径：' + it.oldPath); line(box, '新路径：' + it.newPath); line(box, '笔记：' + it.mdName, 'why');
      lb.append(cb, box); d.appendChild(lb); $('relinkStrong').appendChild(d);
    });
    r.weak.forEach((it, i) => {
      const d = item();
      line(d, '旧路径：' + it.oldPath); line(d, '新路径：' + it.newPath); line(d, it.reason, 'why');
      const b = document.createElement('button'); b.textContent = '确认是这一张，关联'; b.onclick = () => applyPairs([{ md: it.md, newPath: it.newPath, weak: true }]);
      d.appendChild(b); $('relinkWeak').appendChild(d);
    });
    r.ambiguous.forEach((it) => {
      const d = item();
      line(d, '照片：' + it.newPath); (it.candidates || []).forEach((c) => line(d, '可能对应的笔记（原路径）：' + c.oldPath, 'why')); line(d, it.reason, 'why');
      $('relinkAmb').appendChild(d);
    });
    $('relinkOk').hidden = !r.strong.length;
    const n = r.strong.length;
    $('relinkIntro').textContent = n
      ? `在当前文件夹发现 ${n} 张照片的笔记还指向旧路径（照片应该是被移动过来的）。确认后只会更新笔记里的路径，不会改动照片。`
      : '没有可以一键确认的项目；下面的条目需要你自己判断或已被跳过。';
  }

  async function check(dir, manual) {
    if (!dir || !window.api || !api.relinkScan) return;
    const r = await api.relinkScan(dir);
    if (!r || !r.ok) { if (manual) alert('检查失败：' + ((r && r.error) || '未知错误')); return; }
    cur = r;
    const total = r.strong.length + r.weak.length + r.ambiguous.length;
    const key = dir + '|' + r.strong.length + '|' + r.weak.length + '|' + r.ambiguous.length;
    if (!total) { if (manual) alert('没有发现需要重新关联的笔记。'); return; }
    if (!manual && dismissed.has(key)) return;
    cur.key = key; $('relinkMsg').textContent = ''; renderRelink(); $('relinkDlg').hidden = false;
  }

  async function applyPairs(pairs) {
    if (!pairs.length) return;
    const res = await api.relinkApply(pairs);
    if (!res || !res.ok) { $('relinkMsg').textContent = '执行失败：' + ((res && res.error) || '未知错误'); return; }
    const bad = (res.failed || []).map((f) => f.error);
    $('relinkMsg').textContent = `已关联 ${res.done.length} 张` + (bad.length ? `；${bad.length} 张未处理：${[...new Set(bad)].join('；')}` : '');
    $('relinkDlg').hidden = true;
    if (typeof openDir === 'function' && S.dir) { await openDir(S.dir, true); if (S.sel) await select(S.sel); }
    $('saved').textContent = `已重新关联 ${res.done.length} 张照片的笔记`;
    if (bad.length) alert('有 ' + bad.length + ' 张未能关联：\n' + [...new Set(bad)].join('\n'));
  }

  $('relinkOk').onclick = () => {
    if (!cur) return;
    const pairs = [...document.querySelectorAll('#relinkStrong .rl-cb')].filter((c) => c.checked).map((c) => cur.strong[+c.dataset.i]).map((it) => ({ md: it.md, newPath: it.newPath, weak: false }));
    if (!pairs.length) { $('relinkMsg').textContent = '没有勾选任何项目。'; return; }
    applyPairs(pairs);
  };
  const closeRelink = () => { if (cur && cur.key) dismissed.add(cur.key); $('relinkDlg').hidden = true; };
  $('relinkClose').onclick = $('relinkLater').onclick = closeRelink;
  $('relinkDlg').onclick = (e) => { if (e.target.id === 'relinkDlg') closeRelink(); };

  // ── 笔记文件夹丢失 ──
  function showMissing(r) {
    $('nmOld').textContent = (r && r.notesDir) || S.notesDir || '';
    const sg = (r && r.notesSuggest) || [];
    $('nmSuggestWrap').hidden = !sg.length; $('nmSuggest').innerHTML = '';
    sg.forEach((x) => {
      const d = item(); line(d, x.dir); line(d, `其中有 ${x.mdCount} 个笔记文件`, 'why');
      const b = document.createElement('button'); b.textContent = '使用这个文件夹'; b.onclick = () => relocate(x.dir);
      d.appendChild(b); $('nmSuggest').appendChild(d);
    });
    $('notesMissingDlg').hidden = false;
  }
  async function relocate(dir) {
    let r = await api.notesRelocate(dir);
    if (r && r.empty) {
      if (!confirm('所选文件夹里没有找到任何笔记（.md）：\n' + r.dir + '\n\n仍要把它作为笔记文件夹吗？')) return;
      r = await api.notesRelocate(dir, true);
    }
    if (!r || !r.ok) { alert((r && r.error) || '设置失败'); return; }
    $('notesMissingDlg').hidden = true; $('notesBanner').hidden = true; window.__pmNotesMissing = false; missingDismissed = '';
    S.notesDir = r.dir; S.notesMode = 'unified';
    $('saved').textContent = `已重新指向笔记文件夹：${r.dir}（${r.mdCount} 个笔记），原有关联保持有效`;
    if (S.dir) { await openDir(S.dir, true); if (S.sel) await select(S.sel); }
  }
  $('nmPick').onclick = async () => { const d = await api.pickDir(); if (d) relocate(d); };
  $('nmBannerBtn').onclick = () => showMissing({ notesDir: S.notesDir, notesSuggest: S.notesSuggest || [] });
  const closeMissing = () => { missingDismissed = S.notesDir || '?'; $('notesMissingDlg').hidden = true; };
  $('nmLater').onclick = $('nmClose').onclick = closeMissing;
  $('notesMissingDlg').onclick = (e) => { if (e.target.id === 'notesMissingDlg') closeMissing(); };

  $('relinkCheckBtn').onclick = async () => {
    $('settings').hidden = true;
    if (!S.dir) { alert('请先选择一个图片文件夹'); return; }
    if (window.__pmNotesMissing) { showMissing({ notesDir: S.notesDir, notesSuggest: S.notesSuggest || [] }); return; }
    if (S.notesMode !== 'unified') { alert('照片重新关联只在「统一文件夹」保存模式下可用。'); return; }
    await check(S.dir, true);
  };
  addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (!$('relinkDlg').hidden) closeRelink(); if (!$('notesMissingDlg').hidden) closeMissing(); } });

  window.pmRelink = {
    showMissing,
    afterList(r, dir) {
      const missing = !!(r && r.notesMissing);
      window.__pmNotesMissing = missing; S.notesSuggest = (r && r.notesSuggest) || [];
      $('notesBanner').hidden = !missing;
      if (missing) {
        $('notesBannerText').textContent = `找不到「图片笔记」文件夹（${(r.notesDir || S.notesDir || '')}），标签和笔记暂时无法读取或保存。`;
        if (missingDismissed !== (r.notesDir || S.notesDir || '?')) showMissing(r);
        return;
      }
      if (dir && (r.notesMode || S.notesMode) === 'unified') check(dir, false).catch((e) => { try { console.error('[图片管理器]', e); } catch (_) { /* ignore */ } });
    },
    check,
  };
})();
