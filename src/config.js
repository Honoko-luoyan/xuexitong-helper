import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(PROJECT_ROOT, 'data');
export const CFT_DIR = path.join(PROJECT_ROOT, 'chrome-for-testing');
export const PROFILE_DIR = path.join(DATA_DIR, 'chrome-profile');
export const LOG_DIR = path.join(DATA_DIR, 'logs');

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

export const DEFAULT_PROVIDER_TOKENS = {
  icodef: '',
  icodef_go: '',
  yanxi: '',
  tikuhai: '',
  wanneng: '',
  aidian: '',
  lemon: '',
  ze: '',
  like: ''
};

export const DEFAULT_PROVIDER_ENABLED = {
  icodef: true,
  buguake: true,
  bing_web: true,
  icodef_go: true,
  aidian_free: true,
  wanneng_free: true,
  muketool: true,
  yanxi: true,
  tikuhai: true,
  wanneng: true,
  aidian: true,
  lemon: true,
  ze: true,
  like: true
};

const DEFAULT_CONFIG = {
  chromePath: '',
  deepseekApiKey: '',
  deepseekModel: 'deepseek-chat',
  deepseekBaseUrl: 'https://api.deepseek.com',
  deepseekWebSearch: true,
  publicTikuEnabled: true,
  customApis: [],
  providerTokens: { ...DEFAULT_PROVIDER_TOKENS },
  providerEnabled: { ...DEFAULT_PROVIDER_ENABLED },
  videoSpeedFactor: 2,
  safeVideoMode: true,
  skipCompleted: true,
  autoSubmitWork: false,
  courseAutoSubmit: true,
  examAutoSubmit: false,
  examRedoAllowed: false,
  similarityThreshold: 0.92,
  questionDelayMs: 600,
  docSeconds: 15
};

let currentConfig = null;

export function ensureDataDirs() {
  for (const dir of [DATA_DIR, CFT_DIR, PROFILE_DIR, LOG_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function sanitizeCustomApis(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue;
    const url = String(item.url || '').trim();
    const name = String(item.name || '').trim().slice(0, 30) || '自定义题库';
    if (!url) continue;
    out.push({
      id: String(item.id || crypto.randomBytes(4).toString('hex')),
      name,
      url: url.slice(0, 500),
      method: String(item.method || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST',
      token: typeof item.token === 'string' ? item.token.trim() : '',
      style: ['ocs', 'adapter', 'question'].includes(item.style) ? item.style : 'ocs',
      answerPath: String(item.answerPath || '').trim().slice(0, 80),
      enabled: item.enabled !== false
    });
  }
  return out;
}

function mergeConfig(saved) {
  const merged = { ...DEFAULT_CONFIG, ...saved };
  merged.providerTokens = {
    ...DEFAULT_PROVIDER_TOKENS,
    ...(saved.providerTokens || {}),
    ...(saved.yanxiToken ? { yanxi: saved.yanxiToken } : {})
  };
  merged.providerEnabled = { ...DEFAULT_PROVIDER_ENABLED, ...(saved.providerEnabled || {}) };
  if (!saved.providerEnabled && typeof saved.publicTikuEnabled === 'boolean') {
    for (const k of Object.keys(DEFAULT_PROVIDER_ENABLED).filter((id) => !['yanxi', 'tikuhai', 'wanneng', 'aidian', 'lemon', 'ze', 'like'].includes(id))) {
      merged.providerEnabled[k] = saved.publicTikuEnabled;
    }
  }
  merged.customApis = sanitizeCustomApis(saved.customApis);
  if (process.env.CX_DEEPSEEK_BASE_URL) merged.deepseekBaseUrl = process.env.CX_DEEPSEEK_BASE_URL;
  merged.videoSpeedFactor = clamp(Number(merged.videoSpeedFactor) || 2, 0.5, 4);
  merged.similarityThreshold = clamp(Number(merged.similarityThreshold) || 0.92, 0.6, 1);
  merged.questionDelayMs = clamp(Number(merged.questionDelayMs) || 0, 0, 10000);
  return merged;
}

export function loadConfig() {
  ensureDataDirs();
  if (currentConfig) return currentConfig;
  let saved = {};
  try {
    if (fs.existsSync(CONFIG_FILE)) saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (err) {
    console.error('读取配置失败，使用默认配置：', err.message);
  }
  currentConfig = mergeConfig(saved);
  return currentConfig;
}

export function updateConfig(patch) {
  const cfg = loadConfig();
  const allowedKeys = Object.keys(DEFAULT_CONFIG).filter((k) => !['providerTokens', 'providerEnabled', 'customApis'].includes(k));
  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) cfg[key] = patch[key];
  }

  if (patch.providerTokens && typeof patch.providerTokens === 'object') {
    for (const [k, v] of Object.entries(patch.providerTokens)) {
      if (Object.prototype.hasOwnProperty.call(DEFAULT_PROVIDER_TOKENS, k) && typeof v === 'string') {
        cfg.providerTokens[k] = v === '__CLEAR__' ? '' : v.trim();
      }
    }
  }
  if (patch.providerEnabled && typeof patch.providerEnabled === 'object') {
    for (const [k, v] of Object.entries(patch.providerEnabled)) {
      if (Object.prototype.hasOwnProperty.call(DEFAULT_PROVIDER_ENABLED, k)) {
        cfg.providerEnabled[k] = Boolean(v);
      }
    }
  }
  if (Array.isArray(patch.customApis)) {
    // 合并已存 Token：新列表里同 id 且 token 为空或掩码时沿用旧 token
    const cleaned = sanitizeCustomApis(patch.customApis);
    const oldList = cfg.customApis || [];
    for (const item of cleaned) {
      const rawItem = patch.customApis.find((x) => String(x.id || '') === item.id);
      const old = oldList.find((o) => o.id === item.id);
      if ((!item.token || item.token.includes('****')) && old) {
        item.token = old.token;
      }
      void rawItem;
    }
    cfg.customApis = cleaned;
  }
  if (typeof patch.yanxiToken === 'string') {
    if (patch.yanxiToken === '__CLEAR__') cfg.providerTokens.yanxi = '';
    else if (patch.yanxiToken.trim() && !patch.yanxiToken.includes('****')) cfg.providerTokens.yanxi = patch.yanxiToken.trim();
  }
  if (patch.publicTikuEnabled === false) {
    for (const k of ['icodef', 'buguake', 'bing_web', 'icodef_go', 'aidian_free', 'wanneng_free', 'muketool']) cfg.providerEnabled[k] = false;
  }

  cfg.videoSpeedFactor = clamp(Number(cfg.videoSpeedFactor) || 2, 0.5, 4);
  cfg.similarityThreshold = clamp(Number(cfg.similarityThreshold) || 0.92, 0.6, 1);
  cfg.questionDelayMs = clamp(Number(cfg.questionDelayMs) || 0, 0, 10000);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  atomicWriteJson(CONFIG_FILE, cfg);
  return cfg;
}

export function getPublicConfig() {
  const cfg = { ...loadConfig() };
  cfg.deepseekApiKeyMasked = maskSecret(cfg.deepseekApiKey);
  cfg.hasDeepseekKey = Boolean(cfg.deepseekApiKey);
  cfg.providerTokensMasked = {};
  cfg.providerTokenSet = {};
  for (const [k, v] of Object.entries(cfg.providerTokens)) {
    cfg.providerTokensMasked[k] = maskSecret(v);
    cfg.providerTokenSet[k] = Boolean(v);
  }
  cfg.customApis = (cfg.customApis || []).map((c) => ({
    ...c,
    token: undefined,
    tokenMasked: maskSecret(c.token),
    tokenSet: Boolean(c.token)
  }));
  delete cfg.deepseekApiKey;
  delete cfg.providerTokens;
  return cfg;
}

export function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

export function maskSecret(s) {
  if (!s) return '';
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

export function atomicWriteJson(file, obj) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function todayLogFile() {
  ensureDataDirs();
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return path.join(LOG_DIR, `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.log`);
}
