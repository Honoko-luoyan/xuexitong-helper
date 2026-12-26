import { solveQuestion } from './tiku.js';
import { loadConfig } from './config.js';

export class TaskController {
  constructor({ browserManager, emitLog, emitEvent }) {
    this.browser = browserManager;
    this.emitLog = emitLog;
    this.emitEvent = emitEvent;
    this.status = 'idle';
    this.loopActive = false;
    this.sessionId = 0;
    this.questionResults = [];
    this.processedKeys = new Map();
    this.failedAttempts = new Map();
    this.heartbeatCount = 0;
    this.questionsHandled = 0;
    this.deepseekCallsStart = 0;
    this.lastHbErrorAt = 0;
    this.idleScans = 0;
    this.currentAction = '空闲';
    this.crawler = null;
    this.courseRunner = null;
    this.activeSolveOpts = {};
  }

  attachCourseServices(crawler, runner) {
    this.crawler = crawler;
    this.courseRunner = runner;
  }

  getSettingsSnapshot() {
    return {
      status: this.status,
      questionsHandled: this.questionsHandled,
      deepseekCalls: this.deepseekCalls
    };
  }

  getPublicState() {
    return {
      status: this.status,
      currentAction: this.currentAction,
      questionsHandled: this.questionsHandled,
      heartbeatCount: this.heartbeatCount,
      questions: this.questionResults.slice(-80),
      progress: this.courseRunner ? this.courseRunner.getPublicProgress() : null
    };
  }

  log(text, level = 'info') {
    this.emitLog(text, level);
  }

  async onBridge(source, msg) {
    if (!msg || typeof msg !== 'object') return null;
    try {
      switch (msg.type) {
        case 'log':
          this.log(`[页面] ${String(msg.text || '').slice(0, 300)}`, msg.level || 'info');
          return null;
        case 'heartbeat': {
          this.heartbeatCount = Math.max(this.heartbeatCount, Number(msg.count) || 0);
          if (msg.hasError) {
            const now = Date.now();
            if (now - this.lastHbErrorAt > 10000) {
              this.lastHbErrorAt = now;
              this.log(`进度心跳返回异常：${msg.summary || ''}（浏览器源：${msg.url || ''}）`, 'warn');
            }
          }
          this.emitEvent({ kind: 'heartbeat', data: { count: this.heartbeatCount, ok: msg.ok, hasError: msg.hasError } });
          return null;
        }
        case 'heartbeatError': {
          const now = Date.now();
          if (now - this.lastHbErrorAt > 10000) {
            this.lastHbErrorAt = now;
            this.log(`进度心跳网络异常：${msg.summary}`, 'warn');
          }
          return null;
        }
        case 'videoPassed':
          return null;
        case 'questionResult': {
          this.questionsHandled++;
          const record = {
            time: new Date().toLocaleTimeString(),
            stem: String(msg.stem || '').slice(0, 120),
            type: msg.type,
            sourceLabel: msg.sourceLabel || '-',
            answer: formatAnswerPreview(msg),
            found: Boolean(msg.found),
            note: msg.note || '',
            trace: Array.isArray(msg.trace) ? msg.trace.map((t) => ({ name: t.name, status: t.status, detail: t.detail })) : [],
            status: msg.status || ''
          };
          this.questionResults.push(record);
          if (this.questionResults.length > 200) this.questionResults.shift();
          this.emitEvent({ kind: 'question', data: record });
          const shortStem = record.stem.slice(0, 36);
          if (record.found) {
            this.log(`作答 [${record.sourceLabel}] ${shortStem} → ${record.answer.slice(0, 40)}（${record.status}）`, 'success');
          } else {
            this.log(`未作答 ${shortStem}：${record.status}`, 'warn');
          }
          return null;
        }
        case 'solve': {
          const solveOpts = { ...(this.activeSolveOpts || {}), courseKey: this.activeSolveOpts?.courseKey || msg.question?.courseKey };
          return await solveQuestion(msg.question, (t, l) => this.log(t, l), solveOpts);
        }
        default:
          return null;
      }
    } catch (err) {
      this.log(`桥接处理异常（${msg.type}）：${err.message}`, 'error');
      return null;
    }
  }

  async start() {
    if (!this.browser.isRunning()) {
      throw new Error('请先点击“启动便携浏览器”，并在便携 Chrome 中登录学习通、打开课程章节页');
    }
    this.status = 'running';
    this.sessionId++;
    this.activeSolveOpts = {};
    this.idleScans = 0;
    this.currentAction = '运行中';
    const cfg = loadConfig();
    await this.browser.broadcastControl({ running: true, speedFactor: cfg.videoSpeedFactor, questionDelayMs: cfg.questionDelayMs });
    this.log(`开始执行任务（视频虚拟时钟 ${cfg.videoSpeedFactor}x，${cfg.skipCompleted ? '跳过已完成' : '包含已完成'}，${cfg.autoSubmitWork ? '开启作业自动提交' : '作业仅填答不提交'}）`, 'success');
    this.emitEvent({ kind: 'task', data: this.getPublicState() });
    if (!this.loopActive) {
      this.loopActive = true;
      this.runLoop().catch((err) => {
        this.log(`任务循环异常退出：${err.message}`, 'error');
      }).finally(() => {
        this.loopActive = false;
      });
    }
  }

  async pause(reason = '') {
    this.status = 'paused';
    this.courseRunner?.onStopped();
    this.currentAction = reason || '已暂停';
    await this.browser.broadcastControl({ running: false });
    if (reason) this.log(`任务已暂停：${reason}`, 'warn');
    else this.log('已点击暂停：当前正在执行的动作会中止并保留已填内容', 'warn');
    this.emitEvent({ kind: 'task', data: this.getPublicState() });
  }

  async stop() {
    this.status = 'idle';
    this.sessionId++;
    this.courseRunner?.onStopped();
    this.currentAction = '已停止';
    this.processedKeys.clear();
    this.failedAttempts.clear();
    await this.browser.broadcastControl({ running: false });
    this.log('任务已停止（浏览器保持打开，可手动检查或切换课程）');
    this.emitEvent({ kind: 'task', data: this.getPublicState() });
  }

  async submitCurrentWork() {
    if (!this.browser.isRunning()) throw new Error('便携浏览器未启动');
    for (const page of this.browser.context.pages()) {
      if (page.isClosed()) continue;
      for (const frame of [...page.frames()].reverse()) {
        const ok = await safeEvaluate(frame, (examCheck) => {
          if (!window.__cxAgent) return false;
          return window.__cxAgent.submitWork();
        }, 3000);
        if (ok) {
          this.log(`已在当前页面触发提交/保存按钮（结果：${String(ok)}），请在便携 Chrome 中确认最终状态`, 'success');
          return true;
        }
      }
    }
    throw new Error('未在当前打开页面找到提交/保存按钮');
  }

  async runLoop() {
    while (this.status === 'running') {
      try {
        const cfg = loadConfig();
        if (!this.browser.isRunning()) {
          this.status = 'idle';
          this.currentAction = '浏览器已关闭';
          break;
        }

        const page = this.pickActivePage();
        if (!page) {
          await sleep(2000);
          continue;
        }

        const frames = page.frames().filter((f) => !f.url().startsWith('chrome'));
        const inspections = [];
        for (const frame of frames) {
          const info = await safeEvaluate(frame, () => {
            return window.__cxAgent ? window.__cxAgent.inspect() : null;
          }, 4000);
          if (info) inspections.push({ frame, info });
        }

        if (inspections.some((x) => x.info.hasCaptcha)) {
          await this.pause('检测到验证码弹窗，请在便携 Chrome 手动完成验证后点击“继续”');
          continue;
        }

        if (this.idleScans === 0 && inspections.length) {
          const summary = inspections.map((x) => `${shortUrl(x.info.url)}(${x.info.kind},题${x.info.questionCount},任务${x.info.jobs.length})`).join(' | ');
          this.log(`页面扫描：${summary}`);
        }

        const videoItem = inspections.find((x) => x.info.hasVideo && !this.isProcessed(frameKey(x.frame, 'video')));
        const quizItem = inspections.find((x) => x.info.questionCount > 0 && !x.info.encryptedOnly && !this.isProcessed(frameKey(x.frame, 'quiz')));
        const docItem = !videoItem && !quizItem ? inspections.find((x) => isDocLike(x.frame.url())) : null;

        if (videoItem) {
          this.idleScans = 0;
          const { frame } = videoItem;
          const key = frameKey(frame, 'video');
          this.markJobFromUrl(frame.url());
          this.currentAction = `刷视频：${shortUrl(frame.url())}`;
          this.emitEvent({ kind: 'task', data: this.getPublicState() });
          await frame.evaluate((c) => window.__cxAgent.setControl({ running: true, speedFactor: c }), cfg.videoSpeedFactor).catch(() => {});

          const res = await safeEvaluateLong(frame, (c) => window.__cxAgent.runVideoTask({ speedFactor: c }), cfg.videoSpeedFactor);
          if (this.status !== 'running') continue;

          if (res?.captcha) {
            await this.pause('视频中出现验证码，请手动完成后点击“继续”');
            continue;
          }
          if (res?.ok) {
            this.processedKeys.set(key, Date.now());
            this.log(`视频任务结束：${res.reason || '完成'}`, 'success');
            await this.advanceAfterTask(page);
          } else if (res?.stopped) {
            continue;
          } else {
            const attempts = (this.failedAttempts.get(key) || 0) + 1;
            this.failedAttempts.set(key, attempts);
            this.log(`视频任务未成功：${res?.reason || '未知原因'}（第 ${attempts} 次）`, 'warn');
            this.processedKeys.set(key, Date.now());
            if (attempts >= 2) {
              await this.advanceAfterTask(page);
            }
          }
          await sleep(1200);
          continue;
        }

        if (quizItem) {
          this.idleScans = 0;
          const { frame, info } = quizItem;
          const key = frameKey(frame, 'quiz');
          this.markJobFromUrl(frame.url());
          this.currentAction = `刷题：共 ${info.questionCount} 题`;
          this.emitEvent({ kind: 'task', data: this.getPublicState() });
          await frame.evaluate((c) => window.__cxAgent.setControl({ running: true, questionDelayMs: c }), cfg.questionDelayMs).catch(() => {});

          const autoSubmit = Boolean(cfg.autoSubmitWork) && !info.isExam;
          const res = await safeEvaluateLong(frame, (opts) => window.__cxAgent.runQuizTask(opts), {
            autoSubmit,
            questionDelayMs: cfg.questionDelayMs
          });
          if (this.status !== 'running') continue;

          this.processedKeys.set(key, Date.now());
          if (res?.stopped) continue;
          this.log(`答题批次完成：共 ${res?.total || 0} 题，已填 ${res?.answered || 0}，跳过/未中 ${res?.skipped || 0}（${autoSubmit ? '已尝试自动提交' : '未自动提交，可检查后点“提交当前作业”'}）`, 'success');

          const advanced = await this.advanceAfterTask(page);
          if (!advanced) {
            await this.pause('当前页面任务已处理完毕（答案已保留，未提交的请在便携 Chrome 或点“提交当前作业”处理）');
          }
          await sleep(1000);
          continue;
        }

        if (docItem) {
          this.idleScans = 0;
          const key = frameKey(docItem.frame, 'doc');
          this.processedKeys.set(key, Date.now());
          this.log('执行文档/阅读任务点...');
          await safeEvaluateLong(docItem.frame, (secs) => window.__cxAgent.runDocumentTask({ docSeconds: secs }), 20);
          await this.advanceAfterTask(page, inspections, cfg);
          continue;
        }

        // 查找章节列表并点击未完成项
        const listItem = inspections.find((x) => x.info.jobs && x.info.jobs.length > 0);
        if (listItem) {
          const { frame, info } = listItem;
          const nextJob = info.jobs.find((j) => {
            if (cfg.skipCompleted && j.completed) return false;
            const attempts = this.failedAttempts.get(`job:${j.id}`) || 0;
            return attempts < 2 && !this.isProcessed(`job:${j.id}`);
          });
          const freshNextJob = nextJob && this.isProcessed(`job:${nextJob.id}`) ? null : nextJob;
          if (freshNextJob) {
            this.idleScans = 0;
            this.currentAction = `进入章节：${freshNextJob.title || freshNextJob.id}`;
            this.log(`点击进入任务点：${freshNextJob.title || freshNextJob.id}`);
            await frame.evaluate((idx) => window.__cxAgent.clickJob(idx), freshNextJob.index).catch(() => {});
            this.processedKeys.set(`job:${freshNextJob.id}`, Date.now());
            await sleep(3000);
            continue;
          }
          // 有章节列表但当前都已完成或刚点过还没加载出 iframe，短暂等待或结束
          if (info.jobs.some((j) => !j.completed)) {
            this.idleScans++;
            await sleep(2000);
            continue;
          }
          this.log('该章节列表中的任务点均显示已完成。', 'success');
          await this.pause('课程任务点已完成（如刚刷完请刷新章节列表确认服务器状态）');
          continue;
        }

        this.idleScans++;
        this.currentAction = `等待任务点出现（扫描 ${this.idleScans}/12）`;
        if (this.idleScans >= 12) {
          await this.pause('连续约 20 秒未识别到可执行的任务点。请确认便携 Chrome 已打开具体课程章节/测验页（而非仅首页），或检查是否为字体加密题目');
          continue;
        }
        await sleep(1700);
      } catch (err) {
        this.log(`任务循环单步异常：${err.message}`, 'warn');
        await sleep(2000);
      }
    }
  }

  markJobFromUrl(url) {
    try {
      const jobId = new URL(url).searchParams.get('job');
      if (jobId) this.processedKeys.set(`job:${jobId}`, Date.now());
    } catch {
      // ignore
    }
  }

  async advanceAfterTask(page) {
    // 重新扫描最新状态，避免使用任务执行前的旧章节快照
    await sleep(800);
    const fresh = [];
    for (const frame of page.frames()) {
      const info = await safeEvaluate(frame, () => (window.__cxAgent ? window.__cxAgent.inspect() : null), 3000);
      if (info) fresh.push({ frame, info });
    }
    const listItem = fresh.find((x) => x.info.jobs && x.info.jobs.length > 0);
    if (listItem) {
      const cfg = loadConfig();
      const next = listItem.info.jobs.find((j) => {
        if (cfg.skipCompleted && j.completed) return false;
        return !this.isProcessed(`job:${j.id}`) && (this.failedAttempts.get(`job:${j.id}`) || 0) < 2;
      });
      if (next) {
        await listItem.frame.evaluate((idx) => window.__cxAgent.clickJob(idx), next.index).catch(() => {});
        this.processedKeys.set(`job:${next.id}`, Date.now());
        this.log(`切换到下一任务点：${next.title || next.id}`);
        await sleep(2500);
        return true;
      }
      return false;
    }
    return false;
  }

  isProcessed(key) {
    const t = this.processedKeys.get(key);
    if (!t) return false;
    return Date.now() - t < 30 * 60 * 1000;
  }

  pickActivePage() {
    if (!this.browser.context) return null;
    const pages = this.browser.context.pages().filter((p) => !p.isClosed() && !p.url().startsWith('chrome://') && !this.browser.isWebUiUrl(p.url()));
    if (!pages.length) return null;
    const relevant = pages.filter((p) => /chaoxing|edu\.cn|org\.cn|xueyinonline|\/mock\//i.test(p.url()));
    return (relevant.length ? relevant : pages)[(relevant.length ? relevant : pages).length - 1];
  }
}

function formatAnswerPreview(msg) {
  if (msg.letters && msg.letters.length && msg.type !== 'fill') {
    return `${msg.letters.join('#')}${msg.texts?.length ? ` (${msg.texts.join(' / ').slice(0, 40)})` : ''}`;
  }
  return (msg.texts || []).join(' | ').slice(0, 80) || '-';
}

function frameKey(frame, kind) {
  return `${kind}:${frame.url()}`;
}

function shortUrl(u) {
  try {
    const url = new URL(u);
    return (url.pathname + url.search).slice(0, 60);
  } catch {
    return String(u).slice(0, 60);
  }
}

function isDocLike(url) {
  return /document|reading|chapter-card/i.test(url);
}

async function safeEvaluate(frame, fn, timeoutMs = 3000) {
  try {
    return await Promise.race([
      frame.evaluate(fn),
      new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs))
    ]);
  } catch {
    return null;
  }
}

async function safeEvaluateLong(frame, fn, arg) {
  try {
    return await frame.evaluate(fn, arg);
  } catch (err) {
    return { ok: false, reason: `页面执行异常（可能正在跳转）：${String(err.message || err).split('\n')[0]}` };
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
