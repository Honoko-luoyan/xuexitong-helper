import * as cheerio from 'cheerio';
import { textSimilarity, cleanStemForQuery } from './tiku-sim.js';

export const PROVIDERS = [
  // 免费题库（无需 token，icodef / icodef_go 可填 token 提额）
  {
    id: 'icodef', kind: 'free', name: '一之题库（免费直连）',
    siteUrl: 'https://cx.icodef.com',
    note: '免费接口（有流控）。可选填下方 token 提额（官网指南：https://cx.icodef.com/1-UserGuide/1-6-gettoken.html，公众号“一之哥哥”发 token 获取）。',
    timeoutMs: 8000
  },
  {
    id: 'buguake', kind: 'free', name: '百度不挂科网页题库',
    siteUrl: 'https://easylearn.baidu.com',
    note: '免密钥网页检索，自动解密与题干相似度校验，无需 token。',
    timeoutMs: 7000
  },
  {
    id: 'bing_web', kind: 'free', name: 'Bing 全网网页答案检索',
    siteUrl: 'https://cn.bing.com',
    note: '公开网页搜索补充，只提取摘要中明确写出的“答案：xx”，不硬猜。通识课补充渠道。',
    timeoutMs: 8000
  },
  {
    id: 'icodef_go', kind: 'free', name: 'GO题 / 网课小工具题库',
    siteUrl: 'https://cx.icodef.com/1-UserGuide/1-6-gettoken.html',
    note: 'q.icodef.com 独立节点（有 IP 每日限额/流控，触发后自动冷却）。可填 token 提额。',
    timeoutMs: 10000
  },
  {
    id: 'aidian_free', kind: 'free', name: '爱点题库（免费接口）',
    siteUrl: 'https://www.51aidian.com',
    note: '官方免费直连口，容易触发“流量过大”限流，限流时自动冷却跳过。',
    timeoutMs: 5000
  },
  {
    id: 'wanneng_free', kind: 'free', name: '万能题库（免费接口）',
    siteUrl: 'https://lyck6.cn/pay',
    note: '免密钥公共接口，覆盖有限，未命中自动走下一供应商。',
    timeoutMs: 5000
  },
  {
    id: 'muketool', kind: 'free', name: 'muketool 公共接口',
    siteUrl: 'https://api.muketool.com',
    note: '免密钥公共接口，近期源站不稳定，程序自动探活与熔断。',
    timeoutMs: 6000
  },
  // Token 题库
  {
    id: 'yanxi', kind: 'token', name: '言溪题库',
    siteUrl: 'https://tk.enncy.cn',
    note: 'OCS 官方合作题库；注册送免费查询次数，用完按积分充值。',
    timeoutMs: 12000
  },
  {
    id: 'tikuhai', kind: 'token', name: '题库海',
    siteUrl: 'https://shop.tikuhai.com/links/2C63E8E8',
    note: '卡密/Token 付费题库，覆盖较全。在此页面购买后获得 key 填入下方。',
    timeoutMs: 8000
  },
  {
    id: 'wanneng', kind: 'token', name: '万能题库（付费 Token 版）',
    siteUrl: 'https://lyck6.cn/pay',
    note: '10 位卡密 Token，购买后填入。',
    timeoutMs: 6000
  },
  {
    id: 'aidian', kind: 'token', name: '爱点题库（亿级 Token 版）',
    siteUrl: 'https://www.51aidian.com',
    note: '亿级题库按次计费 Token，不在免费口限流。',
    timeoutMs: 6000
  },
  {
    id: 'lemon', kind: 'token', name: '柠檬题库',
    siteUrl: 'https://www.lemtk.xyz',
    note: 'Bearer Token 接口，付费/额度制，需官网注册后获取 Token。',
    timeoutMs: 6000
  },
  {
    id: 'ze', kind: 'token', name: 'ZE 题库（zerror）',
    siteUrl: 'https://tiku.zerror.cc',
    note: 'Bearer Token 接口，按账号额度计费，登录官网个人中心获取 token。',
    timeoutMs: 8000
  },
  {
    id: 'like', kind: 'token', name: 'LIKE 知识库（AI 判题）',
    siteUrl: 'https://www.datam.site',
    note: '生成式判题接口（非纯题库检索），按点数计费，Bearer API Key 鉴权。',
    timeoutMs: 20000
  }
];

export const PROVIDER_MAP = new Map(PROVIDERS.map((p) => [p.id, p]));
export const FREE_PROVIDER_IDS = PROVIDERS.filter((p) => p.kind === 'free').map((p) => p.id);
export const TOKEN_PROVIDER_IDS = PROVIDERS.filter((p) => p.kind === 'token').map((p) => p.id);
export const DEFAULT_FREE_ORDER = ['icodef', 'buguake', 'bing_web', 'aidian_free', 'wanneng_free', 'muketool', 'icodef_go'];
export const DEFAULT_TOKEN_ORDER = ['yanxi', 'tikuhai', 'lemon', 'aidian', 'ze', 'wanneng', 'like'];

const TYPE_INT = { single: 0, multiple: 1, fill: 2, judge: 3 };

// 一之系接口限流保护（免费无 token 时最小间隔 1.1s）
const lastReqAt = new Map();
async function throttleProvider(key, minMs) {
  const now = Date.now();
  const prev = lastReqAt.get(key) || 0;
  const wait = Math.max(0, prev + minMs - now);
  lastReqAt.set(key, now + wait);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

async function fetchJson(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...options, signal: controller.signal });
    const text = await resp.text();
    if (!resp.ok) {
      const err = new Error(`HTTP ${resp.status}`);
      err.httpStatus = resp.status;
      throw err;
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`返回非 JSON（前80字）：${text.slice(0, 80)}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...options, signal: controller.signal });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

function cleanOptions(options = []) {
  return options.map((o) => String(o || '').replace(/^\s*[A-Z]\s*[.、．:：]\s*/i, '').trim());
}

async function queryIcodefNode(nodeUrl, question, token) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (token) headers.Authorization = token;
  const cleanStem = cleanStemForQuery(question.stem);
  const hasToken = Boolean(token);
  await throttleProvider(nodeUrl, hasToken ? 300 : 1100);

  const res = await fetchJson(nodeUrl, {
    method: 'POST', headers, body: new URLSearchParams({ question: cleanStem }).toString()
  }, 10000);
  const msgAll = `${res?.msg || ''} ${res?.data || ''}`;
  if (/流控|速度太快|并发限制|忙不过来|超出每日限额|IP限额/i.test(msgAll)) {
    throw new Error(`触发流控/限额：${String(res?.msg || res?.data).slice(0, 60)}`);
  }
  if (res && Number(res.code) === 1 && res.data && !/李恒雅|吃饭饭|掉分分/.test(String(res.data))) {
    return res.data;
  }
  // 长题干或含特殊符号未命中时，若带选项再试一次
  if (question.options?.length) {
    await throttleProvider(nodeUrl, hasToken ? 300 : 1100);
    const qText = `${cleanStem}\n${cleanOptions(question.options).slice(0, 4).join('\n')}`;
    await throttleProvider(nodeUrl, hasToken ? 300 : 1100);
    const res2 = await fetchJson(nodeUrl, {
      method: 'POST', headers, body: new URLSearchParams({ question: qText }).toString()
    }, 10000);
    const msg2 = `${res2?.msg || ''} ${res2?.data || ''}`;
    if (/流控|速度太快|并发限制|忙不过来|超出每日限额/i.test(msg2)) {
      throw new Error(`触发流控/限额：${String(res2?.msg || res2?.data).slice(0, 60)}`);
    }
    if (res2 && Number(res2.code) === 1 && res2.data && !/李恒雅|吃饭饭|掉分分/.test(String(res2.data))) return res2.data;
  }
  throw new Error('未搜索到答案');
}

// Bing 公开网页搜索：返回标题+摘要列表（可用于网页答案提取与 DeepSeek 参考资料）
export async function bingSearch(query, maxItems = 5) {
  const base = (process.env.CX_BING_BASE_URL || 'https://cn.bing.com').replace(/\/+$/, '');
  const url = `${base}/search?q=${encodeURIComponent(query)}&setlang=zh-Hans`;
  const html = await fetchText(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'Accept-Language': 'zh-CN,zh;q=0.9'
    }
  }, 7000);
  const $ = cheerio.load(html);
  const items = [];
  $('li.b_algo').each((_, li) => {
    if (items.length >= maxItems) return;
    const title = $(li).find('h2').first().text().replace(/\s+/g, ' ').trim();
    const text = ($(li).find('.b_caption p').first().text() || $(li).find('p').first().text() || $(li).text())
      .replace(/\s+/g, ' ').trim();
    const href = $(li).find('h2 a').first().attr('href') || '';
    if (text) items.push({ title, text, url: href });
  });
  return items;
}

async function queryBingWebAnswer(question) {
  const clean = cleanStemForQuery(question.stem);
  const core = clean.length > 42 ? clean.slice(0, 42) : clean;
  const query = core.length >= 6 ? `"${core}" 答案` : `${clean} 答案`;
  const items = await bingSearch(query, 8);
  if (!items.length) throw new Error('网页搜索未返回结果');
  const opts = cleanOptions(question.options || []);
  const foundTexts = [];

  for (const it of items.slice(0, 6)) {
    const text = `${it.title}。${it.text}`;
    // 严格匹配“答案：xx”“正确答案为xx”
    const matches = [...text.matchAll(/(?:正确答案|参考答案|答案)\s*(?:是|为|：|:|＝|=)?\s*[「【"']?([^「」【】\n\r，。；;]{1,28})[」】"']?/g)];
    for (const m of matches) {
      const cand = String(m[1] || '').replace(/[.。!！?？]+$/, '').trim();
      if (!cand || cand.length < 1) continue;
      if (/^(请|点击|查看|关注|微信|百度|网盘)/.test(cand)) continue;
      if (/^[A-Da-d#、,\s]{1,10}$/.test(cand)) {
        foundTexts.push(cand.toUpperCase().replace(/[\s、,]/g, '').replace(/#/g, '#'));
        continue;
      }
      // 匹配当前选项文本，确保不是垃圾词
      const bestOpt = opts.reduce((best, o) => Math.max(best, textSimilarity(cand, o)), 0);
      if (bestOpt >= 0.85) {
        const exactOpt = opts.find((o) => textSimilarity(cand, o) >= 0.85);
        foundTexts.push(exactOpt || cand);
      }
    }
  }
  if (!foundTexts.length) throw new Error('网页摘要未明确给出答案');
  const uniq = [...new Set(foundTexts)];
  return uniq.length === 1 ? uniq[0] : uniq.slice(0, 4).join('#');
}

// 自定义机构/三方接口适配器
export async function queryCustomApi(apiCfg, question) {
  const { url, method = 'POST', token = '', style = 'ocs' } = apiCfg;
  if (!url) throw new Error('自定义接口 URL 为空');
  const cleanStem = cleanStemForQuery(question.stem);
  const opts = cleanOptions(question.options || []);
  const typeCode = TYPE_INT[question.type] ?? 0;
  const headers = { 'Content-Type': 'application/json' };
  if (token) {
    headers.Authorization = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
  }

  let bodyStr = '';
  let finalUrl = url;
  if (method.toUpperCase() === 'GET') {
    const u = new URL(url);
    u.searchParams.set('question', cleanStem);
    u.searchParams.set('title', cleanStem);
    if (token) u.searchParams.set('token', token);
    finalUrl = u.toString();
  } else if (style === 'question') {
    bodyStr = JSON.stringify({ question: cleanStem });
  } else if (style === 'adapter') {
    bodyStr = JSON.stringify({ question: cleanStem, options: opts, type: typeCode, plat: 0 });
  } else {
    bodyStr = JSON.stringify({ question: cleanStem, title: cleanStem, options: opts, type: String(typeCode), key: token, token });
  }

  const res = await fetchJson(finalUrl, {
    method: method.toUpperCase(),
    headers,
    body: method.toUpperCase() === 'GET' ? undefined : bodyStr
  }, 8000);

  if (res && typeof res === 'object' && res.code !== undefined && ![0, 1, 200].includes(Number(res.code))) {
    throw new Error(String(res.message || res.msg || `接口错误码 ${res.code}`));
  }
  const extracted = extractAnswerFromPayload(res, apiCfg.answerPath || '');
  if (!extracted) {
    const hint = res && typeof res === 'object' ? (res.message || res.msg || JSON.stringify(res).slice(0, 60)) : String(res).slice(0, 60);
    throw new Error(`自定义接口返回中未解析到答案字段：${hint}`);
  }
  return extracted;
}

function extractAnswerFromPayload(data, answerPath = '') {
  if (answerPath) {
    const parts = answerPath.replace(/^\$\.?/, '').split('.').filter(Boolean);
    let cur = data;
    for (const p of parts) {
      if (cur == null) break;
      cur = cur[p];
    }
    if (cur !== undefined && cur !== null && cur !== '') return normalizeExtracted(cur);
  }

  // 直接是字符串或数组
  if (typeof data === 'string') return data.trim() || null;
  if (Array.isArray(data)) return normalizeExtracted(data);

  if (data && typeof data === 'object') {
    // 失败码显式拦截
    if ((data.code !== undefined && ![0, 1, 200].includes(Number(data.code))) || data.success === false) {
      if (data.answer || data.data?.answer || data.data?.answerText) {
        // 有些题库未命中但 code 不同，有 answer 再往下取
      } else {
        return null;
      }
    }
    const keys = ['answer', 'answers', 'answerText', 'bestAnswer', 'answerKeyText', 'answerKey', 'data', 'result', 'content', 'msg_data'];
    for (const k of keys) {
      if (data[k] !== undefined && data[k] !== null) {
        if (typeof data[k] === 'object') {
          const sub = extractAnswerFromPayload(data[k], '');
          if (sub) return sub;
        } else {
          const val = normalizeExtracted(data[k]);
          if (val) return val;
        }
      }
    }
    // OCS AnswererWrapper 自定义格式 [[ [q, ans] ]] 或 { data: [...] }
    if (data.list && Array.isArray(data.list) && data.list.length) {
      return extractAnswerFromPayload(data.list[0], '');
    }
  }
  return null;
}

function normalizeExtracted(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return v.trim() || null;
  if (Array.isArray(v)) {
    if (!v.length) return null;
    // 形如 [["问题","答案"]] 或 [["答案文本1","答案文本2"]] 的嵌套数组
    if (Array.isArray(v[0])) {
      // 如果第二列像答案，取第二列拼接；否则取第一层元素
      if (v[0].length >= 2 && typeof v[0][1] === 'string') {
        return v.map((r) => r[1]).filter(Boolean).join('#');
      }
      return v[0].map(normalizeExtracted).filter(Boolean).join('#');
    }
    const parts = v.map(normalizeExtracted).filter(Boolean);
    return parts.length ? parts.join('#') : null;
  }
  if (typeof v === 'object') {
    return extractAnswerFromPayload(v, '');
  }
  return null;
}

export async function queryProviderById(id, question, token = '', endpointOverride = '') {
  switch (id) {
    case 'icodef':
      return queryIcodefNode(endpointOverride || 'https://cx.icodef.com/wyn-nb?v=4', question, token);
    case 'icodef_go':
      return queryIcodefNode(endpointOverride || 'https://q.icodef.com/wyn-nb?v=4', question, token);
    case 'bing_web':
      return queryBingWebAnswer(question);
    case 'buguake': {
      const qText = cleanStemForQuery(question.stem);
      const u = `https://easylearn.baidu.com/edu-web-go/bgk/searchlist?query=${encodeURIComponent(qText)}&rn=10&pn=0`;
      const txt = await fetchText(u, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36' } }, 7000);
      const j = JSON.parse(txt);
      const list = j?.data?.list;
      if (!Array.isArray(list) || !list.length) throw new Error('不挂科未返回检索结果');
      const candidates = [];
      for (const item of list) {
        try {
          const dec = JSON.parse(decryptBuguake(item.bdjson, item.actk));
          const stem = extractTreeText(dec.que_stem);
          const sim = textSimilarity(qText, stem);
          if (sim < 0.8) continue;
          const optsRaw = dec.que_options?.[0]?.c;
          const rightOpts = [];
          if (Array.isArray(optsRaw)) {
            for (const o of optsRaw) {
              if (o && o.yes === true) {
                const t = extractTreeText(o);
                if (t) rightOpts.push(t);
              }
            }
          }
          if (rightOpts.length) {
            candidates.push({ sim, ans: rightOpts.join('#') });
          } else {
            const ansText = extractTreeText(dec.que_answer);
            if (ansText) candidates.push({ sim, ans: ansText });
          }
        } catch {
          // skip malformed row
        }
      }
      if (!candidates.length) throw new Error('不挂科结果相似度不足或无解析答案');
      candidates.sort((a, b) => b.sim - a.sim);
      return candidates[0].ans;
    }
    case 'aidian_free': {
      const res = await fetchJson('http://new.api.51aidian.com/publics/newapi/freedirect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: cleanStemForQuery(question.stem), token: '' })
      }, 5000);
      if (res.code !== 0 && res.code !== 200 && res.code !== 1) throw new Error(res.msg || `错误码 ${res.code}`);
      return extractAidianList(res.qlist);
    }
    case 'aidian': {
      if (!token) throw new Error('未配置爱点 Token');
      const res = await fetchJson('http://new.api.51aidian.com/publics/newapi/direct', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: cleanStemForQuery(question.stem), token })
      }, 6000);
      if (res.code !== 0 && res.code !== 200 && res.code !== 1) throw new Error(res.msg || `错误码 ${res.code}`);
      return extractAidianList(res.qlist);
    }
    case 'wanneng_free': {
      const res = await fetchJson('http://lyck6.cn/scriptService/api/autoFreeAnswer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', plat: '0' },
        body: JSON.stringify({ question: cleanStemForQuery(question.stem), options: cleanOptions(question.options || []), type: TYPE_INT[question.type] ?? 0, plat: 0 })
      }, 5000);
      return parseWanneng(res, question);
    }
    case 'wanneng': {
      if (!token) throw new Error('未配置万能 Token');
      const res = await fetchJson(`http://lyck6.cn/scriptService/api/autoAnswer/${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', plat: '0' },
        body: JSON.stringify({ question: cleanStemForQuery(question.stem), options: cleanOptions(question.options || []), type: TYPE_INT[question.type] ?? 0, plat: 0 })
      }, 6000);
      return parseWanneng(res, question);
    }
    case 'muketool': {
      const res = await fetchJson('https://api.muketool.com/cx/v2/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: cleanStemForQuery(question.stem), type: TYPE_INT[question.type] ?? 0 })
      }, 6000);
      if (res && Number(res.code) === 1 && res.data) return res.data;
      throw new Error(res?.msg || res?.message || 'muketool 未命中');
    }
    case 'yanxi': {
      if (!token) throw new Error('未配置言溪 token');
      const qText = cleanStemForQuery(question.stem);
      const res = await fetchJson(endpointOverride || 'https://tk.enncy.cn/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, title: question.options?.length ? `${qText}\n${cleanOptions(question.options).join('\n')}` : qText })
      }, 12000);
      if (res && (Number(res.code) === 1 || Number(res.code) === 200)) {
        const ans = res.data?.answer ?? res.data ?? res.answer;
        if (ans) return ans;
      }
      throw new Error(res?.message || res?.msg || '言溪未命中');
    }
    case 'tikuhai': {
      if (!token) throw new Error('未配置题库海 key');
      const res = await fetchJson('https://api.tikuhai.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'tikuhaiAdapter/0.1.0', v: '0.1.0' },
        body: JSON.stringify({
          question: cleanStemForQuery(question.stem),
          options: cleanOptions(question.options || []),
          type: String(TYPE_INT[question.type] ?? 0),
          key: token,
          questionData: ''
        })
      }, 8000);
      if (res.code === 200 && res.data) {
        const a = res.data.answer;
        if (Array.isArray(a) && a.length) return a.join('#');
        if (a) return a;
      }
      if (res.code === -1) throw new Error(res.msg && !res.msg.includes('有答案') ? res.msg : '题库海未命中');
      throw new Error(res.msg || `题库海错误码 ${res.code}`);
    }
    case 'lemon': {
      if (!token) throw new Error('未配置柠檬 Token');
      const res = await fetchJson('https://api.lemtk.xyz/api/v1/mcx', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ v: '1.0', question: cleanStemForQuery(question.stem), uid: '703382225' })
      }, 6000);
      if (res.code === 1000 && res.data?.answer) return res.data.answer;
      throw new Error(res.msg || `柠檬错误码 ${res.code}`);
    }
    case 'ze': {
      if (!token) throw new Error('未配置 ZE Token');
      const tMap = { single: 'single', multiple: 'multiple', judge: 'judgement', fill: 'completion' };
      const res = await fetchJson('https://api.zaizhexue.top/api/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          v: '2', title: cleanStemForQuery(question.stem),
          options: cleanOptions(question.options || []).join('\n'),
          type: tMap[question.type] || 'single', images: [], suggestion_title: '', suggestion_options: ''
        })
      }, 8000);
      const inner = res.data || res;
      if (inner.code === 1 && inner.data) return inner.data;
      throw new Error(inner.msg || res.msg || 'ZE 题库未命中');
    }
    case 'like': {
      if (!token) throw new Error('未配置 LIKE API Key');
      const tMap = { single: 'single', multiple: 'multiple', judge: 'judgement', fill: 'completion' };
      const res = await fetchJson('https://app.datam.site/api/v1/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          v: '2', title: cleanStemForQuery(question.stem),
          options: cleanOptions(question.options || []).join('\n'),
          type: tMap[question.type] || 'single', images: [], suggestion_title: '', suggestion_options: ''
        })
      }, 20000);
      const a = res.answer;
      if (!a) throw new Error(res.message || 'LIKE 未返回答案');
      if (Array.isArray(a.selectedOptions) && a.selectedOptions.length) return a.selectedOptions.join('#');
      if (Array.isArray(a.blanks) && a.blanks.length) return a.blanks.join('#');
      if (typeof a.isCorrect === 'boolean') return a.isCorrect ? '正确' : '错误';
      throw new Error('LIKE 答案结构为空');
    }
    default:
      throw new Error(`未知题库供应商：${id}`);
  }
}

function extractAidianList(qlist) {
  if (!Array.isArray(qlist) || !qlist.length) throw new Error('爱点返回空列表');
  const out = [];
  for (const q of qlist) {
    if (!Array.isArray(q.answer) || !q.answer.length) continue;
    const opts = cleanOptions(q.options || []);
    const mapped = q.answer.map((s) => {
      const str = String(s).trim();
      if (/^[A-Z#]+$/.test(str) && str.length <= 6 && opts.length) {
        return str.split('').map((ch) => opts[ch.charCodeAt(0) - 65] ?? ch).join('#');
      }
      return str;
    });
    if (mapped.length) out.push(mapped.join('#'));
  }
  if (!out.length) throw new Error('爱点未解析到答案');
  return out[0];
}

function parseWanneng(res, question) {
  if (res && Number(res.code) === 0 && res.result && !res.result.success) {
    throw new Error('未搜索到答案（万能题库未收录该题）');
  }
  if (!res || Number(res.code) !== 0) {
    throw new Error(res?.message && res.message !== '请求成功' ? res.message : `万能接口异常 code=${res?.code}`);
  }
  const opts = cleanOptions(question.options || []);
  const answers = (res.result.answers || []).map((v) => {
    if (typeof v === 'number') return opts[v] ?? String(v);
    return String(v);
  }).filter(Boolean);
  if (!answers.length) throw new Error('未搜索到答案（万能返回空答案）');
  return answers.join('#');
}

function decryptBuguake(t, r) {
  const e = Buffer.from('34cab29ef956d78afd' + r, 'utf8');
  const tBuf = Buffer.from(t, 'base64');
  const i = Buffer.alloc(tBuf.length);
  for (let c = 0; c < tBuf.length; c++) i[c] = tBuf[c] ^ e[c % e.length];
  const chunks = [];
  for (let p = 0; p < i.length - 1; p += 2) {
    const d = i[p] ^ i[p + 1];
    chunks.push(Buffer.from(String.fromCodePoint(d), 'utf8'));
  }
  const lBytes = Buffer.concat(chunks);
  const out = [];
  for (let k = 0; k < lBytes.length; k++) {
    const b = lBytes[k];
    if (b === 0x25 && k + 2 < lBytes.length) {
      const hex = lBytes.toString('latin1', k + 1, k + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out.push(parseInt(hex, 16));
        k += 2;
        continue;
      }
    }
    if (b === 0x2b) {
      out.push(0x20);
      continue;
    }
    out.push(b);
  }
  return Buffer.from(out).toString('utf8');
}

function extractTreeText(node) {
  const texts = [];
  const walk = (n) => {
    if (n === null || n === undefined) return;
    if (typeof n === 'string') { texts.push(n); return; }
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (typeof n === 'object') {
      if (typeof n.c === 'string') { texts.push(n.c); return; }
      if (n.c !== undefined) walk(n.c);
      if (n.ret !== undefined) walk(n.ret);
    }
  };
  walk(node);
  return texts.join(' ').replace(/\s+/g, ' ').replace(/^【[^】]+】/, '').trim();
}
