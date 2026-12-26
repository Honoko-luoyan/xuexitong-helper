import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, atomicWriteJson, loadConfig } from './config.js';
import { queryDeepSeek } from './deepseek.js';
import { normalizeText, textSimilarity, queryVariants, cleanStemForQuery } from './tiku-sim.js';
import {
  PROVIDERS, PROVIDER_MAP, FREE_PROVIDER_IDS, TOKEN_PROVIDER_IDS,
  DEFAULT_FREE_ORDER, DEFAULT_TOKEN_ORDER, queryProviderById, queryCustomApi, bingSearch
} from './providers.js';

export { normalizeText, textSimilarity } from './tiku-sim.js';

const CACHE_FILE = path.join(DATA_DIR, 'tiku-cache.json');
const GARBAGE_RE = /公众号|加群|微信[号：:]?|QQ群|客服|充值|付费题库|购买|吃饭饭|掉分分|李恒雅|叛逆|未搜索到答案|暂未收录|扫码关注|联系群主/i;

let cacheData = null;
let cacheIndex = new Map();
let saveTimer = null;
let statusListener = null;

const providerHealth = {};
function initHealth(id) {
  return {
    ok: null, msg: '未探测', checkedAt: 0, failures: 0, cooldownUntil: 0,
    lastStatus: 'idle', lastDetail: '待查询', lastLatencyMs: 0, lastQuestionShort: '', lastAt: 0
  };
}
for (const p of PROVIDERS) providerHealth[p.id] = initHealth(p.id);
providerHealth.deepseek = initHealth('deepseek');
providerHealth.local = initHealth('local');

function virtualMeta(id) {
  if (id === 'deepseek') return { id: 'deepseek', name: 'DeepSeek AI', kind: 'ai' };
  if (id === 'local') return { id: 'local', name: '本地题库', kind: 'local' };
  return null;
}

const customHealth = {};

let stats = { totalQueries: 0, localHits: 0, onlineHits: 0, deepseekCalls: 0, deepseekTokens: 0 };

export function setProviderStatusListener(fn) {
  statusListener = fn;
}

function emitStatus(providerId, patch) {
  const meta = PROVIDER_MAP.get(providerId) || virtualMeta(providerId) ||
    (providerId.startsWith('custom_') ? { id: providerId, name: providerId, kind: 'custom' } : null);
  if (!meta) return;
  if (providerId.startsWith('custom_')) {
    if (!customHealth[providerId]) customHealth[providerId] = initHealth(providerId);
    Object.assign(customHealth[providerId], patch);
    if (statusListener) {
      const cfg = loadConfig();
      const api = (cfg.customApis || []).find((c) => `custom_${c.id}` === providerId);
      statusListener({
        providerId, name: api?.name || meta.name, kind: 'custom',
        status: customHealth[providerId].lastStatus, detail: customHealth[providerId].lastDetail,
        latencyMs: customHealth[providerId].lastLatencyMs, questionShort: customHealth[providerId].lastQuestionShort,
        enabled: api ? api.enabled !== false : true
      });
    }
    return;
  }

  const h = providerHealth[providerId];
  Object.assign(h, patch);
  if (statusListener) {
    statusListener({
      providerId, name: meta.name, kind: meta.kind,
      status: h.lastStatus, detail: h.lastDetail,
      latencyMs: h.lastLatencyMs, questionShort: h.lastQuestionShort,
      ok: h.ok, checkedAt: h.checkedAt,
      tokenConfigured: meta.kind === 'token' ? Boolean(loadConfig().providerTokens[providerId]) : undefined,
      enabled: meta.kind === 'ai' || meta.kind === 'local' ? true : Boolean(loadConfig().providerEnabled[providerId])
    });
  }
}

export function getProviderStatuses() {
  const cfg = loadConfig();
  const out = {};
  for (const p of PROVIDERS) {
    out[p.id] = {
      ...providerHealth[p.id],
      status: providerHealth[p.id].lastStatus,
      cooldownUntil: providerHealth[p.id].cooldownUntil > Date.now() ? providerHealth[p.id].cooldownUntil : 0,
      enabled: Boolean(cfg.providerEnabled[p.id]),
      tokenConfigured: p.kind === 'token' ? Boolean(cfg.providerTokens[p.id]) : undefined,
      name: p.name, kind: p.kind, siteUrl: p.siteUrl, note: p.note
    };
  }
  out.deepseek = { ...providerHealth.deepseek, status: providerHealth.deepseek.lastStatus, name: 'DeepSeek AI', kind: 'ai', enabled: Boolean(cfg.deepseekApiKey) };
  return out;
}

export function getCustomApiStatuses() {
  const cfg = loadConfig();
  return (cfg.customApis || []).map((api) => {
    const id = `custom_${api.id}`;
    const h = customHealth[id] || initHealth(id);
    return {
      providerId: id, id: api.id, name: api.name, url: api.url, method: api.method,
      tokenConfigured: Boolean(api.token), enabled: api.enabled !== false,
      status: h.lastStatus, lastDetail: h.lastDetail, lastLatencyMs: h.lastLatencyMs
    };
  });
}

function ensureCacheLoaded() {
  if (cacheData) return;
  cacheData = { items: [] };
  try {
    if (fs.existsSync(CACHE_FILE)) {
      cacheData = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      if (!Array.isArray(cacheData.items)) cacheData.items = [];
    }
  } catch {
    cacheData = { items: [] };
  }
  rebuildIndex();
}

function rebuildIndex() {
  cacheIndex = new Map();
  for (const item of cacheData.items) {
    if (!cacheIndex.has(item.normStem)) cacheIndex.set(item.normStem, item);
  }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushCache, 400);
  saveTimer.unref?.();
}

export function flushCache() {
  if (!cacheData) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    atomicWriteJson(CACHE_FILE, cacheData);
  } catch (err) {
    console.error('保存题库缓存失败：', err.message);
  }
}

export function getTikuStats() {
  ensureCacheLoaded();
  return {
    cacheCount: cacheData.items.length,
    providerStatuses: getProviderStatuses(),
    customApiStatuses: getCustomApiStatuses(),
    stats: { ...stats }
  };
}

export function clearLocalCache() {
  ensureCacheLoaded();
  cacheData.items = [];
  rebuildIndex();
  flushCache();
  return cacheData.items.length;
}

function stripAnswerPrefix(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/^(正确答案|答案|参考答案|答)\s*[:：是为]?\s*/i, '')
    .replace(/^[\s"'“”]+|[\s"'“”]+$/g, '')
    .trim();
}

function splitRawAnswer(raw) {
  if (Array.isArray(raw)) return raw.map((x) => stripAnswerPrefix(x)).filter(Boolean);
  const s = stripAnswerPrefix(raw);
  if (!s) return [];
  if (s.includes('#')) return s.split('#').map(stripAnswerPrefix).filter(Boolean);
  if (s.includes('---')) return s.split('---').map(stripAnswerPrefix).filter(Boolean);
  return [s];
}

function cleanOptions(options = []) {
  return options.map((o) => String(o || '').replace(/^\s*[A-Z]\s*[.、．:：]\s*/i, '').trim());
}

function extractLetters(s) {
  const matches = String(s).toUpperCase().match(/[A-Z]/g) || [];
  return [...new Set(matches)].sort();
}

function letterAt(idx) {
  return String.fromCharCode(65 + idx);
}

export function resolveToOptions(rawAnswer, question, source = '') {
  const q = { ...question, options: cleanOptions(question.options || []) };
  const parts = splitRawAnswer(rawAnswer).filter((p) => !GARBAGE_RE.test(p));
  if (!parts.length) return null;

  if (q.type === 'fill' || q.type === 'essay') {
    const texts = parts.map((p) => p.replace(/[【】]/g, '').trim());
    return { letters: [], texts, confidence: 0.85 };
  }

  if (q.type === 'judge') {
    const joined = parts.join(' ');
    const letterOnly = /^[A-Z#、,\s]+$/i.test(joined) && q.options.length >= 2;
    let positive = null;
    if (letterOnly) {
      const letters = extractLetters(joined);
      const idx = letters[0].charCodeAt(0) - 65;
      positive = idx === 0;
    } else {
      const norm = normalizeText(joined);
      if (/^(正确|对|是|true|yes|√|t)/.test(norm) || norm === '1') positive = true;
      else if (/^(错误|错|否|false|no|×|x|f)/.test(norm) || norm === '0') positive = false;
    }
    if (positive !== null) {
      const idx = q.options.findIndex((o) => (positive ? /正确|对|√|是/i.test(o) : /错误|错|×|否/i.test(o)));
      return { letters: [idx >= 0 ? letterAt(idx) : positive ? 'A' : 'B'], texts: [positive ? '正确' : '错误'], confidence: 0.95 };
    }
    return { letters: [], texts: [joined], confidence: 0.6 };
  }

  const lettersPattern = parts.every((p) => /^[A-Z]$/i.test(p)) || /^[A-Z](?:\s*[#、,，\s]\s*[A-Z])+$/i.test(parts.join('#'));
  if (lettersPattern) {
    const letters = parts.length > 1 ? parts.map((p) => p.toUpperCase()) : extractLetters(parts[0]);
    const valid = letters.filter((l) => l.charCodeAt(0) - 65 < q.options.length);
    if (valid.length) {
      const texts = valid.map((l) => q.options[l.charCodeAt(0) - 65]);
      return {
        letters: valid,
        texts,
        confidence: source === 'deepseek' ? 0.9 : 0.8,
        note: source === 'deepseek' ? '' : '返回字母选项已按当前位置映射，留意乱序'
      };
    }
  }

  if (q.type === 'single') {
    const target = parts[0];
    let bestIdx = -1;
    let bestScore = 0;
    q.options.forEach((opt, idx) => {
      const score = textSimilarity(target, opt);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    });
    if (bestIdx >= 0 && bestScore >= 0.45) {
      return { letters: [letterAt(bestIdx)], texts: [q.options[bestIdx]], confidence: bestScore };
    }
    return null;
  }

  const matchedIdx = new Set();
  let minScore = 1;
  for (const p of parts) {
    let bestIdx = -1;
    let bestScore = 0;
    q.options.forEach((opt, idx) => {
      const score = textSimilarity(p, opt);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    });
    if (bestIdx >= 0 && bestScore >= 0.45) {
      matchedIdx.add(bestIdx);
      minScore = Math.min(minScore, bestScore);
    }
  }
  if (!matchedIdx.size) return null;
  const indices = [...matchedIdx].sort((a, b) => a - b);
  return {
    letters: indices.map(letterAt),
    texts: indices.map((i) => q.options[i]),
    confidence: minScore
  };
}

function localLookup(question, config) {
  ensureCacheLoaded();
  const normStem = normalizeText(question.stem);
  if (!normStem) return null;
  const exactRaw = cacheIndex.get(normStem);
  const exact = exactRaw && (!question.courseKey || !exactRaw.courseKeys?.length || exactRaw.courseKeys.includes(question.courseKey)) ? exactRaw : null;
  let chosen = exact;

  if (!chosen && cacheData.items.length <= 8000) {
    const threshold = config.similarityThreshold || 0.92;
    let best = null;
    let bestScore = 0;
    for (const item of cacheData.items) {
      if (question.courseKey && item.courseKeys?.length && !item.courseKeys.includes(question.courseKey)) continue;
      if (Math.abs(item.normStem.length - normStem.length) / Math.max(item.normStem.length, normStem.length) > 0.2) continue;
      const score = textSimilarity(question.stem, item.stem);
      if (score >= threshold && score > bestScore) {
        best = item;
        bestScore = score;
      }
    }
    chosen = best;
  }
  if (!chosen) return null;

  // 防选项乱序 bug：只要当前是选择题且有缓存文字答案，统一按文字对当前选项重映射，绝不直接套旧字母
  const hasOptionsNow = question.options && question.options.length > 0 && question.type !== 'fill' && question.type !== 'judge' && question.type !== 'essay';
  if (hasOptionsNow && chosen.texts?.length) {
    const remapped = resolveToOptions(chosen.texts, question, 'local');
    if (remapped && remapped.letters.length) return { ...chosen, ...remapped };
  }
  return { ...chosen };
}

function saveToLocalCache(question, resolved, source) {
  ensureCacheLoaded();
  const normStem = normalizeText(question.stem);
  if (!normStem || (resolved.letters.length === 0 && resolved.texts.length === 0)) return;
  const existingIdx = cacheData.items.findIndex((it) => it.normStem === normStem);
  const existing = existingIdx >= 0 ? cacheData.items[existingIdx] : null;
  const courseKeys = [...new Set([...(existing?.courseKeys || []), ...(question.courseKey ? [question.courseKey] : [])])];
  const keepSource = existing && existing.source === 'import' ? 'import' : source === 'deepseek' ? 'deepseek' : 'online';
  const record = {
    normStem,
    stem: question.stem,
    type: question.type,
    options: cleanOptions(question.options || []),
    letters: resolved.letters || [],
    texts: resolved.texts || [],
    source: keepSource,
    originProvider: source,
    courseKeys,
    updatedAt: new Date().toISOString()
  };
  if (existingIdx >= 0) cacheData.items[existingIdx] = record;
  else cacheData.items.push(record);
  cacheIndex.set(normStem, cacheData.items[existingIdx >= 0 ? existingIdx : cacheData.items.length - 1]);
  scheduleSave();
}

function isRateLimitError(msg) {
  return /流控|限额|流量过大|限流|频繁|速度太快|并发限制|忙不过|429|HTTP 403|HTTP 429/i.test(msg);
}

function isMissError(msg) {
  return /未搜索到|未命中|未收录|未返回检索结果|相似度不足|空答案|未解析到答案|无解析答案|摘要未明确给出答案|网页搜索未返回结果/i.test(msg);
}

function orderedCandidates(opts, config) {
  const freeEnabled = FREE_PROVIDER_IDS.filter((id) => config.providerEnabled[id] !== false);
  const tokenEnabled = TOKEN_PROVIDER_IDS.filter((id) => config.providerEnabled[id] !== false && Boolean(config.providerTokens[id]));
  const customEnabled = (config.customApis || []).filter((c) => c.enabled !== false).map((c) => `custom_${c.id}`);
  let order = [
    ...DEFAULT_FREE_ORDER.filter((id) => freeEnabled.includes(id)),
    ...freeEnabled.filter((id) => !DEFAULT_FREE_ORDER.includes(id)),
    ...customEnabled,
    ...DEFAULT_TOKEN_ORDER.filter((id) => tokenEnabled.includes(id))
  ];
  if (Array.isArray(opts.providerOrder) && opts.providerOrder.length) {
    const validSet = new Set([...freeEnabled, ...tokenEnabled, ...customEnabled]);
    const preferred = opts.providerOrder.filter((id) => validSet.has(id));
    order = [...preferred, ...order.filter((id) => !preferred.includes(id))];
  }
  return { freeEnabled, tokenEnabled, customEnabled, order };
}

export async function solveQuestion(question, log = () => {}, opts = {}) {
  const config = loadConfig();
  stats.totalQueries++;
  const trace = [];
  const qShort = cleanStemForQuery(question.stem).slice(0, 24);

  // 1. 本地题库
  const local = localLookup(question, config);
  if (local && (local.letters?.length || local.texts?.length)) {
    stats.localHits++;
    trace.push({ providerId: 'local', name: '本地题库', status: 'hit', detail: '本地直接命中（未发在线查询）', latencyMs: 0 });
    emitStatus('local', { lastStatus: 'hit', lastDetail: `本地命中：${qShort}`, lastQuestionShort: qShort });
    const label = local.source === 'import' ? '导入题库'
      : local.source === 'deepseek' || local.source === 'online' ? `本地缓存(${PROVIDER_MAP[local.originProvider]?.name || '已沉淀'})`
      : '本地缓存';
    return {
      found: true,
      source: local.source === 'import' ? 'import' : 'local-cache',
      sourceLabel: label,
      letters: local.letters || [],
      texts: local.texts || [],
      confidence: local.confidence ?? 0.98,
      trace
    };
  }

  // 2. 在线题库供应商（带题干变体重试：标准清洗 -> 括号占位统一版）
  const { freeEnabled, tokenEnabled, customEnabled, order } = orderedCandidates(opts, config);
  const customMap = new Map((config.customApis || []).map((c) => [`custom_${c.id}`, c]));

  if (!opts.onlineDisabled) {
    const disabledFree = FREE_PROVIDER_IDS.filter((id) => !order.includes(id));
    for (const id of [...order, ...disabledFree]) {
      if (id.startsWith('custom_')) {
        const api = customMap.get(id);
        if (!api) continue;
        const meta = { name: api.name, kind: 'custom' };
        if (api.enabled === false || !customEnabled.includes(id)) {
          trace.push({ providerId: id, name: api.name, status: 'disabled', detail: '已停用', latencyMs: 0 });
          emitStatus(id, { lastStatus: 'disabled', lastDetail: '已停用' });
          continue;
        }
        emitStatus(id, { lastStatus: 'querying', lastDetail: '查询中...', lastQuestionShort: qShort });
        const start = Date.now();
        try {
          const raw = await queryCustomApi(api, { ...question, stem: queryVariants(question.stem)[0] });
          const latency = Date.now() - start;
          const resolved = resolveToOptions(raw, question, 'custom');
          if (resolved && (resolved.letters.length || resolved.texts.length)) {
            emitStatus(id, { lastStatus: 'hit', lastDetail: `命中（自定义接口，${latency}ms）`, lastLatencyMs: latency, ok: true });
            trace.push({ providerId: id, name: api.name, status: 'hit', detail: `命中（${latency}ms）`, latencyMs: latency });
            saveToLocalCache(question, resolved, id);
            stats.onlineHits++;
            return { found: true, source: id, sourceLabel: meta.name, ...resolved, trace };
          }
          emitStatus(id, { lastStatus: 'miss', lastDetail: '自定义接口答案无法映射选项', lastLatencyMs: latency, ok: true });
          trace.push({ providerId: id, name: api.name, status: 'miss', detail: `无法映射（${latency}ms）`, latencyMs: latency });
        } catch (err) {
          const msg = err.name === 'AbortError' ? '自定义接口超时（>8s）' : (err.message || '请求失败');
          const st = isRateLimitError(msg) ? 'ratelimit' : (isMissError(msg) ? 'miss' : 'error');
          emitStatus(id, { lastStatus: st, lastDetail: msg.slice(0, 40), lastLatencyMs: Date.now() - start, ok: st === 'miss' });
          trace.push({ providerId: id, name: api.name, status: st, detail: `${msg.slice(0, 35)}（${Date.now() - start}ms）`, latencyMs: Date.now() - start });
        }
        continue;
      }

      const meta = PROVIDER_MAP.get(id);
      if (!meta) continue;
      const isTokenKind = meta.kind === 'token';
      if (!isTokenKind && !freeEnabled.includes(id)) {
        trace.push({ providerId: id, name: meta.name, status: 'disabled', detail: '已在 WebUI 关闭', latencyMs: 0 });
        emitStatus(id, { lastStatus: 'disabled', lastDetail: '已在 WebUI 关闭' });
        continue;
      }
      if (isTokenKind && !tokenEnabled.includes(id)) continue;

      const h = providerHealth[id];
      if (h.cooldownUntil > Date.now()) {
        const remain = Math.ceil((h.cooldownUntil - Date.now()) / 1000);
        trace.push({ providerId: id, name: meta.name, status: 'cooldown', detail: `冷却中（剩 ${remain}s）：${h.msg || ''}`, latencyMs: 0 });
        emitStatus(id, { lastStatus: 'cooldown', lastDetail: `冷却中（剩 ${remain}s）` });
        continue;
      }

      const variants = queryVariants(question.stem, question.options).slice(0, 2);
      emitStatus(id, { lastStatus: 'querying', lastDetail: '查询中...', lastQuestionShort: qShort });
      const totalStart = Date.now();
      let hitResult = null;
      let lastMissDetail = '';
      let lastMissStatus = 'miss';
      let stopThisProvider = false;

      for (let vi = 0; vi < variants.length && !stopThisProvider; vi++) {
        const qForApi = { ...question, stem: variants[vi] };
        const start = Date.now();
        try {
          const token = isTokenKind ? config.providerTokens[id] : (id === 'icodef' || id === 'icodef_go' ? (config.providerTokens[id] || '') : '');
          const raw = await queryProviderById(id, qForApi, token);
          const latency = Date.now() - start;
          const resolved = resolveToOptions(raw, question, id);
          if (resolved && (resolved.letters.length || resolved.texts.length)) {
            hitResult = { raw, resolved, latency, variantIndex: vi };
            break;
          }
          lastMissDetail = '返回结果无法映射选项';
          lastMissStatus = 'miss';
        } catch (err) {
          const msg = err.name === 'AbortError' ? `超时（>${Math.round(meta.timeoutMs / 1000)}s）` : (err.message || '请求失败');
          // 先判流控，再判未命中（避免含多个关键词的流控文案被误判成普通未命中）
          if (isRateLimitError(msg)) {
            lastMissDetail = msg;
            lastMissStatus = 'ratelimit';
            stopThisProvider = true; // 流控时不再用变体重试刺激服务器
          } else if (isMissError(msg)) {
            lastMissDetail = '未搜到该题';
            lastMissStatus = 'miss';
          } else {
            lastMissDetail = msg;
            lastMissStatus = 'error';
            // 网络/服务器错误换一个变体再试一次意义不大，直接停止该供应商
            stopThisProvider = true;
          }
        }
      }

      const totalLatency = Date.now() - totalStart;
      if (hitResult) {
        h.ok = true; h.failures = 0; h.msg = '正常'; h.cooldownUntil = 0;
        emitStatus(id, { lastStatus: 'hit', lastDetail: `命中：${hitResult.resolved.texts.join(' / ').slice(0, 28) || hitResult.resolved.letters.join('')}`, lastLatencyMs: totalLatency, ok: true, msg: '正常' });
        trace.push({ providerId: id, name: meta.name, status: 'hit', detail: `命中（${totalLatency}ms${hitResult.variantIndex > 0 ? '，变体重试' : ''}）`, latencyMs: totalLatency });
        saveToLocalCache(question, hitResult.resolved, id);
        stats.onlineHits++;
        return {
          found: true, source: id, sourceLabel: meta.name,
          ...hitResult.resolved, latencyMs: totalLatency, trace
        };
      }

      if (lastMissStatus === 'ratelimit') {
        const cdMs = /限额|超出每日/.test(lastMissDetail) ? 30 * 60 * 1000 : 90 * 1000;
        h.cooldownUntil = Date.now() + cdMs;
        h.msg = lastMissDetail;
        emitStatus(id, { lastStatus: 'ratelimit', lastDetail: `限流冷却 ${Math.round(cdMs / 60000)} 分钟：${lastMissDetail.slice(0, 30)}`, lastLatencyMs: totalLatency, ok: true });
        trace.push({ providerId: id, name: meta.name, status: 'ratelimit', detail: `限流冷却`, latencyMs: totalLatency });
        log(`题库 [${meta.name}] 触发限流：${lastMissDetail.slice(0, 50)}，临时冷却`, 'warn');
      } else if (lastMissStatus === 'miss') {
        h.ok = true; h.msg = '接口正常'; h.failures = 0;
        emitStatus(id, { lastStatus: 'miss', lastDetail: lastMissDetail || '未搜到该题', lastLatencyMs: totalLatency, ok: true, msg: '接口正常' });
        trace.push({ providerId: id, name: meta.name, status: 'miss', detail: `未命中（${totalLatency}ms）`, latencyMs: totalLatency });
      } else {
        h.failures++;
        if (h.failures >= 3) h.cooldownUntil = Date.now() + 10 * 60 * 1000;
        h.ok = false; h.msg = lastMissDetail;
        emitStatus(id, { lastStatus: 'error', lastDetail: lastMissDetail.slice(0, 50), lastLatencyMs: totalLatency, ok: false, msg: lastMissDetail });
        trace.push({ providerId: id, name: meta.name, status: 'error', detail: `${lastMissDetail.slice(0, 36)}（${totalLatency}ms）`, latencyMs: totalLatency });
        log(`题库 [${meta.name}] 查询异常：${lastMissDetail.slice(0, 60)}`, 'warn');
      }
    }
  }

  // 3. DeepSeek 兜底（可选附带 Bing 网页检索资料）
  if (!opts.skipDeepSeek && config.deepseekApiKey) {
    stats.deepseekCalls++;
    let webCtx = [];
    if (config.deepseekWebSearch !== false) {
      try {
        const items = await bingSearch(cleanStemForQuery(question.stem).slice(0, 42), 4);
        webCtx = items.map((i) => `${i.title}：${i.text}`).filter(Boolean);
        if (webCtx.length) log(`题库未命中，已为 DeepSeek 附带 ${webCtx.length} 条网页检索资料辅助判断`);
      } catch (err) {
        log(`Bing 网页检索辅助失败（不影响直接问 DeepSeek）：${err.message}`, 'warn');
      }
    }
    emitStatus('deepseek', { lastStatus: 'querying', lastDetail: webCtx.length ? `AI 作答中（附 ${webCtx.length} 条网页资料）` : 'AI 作答中...', lastQuestionShort: qShort });
    const ds = await queryDeepSeek(question, config, log, webCtx);
    if (ds.ok) {
      stats.deepseekTokens += ds.usage?.total_tokens || 0;
      const resolved = resolveToOptions(ds.answers, question, 'deepseek');
      if (resolved && (resolved.letters.length || resolved.texts.length)) {
        saveToLocalCache(question, resolved, 'deepseek');
        emitStatus('deepseek', { lastStatus: 'hit', lastDetail: `AI 解答成功（${ds.latencyMs}ms${webCtx.length ? '，含网页参考' : ''}）`, lastLatencyMs: ds.latencyMs });
        trace.push({ providerId: 'deepseek', name: 'DeepSeek AI', status: 'hit', detail: `AI 解答（${ds.latencyMs}ms）`, latencyMs: ds.latencyMs });
        return { found: true, source: 'deepseek', sourceLabel: 'DeepSeek AI', confidence: 0.88, ...resolved, trace };
      }
      emitStatus('deepseek', { lastStatus: 'error', lastDetail: 'AI 答案无法映射选项', lastLatencyMs: ds.latencyMs });
      trace.push({ providerId: 'deepseek', name: 'DeepSeek AI', status: 'error', detail: 'AI 答案无法映射选项', latencyMs: ds.latencyMs });
      return { found: false, error: 'DeepSeek 返回的答案与当前选项无法对应', sourceLabel: 'DeepSeek AI', trace };
    }
    emitStatus('deepseek', { lastStatus: 'error', lastDetail: ds.error.slice(0, 50), lastLatencyMs: ds.latencyMs });
    trace.push({ providerId: 'deepseek', name: 'DeepSeek AI', status: 'error', detail: ds.error.slice(0, 50), latencyMs: ds.latencyMs });
    log(ds.error, 'error');
    return { found: false, error: ds.error, sourceLabel: 'DeepSeek AI', trace };
  }

  emitStatus('deepseek', { lastStatus: 'idle', lastDetail: config.deepseekApiKey ? '未触发（题库已命中或跳过）' : '未配置 Key' });
  return { found: false, error: '各题库均未命中，且未配置 DeepSeek 兜底', sourceLabel: '无', trace };
}

export async function precheckProvidersForQuestions(questions, log = () => {}) {
  const cfg = loadConfig();
  const freeIds = FREE_PROVIDER_IDS.filter((id) => cfg.providerEnabled[id] !== false);
  const tokenIds = TOKEN_PROVIDER_IDS.filter((id) => cfg.providerTokens[id] && cfg.providerEnabled[id] !== false);
  const ids = [...freeIds, ...tokenIds];
  const sample = questions.slice(0, 8);
  const report = [];

  await Promise.all(ids.map(async (id) => {
    const meta = PROVIDER_MAP.get(id);
    const token = meta.kind === 'token' ? cfg.providerTokens[id] : ((id === 'icodef' || id === 'icodef_go') ? (cfg.providerTokens[id] || '') : '');
    let hits = 0;
    let tested = 0;
    let totalLatency = 0;
    let lastErr = '';
    let done = 0;
    emitStatus(id, { lastStatus: 'querying', lastDetail: `课程预检中（0/${sample.length}）`, lastQuestionShort: `预检 ${sample.length} 题` });
    const queue = [...sample];
    const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
      while (queue.length) {
        const q = queue.shift();
        tested++;
        const start = Date.now();
        try {
          const raw = await queryProviderById(id, { ...q, stem: queryVariants(q.stem)[0] }, token);
          totalLatency += Date.now() - start;
          const resolved = resolveToOptions(raw, q, id);
          if (resolved && (resolved.letters.length || resolved.texts.length)) hits++;
          else lastErr = '答案格式无法映射选项';
        } catch (err) {
          totalLatency += Date.now() - start;
          const msg = err.message || '错误';
          lastErr = isRateLimitError(msg) ? `限流/流控（${msg.slice(0, 18)}）` : (isMissError(msg) ? '' : msg);
        }
        done++;
        emitStatus(id, { lastStatus: 'querying', lastDetail: `课程预检中（${done}/${sample.length}），已命中 ${hits}`, lastQuestionShort: q.stem.slice(0, 20) });
      }
    });
    await Promise.all(workers);
    const rate = tested ? Math.round((hits / tested) * 100) : 0;
    const avgMs = tested ? Math.round(totalLatency / tested) : 0;
    const status = hits > 0 ? 'ok' : (lastErr ? 'error' : 'zero');
    const detail = status === 'ok'
      ? `预检命中 ${hits}/${tested}（${rate}%）`
      : (lastErr ? `未命中/异常：${lastErr.slice(0, 30)}` : `0/${tested} 命中（本题库可能未收录本课程）`);
    emitStatus(id, { lastStatus: hits > 0 ? 'hit' : (status === 'error' ? 'error' : 'miss'), lastDetail: detail, lastLatencyMs: avgMs, ok: status !== 'error' });
    log(`预检 [${meta.name}]：${detail}，平均耗时 ${avgMs}ms`, hits > 0 ? 'success' : 'info');
    report.push({ providerId: id, name: meta.name, kind: meta.kind, tested, hits, rate, avgMs, status, detail });
  }));

  report.sort((a, b) => (b.rate - a.rate) || (b.hits - a.hits) || (a.avgMs - b.avgMs));
  return {
    sampleCount: sample.length,
    providers: report,
    providerOrder: report.filter((r) => r.hits > 0).map((r) => r.providerId)
  };
}

export async function probePublicProviders(force = false) {
  void force;
  const sample = { stem: '中国的首都是哪里', type: 'single', options: ['北京', '上海', '广州', '深圳'] };
  const freeIds = ['icodef', 'buguake', 'muketool'];
  await Promise.all(freeIds.map(async (id) => {
    const start = Date.now();
    emitStatus(id, { lastStatus: 'querying', lastDetail: '接口探活中...', lastQuestionShort: '探活测试题' });
    try {
      await queryProviderById(id, sample, '');
      emitStatus(id, { lastStatus: 'idle', lastDetail: `探活在线（${Date.now() - start}ms）`, lastLatencyMs: Date.now() - start, ok: true, msg: '可用', checkedAt: Date.now() });
    } catch (err) {
      const isMiss = !isRateLimitError(err.message) && isMissError(err.message);
      emitStatus(id, { lastStatus: isMiss ? 'idle' : 'error', lastDetail: isMiss ? `在线（探活题未命中）` : `探活失败：${err.message.slice(0, 40)}`, lastLatencyMs: Date.now() - start, ok: isMiss, msg: isMiss ? '可用' : err.message, checkedAt: Date.now() });
    }
  }));
  return getProviderStatuses();
}

export async function importTikuText(text, format = 'auto') {
  ensureCacheLoaded();
  const records = [];
  const trimmed = text.trim();
  if (format === 'json' || (format === 'auto' && trimmed.startsWith('['))) {
    const arr = JSON.parse(trimmed);
    if (!Array.isArray(arr)) throw new Error('JSON 题库需为数组 [{question, answer, type?}]');
    for (const row of arr) {
      const stem = row.question || row.title || row.stem;
      const answer = row.answer ?? row.answers;
      if (!stem || answer === undefined) continue;
      records.push(buildImportRecord(stem, answer, row.type));
    }
  } else if (format === 'csv' || (format === 'auto' && looksLikeCsv(trimmed))) {
    const lines = trimmed.split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      const cells = parseCsvLine(line);
      if (cells.length < 2 || /^(题目|题干|question)$/i.test(cells[0].trim())) continue;
      records.push(buildImportRecord(cells[0], cells[1], cells[2]));
    }
  } else {
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim());
    for (const line of lines) {
      const m = line.match(/^(.+?)(?:=|==|\t|\s{3,})(.+)$/);
      if (m) records.push(buildImportRecord(m[1], m[2]));
    }
  }
  let added = 0;
  for (const rec of records) {
    if (!rec) continue;
    const idx = cacheData.items.findIndex((it) => it.normStem === rec.normStem);
    if (idx >= 0) cacheData.items[idx] = rec;
    else cacheData.items.push(rec);
    added++;
  }
  rebuildIndex();
  flushCache();
  return added;
}

function looksLikeCsv(trimmed) {
  if (trimmed.includes('=')) return false;
  const lines = trimmed.split(/\r?\n/).filter(Boolean);
  return lines.length >= 2 && lines.slice(0, 2).every((l) => l.includes(','));
}

function buildImportRecord(stem, answer, typeRaw) {
  const s = String(stem).trim();
  if (!s) return null;
  let type = 'single';
  if (typeRaw) {
    const t = String(typeRaw).toLowerCase();
    if (t.includes('多') || t === 'multiple' || t === '1') type = 'multiple';
    else if (t.includes('判') || t === 'judge' || t === '3') type = 'judge';
    else if (t.includes('填') || t === 'fill' || t === '2' || t === 'completion') type = 'fill';
  }
  const parts = splitRawAnswer(answer);
  const normStem = normalizeText(s);
  if (!normStem) return null;
  const isLetters = parts.every((p) => /^[A-Z]$/i.test(p)) || (parts.length === 1 && /^[A-Z#、,]+$/.test(parts[0]));
  if (type === 'judge') {
    const t = parts[0];
    const ok = /正确|^对$|^是$|true|√/i.test(t);
    return { normStem, stem: s, type: 'judge', options: ['正确', '错误'], letters: [ok ? 'A' : 'B'], texts: [ok ? '正确' : '错误'], source: 'import', courseKeys: [], updatedAt: new Date().toISOString() };
  }
  if (type === 'fill' || !isLetters) {
    return { normStem, stem: s, type: type === 'fill' ? 'fill' : type, options: [], letters: [], texts: parts, source: 'import', courseKeys: [], updatedAt: new Date().toISOString() };
  }
  const letters = parts.length > 1 ? parts.map((p) => p.toUpperCase()) : extractLetters(parts[0]);
  if (type === 'single' && letters.length > 1) type = 'multiple';
  return { normStem, stem: s, type, options: [], letters, texts: [], source: 'import', courseKeys: [], updatedAt: new Date().toISOString() };
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQ = !inQ;
      }
    } else if (ch === ',' && !inQ) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

// ================= 题库自检（单个 / 全部）与在线重搜判断 =================

let testEventHook = null;
export function setTestEventHook(fn) {
  testEventHook = fn;
}
function emitTestEvent(obj) {
  if (testEventHook) {
    try { testEventHook(obj); } catch { /* ignore */ }
  }
}

function classifyTestError(err) {
  const msg = String(err?.message || err || '未知错误');
  if (err?.name === 'AbortError' || /超时|timeout/i.test(msg)) {
    return { status: 'timeout', label: '接口超时', ok: false };
  }
  if (/凭证为空|凭证.*(错误|失效)|token.*(无效|错误|失效)|无效.*token|未授权|鉴权|认证失败|密钥.*错误|HTTP 401/i.test(msg)) {
    return { status: 'auth_error', label: 'Token 无效 / 未授权', ok: false };
  }
  if (isRateLimitError(msg)) {
    return { status: 'ratelimit', label: '触发限流/流控', ok: false };
  }
  if (isMissError(msg)) {
    return { status: 'miss', label: '接口正常（测试题未收录）', ok: true };
  }
  return { status: 'error', label: msg.startsWith('HTTP ') ? `接口异常（${msg}）` : '接口异常', ok: false };
}

const TEST_QUESTIONS = [
  { stem: '中国的首都是哪里？', type: 'single', options: ['北京', '上海', '广州', '深圳'] },
  { stem: '马克思主义哲学的直接理论来源是什么？', type: 'single', options: ['德国古典哲学', '英国古典经济学', '法国空想社会主义'] }
];

export async function testSingleProvider(providerId, opts = {}) {
  const cfg = loadConfig();
  let meta = PROVIDER_MAP.get(providerId);
  let customCfg = null;
  if (!meta && providerId.startsWith('custom_')) {
    const cid = providerId.replace('custom_', '');
    customCfg = opts.customApi ? { ...opts.customApi, id: cid } : (cfg.customApis || []).find((c) => c.id === cid);
    meta = { id: providerId, name: customCfg?.name || `自定义接口(${cid})`, kind: 'custom' };
  }
  if (!meta) throw new Error(`未知题库供应商：${providerId}`);

  // 判断 token 来源：本次新输入 / 已保存 / 无
  const isOptionalTokKind = providerId === 'icodef' || providerId === 'icodef_go';
  const isTokenRequired = meta.kind === 'token';
  let tokenVal = '';
  let usedToken = '无需 Token';
  if (isTokenRequired || isOptionalTokKind) {
    const savedTok = (cfg.providerTokens && cfg.providerTokens[providerId]) || (isOptionalTokKind ? cfg.providerTokens.icodef || '' : '');
    if (Object.prototype.hasOwnProperty.call(opts, 'token') && String(opts.token ?? '').trim()) {
      tokenVal = String(opts.token).trim();
      usedToken = '本次输入（未保存）';
    } else if (savedTok) {
      tokenVal = savedTok;
      usedToken = '已保存 Token';
    }
    if (isTokenRequired && !tokenVal) {
      const result = {
        providerId, name: meta.name, kind: meta.kind, ok: false, status: 'no_token',
        label: '未配置 Token', detail: '该题库需要 Token，请填入 Token 后点单独检测，或点上方链接去官网获取',
        latencyMs: 0, answerPreview: '', testStem: '', usedToken: '无'
      };
      if (providerHealth[providerId]) providerHealth[providerId].lastTest = result;
      if (customHealth[providerId]) customHealth[providerId].lastTest = result;
      emitTestEvent({ kind: 'providerTestResult', data: result });
      return result;
    }
  }
  if (customCfg) {
    if (Object.prototype.hasOwnProperty.call(opts, 'token') && String(opts.token ?? '').trim()) {
      customCfg = { ...customCfg, token: String(opts.token).trim() };
      usedToken = '本次输入（未保存）';
    } else if (customCfg.token) {
      usedToken = '已配置 Token';
    }
    if (customCfg.enabled === false && !opts.customApi) {
      // 手动点单个检测时即使被停用也照样允许测一下
    }
  }

  emitTestEvent({ kind: 'providerTestStart', data: { providerId, name: meta.name, kind: meta.kind } });
  emitStatus(providerId, { lastStatus: 'querying', lastDetail: '自检中（请求测试题）...', lastQuestionShort: '题库自检' });

  let lastError = null;
  let rawHit = null;
  let resolvedHit = null;
  let latencyMs = 0;
  const startAll = Date.now();

  for (const tq of TEST_QUESTIONS) {
    const s = Date.now();
    try {
      if (meta.kind === 'custom') {
        rawHit = await queryCustomApi(customCfg, tq);
      } else {
        rawHit = await queryProviderById(providerId, tq, tokenVal, opts.endpointOverride || '');
      }
      latencyMs = Date.now() - s;
      resolvedHit = resolveToOptions(rawHit, tq, providerId.startsWith('custom_') ? 'custom' : providerId);
      if (resolvedHit && (resolvedHit.letters.length || resolvedHit.texts.length)) break;
      rawHit = null;
      resolvedHit = null;
      lastError = new Error('未搜索到答案');
    } catch (err) {
      latencyMs = Date.now() - s;
      lastError = err;
      // 若属于鉴权错误/限流/超时/HTTP 错误（非未命中）则不再换第二道题重试
      const c = classifyTestError(err);
      if (c.status !== 'miss') break;
    }
  }

  let result;
  if (resolvedHit) {
    const answerPreview = resolvedHit.texts.join(' / ') || resolvedHit.letters.join('');
    result = {
      providerId, name: meta.name, kind: meta.kind, ok: true, status: 'ok', label: '正常（测试题已搜到）',
      detail: `自检通过，耗时 ${latencyMs}ms`, latencyMs,
      answerPreview: answerPreview.slice(0, 50), testStem: TEST_QUESTIONS[0].stem.slice(0, 14) + '…',
      usedToken
    };
  } else {
    const cls = lastError ? classifyTestError(lastError) : { status: 'miss', label: '接口正常（测试题未收录）', ok: true };
    result = {
      providerId, name: meta.name, kind: meta.kind, ok: cls.ok, status: cls.status, label: cls.label,
      detail: lastError ? String(lastError.message || '').slice(0, 80) : '测试题未收录',
      latencyMs: latencyMs || (Date.now() - startAll),
      answerPreview: '', testStem: '', usedToken
    };
  }

  // 同步保存到健康状态供页面刷新后读取
  const store = customHealth[providerId] || providerHealth[providerId];
  if (store) store.lastTest = result;
  if (providerHealth[providerId]) {
    const ph = providerHealth[providerId];
    ph.lastStatus = result.status === 'ok' ? 'hit' : (result.status === 'miss' ? 'miss' : result.status === 'ratelimit' ? 'ratelimit' : result.status === 'no_token' ? 'no-token' : 'error');
    ph.lastDetail = `自检：${result.label}${result.answerPreview ? '（' + result.answerPreview.slice(0, 15) + '）' : ''}`;
    ph.lastLatencyMs = result.latencyMs;
  }
  emitTestEvent({ kind: 'providerTestResult', data: result });
  return result;
}

let testAllRunning = false;

export function isTestAllRunning() {
  return testAllRunning;
}

export async function testAllProviders(opts = {}) {
  if (testAllRunning) throw new Error('全部题库检测正在运行中，请稍候再点');
  testAllRunning = true;
  try {
    const cfg = loadConfig();
    let ids;
    if (Array.isArray(opts.providerIds) && opts.providerIds.length) {
      ids = [...new Set(opts.providerIds)];
    } else {
      // 默认：所有免费题库 + 所有 Token 题库（未配 token 的会立即显示“未配置 Token”）+ 所有自定义接口
      ids = [
        ...FREE_PROVIDER_IDS,
        ...TOKEN_PROVIDER_IDS,
        ...(cfg.customApis || []).map((c) => `custom_${c.id}`)
      ];
    }
    emitTestEvent({ kind: 'providerTestAllStart', data: { total: ids.length } });
    const results = [];
    const queue = [...ids];
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (queue.length) {
        const id = queue.shift();
        try {
          const subOpts = {};
          if (opts.tokenOverrides?.[id] !== undefined) subOpts.token = opts.tokenOverrides[id];
          if (opts.endpointMap && opts.endpointMap[id]) subOpts.endpointOverride = opts.endpointMap[id];
          const r = await testSingleProvider(id, subOpts);
          results.push(r);
        } catch (err) {
          results.push({ providerId: id, name: id, ok: false, status: 'error', label: '检测异常', detail: err.message, latencyMs: 0 });
        }
      }
    });
    await Promise.all(workers);

    const summary = {
      total: results.length,
      okCount: results.filter((r) => r.status === 'ok').length,
      missOnlyCount: results.filter((r) => r.status === 'miss').length,
      failCount: results.filter((r) => !['ok', 'miss', 'no_token'].includes(r.status)).length,
      noTokenCount: results.filter((r) => r.status === 'no_token').length
    };
    emitTestEvent({ kind: 'providerTestAllDone', data: { summary, results } });
    return { summary, results };
  } finally {
    testAllRunning = false;
  }
}

export async function researchOnlineQuestion(question, opts = {}) {
  const cfg = loadConfig();
  const freeIds = FREE_PROVIDER_IDS.filter((id) => cfg.providerEnabled[id] !== false);
  const tokenIds = TOKEN_PROVIDER_IDS.filter((id) => cfg.providerEnabled[id] !== false && Boolean(cfg.providerTokens[id]));
  const ids = [...freeIds, ...tokenIds];
  const endpointMap = opts.endpointMap || {};
  const qShort = cleanStemForQuery(question.stem).slice(0, 24);

  const results = new Array(ids.length);
  const queue = ids.map((id, idx) => ({ id, idx }));
  const workers = Array.from({ length: Math.min(4, Math.max(1, queue.length)) }, async () => {
    while (queue.length) {
      const { id, idx } = queue.shift();
      const meta = PROVIDER_MAP.get(id);
      const token = meta.kind === 'token' ? cfg.providerTokens[id] : (cfg.providerTokens[id] || '');
      emitStatus(id, { lastStatus: 'querying', lastDetail: '主页在线重搜中...', lastQuestionShort: qShort });
      const variants = queryVariants(question.stem, question.options).slice(0, 2);
      let entry = null;
      const tAll = Date.now();
      for (let vi = 0; vi < variants.length; vi++) {
        const start = Date.now();
        try {
          const raw = await queryProviderById(id, { ...question, stem: variants[vi] }, token, endpointMap[id] || '');
          const latency = Date.now() - start;
          const resolved = resolveToOptions(raw, question, id);
          if (resolved && (resolved.letters.length || resolved.texts.length)) {
            entry = {
              providerId: id, name: meta.name, kind: meta.kind, status: 'hit',
              letters: resolved.letters || [], texts: resolved.texts || [],
              rawPreview: String(Array.isArray(raw) ? raw.join('#') : raw).slice(0, 60),
              latencyMs: Date.now() - tAll, detail: `命中（${latency}ms）`
            };
            emitStatus(id, { lastStatus: 'hit', lastDetail: `主页重搜命中：${(resolved.texts.join('/') || resolved.letters.join('')).slice(0, 25)}`, lastLatencyMs: entry.latencyMs, ok: true });
            break;
          }
          entry = { providerId: id, name: meta.name, kind: meta.kind, status: 'miss', letters: [], texts: [], rawPreview: String(raw || '').slice(0, 40), latencyMs: Date.now() - tAll, detail: '答案无法映射选项' };
        } catch (err) {
          const msg = err.name === 'AbortError' ? '超时' : String(err.message || err);
          if (isRateLimitError(msg)) {
            entry = { providerId: id, name: meta.name, kind: meta.kind, status: 'ratelimit', letters: [], texts: [], rawPreview: '', latencyMs: Date.now() - tAll, detail: `限流：${msg.slice(0, 30)}` };
            emitStatus(id, { lastStatus: 'ratelimit', lastDetail: `限流：${msg.slice(0, 30)}`, lastLatencyMs: Date.now() - tAll });
            break;
          }
          if (isMissError(msg)) {
            entry = { providerId: id, name: meta.name, kind: meta.kind, status: 'miss', letters: [], texts: [], rawPreview: '', latencyMs: Date.now() - tAll, detail: '未收录该题' };
          } else {
            entry = { providerId: id, name: meta.name, kind: meta.kind, status: 'error', letters: [], texts: [], rawPreview: '', latencyMs: Date.now() - tAll, detail: msg.slice(0, 40) };
            // 超时或 HTTP 错误停止变体重试
            break;
          }
        }
      }
      if (entry.status === 'miss') emitStatus(id, { lastStatus: 'miss', lastDetail: '主页重搜：未收录该题', lastLatencyMs: entry.latencyMs, ok: true });
      results[idx] = entry;
    }
  });
  await Promise.all(workers);

  // 投票与一致性判断
  const hits = results.filter((r) => r.status === 'hit');
  const groupsMap = new Map();
  for (const r of hits) {
    const sig = r.letters.length ? 'L:' + [...r.letters].sort().join(',') : 'T:' + r.texts.map((t) => normalizeText(t)).sort().join('#');
    if (!groupsMap.has(sig)) {
      groupsMap.set(sig, { signature: sig, letters: r.letters, texts: r.texts, count: 0, supporters: [] });
    }
    const g = groupsMap.get(sig);
    g.count++;
    g.supporters.push(`${r.name}(${r.kind === 'token' ? 'Token' : '免费'})`);
  }
  const groups = [...groupsMap.values()].sort((a, b) => b.count - a.count);
  let consensus = 'none';
  if (groups.length === 1) consensus = 'unanimous';
  else if (groups.length > 1) consensus = groups[0].count > groups[1].count ? 'majority' : 'disputed';

  const consensusLabels = {
    unanimous: '一致通过（所有命中题库答案相同）',
    majority: `多数一致（最高票 ${groups[0]?.count || 0} 票，采用建议答案）`,
    disputed: '答案分歧（各题库意见不一，请人工核对）',
    none: '免费与已配置 Token 题库均未命中（可考虑开启 AI 兜底或手动作答）'
  };
  const best = groups.length ? { letters: groups[0].letters, texts: groups[0].texts, votes: groups[0].count, totalHits: hits.length, supporters: groups[0].supporters } : null;

  return {
    question: { stem: question.stem, type: question.type, options: question.options || [] },
    found: hits.length > 0,
    consensus,
    consensusLabel: consensusLabels[consensus],
    best,
    groups,
    results: results.sort((a, b) => (a.status === 'hit' ? 0 : 1) - (b.status === 'hit' ? 0 : 1)),
    stats: {
      freeCount: freeIds.length,
      tokenCount: tokenIds.length,
      queried: ids.length,
      hitCount: hits.length
    }
  };
}

export async function researchOnlineQuestions(questions, opts = {}) {
  const out = [];
  const total = questions.length;
  emitTestEvent({ kind: 'researchBatchStart', data: { total } });
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    emitTestEvent({ kind: 'researchItemStart', data: { index: i, total, stem: q.stem } });
    try {
      const r = await researchOnlineQuestion(q, opts);
      out.push(r);
      emitTestEvent({ kind: 'researchItemResult', data: { index: i, total, result: r } });
    } catch (err) {
      const r = { question: q, found: false, consensus: 'none', consensusLabel: '搜索异常：' + err.message, best: null, groups: [], results: [], stats: {} };
      out.push(r);
      emitTestEvent({ kind: 'researchItemResult', data: { index: i, total, result: r } });
    }
  }
  emitTestEvent({ kind: 'researchDone', data: { count: out.length } });
  return out;
}
