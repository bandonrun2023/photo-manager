// AI 配置：Base URL / 模型名 / 温度保存在 userData/ai.json；API Key 用 Electron safeStorage 加密后存放，
// 不写入 md、不写日志、不返回给渲染进程。safeStorage 通过参数注入，便于测试。
const fs = require('fs');

const DEFAULTS = { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', temperature: null };

function normalizeBase(u) {
  let s = String(u || '').trim().replace(/\/+$/, '');
  if (!s) s = DEFAULTS.baseUrl;
  if (!/^https?:\/\//i.test(s)) throw new Error('Base URL 需要以 http:// 或 https:// 开头');
  return s;
}

function create({ file, safeStorage }) {
  let data = null;
  const load = () => {
    if (data) return data;
    let raw = {};
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 首次使用 */ }
    data = { ...DEFAULTS, ...raw };
    return data;
  };
  const flush = () => fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  const canEncrypt = () => { try { return !!(safeStorage && safeStorage.isEncryptionAvailable()); } catch { return false; } };

  function publicView() {
    const d = load();
    return { baseUrl: d.baseUrl, model: d.model, temperature: d.temperature, hasKey: !!d.keyEnc, encryptionAvailable: canEncrypt() };
  }
  // apiKey：undefined 或空字符串表示保持原 Key 不变
  function save({ baseUrl, model, temperature, apiKey }) {
    const d = load();
    const next = { ...d };
    next.baseUrl = normalizeBase(baseUrl);
    next.model = String(model || '').trim() || DEFAULTS.model;
    if (temperature === '' || temperature == null) next.temperature = null;
    else {
      const t = Number(temperature);
      if (!Number.isFinite(t) || t < 0 || t > 2) throw new Error('温度需要在 0 到 2 之间，或留空使用服务默认值');
      next.temperature = t;
    }
    if (apiKey && String(apiKey).trim()) {
      if (!canEncrypt()) throw new Error('当前系统不支持安全加密存储，无法保存 API Key');
      next.keyEnc = safeStorage.encryptString(String(apiKey).trim()).toString('base64');
    }
    data = next; flush();
    return publicView();
  }
  function clearKey() { load(); delete data.keyEnc; flush(); return publicView(); }
  function getKey() {
    const d = load();
    if (!d.keyEnc || !canEncrypt()) return '';
    try { return safeStorage.decryptString(Buffer.from(d.keyEnc, 'base64')); } catch { return ''; }
  }
  function getRuntime() {
    const d = load();
    return { baseUrl: d.baseUrl, model: d.model, temperature: d.temperature, apiKey: getKey() };
  }
  return { publicView, save, clearKey, getKey, getRuntime };
}

module.exports = { create, DEFAULTS, normalizeBase };
