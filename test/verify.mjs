import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { startServer } from '../src/server.js';
import { updateConfig, loadConfig, DATA_DIR } from '../src/config.js';

const results = [];
function pass(name, detail = '') {
  results.push({ name, ok: true });
  console.log(`✅ ${name}${detail ? ' — ' + detail : ''}`);
}
function fail(name, err) {
  results.push({ name, ok: false, err: err.message });
  console.error(`❌ ${name}: ${err.message}`);
}

let dsCallCount = 0;
const dsRequests = [];
let navTrail = [];

// 1. 启动本地模拟 DeepSeek 官方协议服务器（测试真实 fetch / JSON 解析 / 缓存回写）
const dsStub = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    const userMsg = body.messages?.find((m) => m.role === 'user')?.content || '';
    dsRequests.push({ model: body.model, auth: req.headers.authorization, userMsg });
    dsCallCount++;
    let answers = ['H2O'];
    if (userMsg.includes('地球围绕太阳公转')) answers = ['正确'];
    else if (userMsg.includes('沸点')) answers = ['100'];
    else if (userMsg.includes('水的化学式')) answers = ['B'];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model || 'deepseek-chat',
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ answers }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 }
    }));
  });
});
const dsPort = await new Promise((r) => dsStub.listen(0, '127.0.0.1', () => r(dsStub.address().port)));
process.env.CX_DEEPSEEK_BASE_URL = `http://127.0.0.1:${dsPort}`;

// 确保干净的本地题库缓存用于验证
const cacheFile = path.join(DATA_DIR, 'tiku-cache.json');
const configFile = path.join(DATA_DIR, 'config.json');
const backupCache = fs.existsSync(cacheFile) ? fs.readFileSync(cacheFile, 'utf8') : null;
const backupConfig = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : null;

const app = await startServer({ port: 18991, token: 'verify-token-123', openBrowser: false });
const base = `http://127.0.0.1:${app.port}`;

async function api(p, method = 'GET', body) {
  const resp = await fetch(`${base}${p}${p.includes('?') ? '&' : '?'}token=${app.token}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: resp.status, data: await resp.json() };
}

let lastSeen = null;
async function waitUntil(fn, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`等待超时：${label}（最后观测值：${JSON.stringify(lastSeen)?.slice(0, 600)}）`);
}

try {
  // 未授权拦截测试
  const unauth = await fetch(`${base}/api/state`).then((r) => r.json());
  assert.equal(unauth.ok, false, '无 token 应拒绝');
  pass('HTTP 接口 token 鉴权拦截');

  // 配置与本地导入题库
  updateConfig({
    deepseekApiKey: 'sk-test-stub-key-1234567890',
    deepseekModel: 'deepseek-chat',
    publicTikuEnabled: false,
    yanxiToken: '',
    videoSpeedFactor: 4,
    autoSubmitWork: false,
    questionDelayMs: 120
  });

  const importRes = await api('/api/tiku/import', 'POST', {
    format: 'json',
    text: JSON.stringify([
      { question: '中国的首都是哪里？', answer: '北京', type: 'single' },
      { question: '下面哪些是水果？', answer: '苹果#香蕉', type: 'multiple' }
    ])
  });
  assert.equal(importRes.data.added, 2);
  pass('本地题库 JSON 导入');

  // 题库降级链测试：本地文字答案导入解析为当前选项字母（乱序选项验证）
  const { solveQuestion } = await import('../src/tiku.js');
  const localAns = await solveQuestion({ stem: '中国的首都是哪里？', type: 'single', options: ['北京', '上海', '深圳'] });
  assert.equal(localAns.source, 'import', '应命中导入题库');
  assert.deepEqual(localAns.letters, ['A'], '导入文字“北京”应映射到当前第 1 个选项 A');
  pass('本地导入文字答案按选项文本防乱序映射', `字母=${localAns.letters}`);

  const tikuClearable = localAns.source;
  assert.ok(tikuClearable);
  const publicProbeSkippedBefore = dsCallCount;
  // DeepSeek 未配 Key 的错误分支：临时清空内存 key 测试
  updateConfig({ deepseekApiKey: '' });
  const missNoKey = await solveQuestion({ stem: '完全陌生未命中题目XYZ', type: 'single', options: ['甲', '乙'] });
  assert.equal(missNoKey.found, false);
  updateConfig({ deepseekApiKey: 'sk-test-stub-key-1234567890' });
  pass('题库未命中且无 Key 时优雅返回不崩溃');
  void publicProbeSkippedBefore;

  // 定位 Chrome for Testing（已由前期下载 zip，首次启动触发本地解压，不再走网络）
  await app.browserManager.ensureChrome();
  pass('Chrome for Testing 定位/解压就绪', app.browserManager.exePath || '');

  // 通过 HTTP API 启动便携浏览器并打开离线模拟课程页
  const courseUrl = `${base}/mock/course`;
  const startRes = await api('/api/browser/start', 'POST', { url: courseUrl });
  assert.equal(startRes.data.ok, true);

  await waitUntil(async () => {
    const b = await app.browserManager.getStatusSnapshot();
    return b.running && b.currentUrl.includes('/mock/course') ? true : false;
  }, 45000, '便携浏览器打开模拟课程页');
  pass('便携 Chrome 启动并通过 CDP 打开模拟课程页');

  // 验证 WebUI 本身能在默认页面中打开且 API 正常（在无头默认浏览器打开会抢默认浏览器，这里用 HTTP 检查静态页）
  const htmlText = await fetch(`${base}/`).then((r) => r.text());
  assert.ok(htmlText.includes('学习通辅助控制台'));
  pass('WebUI 页面静态资源正常提供');

  // 预验证 iframe Agent 注入和桥接可用
  const page = app.browserManager.context.pages().find((p) => p.url().includes('/mock/course'));
  for (const p of app.browserManager.context.pages()) {
    p.on('framenavigated', (f) => {
      navTrail.push(`${Date.now()} ${p === page ? 'COURSEPAGE' : 'OTHERPAGE(' + p.url().slice(0, 40) + ')'} ${f === p.mainFrame() ? 'MAIN' : 'SUB'} ${f.url()}`);
    });
  }
  await waitUntil(async () => {
    const frames = page.frames();
    for (const f of frames) {
      const ok = await f.evaluate(() => Boolean(window.__cxAgent)).catch(() => false);
      if (ok) return true;
    }
    return false;
  }, 15000, '页面与 iframe 内 Agent 注入');
  pass('addInitScript 在页面及 iframe 中注入 Agent');

  // 启动任务：应依次刷 J1 视频（无弹窗）、J2 视频（含弹窗题）、W1 测验（默认不提交）
  await api('/api/task/start', 'POST', {});

  // 等 J1 和 J2 都 passed
  await waitUntil(async () => {
    const st = await fetch(`${base}/mock/api/state`).then((r) => r.json());
    return st.J1.passed && st.J2.passed ? st : false;
  }, 90000, 'J1 与 J2 视频通过心跳上报完成');
  const midMock = await fetch(`${base}/mock/api/state`).then((r) => r.json());
  assert.ok(midMock.J1.heartbeats >= 3, 'J1 应有多次心跳上报');
  pass('J1/J2 虚拟时钟驱动原生心跳完成视频', `J1心跳${midMock.J1.heartbeats}次，J2心跳${midMock.J2.heartbeats}次`);

  // 等 W1 测验作答完毕（5 题全部填入）
  await waitUntil(async () => {
    const frames = page.frames();
    const out = [];
    for (const f of frames) {
      if (f.url().includes('/mock/work')) {
        const res = await f.evaluate(() => {
          const checks = [...document.querySelectorAll('input[type="radio"], input[type="checkbox"]')].filter((i) => i.checked).map((i) => i.parentElement.innerText.trim());
          const fill = document.querySelector('input[type="text"]')?.value;
          return { checks, fill };
        }).catch((e) => ({ err: e.message }));
        out.push({ url: f.url(), res });
        if (res && res.checks && res.checks.length >= 5 && res.fill) return res;
      }
    }
    lastSeen = out.length ? out : frames.map((f) => f.url());
    return false;
  }, 25000, '5 道模拟题全部填入答案');
  pass('章节测验 5 题全部自动填入（未自动提交模式）');

  // 再等待 2 秒确认不会自动提交 W1
  await new Promise((r) => setTimeout(r, 2000));
  const afterQuizState = await fetch(`${base}/mock/api/state`).then((r) => r.json());
  assert.equal(afterQuizState.W1.submitted, false, '默认不得自动提交作业');
  pass('默认关闭自动提交，作业保持未提交状态');

  // 验证弹窗题已作答：弹窗不再卡在页面中且 J2 已完成（已在上面验证）
  // 验证 DeepSeek 兜底与自动沉淀本地缓存
  const dsCountAfterQuiz = dsCallCount;
  assert.ok(dsCountAfterQuiz >= 3, `DeepSeek 应至少被调用 3 次，实际 ${dsCountAfterQuiz}`);
  const fillInputVal = await (async () => {
    for (const f of page.frames()) {
      if (f.url().includes('/mock/work')) {
        return f.evaluate(() => document.querySelector('input[type="text"]').value).catch(() => null);
      }
    }
    return null;
  })();
  assert.equal(fillInputVal, '100', '填空题应填入 DeepSeek 返回的 100');

  // 重复查询同一道 AI 题应直接命中本地缓存，不再调用 DeepSeek
  const cachedAgain = await solveQuestion({ stem: '模拟未入库单选：水的化学式是什么？', type: 'single', options: ['CO2', 'H2O', 'O2', 'NaCl'] });
  assert.equal(cachedAgain.found, true);
  assert.equal(cachedAgain.source, 'local-cache');
  assert.equal(dsCallCount, dsCountAfterQuiz, '命中缓存不应再次调用 DeepSeek');
  pass('DeepSeek 答案自动写入本地缓存，二次查询零 API 消耗');

  // 验证暂停/停止控制立即生效并测试手动提交按钮
  await api('/api/task/stop', 'POST', {});
  await waitUntil(async () => app.taskController.status === 'idle', 5000, '停止任务');
  pass('任务停止控制生效');

  const submitRes = await api('/api/task/submit', 'POST', {});
  assert.equal(submitRes.data.ok, true);
  await waitUntil(async () => {
    const st = await fetch(`${base}/mock/api/state`).then((r) => r.json());
    return st.W1.submitted;
  }, 10000, '手动点击提交当前作业');
  pass('WebUI“提交当前作业”按钮接口可正常触发提交');

  // 检查 SSE 与日志落盘
  const stApi = await api('/api/state');
  assert.ok(stApi.data.logs.some((l) => l.text.includes('任务已停止')));
  pass('实时日志缓冲与文件日志记录正常');

  // 关闭便携浏览器后检查持久化 profile 保留
  await api('/api/browser/stop', 'POST', {});
  await waitUntil(async () => !app.browserManager.isRunning(), 10000, '关闭便携浏览器');
  assert.ok(fs.existsSync(path.join(DATA_DIR, 'chrome-profile', 'Default')) || fs.readdirSync(path.join(DATA_DIR, 'chrome-profile')).length > 0);
  pass('关闭便携浏览器后 profile 数据目录保留在项目内');

  console.log('\n========== 全部验证通过 ==========');
} catch (err) {
  fail('端到端验证', err);
  const st = await api('/api/state').catch(() => null);
  if (st?.data?.logs) {
    console.log('--- 最近 40 条运行日志 ---');
    st.data.logs.slice(-40).forEach((l) => console.log(`[${l.level}] ${l.text}`));
    console.log('--- 导航轨迹（全部） ---');
    console.log(navTrail.slice(-50).join('\n'));
    const ctxPages = app.browserManager.context ? app.browserManager.context.pages() : [];
    console.log('--- 当前所有标签页 ---');
    for (const p of ctxPages) console.log('PAGE:', p.url(), 'frames:', p.frames().map((f) => f.url()).join(' , '));
  }
  process.exitCode = 1;
} finally {
  await app.close();
  if (backupCache !== null) fs.writeFileSync(cacheFile, backupCache);
  else try { fs.unlinkSync(cacheFile); } catch {}
  if (backupConfig !== null) fs.writeFileSync(configFile, backupConfig);
  else try { fs.unlinkSync(configFile); } catch {}
  await new Promise((r) => dsStub.close(() => r()));
  console.log(`验证完成：通过 ${results.filter((r) => r.ok).length} 项，失败 ${results.filter((r) => !r.ok).length} 项`);
}
