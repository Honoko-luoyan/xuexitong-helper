import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, atomicWriteJson, loadConfig } from './config.js';
import { queryDeepSeek } from './deepseek.js';
import { normalizeText, textSimilarity } from './tiku-sim.js';
import {
  PROVIDERS, PROVIDER_MAP, FREE_PROVIDER_IDS, TOKEN_PROVIDER_IDS,
  DEFAULT_FREE_ORDER, DEFAULT_TOKEN_ORDER, queryProviderById
} from './providers.js';

export { normalizeText, textSimilarity } from './tiku-sim.js';

const CACHE_FILE = path.join(DATA_DIR, 'tiku-cache.json');
const GARBAGE_RE = /公众号|加群|微信[号：:]?|QQ群|客服|充值|付费题库|购买|吃饭饭|叛逆|未搜索到答案|暂未收录|扫码关注|联系群主/i;

let cacheData = null;
let cacheIndex = new Map();
let saveTimer = null;
let statusListener = null;

const providerHealth = {};
for (const p of PROVIDERS) {
  providerHealth[p.id] = {
    ok: null, msg: '未探测', checkedAt: 0,
    failures: 0, cooldownUntil: 0,
    lastStatus: p.kind === 'token' ? 'no-token' : 'idle',
    lastDetail: p.kind === 'token' ? '未配置 Token' : '待查询',
    lastLatencyMs: 0, lastQuestionShort: '', lastAt: 0
  };
}

let stats = { totalQueries: 0, localHits: 0, onlineHits: 0, deepseekCalls: 0, deepseekTokens: 0 };

export function setProviderStatusListener(fn) {
  statusListener = fn;
}

function emitStatus(providerId, patch) {
  const meta = PROVIDER_MAP.get(providerId);
  const h = providerHealth[providerId];
  if (!h || !meta) return;
  Object.assign(h, patch);
  if (statusListener) {
    statusListener({
      providerId, name: meta.name, kind: meta.kind,
      status: h.lastStatus, detail: h.lastDetail,
      latencyMs: h.lastLatencyMs, questionShort: h.lastQuestionShort,
      ok: h.ok, checkedAt: h.checkedAt,
      tokenConfigured: meta.kind === 'token' ? Boolean(loadConfig().providerTokens[providerId]) : undefined,
      enabled: Boolean(loadConfig().providerEnabled[providerId])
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
      name: p.name,
      kind: p.kind,
      siteUrl: p.siteUrl,
      note: p.note
    };
  }
  return out;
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

  if (q.type === 'fill') {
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
  const exact = cacheIndex.get(normStem);
  if (exact) {
    if (!question.courseKey || !exact.courseKeys?.length || exact.courseKeys.includes(question.courseKey)) {
      return { ...exact };
    }
  }
  if (cacheData.items.length > 8000) return exact ? { ...exact } : null;
  const threshold = config.similarityThreshold || 0.92;
  let best = null;
  let bestScore = 0;
  for (const item of cacheData.items) {
    if (question.courseKey && item.courseKeys?.length && !item.courseKeys.includes(question.courseKey)) continue;
    if (Math.abs(item.normStem.length - normStem.length) / Math.max(item.normStem.length, normStem.length) > 0.2) continue;
    const score = textSimilarity(question.stem, item.stem);
    if (score >= threshold && score > bestScore) {
      if (item.options?.length && question.options?.length) {
        const optSet = question.options.map((o) => normalizeText(o));
        const itemTexts = item.texts || [];
        if (itemTexts.length && itemTexts.every((t) => optSet.some((o) => o === normalizeText(t) || textSimilarity(t, o) > 0.95))) {
          best = item;
          bestScore = score;
        }
      } else {
        best = item;
        bestScore = score;
      }
    }
  }
  if (!best) return exact ? { ...exact } : null;
  const remapped = resolveToOptions(best.texts?.length ? best.texts : best.letters, question, best.source);
  if (!remapped) return null;
  return { ...best, ...remapped };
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

function isMissError(msg) {
  return /未搜索到|未命中|未返回检索结果|相似度不足|空答案|未解析到答案|无解析答案/.test(msg);
}

function isRateLimitError(msg) {
  return /流量过大|限流|频繁|429|超出每日限额|额度不足|点数不足/.test(msg);
}

function orderedCandidates(question, opts, config) {
  const freeEnabled = FREE_PROVIDER_IDS.filter((id) => config.providerEnabled[id] !== false);
  const tokenEnabled = TOKEN_PROVIDER_IDS.filter((id) => config.providerEnabled[id] !== false && Boolean(config.providerTokens[id]));
  let order = [...DEFAULT_FREE_ORDER.filter((id) => freeEnabled.includes(id)), ...freeEnabled.filter((id) => !DEFAULT_FREE_ORDER.includes(id)),
    ...DEFAULT_TOKEN_ORDER.filter((id) => tokenEnabled.includes(id))];
  if (Array.isArray(opts.providerOrder) && opts.providerOrder.length) {
    const preferred = opts.providerOrder.filter((id) => freeEnabled.includes(id) || tokenEnabled.includes(id));
    order = [...preferred, ...order.filter((id) => !preferred.includes(id))];
  }
  return { freeEnabled, tokenEnabled, order };
}

export async function solveQuestion(question, log = () => {}, opts = {}) {
  const config = loadConfig();
  stats.totalQueries++;
  const trace = [];
  const qShort = question.stem.slice(0, 24);

  // 1. 本地题库
  const tLocal = Date.now();
  const local = localLookup(question, config);
  if (local && (local.letters?.length || local.texts?.length)) {
    let letters = local.letters || [];
    let texts = local.texts || [];
    if (!letters.length && texts.length && question.type !== 'fill' && question.options?.length) {
      const remapped = resolveToOptions(texts, question, 'local');
      if (remapped) {
        letters = remapped.letters;
        if (remapped.texts.length) texts = remapped.texts;
      }
    }
    stats.localHits++;
    trace.push({ providerId: 'local', name: '本地题库', status: 'hit', detail: '本地直接命中（未发在线查询）', latencyMs: Date.now() - tLocal });
    return {
      found: true,
      source: local.source === 'deepseek' || local.source === 'online' ? 'local-cache' : local.source,
      sourceLabel: local.source === 'import' ? '导入题库' : local.source === 'deepseek' || local.source === 'online' ? `本地缓存(${PROVIDER_MAP[local.originProvider]?.name || '已沉淀'})` : '本地缓存',
      letters, texts,
      confidence: local.confidence ?? 0.98,
      trace
    };
  }

  // 2. 在线题库供应商
  const { freeEnabled, tokenEnabled, order } = orderedCandidates(question, opts, config);
  for (const id of freeEnabled) {
    if (!order.includes(id)) order.push(id);
  }

  if (!opts.onlineDisabled) {
    const disabledFree = FREE_PROVIDER_IDS.filter((id) => !order.includes(id));
    for (const id of [...order, ...disabledFree]) {
      const meta = PROVIDER_MAP.get(id);
      if (!meta) continue;
      const isTokenKind = meta.kind === 'token';
      if (!isTokenKind && !freeEnabled.includes(id)) {
        trace.push({ providerId: id, name: meta.name, status: 'disabled', detail: '已在 WebUI 关闭', latencyMs: 0 });
        emitStatus(id, { lastStatus: 'disabled', lastDetail: '已在 WebUI 关闭' });
        continue;
      }
      if (isTokenKind && !tokenEnabled.includes(id)) {
        continue;
      }
      const h = providerHealth[id];
      if (h.cooldownUntil > Date.now()) {
        const remain = Math.ceil((h.cooldownUntil - Date.now()) / 1000);
        trace.push({ providerId: id, name: meta.name, status: 'cooldown', detail: `冷却中（剩 ${remain}s）：${h.msg || ''}`, latencyMs: 0 });
        emitStatus(id, { lastStatus: 'cooldown', lastDetail: `冷却中（剩 ${remain}s）` });
        continue;
      }

      emitStatus(id, { lastStatus: 'querying', lastDetail: '查询中...', lastQuestionShort: qShort });
      const start = Date.now();
      try {
        const token = isTokenKind ? config.providerTokens[id] : (id === 'icodef' ? (config.providerTokens.icodef || '') : '');
        const raw = await queryProviderById(id, question, token);
        const latency = Date.now() - start;
        const resolved = resolveToOptions(raw, meta ? question : question, id);
        if (resolved && (resolved.letters.length || resolved.texts.length)) {
          h.ok = true; h.failures = 0; h.msg = '正常';
          emitStatus(id, { lastStatus: 'hit', lastDetail: `命中：${resolved.texts.join(' / ').slice(0, 30) || resolved.letters.join('')}`, lastLatencyMs: latency, ok: true, msg: '正常' });
          trace.push({ providerId: id, name: meta.name, status: 'hit', detail: `命中（${latency}ms）`, latencyMs: latency });
          saveToLocalCache(question, resolved, id);
          stats.onlineHits++;
          return {
            found: true,
            source: id,
            sourceLabel: meta.name,
            ...resolved,
            latencyMs: latency,
            trace
          };
        }
        h.ok = true; h.msg = '接口正常（本题未命中）';
        emitStatus(id, { lastStatus: 'miss', lastDetail: '返回结果无法映射到当前选项', lastLatencyMs: latency, ok: true });
        trace.push({ providerId: id, name: meta.name, status: 'miss', detail: `答案无法映射（${latency}ms）`, latencyMs: latency });
      } catch (err) {
        const latency = Date.now() - start;
        const msg = err.name === 'AbortError' ? `超时（>${Math.round(meta.timeoutMs / 1000)}s）` : (err.message || '请求失败');
        if (isMissError(msg)) {
          h.ok = true; h.msg = '接口正常';
          h.failures = 0;
          emitStatus(id, { lastStatus: 'miss', lastDetail: '未搜到该题', lastLatencyMs: latency, ok: true, msg: '接口正常' });
          trace.push({ providerId: id, name: meta.name, status: 'miss', detail: `未命中（${latency}ms）`, latencyMs: latency });
        } else if (isRateLimitError(msg)) {
          h.cooldownUntil = Date.now() + 90 * 1000;
          emitStatus(id, { lastStatus: 'ratelimit', lastDetail: `限流冷却 90s：${msg}`, lastLatencyMs: latency, ok: true });
          trace.push({ providerId: id, name: meta.name, status: 'ratelimit', detail: `限流（${latency}ms），冷却90s`, latencyMs: latency });
          log(`题库 [${meta.name}] 触发限流，临时冷却 90 秒`, 'warn');
        } else {
          h.failures++;
          if (h.failures >= 3) {
            h.cooldownUntil = Date.now() + 10 * 60 * 1000;
          }
          h.ok = false; h.msg = msg;
          emitStatus(id, { lastStatus: 'error', lastDetail: msg.slice(0, 50), lastLatencyMs: latency, ok: false, msg });
          trace.push({ providerId: id, name: meta.name, status: 'error', detail: `${msg.slice(0, 40)}（${latency}ms）`, latencyMs: latency });
          log(`免费/在线题库 [${meta.name}] 查询异常：${msg}${h.cooldownUntil > Date.now() ? '（连续故障，进入 10 分钟冷却）' : ''}`, 'warn');
        }
      }
    }
  }

  // 3. DeepSeek 兜底
  if (!opts.skipDeepSeek && config.deepseekApiKey) {
    stats.deepseekCalls++;
    emitStatus('deepseek', {});
    const ds = await queryDeepSeek(question, config, log);
    if (ds.ok) {
      stats.deepseekTokens += ds.usage?.total_tokens || 0;
      const resolved = resolveToOptions(ds.answers, question, 'deepseek');
      if (resolved && (resolved.letters.length || resolved.texts.length)) {
        saveToLocalCache(question, resolved, 'deepseek');
        trace.push({ providerId: 'deepseek', name: 'DeepSeek AI', status: 'hit', detail: `AI 解答（${ds.latencyMs}ms）`, latencyMs: ds.latencyMs });
        return { found: true, source: 'deepseek', sourceLabel: 'DeepSeek AI', confidence: 0.88, ...resolved, trace };
      }
      trace.push({ providerId: 'deepseek', name: 'DeepSeek AI', status: 'error', detail: 'AI 答案无法映射选项', latencyMs: ds.latencyMs });
      return { found: false, error: 'DeepSeek 返回的答案与当前选项无法对应', sourceLabel: 'DeepSeek AI', trace };
    }
    trace.push({ providerId: 'deepseek', name: 'DeepSeek AI', status: 'error', detail: ds.error.slice(0, 50), latencyMs: ds.latencyMs });
    log(ds.error, 'error');
    return { found: false, error: ds.error, sourceLabel: 'DeepSeek AI', trace };
  }

  return { found: false, error: '各题库均未命中，且未配置或未启用 DeepSeek 兜底', sourceLabel: '无', trace };
}

// 课程题库预检：只查题库本身（不调 DeepSeek、不读本地缓存），测每个供应商对本课程样本题的命中率
export async function precheckProvidersForQuestions(questions, log = () => {}) {
  const cfg = loadConfig();
  const freeIds = FREE_PROVIDER_IDS.filter((id) => cfg.providerEnabled[id] !== false);
  const tokenIds = TOKEN_PROVIDER_IDS.filter((id) => cfg.providerTokens[id] && cfg.providerEnabled[id] !== false);
  const ids = [...freeIds, ...tokenIds];
  const sample = questions.slice(0, 8);
  const report = [];

  await Promise.all(ids.map(async (id) => {
    const meta = PROVIDER_MAP.get(id);
    const token = meta.kind === 'token' ? cfg.providerTokens[id] : (id === 'icodef' ? (cfg.providerTokens.icodef || '') : '');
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
          const raw = await queryProviderById(id, q, token);
          totalLatency += Date.now() - start;
          const resolved = resolveToOptions(raw, q, id);
          if (resolved && (resolved.letters.length || resolved.texts.length)) hits++;
          else lastErr = '答案格式无法映射选项';
        } catch (err) {
          totalLatency += Date.now() - start;
          lastErr = isMissError(err.message) ? '' : (err.message || '错误');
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
  const sample = [{ stem: '中国的首都是哪里', type: 'single', options: ['北京', '上海', '广州', '深圳'] }];
  const freeIds = ['icodef', 'buguake', 'muketool'];
  await Promise.all(freeIds.map(async (id) => {
    const meta = PROVIDER_MAP.get(id);
    const start = Date.now();
    emitStatus(id, { lastStatus: 'querying', lastDetail: '接口探活中...', lastQuestionShort: '探活测试题' });
    try {
      await queryProviderById(id, sample[0], '');
      emitStatus(id, { lastStatus: 'idle', lastDetail: `探活在线（${Date.now() - start}ms）`, lastLatencyMs: Date.now() - start, ok: true, msg: '可用', checkedAt: Date.now() });
    } catch (err) {
      const isMiss = isMissError(err.message);
      emitStatus(id, { lastStatus: isMiss ? 'idle' : 'error', lastDetail: isMiss ? `在线（探活题未命中，${Date.now() - start}ms）` : `探活失败：${err.message}`, lastLatencyMs: Date.now() - start, ok: isMiss, msg: isMiss ? '可用' : err.message, checkedAt: Date.now() });
    }
  }));
  void force;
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
  } else if (format === 'csv' || (format === 'auto' && trimmed.includes(',') && trimmed.split('\n')[0].includes(','))) {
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

function buildImportRecord(stem, answer, typeRaw) {
  const s = String(stem).trim();
  if (!s) return null;
  let type = 'single';
  if (typeRaw) {
    const t = String(typeRaw).toLowerCase();
    if (t.includes('多') || t === 'multiple' || t === '1') type = 'multiple';
    else if (t.includes('判') || t === 'judge' || t === '3') type = 'judge';
    else if (t.includes('填') || t === 'fill' || t === '2') type = 'fill';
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
