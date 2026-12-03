const { contextBridge, ipcRenderer } = require('electron');
const gcj = require('./gcj');
const inv = (c) => (...a) => ipcRenderer.invoke(c, ...a);
contextBridge.exposeInMainWorld('api', {
  init: inv('init'), pickDir: inv('pick-dir'), list: inv('list'), info: inv('info'), save: inv('save'),
  scan: inv('scan'), del: inv('delete'), exportNotes: inv('export'),
  settings: inv('settings'), applySettings: inv('apply-settings'), deleteTag: inv('delete-tag'),
  openFile: inv('open-file'), reveal: inv('reveal'), rename: inv('rename'),
  batchEdit: inv('batch-edit'), clearManualLocation: inv('clear-manual-location'),
  wgsToGcj: (lng, lat) => gcj.wgs84ToGcj02(lng, lat),
  gcjToWgs: (lng, lat) => gcj.gcj02ToWgs84(lng, lat),
  onProgress: (cb) => ipcRenderer.on('scan-progress', (_e, d, t) => cb(d, t)),
  sep: process.platform === 'win32' ? '\\' : '/',
  isDev: !!process.env.PM_TEST,
});
