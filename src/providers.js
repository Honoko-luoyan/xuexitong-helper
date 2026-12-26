import { textSimilarity } from './tiku-sim.js';

export const PROVIDERS = [
  // 免费题库（无需 token，icodef 可填 token 提额）
  {
    id: 'icodef', kind: 'free', name: '一之题库（免费直连）',
    siteUrl: 'https://cx.icodef.com',
    note: '免费接口（限速）。下方可选填 Authorization token 提高限额，公众号“一之哥哥”发 token 可获取。',
    timeoutMs: 6000
  },
  {
    id: 'buguake', kind: 'free', name: '百度不挂科网页题库',
    siteUrl: 'https://easylearn.baidu.com',
    note: '免密钥网页检索，自动解密与题干相似度校验，无需 token。',
    timeoutMs: 6000
  },
  {
    id: 'aidian_free', kind: 'free', name: '爱点题库（免费接口）',
    siteUrl: 'https://www.51aidian.com',
    note: '官方免费直连口，容易触发“流量过大”限流，限流时自动熔断跳过。',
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
    note: 'OCS 官方合作题库；注册送免费查询次数，用完按积分充值。接口含基础题库和 AI 扩展。',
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
    note: '10 位卡密 Token，购买后填入。相比免费口覆盖更高。',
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
export const DEFAULT_FREE_ORDER = ['icodef', 'buguake', 'aidian_free', 'wanneng_free', 'muketool'];
export const DEFAULT_TOKEN_ORDER = ['yanxi', 'tikuhai', 'lemon', 'aidian', 'ze', 'wanneng', 'like'];

const TYPE_INT = { single: 0, multiple: 1, fill: 2, judge: 3 };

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

export async function queryProviderById(id, question, token = '') {
  switch (id) {
    case 'icodef': {
      const qText = question.options?.length
        ? `${question.stem}\n${cleanOptions(question.options).slice(0, 4).join('\n')}`
        : question.stem;
      // 注意：一之实测 question 传题干命中率最高，部分版本支持附选项。先纯题干，未命中再带选项重试一次由上层轮询兜底
      const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
      if (token) headers.Authorization = token;
      const body1 = new URLSearchParams({ question: question.stem }).toString();
      const res1 = await fetchJson('https://cx.icodef.com/wyn-nb?v=4', {
        method: 'POST', headers, body: body1
      }, 6000);
      if (res1 && Number(res1.code) === 1 && res1.data) return res1.data;
      // 长题干未命中时带选项再试
      if (question.options?.length && res1 && !/超限|限制|频繁/.test(String(res1.msg || ''))) {
        const res2 = await fetchJson('https://cx.icodef.com/wyn-nb?v=4', {
          method: 'POST', headers,
          body: new URLSearchParams({ question: qText }).toString()
        }, 6000);
        if (res2 && Number(res2.code) === 1 && res2.data) return res2.data;
      }
      throw new Error(res1?.msg || '未搜索到答案');
    }
    case 'buguake': {
      const u = `https://easylearn.baidu.com/edu-web-go/bgk/searchlist?query=${encodeURIComponent(question.stem)}&rn=10&pn=0`;
      const txt = await fetchText(u, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36' } }, 6000);
      const j = JSON.parse(txt);
      const list = j?.data?.list;
      if (!Array.isArray(list) || !list.length) throw new Error('不挂科未返回检索结果');
      const candidates = [];
      for (const item of list) {
        try {
          const dec = JSON.parse(decryptBuguake(item.bdjson, item.actk));
          const stem = extractTreeText(dec.que_stem);
          const sim = textSimilarity(question.stem, stem);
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
        body: JSON.stringify({ question: question.stem, token: '' })
      }, 5000);
      if (res.code !== 0 && res.code !== 200 && res.code !== 1) throw new Error(res.msg || `错误码 ${res.code}`);
      return extractAidianList(res.qlist);
    }
    case 'aidian': {
      if (!token) throw new Error('未配置爱点 Token');
      const res = await fetchJson('http://new.api.51aidian.com/publics/newapi/direct', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: question.stem, token })
      }, 6000);
      if (res.code !== 0 && res.code !== 200 && res.code !== 1) throw new Error(res.msg || `错误码 ${res.code}`);
      return extractAidianList(res.qlist);
    }
    case 'wanneng_free': {
      const res = await fetchJson('http://lyck6.cn/scriptService/api/autoFreeAnswer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', plat: '0' },
        body: JSON.stringify({ question: question.stem, options: cleanOptions(question.options || []), type: TYPE_INT[question.type] ?? 0, plat: 0 })
      }, 5000);
      return parseWanneng(res, question);
    }
    case 'wanneng': {
      if (!token) throw new Error('未配置万能 Token');
      const res = await fetchJson(`http://lyck6.cn/scriptService/api/autoAnswer/${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', plat: '0' },
        body: JSON.stringify({ question: question.stem, options: cleanOptions(question.options || []), type: TYPE_INT[question.type] ?? 0, plat: 0 })
      }, 6000);
      return parseWanneng(res, question);
    }
    case 'muketool': {
      const res = await fetchJson('https://api.muketool.com/cx/v2/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: question.stem, type: TYPE_INT[question.type] ?? 0 })
      }, 6000);
      if (res && Number(res.code) === 1 && res.data) return res.data;
      throw new Error(res?.msg || res?.message || 'muketool 未命中');
    }
    case 'yanxi': {
      if (!token) throw new Error('未配置言溪 token');
      const qText = question.options?.length ? `${question.stem}\n${cleanOptions(question.options).join('\n')}` : question.stem;
      const res = await fetchJson('https://tk.enncy.cn/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, title: qText })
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
          question: question.stem,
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
      if (res.code === -1) throw new Error(res.msg && !res.msg.includes('有答案') ? res.msg : `题库海未命中（key=${res.msg || ''}）`);
      throw new Error(res.msg || `题库海错误码 ${res.code}`);
    }
    case 'lemon': {
      if (!token) throw new Error('未配置柠檬 Token');
      const res = await fetchJson('https://api.lemtk.xyz/api/v1/mcx', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ v: '1.0', question: question.stem, uid: '703382225' })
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
          v: '2', title: question.stem,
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
          v: '2', title: question.stem,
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
  if (!res || res.code !== 0 || !res.result?.success) {
    throw new Error(res?.message || (res?.result && !res.result.success ? '未搜索到答案' : `万能错误码 ${res?.code}`));
  }
  const opts = cleanOptions(question.options || []);
  const answers = (res.result.answers || []).map((v) => {
    if (typeof v === 'number') return opts[v] ?? String(v);
    return String(v);
  }).filter(Boolean);
  if (!answers.length) throw new Error('万能返回空答案');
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
  return texts.join(' ').replace(/\s+/g, ' ').replace(/^【[^】]+】/, '').replace(/[?？]\s*$/, '?').trim();
}
