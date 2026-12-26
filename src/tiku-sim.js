export function normalizeText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;|&quot;|&amp;/g, ' ')
    .replace(/^(【[^】]*题】|\(?\s*第?\s*\d+\s*[题、.)）]\s*\)?|[（(]?\d+[)）])\s*/g, '')
    .replace(/[\s\p{P}\p{S}]/gu, '');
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
  if (maxLen > 200) return 0;
  return 1 - levenshtein(na, nb) / maxLen;
}
