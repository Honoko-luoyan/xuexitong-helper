import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT, DATA_DIR, todayLogFile, loadConfig, updateConfig, getPublicConfig, ensureDataDirs, atomicWriteJson } from './config.js';
import { BrowserManager } from './browser.js';
import { TaskController } from './bridge.js';
import {
  getTikuStats, importTikuText, clearLocalCache, probePublicProviders, flushCache, getProviderStatuses, setProviderStatusListener,
  testSingleProvider, testAllProviders, isTestAllRunning, researchOnlineQuestions, setTestEventHook
} from './tiku.js';
import { testDeepSeekConnection } from './deepseek.js';
import { PROVIDERS } from './providers.js';
import { CourseCrawler, courseKeyOf } from './crawler.js';
import { CourseExamRunner } from './course-runner.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

export async function startServer(options = {}) {
  ensureDataDirs();
  loadConfig();

  const token = options.token || crypto.randomBytes(18).toString('hex');
  const sseClients = new Set();
  const recentLogs = [];

  function emitEvent(obj) {
    const payload = `data: ${JSON.stringify(obj)}\n\n`;
    for (const res of sseClients) {
      try {
        if (res.writableEnded || res.destroyed) {
          sseClients.delete(res);
          continue;
        }
        res.write(payload, (err) => {
          if (err) sseClients.delete(res);
        });
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function emitLog(text, level = 'info') {
    const clean = String(text || '');
    const entry = { time: new Date().toLocaleTimeString(), level, text: clean };
    recentLogs.push(entry);
    if (recentLogs.length > 300) recentLogs.shift();
    try {
      fs.appendFileSync(todayLogFile(), `${new Date().toISOString()} [${level.toUpperCase()}] ${clean}\n`, 'utf8');
    } catch {
      // ignore disk errors
    }
    emitEvent({ kind: 'log', data: entry });
  }

  const browserManager = new BrowserManager({
    emitLog,
    emitEvent,
    onBridge: async (source, msg) => taskController.onBridge(source, msg),
    getSettings: () => taskController.getSettingsSnapshot()
  });
  const taskController = new TaskController({ browserManager, emitLog, emitEvent });
  const crawler = new CourseCrawler({ browserManager, emitLog, emitEvent, baseUrls: options.crawlerBaseUrls });
  const courseRunner = new CourseExamRunner({ taskController, crawler, browserManager, emitLog, emitEvent });
  taskController.attachCourseServices(crawler, courseRunner);

  setProviderStatusListener((st) => emitEvent({ kind: 'providerStatus', data: st }));
  setTestEventHook((obj) => emitEvent(obj));

  const mockState = createMockState();

  // 登录状态后台监听：检测到 _uid Cookie 出现后自动抓取课程列表
  const loginMonitor = setInterval(async () => {
    if (!browserManager.isRunning()) return;
    try {
      const was = crawler.loginState.loggedIn;
      const ls = await crawler.checkLogin();
      if (ls.loggedIn && !was) {
        emitLog(`检测到学习通登录成功（UID ${ls.uid}），正在自动识别你的课程列表...`, 'success');
        emitEvent({ kind: 'courses', data: crawler.getOverview() });
        crawler.refreshCourses().catch((err) => emitLog(`自动抓取课程列表失败：${err.message}`, 'warn'));
      } else if (ls.loggedIn !== was) {
        emitEvent({ kind: 'courses', data: crawler.getOverview() });
      }
    } catch {
      // ignore
    }
  }, 8000);
  loginMonitor.unref?.();

  function json(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  async function readBody(req, limit = 5 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          reject(new Error('请求体过大'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw) return resolve({});
        try { resolve(JSON.parse(raw)); } catch { resolve({ text: raw }); }
      });
      req.on('error', reject);
    });
  }

  async function handleApi(req, res, urlObj) {
    if (urlObj.searchParams.get('token') !== token && req.headers['x-cx-token'] !== token) {
      return json(res, 403, { ok: false, error: '未授权访问（缺少 token）' });
    }
    const p = urlObj.pathname;
    try {
      if (req.method === 'GET' && p === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(`data: ${JSON.stringify({ kind: 'hello' })}\n\n`);
        res.on('error', () => sseClients.delete(res));
        sseClients.add(res);
        const ping = setInterval(() => {
          try {
            if (res.writableEnded || res.destroyed) {
              clearInterval(ping);
              sseClients.delete(res);
              return;
            }
            res.write(': ping\n\n');
          } catch {
            clearInterval(ping);
            sseClients.delete(res);
          }
        }, 15000);
        req.on('close', () => {
          clearInterval(ping);
          sseClients.delete(res);
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/state') {
        const browserState = await browserManager.getStatusSnapshot();
        return json(res, 200, {
          ok: true,
          browser: browserState,
          task: taskController.getPublicState(),
          config: getPublicConfig(),
          tiku: getTikuStats(),
          providerCatalog: PROVIDERS.map((x) => ({ id: x.id, name: x.name, kind: x.kind, siteUrl: x.siteUrl, note: x.note })),
          coursesOverview: crawler.getOverview(),
          logs: recentLogs.slice(-200)
        });
      }

      if (req.method === 'GET' && p === '/api/config') {
        return json(res, 200, { ok: true, config: getPublicConfig(), tiku: getTikuStats() });
      }

      if (req.method === 'GET' && p === '/api/courses') {
        return json(res, 200, { ok: true, overview: crawler.getOverview(), detail: urlObj.searchParams.get('courseKey') ? crawler.courseDetails[urlObj.searchParams.get('courseKey')] || null : null });
      }

      if (req.method === 'POST') {
        const body = await readBody(req);

        if (p === '/api/config') {
          const patch = { ...body };
          if (typeof patch.deepseekApiKey === 'string') {
            if (patch.deepseekApiKey === '__CLEAR__') patch.deepseekApiKey = '';
            else if (!patch.deepseekApiKey.trim() || patch.deepseekApiKey.includes('****')) delete patch.deepseekApiKey;
          }
          updateConfig(patch);
          emitEvent({ kind: 'config', data: getPublicConfig() });
          emitEvent({ kind: 'providerStatusBatch', data: getProviderStatuses() });
          return json(res, 200, { ok: true, config: getPublicConfig(), tiku: getTikuStats() });
        }

        if (p === '/api/browser/start') {
          const targetUrl = body.url ? String(body.url) : undefined;
          const targetWebuiUrl = body.webuiUrl ? String(body.webuiUrl) : (browserManager.webuiUrl || serverWebuiUrl);
          emitLog(targetUrl ? `收到启动便携浏览器指令，目标：${targetUrl}` : '收到启动便携浏览器指令');
          browserManager.start({ url: targetUrl, webuiUrl: targetWebuiUrl }).catch((err) => {
            emitLog(`启动便携浏览器失败：${err.message}`, 'error');
          });
          return json(res, 200, { ok: true });
        }

        if (p === '/api/browser/open-webui') {
          await browserManager.reopenWebUi();
          return json(res, 200, { ok: true });
        }

        if (p === '/api/browser/download') {
          browserManager.ensureChrome().catch((err) => emitLog(`浏览器下载失败：${err.message}`, 'error'));
          return json(res, 200, { ok: true });
        }

        if (p === '/api/browser/open') {
          await browserManager.openUrl(String(body.url || 'https://i.chaoxing.com'));
          return json(res, 200, { ok: true });
        }

        if (p === '/api/browser/stop') {
          await taskController.stop();
          await browserManager.stop();
          return json(res, 200, { ok: true });
        }

        if (p === '/api/task/start') {
          await taskController.start();
          return json(res, 200, { ok: true });
        }
        if (p === '/api/task/pause') {
          await taskController.pause();
          return json(res, 200, { ok: true });
        }
        if (p === '/api/task/stop') {
          await taskController.stop();
          return json(res, 200, { ok: true });
        }
        if (p === '/api/task/submit') {
          await taskController.submitCurrentWork();
          return json(res, 200, { ok: true });
        }

        if (p === '/api/courses/refresh') {
          await crawler.checkLogin();
          await crawler.refreshCourses();
          return json(res, 200, { ok: true, overview: crawler.getOverview() });
        }

        if (p === '/api/courses/detail') {
          const courseKey = String(body.courseKey || '');
          const detail = await crawler.fetchCourseDetail(courseKey, {
            includeJobs: body.includeJobs !== false,
            force: Boolean(body.force)
          });
          return json(res, 200, { ok: true, detail, overview: crawler.getOverview() });
        }

        if (p === '/api/exams/refresh') {
          crawler.globalExamsAt = 0;
          const courseKey = String(body.courseKey || '');
          if (courseKey) {
            const detail = await crawler.fetchCourseDetail(courseKey, { includeJobs: false, force: true });
            return json(res, 200, { ok: true, detail, overview: crawler.getOverview() });
          }
          const course = crawler.courses[0];
          if (course) {
            const exams = await crawler.fetchExamsForCourse(course, []);
            crawler.saveCache();
            return json(res, 200, { ok: true, exams, overview: crawler.getOverview() });
          }
          return json(res, 200, { ok: true, overview: crawler.getOverview() });
        }

        if (p === '/api/course/precheck') {
          const report = await courseRunner.precheckOnly(String(body.courseKey || ''));
          return json(res, 200, { ok: true, report });
        }

        if (p === '/api/course/start') {
          const r = await courseRunner.startCourseRun({
            courseKey: String(body.courseKey || ''),
            chapterIds: Array.isArray(body.chapterIds) ? body.chapterIds : null,
            onlyUnfinished: Boolean(body.onlyUnfinished)
          });
          return json(res, 200, { ...r });
        }

        if (p === '/api/exam/start') {
          const r = await courseRunner.startExamsRun({
            courseKey: body.courseKey ? String(body.courseKey) : null,
            examIds: Array.isArray(body.examIds) ? body.examIds : null,
            exams: Array.isArray(body.exams) ? body.exams : null
          });
          return json(res, 200, { ...r });
        }

        if (p === '/api/providers/test') {
          const providerId = String(body.providerId || '');
          const opts = {};
          if (body.token !== undefined && String(body.token).trim()) opts.token = String(body.token).trim();
          if (body.customApi) opts.customApi = body.customApi;
          if (options.allowTestEndpointOverride && body.endpointOverride) opts.endpointOverride = String(body.endpointOverride);
          const result = await testSingleProvider(providerId, opts);
          return json(res, 200, { ok: true, result });
        }

        if (p === '/api/providers/test-all') {
          if (isTestAllRunning()) {
            return json(res, 409, { ok: false, error: '全部题库检测正在运行中，请稍候' });
          }
          const ids = Array.isArray(body.providerIds) && body.providerIds.length ? body.providerIds.map(String) : undefined;
          if (body.wait === true) {
            const data = await testAllProviders({
              providerIds: ids,
              tokenOverrides: body.tokenOverrides,
              endpointMap: options.allowTestEndpointOverride ? body.endpointMap : undefined
            });
            return json(res, 200, { ok: true, ...data });
          }
          testAllProviders({ providerIds: ids }).catch((err) => emitLog(`全部题库检测异常：${err.message}`, 'error'));
          return json(res, 200, { ok: true, started: true });
        }

        if (p === '/api/tiku/research') {
          let questions = [];
          const stemInput = String(body.stem || '').trim();
          if (stemInput) {
            let opts = [];
            if (Array.isArray(body.options)) opts = body.options.map(String).filter(Boolean);
            else if (typeof body.options === 'string' && body.options.trim()) {
              opts = body.options.split(/[#\n]/).map((s) => s.trim()).filter(Boolean);
            }
            const t = String(body.type || 'single');
            questions = [{ stem: stemInput, type: t === 'auto' ? 'single' : t, options: opts }];
          } else {
            // 从便携浏览器当前学习通/测验标签页抓取题目
            try {
              const page = await courseRunner.getCourseTab();
              const seen = new Set();
              for (const frame of page.frames()) {
                const list = await frame.evaluate(() => window.__cxAgent?.getQuestionSamples(12) || []).catch(() => []);
                for (const q of list) {
                  const k = q.stem.slice(0, 40);
                  if (seen.has(k)) continue;
                  seen.add(k);
                  questions.push(q);
                  if (questions.length >= 10) break;
                }
                if (questions.length >= 10) break;
              }
            } catch (err) {
              emitLog(`抓取当前页题目异常：${err.message}`, 'warn');
            }
            if (!questions.length) {
              return json(res, 400, { ok: false, error: '当前学习通标签页未识别到题目。请在输入框输入题干，或先在旁边的学习通标签页打开章节测验/作业页面。' });
            }
          }
          const endpointMap = options.allowTestEndpointOverride && body.endpointMap && typeof body.endpointMap === 'object' ? body.endpointMap : undefined;
          if (body.wait === true) {
            const items = await researchOnlineQuestions(questions, { endpointMap });
            return json(res, 200, { ok: true, items });
          }
          emitLog(`主页触发“重新在题库搜索”：共 ${questions.length} 道题，在线查询免费题库与已配置 Token 题库...`);
          researchOnlineQuestions(questions, { endpointMap }).catch((err) => emitLog(`在线重搜异常：${err.message}`, 'error'));
          return json(res, 200, { ok: true, started: true, count: questions.length });
        }

        if (p === '/api/tiku/probe') {
          const statuses = await probePublicProviders(true);
          return json(res, 200, { ok: true, providerStatuses: statuses });
        }

        if (p === '/api/tiku/import') {
          const added = await importTikuText(String(body.text || ''), String(body.format || 'auto'));
          emitLog(`成功导入本地题库 ${added} 条`, 'success');
          return json(res, 200, { ok: true, added, tiku: getTikuStats() });
        }

        if (p === '/api/tiku/clear') {
          clearLocalCache();
          emitLog('已清空本地题库缓存与导入题库', 'warn');
          return json(res, 200, { ok: true });
        }

        if (p === '/api/deepseek/test') {
          if (body.apiKey && !String(body.apiKey).includes('****')) {
            updateConfig({ deepseekApiKey: String(body.apiKey).trim() });
          }
          if (body.model) updateConfig({ deepseekModel: String(body.model).trim() });
          emitLog('正在测试 DeepSeek 官方 API 连接...');
          const result = await testDeepSeekConnection(loadConfig());
          emitLog(result.ok ? `DeepSeek 测试成功：${result.message}` : `DeepSeek 测试失败：${result.error}`, result.ok ? 'success' : 'error');
          return json(res, 200, { ...result, config: getPublicConfig() });
        }

        return json(res, 404, { ok: false, error: '未知接口' });
      }

      return json(res, 405, { ok: false, error: '不支持的请求方法' });
    } catch (err) {
      emitLog(`接口 ${p} 处理出错：${err.message}`, 'error');
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  function handleMockApi(req, res, urlObj, bodyRawPromise) {
    const p = urlObj.pathname;
    if (p === '/mock-custom/tiku') {
      return bodyRawPromise.then((b) => {
        const q = String(b.question || '');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ code: 1, data: { answer: q.includes('媒介素养') ? '跨学科媒介素养核心能力' : '北京' } }));
      });
    }
    if (p === '/mock/heartbeat' && req.method === 'POST') {
      return bodyRawPromise.then((b) => {
        const jobId = String(b.job || urlObj.searchParams.get('job') || 'J1');
        const job = mockState[jobId] || (mockState[jobId] = { type: 'video', duration: 20, playTime: 0, heartbeats: 0, passed: false });
        job.heartbeats++;
        job.playTime = Math.max(job.playTime, Number(b.playTime) || 0);
        if (b.ended || job.playTime >= job.duration - 0.3) job.passed = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 1, retcode: 0, isPassed: job.passed }));
      });
    }
    if (p === '/mock/api/submit' && req.method === 'POST') {
      return bodyRawPromise.then((b) => {
        const jobId = String(b.job || 'W1');
        mockState[jobId] = mockState[jobId] || { type: 'quiz', submitted: false, saved: false };
        mockState[jobId].submitted = true;
        mockState[jobId].answers = b.answers || [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    }
    if (p === '/mock/api/exam-submit' && req.method === 'POST') {
      return bodyRawPromise.then((b) => {
        mockState.exams = mockState.exams || { E1: { submitted: false } };
        mockState.exams[b.examId || 'E1'] = { submitted: true, answers: b.answers || [] };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    }
    if (p === '/mock/api/realquiz-state' && req.method === 'POST') {
      return bodyRawPromise.then((b) => {
        mockState.realQuiz = mockState.realQuiz || { submitted: false, confirmed: false, saved: false };
        if (b.action === 'submit') mockState.realQuiz.submitBtn = (mockState.realQuiz.submitBtn || 0) + 1;
        if (b.action === 'confirm') { mockState.realQuiz.submitted = true; mockState.realQuiz.confirmed = true; }
        if (b.action === 'save') mockState.realQuiz.saved = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    }
    if (p === '/mock/api/state' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(mockState));
    }
    res.writeHead(404);
    res.end('mock api not found');
  }

  function handleMockChaoxing(req, res, urlObj) {
    const origin = 'http://' + req.headers.host;
    const p = urlObj.pathname;
    const q = (k, d = '') => urlObj.searchParams.get(k) || d;
    const htmlSend = (s) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(s);
    };

    if (p === '/mock-cx/courselistdata') {
      return htmlSend(`<html><body>
        <div class="course" id="c1" info="a" roleid="3">
          <a href="stucoursemiddle?courseid=1001&clazzid=2001&cpi=888">
            <span class="course-name" title="思想道德与法治（模拟课）">思想道德与法治（模拟课）</span>
          </a>
          <input class="clazzId" value="2001" /><input class="courseId" value="1001" />
          <p class="margint10" title="公共基础课">公共基础课</p>
          <p class="line2 color3" title="王老师">王老师</p>
        </div></body></html>`);
    }
    if (p === '/mock-cx/interaction') {
      return htmlSend('<html><body><ul class="file-list"></ul></body></html>');
    }
    if (p === '/mock-cx/stucoursemiddle') {
      return htmlSend(`<html><body><input type="hidden" id="enc" value="enc_mock_123" /><input type="hidden" id="openc" value="1" />
        <ul><li><a href="${origin}/mock-cx/examlist?courseid=1001&clazzid=2001">考试</a></li></ul></body></html>`);
    }
    if (p === '/mock-cx/reset-doc') {
      mockState.D104 = { type: 'document', passed: false };
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (p === '/mock-cx/ananas/job/document' || p === '/mock-cx/ananas/job/readv2') {
      mockState.ananasCalls = (mockState.ananasCalls || 0) + 1;
      if (urlObj.searchParams.get('jobid') === 'D104') {
        mockState.D104 = mockState.D104 || { type: 'document' };
        mockState.D104.passed = true;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 1, msg: p.endsWith('readv2') ? '阅读任务学习成功' : '文档任务完成成功' }));
      return;
    }

    if (p === '/mock-cx/studentcourse') {
      const sJ101 = Boolean(mockState.J101?.passed);
      const sD104 = Boolean(mockState.D104?.passed);
      const done101 = (sJ101 ? 1 : 0) + (sD104 ? 1 : 0);
      const done101All = done101 === 2;
      const s102 = Boolean(mockState.W102?.submitted);
      const l103 = !(sJ101 && s102);
      const s103 = Boolean(mockState.W103?.submitted);
      const doneAll = done101 + (s102 ? 1 : 0) + (s103 ? 1 : 0);
      const tip = (done, locked) => (done ? '已完成' : locked ? '未开放' : '');
      const tip101 = done101All ? '已完成' : (done101 > 0 ? `已完成${done101}/2个任务点` : '');
      const item101 = `<li><div id="cur101"><input type="hidden" class="knowledgeJobCount" value="2" /><input type="hidden" class="jobUnfinishCount" value="${2 - done101}" /><a class="clicktitle">1.1 绪论视频与PDF讲义</a><span class="bntHoverTips">${tip101}</span></div></li>`;
      const item102 = `<li><div id="cur102"><input type="hidden" class="knowledgeJobCount" value="1" /><input type="hidden" class="jobUnfinishCount" value="${s102 ? 0 : 1}" /><a class="clicktitle">1.2 第一章章节测验</a><span class="bntHoverTips">${tip(s102, false)}</span></div></li>`;
      const item103 = `<li><div id="cur103"><input type="hidden" class="knowledgeJobCount" value="1" /><input type="hidden" class="jobUnfinishCount" value="${s103 ? 0 : 1}" /><a class="clicktitle">2.1 闯关进阶测验</a><span class="bntHoverTips">${tip(s103, l103)}</span></div></li>`;
      return htmlSend(`<html><body>
        <div>已完成任务点: <span class="color1"><b>${doneAll}</b></span> / <span>${4}</span></div>
        <div class="chapter_unit"><div class="newCatalog_name">第一章 基础单元</div>
          ${item101}${item102}
        </div>
        <div class="chapter_unit"><div class="newCatalog_name">第二章 进阶单元</div>
          ${item103}
        </div></body></html>`);
    }
    if (p === '/mock-cx/all-types-cards') {
      const atts = [
        { job: 1, jobid: 'T_v', type: 'video', objectId: 'ov', isPassed: '0', property: { name: '普通视频', module: 'insertvideo' } },
        { job: 1, jobid: 'T_a', type: 'audio', objectId: 'oa', isPassed: 1, property: { name: '音频任务', module: 'insertaudio' } },
        { job: 1, jobid: 'T_d', type: 'document', isPassed: undefined, property: { name: '讲义.pdf', module: 'insertdoc' } },
        { jobid: 'T_r', type: 'read', job: 1, property: { title: '延伸阅读', module: 'insertbook', read: true } },
        { job: 1, jobid: 'T_l', type: 'live', property: { title: '直播回放', liveId: 'L99' } },
        { jobid: 'W_special', type: 'workid', property: { title: '特殊作业', _jobid: 'work-777' } },
        { job: 0, type: 'video', objectId: 'non_task_obj', isPassed: false, property: { name: '非任务点嵌入宣传视频', module: 'insertvideo' } }
      ];
      const mArgJson = JSON.stringify({ defaults: { knowledgeid: '999' }, attachments: atts });
      return htmlSend(`<script>var mArg=${mArgJson};</script>`);
    }

    if (p === '/mock-cx/cards') {
      const kid = q('knowledgeid');
      const num = Number(q('num', '0'));
      if (num > 0) {
        return htmlSend(`<script>var mArg={"defaults":{"knowledgeid":"${kid}"},"attachments":[]};</script>`);
      }
      let attachments = [];
      if (kid === '101') {
        attachments = [
          { job: { jobid: 'J101' }, jobid: 'J101', type: 'video', mid: 'm101', objectId: 'objJ101', isPassed: Boolean(mockState.J101?.passed), property: { name: '绪论导学.mp4' } },
          { job: 1, jobid: 'D104', type: 'document', isPassed: mockState.D104?.passed ? '1' : '0', jtoken: 'jtoken_doc_104', otherInfo: 'nodeId_101-cardD104', property: { name: '课程讲义.pdf', isPass: mockState.D104?.passed ? '1' : '0' } }
        ];
      } else if (kid === '102') {
        // 非媒体作业卡片不带 isPassed 字段（与超星真实 mArg 一致），完成与否由小节 jobUnfinishCount 体现
        attachments = [{ jobid: 'W102', type: 'workid', property: { title: '第一章测验', _jobid: 'work-102' } }];
      } else if (kid === '103') {
        const locked = !(mockState.J101?.passed && mockState.W102?.submitted);
        if (locked) return htmlSend('<div>章节未开放</div>');
        attachments = [{ jobid: 'W103', type: 'workid', property: { title: '闯关进阶测验', _jobid: 'work-103' } }];
      }
      const mArgJson = JSON.stringify({ defaults: { knowledgeid: kid, cardid: '1' }, attachments }).replace(/</g, '\\u003c');
      return htmlSend(`<script>var mArg=${mArgJson};</script>`);
    }
    if (p === '/mock-cx/study') {
      const cid = q('chapterId', '101');
      const jobMap = { '101': 'J101', '102': 'W102', '103': 'W103' };
      const job = jobMap[cid] || 'J101';
      const iconJobId = cid === '101' ? 'D104' : job;
      const frameSrc = `/mock/card?job=${job}`;
      return htmlSend(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>章节学习页 ${cid}</title></head><body style="margin:0">
        <div class="ans-job-icon" id="icon_${iconJobId}" data-jobid="${iconJobId}" jobid="${iconJobId}" style="width:48px;height:32px;background:#dde;padding:6px;">文档/任务图标</div>
        <iframe name="jobFrame" src="${frameSrc}" style="width:100%;height:90vh;border:0;"></iframe>
        <script>
          window.__docClickCount = 0;
          document.getElementById('icon_${iconJobId}').addEventListener('click', () => {
            window.__docClickCount++;
            const m = document.createElement('div');
            m.className = 'layui-layer';
            m.id = 'mockDocModal';
            m.style.cssText = 'position:fixed;top:50px;left:50px;background:#fff;border:2px solid #333;padding:20px;z-index:999;';
            m.innerHTML = '<div class="layui-layer-content">PDF 文档预览</div><a class="layui-layer-close" href="javascript:void(0)" style="position:absolute;top:2px;right:8px;">×</a>';
            document.body.appendChild(m);
            m.querySelector('.layui-layer-close').addEventListener('click', (e) => { e.preventDefault(); m.remove(); });
          });
        </script>
      </body></html>`);
    }

    const examTableHtml = () => {
      const row = (name, status, ans, examId) => `<tr class="dataTr">
        <td>1</td><td>${name}</td><td>2026-12-01 08:00 至 2026-12-31 23:00</td><td>90分钟</td>
        <td>${status}</td><td>${ans}</td><td>${ans === '已交卷' ? '95' : '-'}</td><td>网上考试</td>
        <td><a href="${origin}/mock/exam-paper?exam=${examId}&courseid=1001">进入</a></td></tr>`;
      const ans1 = mockState.exams?.E1?.submitted ? '已交卷' : '未作答';
      return `<html><body><table><tbody>
        ${row('思想道德与法治（模拟课）期末考试', '进行中', ans1, 'E1')}
        ${row('思想道德与法治（模拟课）期中已结束考试', '已结束', '已交卷', 'E2')}
      </tbody></table></body></html>`;
    };
    if (p === '/mock-cx/examlist' || p === '/mock-cx/global-examlist') {
      return htmlSend(examTableHtml());
    }

    res.writeHead(404);
    res.end('mock-cx not found');
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const pathname = decodeURIComponent(urlObj.pathname);

      if (pathname === '/mock-icodef-form') {
        return readBody(req).then((b) => {
          const usp = new URLSearchParams(b.text || '');
          const question = usp.get('question') || '';
          const ansParam = urlObj.searchParams.get('ans');
          const code = Number(urlObj.searchParams.get('code') || 1);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({
            code,
            data: code === 1 ? (ansParam !== null ? ansParam : '北京') : '未搜索到答案',
            msg: code === 1 ? '' : '未搜索到答案', question
          }));
        });
      }
      if (pathname === '/mock-yanxi-json') {
        return readBody(req).then(() => {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          if (urlObj.searchParams.get('auth') === '1') {
            return res.end(JSON.stringify({ code: 0, data: null, msg: '凭证为空或者Token无效，请检查' }));
          }
          const ans = urlObj.searchParams.get('ans');
          return res.end(JSON.stringify({ code: 1, data: { answer: ans !== null ? ans : '北京' } }));
        });
      }
      if (pathname === '/mock-bing/search') {
        const qtext = urlObj.searchParams.get('q') || '';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(`<html><body><ol>
          <li class="b_algo"><h2><a href="#">某通识课资料页</a></h2><div class="b_caption"><p>这道题的正确答案：${qtext.includes('媒介素养冷门测试题') ? '跨学科媒介素养核心能力' : '跨学科视野与综合素养'}。补充说明文字。</p></div></li>
          <li class="b_algo"><h2><a href="#">第二资料页</a></h2><div class="b_caption"><p>相关背景知识介绍，通识教育注重跨学科素养培养。</p></div></li>
        </ol></body></html>`);
      }
      if (pathname.startsWith('/mock/heartbeat') || pathname.startsWith('/mock/api/') || pathname === '/mock-custom/tiku') {
        return await handleMockApi(req, res, urlObj, readBody(req));
      }
      if (pathname.startsWith('/mock-cx/')) {
        return handleMockChaoxing(req, res, urlObj);
      }
      if (pathname.startsWith('/api/')) {
        return await handleApi(req, res, urlObj);
      }

      if (pathname === '/mock' || pathname.startsWith('/mock/')) {
        const rel = pathname.replace(/^\/mock\/?/, '') || 'course';
        const safeNameRaw = path.basename(rel);
        const withExt = path.extname(safeNameRaw) ? safeNameRaw : `${safeNameRaw}.html`;
        const fileName = withExt.startsWith('mock') ? withExt : `mock-${withExt}`;
        const file = path.join(PROJECT_ROOT, 'test', fileName);
        if (fs.existsSync(file) && fs.statSync(file).isFile()) {
          res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'text/html; charset=utf-8' });
          return fs.createReadStream(file).pipe(res);
        }
        res.writeHead(404);
        return res.end('mock not found');
      }

      const pubName = pathname === '/' || pathname === '/index.html' ? 'index.html' : path.basename(pathname);
      if (!['index.html', 'app.js', 'style.css'].includes(pubName)) {
        res.writeHead(404);
        return res.end('not found');
      }
      const pubFile = path.join(PROJECT_ROOT, 'public', pubName);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(pubFile)] || 'text/plain', 'Cache-Control': 'no-store' });
      return fs.createReadStream(pubFile).pipe(res);
    } catch (err) {
      try {
        res.writeHead(500);
        res.end(String(err.message));
      } catch { /* ignore */ }
    }
  });

  const basePort = options.port || 17890;
  const boundPort = await new Promise((resolve, reject) => {
    let port = basePort;
    let attempts = 0;
    const tryListen = () => {
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && attempts < 25) {
          attempts++;
          port++;
          tryListen();
        } else {
          reject(err);
        }
      });
      server.listen(port, '127.0.0.1', () => resolve(port));
    };
    tryListen();
  });

  const serverWebuiUrl = `http://127.0.0.1:${boundPort}/?token=${token}`;
  const url = serverWebuiUrl;
  const runtimeFile = path.join(DATA_DIR, 'runtime.json');
  atomicWriteJson(runtimeFile, { port: boundPort, url, token, pid: process.pid, startedAt: new Date().toISOString() });

  let closed = false;
  const cleanupRuntimeFile = () => {
    try {
      if (fs.existsSync(runtimeFile) && JSON.parse(fs.readFileSync(runtimeFile, 'utf8')).pid === process.pid) {
        fs.unlinkSync(runtimeFile);
      }
    } catch { /* ignore */ }
  };

  const result = {
    server,
    port: boundPort,
    url,
    token,
    runtimeFile,
    browserManager,
    taskController,
    crawler,
    courseRunner,
    emitLog,
    close: async () => {
      if (closed) return;
      closed = true;
      clearInterval(loginMonitor);
      flushCache();
      for (const res of sseClients) {
        try { res.end(); } catch { /* ignore */ }
      }
      await browserManager.stop();
      await new Promise((r) => server.close(() => r()));
      cleanupRuntimeFile();
    }
  };
  process.on('exit', cleanupRuntimeFile);

  if (options.openBrowser) {
    openDefaultBrowser(url);
  } else {
    emitLog(`本地控制服务已启动：${url}`);
  }
  return result;
}

export function openDefaultBrowser(url) {
  try {
    execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], (err) => {
      if (err) console.error('自动打开默认浏览器失败，请手动复制地址打开：', url);
    });
  } catch {
    console.log('请手动在浏览器打开：', url);
  }
}

function createMockState() {
  return {
    J1: { type: 'video', duration: 20, playTime: 0, heartbeats: 0, passed: false },
    J2: { type: 'video', duration: 20, playTime: 0, heartbeats: 0, passed: false },
    W1: { type: 'quiz', submitted: false, saved: false, answers: [] },
    J101: { type: 'video', duration: 20, playTime: 0, heartbeats: 0, passed: false },
    D104: { type: 'document', passed: false },
    W102: { type: 'quiz', submitted: false },
    W103: { type: 'quiz', submitted: false },
    exams: { E1: { submitted: false } }
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  startServer({ openBrowser: process.argv.includes('--system-browser') })
    .then(({ url }) => {
      console.log('学习通辅助工具已启动（开发模式）：', url);
    })
    .catch((err) => {
      console.error('启动失败：', err);
      process.exit(1);
    });
}
