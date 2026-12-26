import { precheckProvidersForQuestions } from './tiku.js';
import { loadConfig } from './config.js';
import { courseKeyOf } from './crawler.js';

export class CourseExamRunner {
  constructor({ taskController, crawler, browserManager, emitLog, emitEvent }) {
    this.tc = taskController;
    this.crawler = crawler;
    this.browser = browserManager;
    this.emitLog = emitLog;
    this.emitEvent = emitEvent;
    this.precheckCache = new Map(); // courseKey -> { report, time }
    this.precheckRunning = new Set();
    this.progress = {
      mode: null, phase: 'idle', courseTitle: '', currentItemTitle: '', currentItemIndex: 0,
      totalItems: 0, doneItems: 0, percent: 0, detailText: '', precheck: null, examResults: [], updatedAt: Date.now()
    };
  }

  getPublicProgress() {
    return { ...this.progress };
  }

  updateProgress(patch) {
    Object.assign(this.progress, patch, { updatedAt: Date.now() });
    this.emitEvent({ kind: 'progress', data: this.getPublicProgress() });
  }

  onStopped() {
    if (this.progress.phase !== 'idle') {
      this.updateProgress({ phase: this.progress.phase === 'done' ? 'done' : 'idle', detailText: this.progress.detailText || '已停止' });
    }
    this.tc.activeSolveOpts = null;
  }

  isRunning() {
    return this.tc.status === 'running';
  }

  sleep(ms) {
    return sleep(ms);
  }

  async getCourseTab() {
    const ctx = this.crawler.getContext();
    if (!ctx) throw new Error('便携浏览器未运行');
    const pages = ctx.pages().filter((p) => !p.isClosed() && !this.browser.isWebUiUrl(p.url()) && !p.url().startsWith('chrome'));
    if (pages.length) return pages[pages.length - 1];
    return ctx.newPage();
  }

  async gotoCourseTab(page, url) {
    this.emitLog(`自动打开页面：${url.slice(0, 130)}`);
    await page.bringToFront().catch(() => {});
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } catch (err) {
      this.emitLog(`页面加载等待结束（可能重定向或加载较慢）：${String(err.message).split('\n')[0]}`, 'warn');
    }
    await sleep(2000);
  }

  async safeInspect(page) {
    const out = [];
    for (const frame of page.frames()) {
      if (frame.url().startsWith('chrome') || frame.url().startsWith('about:')) continue;
      const info = await Promise.race([
        frame.evaluate(() => (window.__cxAgent ? window.__cxAgent.inspect() : null)).catch(() => null),
        new Promise((r) => setTimeout(() => r(null), 3500))
      ]);
      if (info) out.push({ frame, info });
    }
    return out;
  }

  // 从课程页抽取可用于题库预检的真实样本题
  async extractSamplesForCourse(courseKey) {
    const detail = await this.crawler.fetchCourseDetail(courseKey, { includeJobs: false, force: false }).catch(() => null);
    if (!detail || !detail.chapters.length) return { samples: [], note: '未读取到章节列表' };
    const page = await this.getCourseTab();
    const course = detail.course;

    // 先打开前 2 个未锁定章节页面试试直接加载出测验 iframe
    const candidates = detail.chapters.filter((c) => !c.locked).slice(0, 2);
    for (const ch of candidates) {
      if (!candidates.length) break;
      const url = this.crawler.getStudyUrl(course, ch.id);
      await this.gotoCourseTab(page, url);
      let samples = await this.collectSamplesFromFrames(page, 8);
      if (samples.length) return { samples, note: `取自章节《${ch.title}》` };

      // 尝试点击页面里的作业/测验卡片图标触发弹窗 iframe
      const clicked = await this.clickFirstJobIcon(page);
      if (clicked) {
        await sleep(3000);
        samples = await this.collectSamplesFromFrames(page, 8);
        if (samples.length) return { samples, note: `取自章节《${ch.title}》卡片任务` };
        await page.evaluate(() => window.__cxAgent?.closeModal()).catch(() => {});
      }
    }
    return { samples: [], note: '未在章节页找到可直接抽取的选择/判断/填空题' };
  }

  async clickFirstJobIcon(page) {
    for (const frame of page.frames()) {
      const ok = await frame.evaluate(() => {
        const els = [...document.querySelectorAll('.ans-job-icon, .job-icon, [class*="work-icon"], .jobItem, [jobid]')];
        const visible = els.find((e) => (e.offsetParent !== null || e.getClientRects().length) && !e.closest('.isPassed'));
        if (visible) {
          visible.click();
          return true;
        }
        return false;
      }).catch(() => false);
      if (ok) return true;
    }
    return false;
  }

  async collectSamplesFromFrames(page, limit = 8) {
    const all = [];
    const seen = new Set();
    for (const frame of [...page.frames()].reverse()) {
      const list = await frame.evaluate((lim) => window.__cxAgent?.getQuestionSamples(lim) || [], limit).catch(() => []);
      for (const q of list) {
        const k = q.stem.slice(0, 40);
        if (seen.has(k)) continue;
        seen.add(k);
        all.push(q);
        if (all.length >= limit) return all;
      }
    }
    return all;
  }

  async precheckOnly(courseKey) {
    if (this.precheckRunning.has(courseKey)) throw new Error('本课程正在题库预检中，请稍候');
    const detail = await this.crawler.fetchCourseDetail(courseKey, { includeJobs: false, force: false });
    this.precheckRunning.add(courseKey);
    try {
      this.updateProgress({ mode: 'precheck', phase: 'precheck', courseTitle: detail.course.title, detailText: '正在抽取样本题进行课程题库预检...', precheck: null });
      this.emitLog(`开始预检课程《${detail.course.title}》在各题库中的收录情况...`);
      const { samples, note } = await this.extractSamplesForCourse(courseKey);
      let report;
      if (!samples.length) {
        this.emitLog(`课程预检跳过：${note}。将使用默认题库顺序与 DeepSeek 兜底。`, 'warn');
        report = { sampleCount: 0, providers: [], providerOrder: [], skipped: true, note };
      } else {
        report = await precheckProvidersForQuestions(samples, (t, l) => this.emitLog(`[题库预检] ${t}`, l));
        report.note = note;
        report.sampleCount = samples.length;
        this.precheckCache.set(courseKey, { report, time: Date.now() });
        const best = report.providers.filter((p) => p.hits > 0).slice(0, 4).map((p) => `${p.name} ${p.rate}%`).join('、');
        this.emitLog(`课程题库预检完成（样本 ${samples.length} 题）：${best || '各题库均未命中，主要依赖 DeepSeek 兜底'}`, 'success');
      }
      this.updateProgress({ phase: 'idle', mode: null, precheck: report, detailText: '题库预检完成' });
      this.emitEvent({ kind: 'precheck', data: { courseKey, report } });
      return report;
    } finally {
      this.precheckRunning.delete(courseKey);
    }
  }

  async startCourseRun({ courseKey, chapterIds = null, onlyUnfinished = false }) {
    if (!this.browser.isRunning()) throw new Error('便携浏览器未运行');
    if (this.tc.status === 'running') throw new Error('已有任务正在运行，请先暂停或停止');

    this.tc.status = 'running';
    this.tc.sessionId++;
    const mySession = this.tc.sessionId;
    this.tc.currentAction = '课程自动模式启动中';
    this.tc.activeSolveOpts = { courseKey, providerOrder: null };
    const cfg = loadConfig();
    await this.browser.broadcastControl({ running: true, speedFactor: cfg.videoSpeedFactor, questionDelayMs: cfg.questionDelayMs });
    this.tc.emitEvent({ kind: 'task', data: this.tc.getPublicState() });

    this.executeCourse(courseKey, { chapterIds, onlyUnfinished, mySession }).catch((err) => {
      this.emitLog(`课程执行异常中止：${err.message}`, 'error');
      if (this.tc.sessionId === mySession) {
        this.tc.status = 'paused';
        this.updateProgress({ phase: 'idle', detailText: `异常中止：${err.message}` });
        this.tc.emitEvent({ kind: 'task', data: this.tc.getPublicState() });
      }
    });
    return { ok: true };
  }

  async executeCourse(courseKey, { chapterIds, onlyUnfinished, mySession }) {
    this.emitLog('正在从服务器获取本课程最新的章节与任务点状态（不使用旧缓存）...');
    const detail = await this.crawler.fetchCourseDetail(courseKey, { includeJobs: true, force: true });
    const course = detail.course;
    this.updateProgress({ mode: 'course', phase: 'precheck', courseTitle: course.title, percent: 0, doneItems: 0, detailText: '正在准备课程信息与题库预检' });

    // 开刷前先查题库内有没有这门课（课程题库命中率预检）
    const cachedPc = this.precheckCache.get(courseKey);
    let report;
    if (cachedPc && Date.now() - cachedPc.time < 30 * 60 * 1000) {
      report = cachedPc.report;
      this.updateProgress({ precheck: report });
      this.emitLog('沿用 30 分钟内的课程题库预检结果进行供应商排序');
    } else {
      const { samples, note } = await this.extractSamplesForCourse(courseKey);
      if (samples.length) {
        report = await precheckProvidersForQuestions(samples, (t, l) => this.emitLog(`[题库预检] ${t}`, l));
        report.note = note;
        report.sampleCount = samples.length;
        this.precheckCache.set(courseKey, { report, time: Date.now() });
      } else {
        report = { sampleCount: 0, providers: [], providerOrder: [], skipped: true, note };
        this.emitLog(`未取到预检样本题（${note}），直接按默认题库优先级执行`, 'warn');
      }
      if (this.tc.sessionId !== mySession || !this.isRunning()) return;
      this.updateProgress({ precheck: report });
    }
    if (this.tc.sessionId !== mySession || !this.isRunning()) return;
    this.tc.activeSolveOpts = { courseKey, providerOrder: report.providerOrder || [] };

    const selected = detail.chapters
      .filter((ch) => !chapterIds || chapterIds.includes(ch.id))
      .filter((ch) => !onlyUnfinished || !ch.completed)
      .sort((a, b) => a.order - b.order);

    if (!selected.length) {
      this.finishRun('所选章节为空或均已标记完成');
      return;
    }

    const completedIds = new Set();
    let speedFactor = loadConfig().videoSpeedFactor;
    const total = selected.length;

    for (let round = 1; round <= 3; round++) {
      let progressed = false;
      for (const ch of selected) {
        if (this.tc.sessionId !== mySession || !this.isRunning()) return;
        if (!this.browser.isRunning()) {
          this.tc.status = 'paused';
          throw new Error('便携浏览器意外关闭，课程任务已中止（重新启动浏览器后可从服务器进度续跑）');
        }
        if (completedIds.has(ch.id)) continue;
        if (ch.locked && round < 3) {
          this.emitLog(`《${ch.title}》当前未开放/锁定，先跳过，待完成后续章节后自动回头补刷（第 ${round}/3 轮）`, 'info');
          continue;
        }
        if (ch.completed && loadConfig().skipCompleted && !chapterIds) {
          completedIds.add(ch.id);
          this.updateProgress({ doneItems: completedIds.size, currentItemIndex: completedIds.size, totalItems: total, percent: Math.round((completedIds.size / total) * 100), detailText: `跳过已完成：${ch.title}` });
          continue;
        }

        this.tc.currentAction = `课程《${course.title}》第 ${ch.order} 节：${ch.title}`;
        this.updateProgress({
          phase: 'chapter', currentItemTitle: ch.title, currentItemIndex: completedIds.size + 1, totalItems: total,
          doneItems: completedIds.size, percent: Math.round((completedIds.size / total) * 100),
          detailText: `正在自动完成章节《${ch.title}》（第 ${round} 轮）`
        });

        const page = await this.getCourseTab();
        const url = this.crawler.getStudyUrl(course, ch.id);
        await this.gotoCourseTab(page, url);

        const res = await this.workChapterPage(page, course, ch, speedFactor, mySession);
        speedFactor = res.speedFactor;
        if (!this.isRunning() || this.tc.sessionId !== mySession) return;

        // 回检服务器最新任务点状态
        await this.sleep(1000);
        const fresh = await this.refreshChapterProgress(course, ch);
        if (fresh.completed) {
          completedIds.add(ch.id);
          progressed = true;
          this.emitLog(`章节《${ch.title}》服务器回检已完成（任务点 ${fresh.doneJobs}/${fresh.jobsTotal}）`, 'success');
        } else if (fresh.locked || ch.locked) {
          ch.locked = true;
          this.emitLog(`章节《${ch.title}》仍处锁定状态，留待后续轮次重试`, 'warn');
        } else {
          // 已执行过可执行任务但未全部显示通过（如字体加密题/限制次数作业），标记已执行避免死循环，记入日志
          completedIds.add(ch.id);
          progressed = true;
          this.emitLog(`章节《${ch.title}》本轮处理结束，服务器任务点通过 ${fresh.doneJobs}/${fresh.jobsTotal}，请稍后在明细中核对未过项`, 'warn');
        }

        this.updateProgress({
          doneItems: completedIds.size, currentItemIndex: completedIds.size, totalItems: total,
          percent: Math.round((completedIds.size / total) * 100),
          detailText: `进度 ${completedIds.size}/${total} 节（任务点回检 ${fresh.doneJobs}/${fresh.jobsTotal}）`
        });
        this.emitEvent({ kind: 'courseDetail', data: this.crawler.courseDetails[courseKey] });
      }
      if (!progressed) break;
      // 刷新章节 locked 状态以判断后续轮次是否解锁
      try {
        const meta = await this.crawler.peekChapterMeta(courseKey);
        for (const ch of selected) {
          const freshCh = meta.chapters.find((c) => c.id === ch.id);
          if (freshCh) ch.locked = freshCh.locked;
        }
      } catch {
        // ignore
      }
    }

    const doneCount = completedIds.size;
    this.finishRun(`课程《${course.title}》自动执行结束：已完成/处理 ${doneCount}/${total} 节（未解锁或需人工项已在日志注明）`);
  }

  async refreshChapterProgress(course, chapter) {
    const courseKey = courseKeyOf(course);
    const detail = this.crawler.courseDetails[courseKey];
    const localCh = detail?.chapters.find((c) => c.id === chapter.id) || chapter;
    let notOpen = false;
    try {
      const res = await this.crawler.fetchChapterJobs(course, chapter.id);
      notOpen = res.notOpen;
      // 即使返回空列表也覆盖，避免旧任务点缓存一直残留
      localCh.jobs = res.jobs;
      localCh.jobsLoaded = true;
      if (res.notOpen) {
        localCh.locked = true;
        localCh.notOpen = true;
      }
    } catch (err) {
      this.emitLog(`章节任务点回检请求失败：${err.message}`, 'warn');
    }
    if (notOpen) {
      await this.crawler.refreshProgressFromPage(courseKey);
      return { completed: false, locked: true, doneJobs: 0, jobsTotal: 0 };
    }

    // 同步页面官方已做数与小节状态（更新 detail.progress 与课程列表 progress，并实时推给 WebUI）
    await this.crawler.refreshProgressFromPage(courseKey);
    const jobs = localCh.jobs || [];
    const doneJobs = jobs.filter((j) => j.isPassed).length;
    const jobsTotal = jobs.length || chapter.jobCount || 0;
    const completed = !localCh.locked && (localCh.pageCompleted || (jobs.length > 0 && jobs.every((j) => j.isPassed)));
    localCh.completed = completed;
    return { completed, locked: localCh.locked, doneJobs, jobsTotal };
  }

  async runDocJobsClickOnce(page, course, chapter) {
    const jobs = (chapter.jobs || []).filter((j) => j.type === 'document' || j.type === 'read');
    const pending = jobs.filter((j) => !j.isPassed);
    if (!pending.length) return;

    for (const job of pending) {
      if (!this.isRunning()) return;
      this.tc.currentAction = `文档/阅读：${job.title}`;
      this.updateProgress({ detailText: `正在模拟点击文档《${job.title}》一次并退出...` });
      this.emitLog(`开始处理${job.typeLabel}《${job.title}》：模拟点击一次后退出`);

      // 1. 在页面所有 frame 中尝试模拟点击一次并退出
      let clickedInPage = false;
      for (const frame of page.frames()) {
        if (!this.isRunning()) return;
        const r = await frame.evaluate((jid) => window.__cxAgent?.simulateDocJobOnce(jid) || null, job.jobid).catch(() => null);
        if (r && r.clicked) {
          clickedInPage = true;
          break;
        }
      }
      // 额外在文档/阅读器 iframe 内部直接调用原生 finishJob()（Playwright 可跨源执行）
      for (const frame of page.frames()) {
        await frame.evaluate(() => window.__cxAgent?.callFinishJob() || false).catch(() => false);
      }
      await page.evaluate(() => window.__cxAgent?.closeModal()).catch(() => {});

      // 2. 调用超星官方文档/阅读完成接口兜底，保证服务端记录“已读/已完成”
      let apiRes = await this.crawler.completeDocumentOrRead(course, chapter, job);
      if (!apiRes.ok) {
        this.emitLog(`文档/阅读完成接口首次返回未成功：${apiRes.msg}，1.5 秒后重试一次`, 'warn');
        await this.sleep(1500);
        apiRes = await this.crawler.completeDocumentOrRead(course, chapter, job);
      }

      // 3. 防缓存回检任务点 isPassed（最多查 3 次，间隔 1.5s）
      let verified = false;
      for (let check = 0; check < 3 && this.isRunning(); check++) {
        try {
          const fresh = await this.crawler.fetchChapterJobs(course, chapter.id);
          const fj = fresh.jobs.find((j) => j.jobid === job.jobid);
          chapter.jobs = fresh.jobs;
          chapter.jobsLoaded = true;
          if (fj && fj.isPassed) {
            verified = true;
            job.isPassed = true;
            break;
          }

        } catch {
          // ignore
        }
        await this.sleep(1500);
      }

      if (verified) {
        this.emitLog(`文档/阅读《${job.title}》已完成（服务端 isPassed=true）`, 'success');
      } else {
        this.emitLog(`文档/阅读《${job.title}》已执行点击与完成请求，但服务端暂未显示通过（接口返回：${apiRes.msg}）`, 'warn');
      }
    }

    await this.refreshChapterProgress(course, chapter);
  }

  async workChapterPage(page, course, chapter, speedFactor, mySession) {
    const doneFrameKeys = new Set();
    const failedAttempts = new Map();
    let docFallbackDone = false;
    let idleChecks = 0;
    let quizzesDone = 0;
    const maxQuizzes = Math.max(1, (chapter.jobs || []).filter((j) => j.type === 'workid').length || 1);

    // 先处理 PDF/文档/阅读任务：模拟点击一次后退出 + 官方完成接口
    await this.runDocJobsClickOnce(page, course, chapter);
    if (!this.isRunning() || this.tc.sessionId !== mySession) return { speedFactor };

    while (this.isRunning() && this.tc.sessionId === mySession) {
      if (!this.browser.isRunning()) {
        throw new Error('便携浏览器意外关闭，当前章节任务中止');
      }
      // 验证码自动等待（最多 120 秒自动恢复，实现无人值守挂机）
      const inspections = await this.safeInspect(page);
      if (inspections.some((x) => x.info.hasCaptcha)) {
        this.emitLog('检测到验证码，程序自动等待最多 120 秒（期间若手动滑一下会立即恢复）...', 'warn');
        this.tc.currentAction = '等待验证码消除（最长120秒）';
        this.updateProgress({ detailText: '检测到验证码，正在自动等待恢复...' });
        let cleared = false;
        for (let t = 0; t < 40; t++) {
          await this.sleep(3000);
          if (!this.isRunning() || this.tc.sessionId !== mySession) return { speedFactor };
          const check = await this.safeInspect(page);
          if (!check.some((x) => x.info.hasCaptcha)) {
            cleared = true;
            this.emitLog('验证码已消失，继续自动刷课', 'success');
            break;
          }
        }
        if (!cleared) {
          await this.tc.pause('验证码持续 120 秒未消除，已自动暂停；人工完成后点击“继续”将从服务器进度续跑');
          return { speedFactor };
        }
        await this.sleep(1500);
        continue;
      }

      const videoItem = inspections.find((x) => x.info.hasVideo && !doneFrameKeys.has('v:' + x.frame.url()));
      if (videoItem) {
        idleChecks = 0;
        const key = 'v:' + videoItem.frame.url();
        const frame = videoItem.frame;
        await frame.evaluate((c) => window.__cxAgent.setControl({ running: true, speedFactor: c }), speedFactor).catch(() => {});
        this.tc.currentAction = `刷视频（倍率 ${speedFactor}x）：${chapter.title}`;

        let res = await safeEvalLong(frame, (c) => window.__cxAgent.runVideoTask({ speedFactor: c.speed, safeMode: c.safe }), { speed: speedFactor, safe: loadConfig().safeVideoMode });
        if (!this.isRunning() || this.tc.sessionId !== mySession) return { speedFactor };

        if (res && (res.speedRejected || !res.ok)) {
          const failKey = 'vf:' + key;
          const tries = (failedAttempts.get(failKey) || 0) + 1;
          failedAttempts.set(failKey, tries);
          if (tries <= 2 && speedFactor > 1) {
            speedFactor = Math.max(1, Math.round(speedFactor * 0.6 * 10) / 10);
            this.emitLog(`视频上报未被服务端认可（${res.reason}），自动降速至 ${speedFactor}x 重刷本视频以防风控`, 'warn');
            continue;
          }
        }
        // 若 frame URL 可定位 jobid，回检单个任务点是否通过，不通过自动降速一次
        const matchedJob = matchJobByUrl(chapter.jobs || [], frame.url());
        if (matchedJob && this.isRunning()) {
          try {
            const chk = await this.crawler.fetchChapterJobs(course, chapter.id);
            const freshJob = chk.jobs.find((j) => j.jobid === matchedJob.jobid);
            if (freshJob && !freshJob.isPassed && speedFactor > 1.2 && !failedAttempts.get(key)) {
              failedAttempts.set(key, 1);
              speedFactor = Math.max(1, Math.round(speedFactor * 0.6 * 10) / 10);
              this.emitLog(`回检发现视频服务端未标记通过，自动降速到 ${speedFactor}x 重刷一次`, 'warn');
              await frame.evaluate((c) => window.__cxAgent?.setControl({ running: true, speedFactor: c }), speedFactor).catch(() => {});
              await safeEvalLong(frame, (c) => window.__cxAgent.runVideoTask({ speedFactor: c.speed, safeMode: c.safe }), { speed: speedFactor, safe: loadConfig().safeVideoMode });
            }
          } catch {
            // ignore verify error
          }
        }
        doneFrameKeys.add(key);
        this.updateProgress({ detailText: `视频任务结束：${res?.reason || '已完成'}` });
        // 关闭可能存在的作业/视频弹窗卡片
        await page.evaluate(() => window.__cxAgent?.closeModal()).catch(() => {});
        await this.sleep(1200);
        continue;
      }

      const quizItem = quizzesDone < maxQuizzes ? inspections.find((x) => x.info.questionCount > 0 && !x.info.quizCompleted && !x.info.isExam && !doneFrameKeys.has('q:' + x.frame.url())) : null;
      if (quizItem) {
        idleChecks = 0;
        const key = 'q:' + videoKeyOrFrame(quizItem.frame);
        const frame = quizItem.frame;
        const autoSubmit = Boolean(loadConfig().courseAutoSubmit);
        this.tc.currentAction = `章节测验作答（共 ${quizItem.info.questionCount} 题，${autoSubmit ? '自动提交' : '仅保存'}）`;
        this.updateProgress({ detailText: `正在作答测验（${quizItem.info.questionCount} 题）` });
        await frame.evaluate((c) => window.__cxAgent.setControl({ running: true, questionDelayMs: c }), loadConfig().questionDelayMs).catch(() => {});
        const res = await safeEvalLong(frame, (opts) => window.__cxAgent.runQuizTask(opts), {
          autoSubmit,
          questionDelayMs: loadConfig().questionDelayMs
        });
        if (!this.isRunning() || this.tc.sessionId !== mySession) return { speedFactor };
        doneFrameKeys.add(key);
        quizzesDone++;
        this.emitLog(`章节测验作答完毕：填入 ${res?.answered || 0}/${res?.total || 0}，${autoSubmit ? '已提交' : '未提交'}`, 'success');
        await this.sleep(1500);
        // 提交确认弹窗后页面可能刷新，若是弹窗卡片则尝试关闭回到章节页
        await page.evaluate(() => window.__cxAgent?.closeModal()).catch(() => {});
        await this.sleep(1000);
        continue;
      }

      // 若任务点列表未列出但页面上存在未识别的阅读/PPT/链接元素，兜底调用 finishJob 与模拟点击一次后退出
      if (!docFallbackDone) {
        docFallbackDone = true;
        for (const frame of page.frames()) {
          await frame.evaluate(() => window.__cxAgent?.callFinishJob() || false).catch(() => false);
        }
        await page.evaluate(() => window.__cxAgent?.simulateDocJobOnce('')).catch(() => null);
      }

      idleChecks++;
      if (idleChecks >= 4) break;
      await this.sleep(1800);
    }
    return { speedFactor };
  }

  async startExamsRun({ courseKey, examIds = null, exams: explicitExams = null }) {
    if (!this.browser.isRunning()) throw new Error('便携浏览器未运行');
    if (this.tc.status === 'running') throw new Error('已有任务正在运行，请先暂停或停止');

    let examsList = [];
    if (explicitExams && explicitExams.length) {
      examsList = explicitExams;
    } else if (courseKey) {
      const detail = await this.crawler.fetchCourseDetail(courseKey, { includeJobs: false, force: false });
      examsList = detail.exams || [];
      this.tc.activeSolveOpts = {
        courseKey,
        providerOrder: this.precheckCache.get(courseKey)?.report?.providerOrder || null
      };
    }
    if (examIds && examIds.length) {
      examsList = examsList.filter((e) => examIds.includes(e.id));
    }

    this.tc.status = 'running';
    this.tc.sessionId++;
    const mySession = this.tc.sessionId;
    this.tc.activeSolveOpts = this.tc.activeSolveOpts || { courseKey: courseKey || null, providerOrder: null };
    await this.browser.broadcastControl({ running: true, speedFactor: loadConfig().videoSpeedFactor, questionDelayMs: loadConfig().questionDelayMs });

    this.executeExams(examsList, mySession).catch((err) => {
      this.emitLog(`考试执行异常中止：${err.message}`, 'error');
      if (this.tc.sessionId === mySession) this.tc.status = 'paused';
    });
    return { ok: true, count: examsList.length };
  }

  async executeExams(examsList, mySession) {
    const total = examsList.length;
    this.updateProgress({ mode: 'exam', phase: 'exam', currentItemTitle: '', currentItemIndex: 0, totalItems: total, doneItems: 0, percent: 0, examResults: [], detailText: `开始考试批次（共 ${total} 场）` });
    if (!total) {
      this.finishRun('未找到符合条件的考试（可能考试未发布、已交卷或已过期）');
      return;
    }

    const page = await this.getCourseTab();
    for (let i = 0; i < examsList.length; i++) {
      const ex = examsList[i];
      if (this.tc.sessionId !== mySession || !this.isRunning()) return;
      const stText = `${ex.status || ''} ${ex.answerStatus || ''}`;
      if (!loadConfig().examRedoAllowed && /已交卷|已批阅|已完成/.test(stText) && !ex.force) {
        this.emitLog(`跳过已交卷/已完成考试：${ex.title}`, 'info');
        continue;
      }

      this.tc.currentAction = `考试 ${i + 1}/${total}：${ex.title}`;
      this.updateProgress({ mode: 'exam', phase: 'exam', currentItemTitle: ex.title, currentItemIndex: i + 1, totalItems: total, doneItems: i, percent: Math.round((i / total) * 100), detailText: `正在进入考试《${ex.title}》...` });
      this.emitLog(`开始处理考试《${ex.title}》（${ex.startTime || '时间未解析'}）`, 'info');

      if (!ex.url) {
        this.emitLog(`考试《${ex.title}》未解析到考试入口链接，已跳过`, 'warn');
        this.progress.examResults.push({ title: ex.title, status: '无入口链接，已跳过' });
        continue;
      }

      await this.gotoCourseTab(page, ex.url);
      // 尝试点击“开始考试/进入考试/继续考试”
      for (let attempt = 0; attempt < 4; attempt++) {
        let foundQs = 0;
        for (const frame of page.frames()) {
          const info = await frame.evaluate(() => window.__cxAgent ? window.__cxAgent.inspect() : null).catch(() => null);
          if (info?.questionCount) foundQs = Math.max(foundQs, info.questionCount);
          if (info?.questionCount === 0) {
            await frame.evaluate(() => window.__cxAgent?.enterExam()).catch(() => {});
          }
        }
        if (foundQs > 0) break;
        await this.sleep(2500);
      }

      // 分页答题循环
      let totalAnswered = 0;
      let totalSkipped = 0;
      let encryptedSkipped = 0;
      let submitted = false;
      for (let pageNum = 1; pageNum <= 20; pageNum++) {
        if (this.tc.sessionId !== mySession || !this.isRunning()) return;
        // 找题量最多的 frame 作为主试卷 frame
        let best = null;
        for (const frame of [...page.frames()].reverse()) {
          const info = await frame.evaluate(() => window.__cxAgent ? window.__cxAgent.inspect() : null).catch(() => null);
          if (info && info.questionCount > 0 && (!best || info.questionCount > best.info.questionCount)) {
            best = { frame, info };
          }
        }
        if (!best) break;
        await best.frame.evaluate((c) => window.__cxAgent.setControl({ running: true, questionDelayMs: c }), loadConfig().questionDelayMs).catch(() => {});
        const autoSubmit = pageNum === 1 ? false : false; // 先保证所有页保存，最后统一交卷
        void autoSubmit;
        const res = await safeEvalLong(best.frame, (opts) => window.__cxAgent.runExamTask(opts), {
          autoSubmit: false,
          questionDelayMs: loadConfig().questionDelayMs
        });
        totalAnswered += res?.answered || 0;
        totalSkipped += res?.skipped || 0;
        encryptedSkipped += res?.skippedEncrypted || 0;
        this.updateProgress({ detailText: `考试《${ex.title}》作答中：已填 ${totalAnswered} 题` });
        const nextClicked = await best.frame.evaluate(() => window.__cxAgent?.nextExamPage() || false).catch(() => false);
        if (!nextClicked || res?.stopped) break;
        await this.sleep(2000);
      }

      // 全部作答完后根据 examAutoSubmit 决定是否交卷
      if (loadConfig().examAutoSubmit) {
        const submittedFlag = await page.evaluate(() => {
          const btns = [...document.querySelectorAll('button, input[type="button"], a.btn, a.blueBtn')];
          const b = btns.find((el) => /^(交卷|提交试卷|确认交卷)$/i.test((el.innerText || el.value || '').trim()));
          if (b) { b.click(); return true; }
          return false;
        }).catch(() => false);
        submitted = submittedFlag;
        await this.sleep(1000);
        for (const frame of page.frames()) {
          await frame.evaluate(() => {
            const btns = [...document.querySelectorAll('button, a.btn, input[type="button"]')];
            const b = btns.find((el) => /^(确定|确认)$/.test((el.innerText || el.value || '').trim()));
            if (b) b.click();
          }).catch(() => {});
        }
        await this.sleep(1000);
        // 可能在子 frame
        if (!submitted) {
          for (const frame of page.frames()) {
            const ok = await frame.evaluate(() => {
              const btns = [...document.querySelectorAll('button, input[type="button"], a.btn, a.blueBtn')];
              const b = btns.find((el) => /^(交卷|提交试卷|确认交卷)$/i.test((el.innerText || el.value || '').trim()));
              if (b) { b.click(); return true; }
              return false;
            }).catch(() => false);
            if (ok) { submitted = true; break; }
          }
        }
      }

      const resultItem = {
        title: ex.title,
        answered: totalAnswered,
        skipped: totalSkipped,
        encryptedSkipped,
        submitted,
        status: submitted ? '已作答并交卷' : (totalAnswered > 0 ? '已作答保存（未自动交卷）' : '未进入或未作答')
      };
      this.progress.examResults.push(resultItem);
      this.emitEvent({ kind: 'examResult', data: resultItem });
      this.emitLog(`考试《${ex.title}》处理结果：填入 ${totalAnswered} 题，跳过 ${totalSkipped}（其中字体加密 ${encryptedSkipped}），${resultItem.status}`, submitted || totalAnswered ? 'success' : 'warn');
      await this.sleep(2000);
    }

    this.updateProgress({ doneItems: total, percent: 100 });
    this.finishRun(`考试批次全部执行完毕：共处理 ${examsList.length} 场（自动交卷开关：${loadConfig().examAutoSubmit ? '开启' : '关闭，仅作答保存'}）`);
  }

  finishRun(message) {
    this.tc.status = 'idle';
    this.tc.currentAction = message;
    this.tc.activeSolveOpts = null;
    this.browser.broadcastControl({ running: false }).catch(() => {});
    this.updateProgress({ phase: 'done', detailText: message });
    this.tc.emitEvent({ kind: 'task', data: this.tc.getPublicState() });
    this.emitLog(message, 'success');
  }
}

function localUnfinishIsZero(ch) {
  return ch.pageCompleted === true || ch.unFinishCount === 0;
}

function matchJobByUrl(jobs, frameUrl) {
  let u;
  try { u = new URL(frameUrl); } catch { return null; }
  const params = u.searchParams;
  const jobid = params.get('jobid') || params.get('jobId');
  const objId = params.get('objectId') || params.get('objectid');
  return jobs.find((j) => (jobid && String(j.jobid) === jobid) || (objId && j.objectid && String(j.objectid) === objId)) || null;
}

function videoKeyOrFrame(frame) {
  return frame.url();
}

function resNotLocked(ch) {
  return !ch.notOpen;
}

async function safeEvalLong(frame, fn, arg) {
  try {
    return await frame.evaluate(fn, arg);
  } catch (err) {
    return { ok: false, reason: `页面执行异常（可能跳转）：${String(err.message || err).split('\n')[0]}` };
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
