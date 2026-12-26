import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { startServer } from '../src/server.js';
import { updateConfig, loadConfig, DATA_DIR } from '../src/config.js';
import { queryVariants } from '../src/tiku-sim.js';

let passCount = 0;
function ok(name, detail = '') {
  passCount++;
  console.log(`✅ ${name}${detail ? ' — ' + detail : ''}`);
}

let dsCalls = 0;
const dsPrompts = [];
const dsStub = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    const userMsg = body.messages?.find((m) => m.role === 'user')?.content || '';
    dsPrompts.push(userMsg);
    dsCalls++;
    let answers = ['B'];
    if (userMsg.includes('偶数')) answers = ['2'];
    if (userMsg.includes('沸点')) answers = ['100'];
    if (userMsg.includes('媒介素养冷门')) answers = ['跨学科媒介素养核心能力'];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ answers }) } }],
      usage: { total_tokens: 40 }
    }));
  });
});
const dsPort = await new Promise((r) => dsStub.listen(0, '127.0.0.1', () => r(dsStub.address().port)));
process.env.CX_DEEPSEEK_BASE_URL = `http://127.0.0.1:${dsPort}`;

const files = ['tiku-cache.json', 'config.json', 'courses-cache.json', 'runtime.json'];
const backups = {};
for (const f of files) {
  const p = path.join(DATA_DIR, f);
  backups[f] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

const app = await startServer({ port: 18998, token: 'v102-token', openBrowser: false });
const base = `http://127.0.0.1:${app.port}`;
process.env.CX_BING_BASE_URL = `${base}/mock-bing`;

async function api(p, method = 'GET', body) {
  const r = await fetch(`${base}${p}${p.includes('?') ? '&' : '?'}token=${app.token}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body !== undefined ? JSON.stringify(body) : undefined
  });
  return r.json();
}

try {
  const { solveQuestion, clearLocalCache, getCustomApiStatuses } = await import('../src/tiku.js');

  // ---------- 1. 本地缓存乱序防错 bug ----------
  clearLocalCache();
  updateConfig({
    deepseekApiKey: 'sk-v102-test', deepseekModel: 'deepseek-chat',
    deepseekWebSearch: false,
    providerTokens: { yanxi: '', icodef: '', icodef_go: '' },
    providerEnabled: { icodef: false, icodef_go: false, buguake: false, bing_web: false, aidian_free: false, wanneng_free: false, muketool: false },
    videoSpeedFactor: 2, questionDelayMs: 50
  });
  const a1 = await solveQuestion({ stem: '乱序缓存测试：下面哪一个是偶数？', type: 'single', options: ['1', '2', '5'] });
  assert.equal(a1.found, true);
  assert.deepEqual(a1.letters, ['B']); // 第 1 次选项 [1,2,5]，B=2
  const callsBeforeSecond = dsCalls;
  const a2 = await solveQuestion({ stem: '乱序缓存测试：下面哪一个是偶数？', type: 'single', options: ['5', '1', '2'] });
  assert.equal(dsCalls, callsBeforeSecond, '第二次应命中缓存而非重新调 AI');
  assert.deepEqual(a2.letters, ['C'], '选项乱序成 [5,1,2] 后，答案 2 应在 C 位置而不是缓存字母 B');
  ok('本地缓存字母答案在选项乱序时按文字重映射（不会错填 B）', `${a1.letters} -> ${a2.letters}`);

  // ---------- 2. 题干清洗与查询变体 ----------
  const rawDirty = '【单选题】12. 马克思主义认为，（ ）是人与动物的根本区别。（2.0分）';
  const vs = queryVariants(rawDirty);
  assert.ok(vs[0].includes('马克思主义认为') && !vs[0].includes('2.0分') && !vs[0].includes('单选题'));
  assert.ok(vs.length >= 2);
  ok('通识课题干清洗（去题型/题号/分数后缀、实体解码、括号变体生成）正常', vs[0]);

  // ---------- 3. 真实超星卡片 DOM 解析 + aria-checked 填答 + 原生提交函数 ----------
  await app.browserManager.start({ webuiUrl: app.url, url: `${base}/mock/realquiz` });
  await waitUntilPageUrl(app, '/mock/realquiz');
  const page = app.browserManager.context.pages().find((p) => p.url().includes('/mock/realquiz'));
  await new Promise((r) => setTimeout(r, 800));

  let quizFrame = page.frames().find((f) => f.url().includes('/mock/realquiz'));
  if (!quizFrame) quizFrame = page.mainFrame();
  const sample = await quizFrame.evaluate(() => window.__cxAgent.getQuestionSamples(10));
  assert.equal(sample.length, 3);
  assert.equal(sample[0].type, 'single');
  assert.equal(sample[1].type, 'multiple');
  assert.equal(sample[2].type, 'fill');
  assert.ok(!sample[0].stem.includes('2.0分') && !sample[0].stem.includes('【单选题】'), `题干未清洗干净：${sample[0].stem}`);
  assert.equal(sample[0].options[0], '跨学科视野与综合素养');
  ok('真实 .TiMu/.Zy_TItle/.after/answertype 结构抽取正确（无 input 的 label 选项）', sample[0].stem);

  // 本地预置两道通识题，填空走 DeepSeek
  await api('/api/tiku/import', 'POST', {
    format: 'json',
    text: JSON.stringify([
      { question: sample[0].stem, answer: '跨学科视野与综合素养', type: 'single' },
      { question: sample[1].stem, answer: '哲学#历史学', type: 'multiple' }
    ])
  });

  await quizFrame.evaluate(() => window.__cxAgent.setControl({ running: true }));
  const quizRes = await quizFrame.evaluate(() => window.__cxAgent.runQuizTask({ autoSubmit: true, questionDelayMs: 50 }));
  const domAfter = await quizFrame.evaluate(() => {
    const lisChecked = [...document.querySelectorAll('.singleQuesId[data="10001"] li[aria-checked="true"] label')].map((l) => l.innerText.trim());
    const multiChecked = [...document.querySelectorAll('.singleQuesId[data="10002"] li[aria-checked="true"] label')].map((l) => l.innerText.trim());
    return {
      lisChecked, multiChecked,
      fillVal: document.querySelector('textarea.fillarea').value,
      perQSave: window.__perQSaveCount,
      blueSubmit: window.__blueSubmitCalled,
      confirmCalled: window.__confirmCalled,
      statusDone: document.getElementById('testStatusEl').classList.contains('testTit_status_complete'),
      inspectDone: window.__cxAgent.inspect().quizCompleted
    };
  });
  assert.equal(quizRes.answered, 3, '3 道题都应成功填入，实际 ' + JSON.stringify(quizRes));
  assert.deepEqual(domAfter.lisChecked, ['跨学科视野与综合素养']);
  assert.deepEqual(domAfter.multiChecked.sort(), ['哲学', '历史学'].sort());
  assert.equal(domAfter.fillVal, '100');
  assert.ok(domAfter.perQSave >= 1, '填空后应点击超星 saveQuestion 保存按钮');
  assert.equal(domAfter.blueSubmit, 1, '应调用超星原生 btnBlueSubmit()');
  assert.equal(domAfter.confirmCalled, 1, '应调用原生确认 submitCheckTimes()');
  assert.equal(domAfter.statusDone, true);
  assert.equal(domAfter.inspectDone, true, '提交后 inspect().quizCompleted 应为 true，防止重复误答');
  ok('真实章节测验填写/保存/原生提交流程跑通，提交完成标记可识别（不再误报未完成）');

  // 只保存不提交模式：调用 noSubmit() 而不调 btnBlueSubmit()
  await quizFrame.evaluate(() => location.reload());
  await new Promise((r) => setTimeout(r, 1000));
  quizFrame = page.frames().find((f) => f.url().includes('/mock/realquiz'));
  await quizFrame.evaluate(() => window.__cxAgent.setControl({ running: true }));
  const saveRes = await quizFrame.evaluate(() => window.__cxAgent.runQuizTask({ autoSubmit: false, questionDelayMs: 30 }));
  const saveDom = await quizFrame.evaluate(() => ({ blue: window.__blueSubmitCalled, noSub: window.__noSubmitCalled }));
  assert.equal(saveDom.blue, 0);
  assert.equal(saveDom.noSub, 1, 'autoSubmit=false 时应调用原生 noSubmit() 暂存');
  assert.equal(saveRes.submitted, false);
  ok('关闭自动提交时调用原生 noSubmit() 暂存，不乱点提交按钮');

  // ---------- 4. Bing 网页答案提取供应商（bing_web） ----------
  clearLocalCache();
  await api('/api/config', 'POST', {
    providerEnabled: { icodef: false, icodef_go: false, buguake: false, bing_web: true, aidian_free: false, wanneng_free: false, muketool: false }
  });
  const bingRes = await solveQuestion({
    stem: '媒介素养冷门测试题：下面哪一项最符合题意？', type: 'single',
    options: ['跨学科媒介素养核心能力', '完全无关的另一项']
  }, () => {}, { skipDeepSeek: true });
  assert.equal(bingRes.found, true, 'Bing 网页检索供应商应提取出模拟答案');
  assert.equal(bingRes.source, 'bing_web');
  assert.deepEqual(bingRes.letters, ['A']);
  ok('Bing 全网网页检索供应商（免 Token）提取明确答案并映射选项成功');

  // ---------- 5. DeepSeek 联网检索增强（Bing 资料进入 AI prompt） ----------
  await api('/api/config', 'POST', { providerEnabled: { bing_web: false }, deepseekWebSearch: true });
  const beforeDsPromptCount = dsPrompts.length;
  const dsAug = await solveQuestion({ stem: '媒介素养冷门测试题二：结合资料判断正确选项？', type: 'single', options: ['跨学科媒介素养核心能力', '选项乙'] });
  assert.equal(dsAug.found, true);
  assert.equal(dsAug.source, 'deepseek');
  const lastPrompt = dsPrompts[dsPrompts.length - 1];
  assert.ok(dsPrompts.length > beforeDsPromptCount && lastPrompt.includes('参考网页检索资料'), 'DeepSeek prompt 中应包含网页检索参考资料块');
  ok('题库全未命中时 DeepSeek 自动附带 Bing 网页检索资料辅助作答');

  // ---------- 6. 自定义机构题库接口 ----------
  await api('/api/config', 'POST', {
    deepseekApiKey: '', // 关闭 AI 确保走到自定义接口
    customApis: [{ id: 'c102', name: '测试机构接口', url: `${base}/mock-custom/tiku`, method: 'POST', style: 'ocs', token: 'tok-1', enabled: true }]
  });
  const cusRes = await solveQuestion({ stem: '媒介素养机构专属测试题（本地未缓存唯一题干ABCDEF）', type: 'single', options: ['跨学科媒介素养核心能力', '其他错误选项'] }, () => {}, { skipDeepSeek: true });
  assert.equal(cusRes.found, true, '自定义机构接口应返回答案');
  assert.ok(cusRes.source.startsWith('custom_'), '结果来源应为自定义接口：' + cusRes.source);
  const cs = getCustomApiStatuses().find((x) => x.id === 'c102');
  assert.equal(cs.status, 'hit');
  ok('自定义机构题库接口添加、请求与命中状态反馈正常');

  // ---------- 7. 全量章节任务类型审计（7 种类型卡片解析 + 非任务卡过滤 + 未完成数驱动状态） ----------
  const allTypesRes = await fetch(`${base}/mock-cx/all-types-cards`);
  void allTypesRes;
  // 临时把 cardsUrl 指到全类型模拟路由调用 fetchChapterJobs
  const origCardsUrl = app.crawler.bases.cardsUrl;
  app.crawler.bases.cardsUrl = `${base}/mock-cx/all-types-cards`;
  const allJobsRes = await app.crawler.fetchChapterJobs({ courseId: '1001', clazzId: '2001', cpi: '888' }, '999');
  app.crawler.bases.cardsUrl = origCardsUrl;

  const jobs = allJobsRes.jobs;
  const types = jobs.map((j) => j.type).sort();
  assert.deepEqual(types, ['audio', 'document', 'live', 'read', 'video', 'workid'].sort(), `应识别 6 类真实任务且排除非任务嵌入视频，实际：${types}`);
  assert.ok(!jobs.some((j) => j.title.includes('宣传视频')), '非任务点嵌入视频不得计入任务点列表');
  const rJob = jobs.find((j) => j.type === 'read');
  assert.equal(rJob.isPassed, true, '阅读 property.read=true 应识别为已读完成');
  const vJob = jobs.find((j) => j.type === 'video');
  assert.equal(vJob.isPassed, false, '视频字符串 isPassed="0" 应为未完成');
  const dJob = jobs.find((j) => j.type === 'document');
  assert.equal(dJob.statusKnown, false, '无 isPassed 的 PDF 卡片应标 statusKnown=false 而不是直接当成未完成');

  // 小节 unFinishCount 驱动非媒体状态与可逆重置
  const mockCh = {
    unFinishCount: 0, pageCompleted: true,
    jobs: [{ jobid: 'W_special', type: 'workid', isPassed: false, explicitPassed: false, statusKnown: false }, { ...dJob }]
  };
  app.crawler.resolveChapterJobs(mockCh);
  assert.ok(mockCh.jobs.every((j) => j.isPassed === true), '小节未完成数 0 时非媒体任务应显示已完成');
  mockCh.unFinishCount = 2;
  mockCh.pageCompleted = false;
  app.crawler.resolveChapterJobs(mockCh);
  assert.equal(mockCh.jobs[0].isPassed, false, '小节恢复未完成状态时，推断完成的标记必须可逆还原');

  ok('全量章节卡片类型审计通过（音视频/PDF/阅读/直播/作业/特殊 workid/非任务嵌入卡）');

  console.log(`\n========== V1.0.2 全量审计测试通过（${passCount} 项） ==========`);
} catch (err) {
  console.error('❌ V1.0.2 测试失败：', err.message);
  const s = await api('/api/state').catch(() => null);
  if (s?.logs) s.logs.slice(-30).forEach((l) => console.log(`[${l.level}] ${l.text}`));
  process.exitCode = 1;
} finally {
  await app.close();
  for (const f of files) {
    const p = path.join(DATA_DIR, f);
    if (backups[f] !== null) fs.writeFileSync(p, backups[f]);
    else try { fs.unlinkSync(p); } catch {}
  }
  delete process.env.CX_BING_BASE_URL;
  await new Promise((r) => dsStub.close(() => r()));
}

async function waitUntilPageUrl(app, sub) {
  for (let i = 0; i < 40; i++) {
    if (app.browserManager.context.pages().some((p) => p.url().includes(sub))) return;
    await new Promise((r) => setTimeout(r, 300));
  }
}
