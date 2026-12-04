// 注意：Electron 默认开启 renderer sandbox，预加载脚本只能 require('electron')，
// 不能 require 本地文件（例如 ./gcj）。坐标转换请走渲染进程的 gcj.js 脚本。
const { contextBridge, ipcRenderer } = require('electron');
const inv = (c) => (...a) => ipcRenderer.invoke(c, ...a);
contextBridge.exposeInMainWorld('api', {
  init: inv('init'), pickDir: inv('pick-dir'), list: inv('list'), info: inv('info'), save: inv('save'),
  scan: inv('scan'), del: inv('delete'), exportNotes: inv('export'),
  settings: inv('settings'), applySettings: inv('apply-settings'), deleteTag: inv('delete-tag'),
  openFile: inv('open-file'), reveal: inv('reveal'), rename: inv('rename'),
  clearManualLocation: inv('clear-manual-location'),
  fsPaste: inv('fs-paste'), relinkScan: inv('relink-scan'), relinkApply: inv('relink-apply'), notesRelocate: inv('notes-relocate'),
  aiGet: inv('ai-get'), aiSet: inv('ai-set'), aiClearKey: inv('ai-clear-key'), aiTest: inv('ai-test'),
  agentSend: inv('agent-send'), agentStop: inv('agent-stop'), agentClear: inv('agent-clear'), agentConfirm: inv('agent-confirm'), agentCancelPlan: inv('agent-cancel-plan'),
  onAgentEvent: (cb) => ipcRenderer.on('agent-event', (_e, evt) => cb(evt)),
  onProgress: (cb) => ipcRenderer.on('scan-progress', (_e, d, t) => cb(d, t)),
  sep: process.platform === 'win32' ? '\\' : '/',
  isDev: !!process.env.PM_TEST,
});
