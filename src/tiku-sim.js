export function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

export function normalizeText(s) {
  return decodeEntities(String(s || ''))
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/^(【[^】]*题】|\[[^\]]{1,6}题?\]|（[^）]{1,6}题）|\([^)]{1,6}题\))/g, '')
    .replace(/^(?:第\s*\d+\s*题|\d+\s*[.、．)）])\s*/g, '')
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

// 将超星卡片题干整理为适合发给题库的标准纯文本
export function cleanStemForQuery(stem) {
  return decodeEntities(String(stem || ''))
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:【[^】]*】|\[[^\]]{1,8}\])\s*/g, '')
    .replace(/^(?:单选题|多选题|判断题|填空题|简答题|名词解释)\s*[:：]?\s*/g, '')
    .replace(/^\d+\s*[.、．)）]\s*/g, '')
    .replace(/[（(]\s*\d+(?:\.\d+)?\s*分\s*[)）]/g, '')
    .replace(/\(\s*本?题\s*,?\s*\d+(?:\.\d+)?\s*分\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// 生成查询变体：标准版 -> 去括号空格统一版 -> 题干+选项辅助版
export function queryVariants(stem, options = []) {
  const base = cleanStemForQuery(stem);
  const variants = [];
  const push = (s) => {
    const v = String(s || '').replace(/\s+/g, ' ').trim();
    if (v && !variants.includes(v)) variants.push(v);
  };
  push(base);
  // 变体 2：把各种空括号/下划线占位统一为“（）”，去多余空格
  const noParenSpace = base
    .replace(/[（(]\s*[)）]/g, '（）')
    .replace(/_{2,}|_{1}/g, '____')
    .replace(/\s*([?？，,。：:；;])\s*/g, '$1')
    .trim();
  push(noParenSpace);
  // 变体 3：去掉所有空括号占位符（很多题库不存括号）
  push(base.replace(/[（(]\s*[)）]/g, '').replace(/_{2,}/g, '').replace(/\s+/g, '').replace(/[？?]/g, '') || base);
  return variants.slice(0, 3);
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let curr = new Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

export function textSimilarity(a, b) {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    return Math.min(0.98, Math.min(na.length, nb.length) / Math.max(na.length, nb.length) + 0.08);
  }
  const maxLen = Math.max(na.length, nb.length);
  if (maxLen > 220) return 0;
  return 1 - levenshtein(na, nb) / maxLen;
}
