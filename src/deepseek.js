const TYPE_NAMES = {
  single: '单选题（只有一个正确选项，answers 只含 1 个字母）',
  multiple: '多选题（有多个正确选项，answers 包含所有正确选项字母，按 A~Z 顺序）',
  judge: '判断题（answers 只包含 "正确" 或 "错误" 字符串，不要给字母）',
  fill: '填空题（answers 按空格顺序给出每个空的答案文本）'
};

export async function queryDeepSeek(question, config, log = () => {}, webContext = []) {
  if (!config.deepseekApiKey) {
    return { ok: false, error: '未配置 DeepSeek API Key，请在 WebUI 中填写' };
  }
  const baseUrl = (config.deepseekBaseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
  const model = config.deepseekModel || 'deepseek-chat';

  const optionsText = (question.options || []).map((opt, idx) => `${String.fromCharCode(65 + idx)}. ${opt}`).join('\n');
  const contextLine = question.context ? `所属课程/章节：${question.context}\n` : '';
  const refLines = Array.isArray(webContext) && webContext.length
    ? [`参考网页检索资料（公开搜索结果摘要，可能含噪音或过时信息，请结合专业判断甄别）：\n${webContext.slice(0, 5).map((s, i) => `资料${i + 1}：${String(s).slice(0, 360)}`).join('\n')}`]
    : [];
  const userPrompt = [
    `${contextLine}题型：${TYPE_NAMES[question.type] || TYPE_NAMES.single}`,
    `题干：${question.stem}`,
    optionsText ? `选项（字母对应当前顺序）：\n${optionsText}` : '',
    ...refLines,
    '请严格输出 JSON，格式：{"answers": ["..."]}，不要输出任何解释。'
  ].filter(Boolean).join('\n');

  const body = {
    model,
    messages: [
      {
        role: 'system',
        content: '你是严谨的答题助手，负责给出准确答案。必须输出合法 JSON 对象 {"answers": [...]}，禁止 markdown 代码块和多余解释。'
      },
      { role: 'user', content: userPrompt }
    ],
    response_format: { type: 'json_object' },
    temperature: 0.1,
    stream: false
  };

  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const resp = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.deepseekApiKey}`
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const latency = Date.now() - started;
      const text = await resp.text();
      if (!resp.ok) {
        lastError = `HTTP ${resp.status}: ${text.slice(0, 200)}`;
        if (resp.status === 401 || resp.status === 403) {
          return { ok: false, error: `DeepSeek 鉴权失败：${lastError}` };
        }
        if (resp.status === 429 || resp.status >= 500) {
          await sleep(1000 * attempt);
          continue;
        }
        return { ok: false, error: lastError };
      }
      const data = JSON.parse(text);
      const content = data.choices?.[0]?.message?.content || '';
      const parsed = parseJsonObject(content);
      if (!parsed || !Array.isArray(parsed.answers) || parsed.answers.length === 0) {
        lastError = `DeepSeek 返回格式无法解析：${content.slice(0, 120)}`;
        await sleep(800);
        continue;
      }
      const usage = data.usage || {};
      log(`DeepSeek 返回成功（模型 ${model}，耗时 ${latency}ms，tokens ${usage.total_tokens ?? '-'}）`, 'info');
      return {
        ok: true,
        answers: parsed.answers.map((x) => String(x).trim()).filter(Boolean),
        usage,
        latencyMs: latency
      };
    } catch (err) {
      lastError = err.name === 'AbortError' ? 'DeepSeek 请求超时（45s）' : `DeepSeek 请求异常：${err.message}`;
      await sleep(1000 * attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: lastError };
}

export async function testDeepSeekConnection(config) {
  if (!config.deepseekApiKey) {
    return { ok: false, error: '请先填写并保存 DeepSeek API Key' };
  }
  const started = Date.now();
  const result = await queryDeepSeek(
    { stem: '下列哪个数字是偶数？', type: 'single', options: ['1', '2', '5'], context: '连接测试' },
    config,
    () => {}
  );
  if (!result.ok) return result;
  return {
    ok: true,
    latencyMs: Date.now() - started,
    message: `连接成功（返回：${result.answers.join('、')}，耗时 ${Date.now() - started}ms）`
  };
}

function parseJsonObject(text) {
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
