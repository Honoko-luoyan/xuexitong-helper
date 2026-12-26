import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { startServer } from '../src/server.js';
import { updateConfig, loadConfig, DATA_DIR } from '../src/config.js';

let passedCount = 0;
function ok(name, detail = '') {
  passedCount++;
  console.log(`✅ ${name}${detail ? ' — ' + detail : ''}`);
}

// 模拟 DeepSeek 官方协议接口
let dsCallCount = 0;
const dsStub = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    const userMsg = body.messages?.find((m) => m.role === 'user')?.content || '';
    dsCallCount++;
    let answers = ['B'];
    if (userMsg.includes('地球围绕太阳公转')) answers = ['正确'];
    else if (userMsg.includes('沸点')) answers = ['100'];
    else if (userMsg.includes('水的化学式')) answers = ['B'];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ answers }) } }],
      usage: { total_tokens: 50 }
    }));
  });
});
const dsPort = await new Promise((r) => dsStub.listen(0, '127.0.0.1', () => r(dsStub.address().port)));
process.env.CX_DEEPSEEK_BASE_URL = `http://127.0.0.1:${dsPort}`;

const filesToBackup = ['tiku-cache.json', 'config.json', 'courses-cache.json', 'runtime.json'];
const backups = {};
for (const f of filesToBackup) {
  const p = path.join(DATA_DIR, f);
  backups[f] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

const app = await startServer({ port: 18996, token: 'v101-token', openBrowser: false });
const base = `http://127.0.0.1:${app.port}`;
// 将爬虫指向本地模拟超星接口
app.crawler.bases = {
  courseListUrl: `${base}/mock-cx/courselistdata`,
  interactionUrl: `${base}/mock-cx/interaction`,
  stuMiddleUrl: `${base}/mock-cx/stucoursemiddle`,
  studentCourseUrl: `${base}/mock-cx/studentcourse`,
  cardsUrl: `${base}/mock-cx/cards`,
  examListUrl: `${base}/mock-cx/global-examlist`,
  studyPageBase: `${base}/mock-cx/study`,
  isMock: true
};

async function api(p, method = 'GET', body) {
  const resp = await fetch(`${base}${p}${p.includes('?') ? '&' : '?'}token=${app.token}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  return resp.json();
}

async function waitFor(fn, ms, label) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await new Promise((r) => setTimeout(r, 700));
  }
  throw new Error(`超时：${label}`);
}

try {
  // 预置配置：不启用外部免费接口干扰测验答题确定性（预检时单独打开测真实供应商状态）
  updateConfig({
    deepseekApiKey: 'sk-stub-v101-key',
    deepseekModel: 'deepseek-chat',
    videoSpeedFactor: 4,
    safeVideoMode: true,
    courseAutoSubmit: true,
    examAutoSubmit: false,
    questionDelayMs: 80,
    skipCompleted: true,
    providerTokens: { yanxi: '', icodef: '' },
    providerEnabled: { icodef: false, buguake: false, aidian_free: false, wanneng_free: false, muketool: false }
  });

  // 本地种子题库（让本地命中与乱序映射可控）
  await api('/api/tiku/import', 'POST', {
    format: 'json',
    text: JSON.stringify([
      { question: '中国的首都是哪里？', answer: '北京', type: 'single' },
      { question: '下面哪些是水果？', answer: '苹果#香蕉', type: 'multiple' }
    ])
  });

  await app.browserManager.start({ webuiUrl: app.url, url: `${base}/mock/course` });
  await app.browserManager.context.addCookies([{ name: '_uid', value: '99887766', domain: '127.0.0.1', path: '/' }]);

  // 1. 登录自动识别并自动拉取课程列表（不手动调用刷新接口，等待后台监听触发）
  await waitFor(async () => app.crawler.courses.length > 0 ? app.crawler.courses : false, 25000, '自动检测登录并抓取课程');
  const courses = app.crawler.courses;
  assert.equal(courses.length, 1);
  assert.equal(courses[0].title, '思想道德与法治（模拟课）');
  assert.equal(courses[0].teacher, '王老师');
  ok('登录后自动识别课程并抓取课程列表');

  // 2. 爬取课程-章节-任务点与考试信息
  const detRes = await api('/api/courses/detail', 'POST', { courseKey: '1001_2001', includeJobs: true, force: true });
  const detail = detRes.detail;
  assert.equal(detail.chapters.length, 3);
  assert.equal(detail.chapters[0].jobs[0].type, 'video');
  assert.equal(detail.chapters[0].jobs[0].typeLabel, '视频');
  assert.equal(detail.chapters[1].jobs[0].type, 'workid');
  assert.equal(detail.chapters[2].locked, true, '2.1 初始应为锁定/闯关未解锁状态');
  const finalExam = detail.exams.find((e) => e.title.includes('期末考试'));
  assert.ok(finalExam && finalExam.url.includes('exam=E1'), '应抓取到课程期末考试及入口链接');
  assert.equal(finalExam.answerStatus, '未作答');
  ok('课程-章节-任务点（视频/作业类型与状态）与考试信息解析正确');

  // 3. 开启真实免费接口跑课程题库预检，验证每次供应商名称和状态
  await api('/api/config', 'POST', { providerEnabled: { icodef: true, buguake: true, aidian_free: true, wanneng_free: true, muketool: true } });
  const pcRes = await api('/api/course/precheck', 'POST', { courseKey: '1001_2001' });
  assert.ok(pcRes.report.sampleCount >= 3, `预检样本数应 >=3，实际 ${pcRes.report.sampleCount}`);
  assert.ok(pcRes.report.providers.length >= 4, '预检应覆盖多个免费题库供应商');
  for (const p of pcRes.report.providers) {
    assert.ok(p.name && typeof p.hits === 'number' && p.detail, '每个预检供应商需含名称/命中数/状态详情');
  }
  const statuses = app.courseRunner && (await api('/api/state')).tiku.providerStatuses;
  assert.ok(statuses.icodef.lastDetail, '供应商状态面板应记录最近查询状态详情');
  ok('课程题库预检完成并返回各供应商命中率与状态', pcRes.report.providers.map((p) => `${p.name}:${p.hits}/${p.tested}`).join('，'));

  // 恢复关闭外部免费接口保证后续作答走本地/AI桩确定性
  await api('/api/config', 'POST', { providerEnabled: { icodef: false, buguake: false, aidian_free: false, wannew_free: false, muketool: false } });

  // 4. 一键全自动完成课程（从头到尾按顺序，闯关章节 2.1 应先跳过后自动解锁补刷）
  await api('/api/course/start', 'POST', { courseKey: '1001_2001', onlyUnfinished: true });
  await waitFor(async () => {
    const s = await api('/api/state');
    return (s.task.status === 'idle' && s.task.progress.phase === 'done') ? s : false;
  }, 180000, '全自动课程刷完');

  let mock = await fetch(`${base}/mock/api/state`).then((r) => r.json());
  assert.equal(mock.J101.passed, true, '1.1 视频应通过心跳完成');
  assert.equal(mock.W102.submitted, true, '1.2 章节测验应自动作答并提交');
  assert.equal(mock.W103.submitted, true, '2.1 锁定闯关测验应在解锁后自动补刷完成');
  const stAfterCourse = await api('/api/state');
  assert.equal(stAfterCourse.task.progress.percent, 100, '课程完成后进度应为 100%');
  ok('课程全程自动按顺序完成（含未解锁闯关章节自动补刷），进度达 100%');

  // 5. WebUI 前端真实渲染检查（在便携 Chrome 内的 WebUI 标签页）
  const pages = app.browserManager.context.pages();
  const webuiPage = pages.find((p) => p.url().startsWith(app.url));
  assert.ok(webuiPage, '便携浏览器内应存在 WebUI 标签页');
  const pageErrors = [];
  webuiPage.on('pageerror', (e) => pageErrors.push(e.message));
  await webuiPage.reload({ waitUntil: 'domcontentloaded' });
  await waitFor(async () => {
    const text = await webuiPage.locator('#courseTbody').innerText().catch(() => '');
    return text.includes('思想道德与法治（模拟课）');
  }, 15000, 'WebUI 自动显示课程列表');
  // 点击题库供应商 Tab
  await webuiPage.click('[data-tab="tab-tiku"]');
  const tokRows = await webuiPage.locator('#tokenProviderTbody tr').count();
  assert.equal(tokRows, 7, 'Token 题库应列出 7 家供应商');
  const linksText = await webuiPage.locator('#tokenProviderTbody').innerText();
  assert.ok(linksText.includes('https://tk.enncy.cn') && linksText.includes('https://www.lemtk.xyz'), 'Token 表格应显示官网网址');
  const freeRows = await webuiPage.locator('#freeProviderTbody tr').count();
  assert.equal(freeRows, 5, '免费题库应列出 5 个供应商');
  // 切回课程 Tab 检查进度与预检面板渲染
  await webuiPage.click('[data-tab="tab-courses"]');
  const progressText = await webuiPage.locator('#progressPercent').innerText();
  assert.equal(progressText, '100%');
  assert.deepEqual(pageErrors, [], 'WebUI 前端不应产生 JS 运行时异常');
  ok('WebUI 前端课程列表、7 家 Token 题库及网址、5 家免费题库状态表渲染正常且零报错');

  // 6. 考试全自动完成（自动交卷开启后自动交卷；已交卷的 E2 自动跳过）
  await api('/api/config', 'POST', { examAutoSubmit: true });
  await api('/api/exam/start', 'POST', { courseKey: '1001_2001' });
  await waitFor(async () => {
    const s = await api('/api/state');
    return (s.task.status === 'idle' && s.task.progress.mode === 'exam' && s.task.progress.phase === 'done') ? s : false;
  }, 90000, '自动考试完成');

  mock = await fetch(`${base}/mock/api/state`).then((r) => r.json());
  assert.equal(mock.exams.E1.submitted, true, 'E1 期末考试应自动作答并交卷');
  const examState = (await api('/api/state')).task.progress.examResults;
  assert.equal(examState.length, 1, '已交卷的 E2 考试应被自动跳过');
  assert.equal(examState[0].answered, 3);
  assert.equal(examState[0].submitted, true);
  ok('考试自动进入、自动作答、自动交卷，已交卷考试自动跳过');

  console.log(`\n========== V1.0.1 新增功能验证全部通过（${passedCount} 项） ==========`);
} catch (err) {
  console.error('❌ 验证失败：', err.message);
  const s = await api('/api/state').catch(() => null);
  if (s?.logs) {
    console.log('--- 最近 45 条日志 ---');
    s.logs.slice(-45).forEach((l) => console.log(`[${l.level}] ${l.text}`));
  }
  process.exitCode = 1;
} finally {
  await app.close();
  for (const f of filesToBackup) {
    const p = path.join(DATA_DIR, f);
    if (backups[f] !== null) fs.writeFileSync(p, backups[f]);
    else try { fs.unlinkSync(p); } catch {}
  }
  await new Promise((r) => dsStub.close(() => r()));
}
