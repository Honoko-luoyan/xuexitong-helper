(() => {
  if (window.__cxAgentInstalled) return;
  window.__cxAgentInstalled = true;

  const mediaProto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
  const nativeGetCT = mediaProto ? Object.getOwnPropertyDescriptor(mediaProto, 'currentTime').get : null;
  const nativeSetCT = mediaProto ? Object.getOwnPropertyDescriptor(mediaProto, 'currentTime').set : null;
  const nativeGetPaused = mediaProto ? Object.getOwnPropertyDescriptor(mediaProto, 'paused').get : null;
  const nativeGetEnded = mediaProto ? Object.getOwnPropertyDescriptor(mediaProto, 'ended').get : null;
  const nativeGetRateDesc = mediaProto ? Object.getOwnPropertyDescriptor(mediaProto, 'playbackRate') : null;
  const nativeGetRate = nativeGetRateDesc ? nativeGetRateDesc.get : null;
  const nativeSetRate = nativeGetRateDesc ? nativeGetRateDesc.set : null;

  const videoStates = new Map();
  const runtime = {
    control: { running: false, speedFactor: 2, questionDelayMs: 800, docSeconds: 20 },
    lastJobElements: [],
    heartbeat: { count: 0, okCount: 0, failCount: 0, lastUrl: '', lastSummary: '', lastServerRejectAt: 0, lastServerRejectMsg: '' },
    answeredIds: new Set()
  };

  function bridge(msg) {
    try {
      if (typeof window.__cxBridge === 'function') {
        return window.__cxBridge(msg);
      }
    } catch (err) {
      // ignore bridge errors to never break page
    }
    return Promise.resolve(null);
  }

  function sendLog(text, level = 'info') {
    bridge({ type: 'log', level, text });
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  async function cancellableSleep(ms) {
    const step = 150;
    let elapsed = 0;
    while (elapsed < ms) {
      if (!runtime.control.running) return false;
      const d = Math.min(step, ms - elapsed);
      await sleep(d);
      elapsed += d;
    }
    return runtime.control.running;
  }

  function getVideoState(video) {
    let st = videoStates.get(video);
    if (!st) {
      st = {
        virtualTime: nativeGetCT ? nativeGetCT.call(video) || 0 : 0,
        lastTick: performance.now(),
        factor: runtime.control.speedFactor,
        active: false,
        playing: false,
        finished: false
      };
      videoStates.set(video, st);
    }
    return st;
  }

  function durationOf(video) {
    const d = Number(video.duration);
    if (Number.isFinite(d) && d > 0) return d;
    return 0;
  }

  function advanceState(video, st) {
    const now = performance.now();
    const dt = Math.max(0, (now - st.lastTick) / 1000);
    st.lastTick = now;
    const dur = durationOf(video) || st.duration || 0;
    if (st.active && st.playing && !st.finished) {
      st.virtualTime += dt * st.factor;
      if (dur > 0 && st.virtualTime >= dur - 0.15) {
        st.virtualTime = dur;
      }
    }
  }

  if (mediaProto && nativeGetCT && nativeSetCT) {
    Object.defineProperty(mediaProto, 'currentTime', {
      configurable: true,
      get() {
        const st = videoStates.get(this);
        if (st && st.active) {
          advanceState(this, st);
          return st.virtualTime;
        }
        return nativeGetCT.call(this);
      },
      set(val) {
        const st = videoStates.get(this);
        if (st) {
          st.virtualTime = Number(val) || 0;
          st.lastTick = performance.now();
        }
        nativeSetCT.call(this, val);
      }
    });

    if (nativeGetRate) {
      Object.defineProperty(mediaProto, 'playbackRate', {
        configurable: true,
        get() {
          const st = videoStates.get(this);
          if (st && st.active) return 1;
          return nativeGetRate.call(this);
        },
        set(v) {
          if (nativeSetRate) nativeSetRate.call(this, v);
        }
      });
    }

    if (nativeGetPaused) {
      Object.defineProperty(mediaProto, 'paused', {
        configurable: true,
        get() {
          const st = videoStates.get(this);
          if (st && st.active) return st.finished ? true : !st.playing;
          return nativeGetPaused.call(this);
        }
      });
    }

    if (nativeGetEnded) {
      Object.defineProperty(mediaProto, 'ended', {
        configurable: true,
        get() {
          const st = videoStates.get(this);
          if (st && st.active) return st.finished;
          return nativeGetEnded.call(this);
        }
      });
    }

    setInterval(() => {
      for (const [video, st] of videoStates) {
        if (!document.documentElement.contains(video)) {
          videoStates.delete(video);
          continue;
        }
        if (st.active) {
          advanceState(video, st);
          video.dispatchEvent(new Event('timeupdate'));
        }
      }
    }, 400);
  }

  function isProgressUrl(url) {
    const u = String(url || '');
    if (!u) return false;
    return /multimedia\/log|multimedia\/status|\/mock\/heartbeat|musing|log\/\?/.test(u) ||
      (u.includes('jobid=') && (u.includes('time') || u.includes('status') || u.includes('log')));
  }

  function inspectHeartbeatPayload(url, bodyText, status, ok, responseText) {
    runtime.heartbeat.count++;
    if (ok) runtime.heartbeat.okCount++;
    else runtime.heartbeat.failCount++;
    runtime.heartbeat.lastUrl = String(url).slice(0, 160);
    let summary = `HTTP ${status}`;
    let hasError = !ok;
    if (responseText) {
      summary = responseText.slice(0, 120).replace(/\s+/g, ' ');
      try {
        const j = JSON.parse(responseText);
        if (j.status === 0 || j.retcode === -1 || j.success === false || j.code === -1 || j.error) {
          hasError = true;
          if (j.isPassed === false && j.msg) {
            runtime.heartbeat.lastServerRejectAt = Date.now();
            runtime.heartbeat.lastServerRejectMsg = String(j.msg).slice(0, 80);
          }
        }
        if (j.isPassed === true || j.isPassed === 1 || j.status === 1) {
          bridge({ type: 'videoPassed', isPassed: true });
        }
      } catch {
        // non-JSON body, keep summary
      }
    }
    runtime.heartbeat.lastSummary = summary;
    bridge({
      type: 'heartbeat',
      count: runtime.heartbeat.count,
      ok,
      hasError,
      url: runtime.heartbeat.lastUrl,
      summary,
      isPassed: false
    });
    if (hasError) {
      bridge({ type: 'heartbeatError', summary });
    }
  }

  try {
    const origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__cxUrl = url;
      return origOpen.apply(this, arguments);
    };
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
      if (this.__cxUrl && isProgressUrl(this.__cxUrl)) {
        const reqUrl = this.__cxUrl;
        const reqBody = typeof body === 'string' ? body.slice(0, 200) : '';
        this.addEventListener('loadend', () => {
          let txt = '';
          try {
            if (this.responseType === '' || this.responseType === 'text') txt = String(this.responseText || '');
          } catch {
            txt = '';
          }
          inspectHeartbeatPayload(reqUrl, reqBody, this.status, this.status >= 200 && this.status < 300, txt);
        });
      }
      return origSend.apply(this, arguments);
    };
  } catch {
    // ignore hook failure
  }

  try {
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : input && input.url ? input.url : '';
      const p = origFetch.apply(this, arguments);
      if (isProgressUrl(url)) {
        p.then((resp) => {
          try {
            resp.clone().text().then((txt) => {
              inspectHeartbeatPayload(url, '', resp.status, resp.ok, txt);
            }).catch(() => {});
          } catch {
            // ignore
          }
        }).catch((err) => {
          bridge({ type: 'heartbeatError', summary: `请求网络错误: ${err.message}` });
        });
      }
      return p;
    };
  } catch {
    // ignore hook failure
  }

  function isVisible(el) {
    if (!el) return false;
    if (el.offsetParent !== null) return true;
    return el.getClientRects().length > 0;
  }

  function cleanOptText(t) {
    return String(t || '').replace(/\s+/g, ' ').replace(/^\s*[A-Z]\s*[.、．:：]\s*/i, '').trim();
  }

  function isFontEncrypted(text) {
    if (!text) return false;
    const chars = Array.from(text.replace(/\s+/g, ''));
    if (chars.length < 4) return false;
    let weird = 0;
    for (const ch of chars) {
      const cp = ch.codePointAt(0);
      const isCommon = (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x20 && cp <= 0x7e) || (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff00 && cp <= 0xffef);
      if (!isCommon || (cp >= 0xe000 && cp <= 0xf8ff) || cp === 0xfffd) weird++;
    }
    return weird / chars.length > 0.35;
  }

  const Q_SELECTORS = [
    '.question-item', '.questionLi', '.examQuestion', '.TiMu', '.quesLi', '.topic',
    '.singleQuestion', '.multipleQuestion', 'div[id^="questionDiv_"]', '.question-div', '.work-question-item'
  ];

  function collectQuestionContainers() {
    const set = new Set();
    for (const sel of Q_SELECTORS) {
      document.querySelectorAll(sel).forEach((el) => set.add(el));
    }
    const all = [...set].filter(isVisible);
    return all.filter((el) => !all.some((other) => other !== el && el.contains(other)));
  }

  function parseContainerMeta(container, index) {
    if (!container.getAttribute('data-cx-qid')) {
      container.setAttribute('data-cx-qid', `q_${index}_${Math.random().toString(36).slice(2, 7)}`);
    }
    const qid = container.getAttribute('data-cx-qid');

    // 选项：优先 input 关联 label/父级，其次 .option / li 等可点击块
    let optionObjs = [];
    const inputs = [...container.querySelectorAll('input[type="radio"], input[type="checkbox"]')].filter(isVisible);
    if (inputs.length) {
      optionObjs = inputs.map((inp, idx) => {
        let labelEl = inp.closest('label');
        if (!labelEl && inp.id) {
          labelEl = [...document.querySelectorAll('label')].find((l) => l.htmlFor === inp.id && container.contains(l)) || null;
        }
        if (!labelEl) labelEl = inp.closest('li') || inp.parentElement;
        const raw = labelEl ? labelEl.innerText || labelEl.textContent : '';
        return { text: cleanOptText(raw), letter: String.fromCharCode(65 + idx), input: inp, el: labelEl || inp };
      });
    } else {
      const cand = [...container.querySelectorAll('.option, .answer-option, [data-option-index]')].filter(isVisible);
      const uniq = cand.filter((el) => !cand.some((o) => o !== el && el.contains(o)));
      optionObjs = uniq.map((el, idx) => ({ text: cleanOptText(el.innerText || el.textContent), letter: String.fromCharCode(65 + idx), input: null, el }));
    }
    optionObjs = optionObjs.filter((o) => o.text);

    const fillInputs = [...container.querySelectorAll('input[type="text"], textarea')].filter(isVisible);

    let type = container.getAttribute('data-qtype') || container.dataset?.type || '';
    const allText = (container.innerText || '').slice(0, 300);
    if (!type) {
      const typeMatch = allText.match(/(单选题|多选题|判断题|填空题|单选|多选|判断|填空)/);
      if (typeMatch) {
        const t = typeMatch[1];
        type = t.includes('单') ? 'single' : t.includes('多') ? 'multiple' : t.includes('判') ? 'judge' : 'fill';
      } else if (inputs.some((i) => i.type === 'checkbox')) {
        type = 'multiple';
      } else if (inputs.length) {
        type = 'single';
      } else if (fillInputs.length) {
        type = 'fill';
      } else if (optionObjs.length) {
        type = 'single';
      }
    }
    if (type === '0') type = 'single';
    if (type === '1') type = 'multiple';
    if (type === '2') type = 'fill';
    if (type === '3') type = 'judge';
    if (optionObjs.length === 2 && !fillInputs.length) {
      const txts = optionObjs.map((o) => o.text.replace(/[.、\s]/g, '')).join('|');
      if (/^(正确\|错误|对\|错|是\|否|√\|×|True\|False|true\|false)$/.test(txts)) type = 'judge';
    }

    let stem = '';
    const stemSelectors = ['[data-role="stem"]', '.stem', '.question-stem', '.qtContent', '.tiMuContent', '.q-title', '.topic-title'];
    for (const s of stemSelectors) {
      const el = container.querySelector(s);
      if (el && isVisible(el)) {
        stem = (el.innerText || el.textContent || '').trim();
        if (stem) break;
      }
    }
    if (!stem) {
      const clone = container.cloneNode(true);
      clone.querySelectorAll('input, button, textarea, li, label, .option, [data-role="options"]').forEach((n) => n.remove());
      stem = (clone.innerText || clone.textContent || '').split('\n')[0] || '';
    }
    stem = stem
      .replace(/^(?:\d+[.、]\s*)?[【(（]?(单选题|多选题|判断题|填空题)[】)）]?\s*[:：]?\s*/g, '')
      .replace(/[（(]\s*\d+(?:\.\d+)?\s*分\s*[)）]/g, '')
      .trim();

    const options = optionObjs.map((o) => o.text);
    const encrypted = isFontEncrypted(stem);
    return { qid, type: type || 'single', stem, options, encrypted, optionObjs, fillInputs, hasImages: Boolean(container.querySelector('img')) };
  }

  function extractAllMeta() {
    return collectQuestionContainers().map((c, i) => parseContainerMeta(c, i));
  }

  function nativeSetInputValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  function clickOption(optMeta) {
    const target = optMeta.input || optMeta.el;
    if (!target) return false;
    const labelEl = optMeta.el && optMeta.el !== optMeta.input ? optMeta.el : null;
    if (optMeta.input) {
      if (!optMeta.input.checked) {
        if (labelEl) labelEl.click();
        else optMeta.input.click();
      }
      if (!optMeta.input.checked) optMeta.input.click();
      optMeta.input.dispatchEvent(new Event('change', { bubbles: true }));
      return optMeta.input.checked;
    }
    target.click();
    return true;
  }

  function applyAnswerToContainer(item) {
    const containers = [...document.querySelectorAll('[data-cx-qid]')];
    const container = containers.find((c) => c.getAttribute('data-cx-qid') === item.qid);
    if (!container) return { ok: false, reason: '找不到题目容器' };
    const metas = collectQuestionContainers();
    const idx = metas.indexOf(container);
    const meta = parseContainerMeta(container, idx >= 0 ? idx : 0);

    if (meta.type === 'fill') {
      const texts = (item.texts && item.texts.length ? item.texts : item.letters) || [];
      if (!meta.fillInputs.length || !texts.length) return { ok: false, reason: '填空输入框或答案为空' };
      meta.fillInputs.forEach((inp, i) => {
        nativeSetInputValue(inp, texts[i] ?? texts[0] ?? '');
      });
      return { ok: true };
    }

    let indices = [];
    if (item.letters && item.letters.length) {
      indices = item.letters.map((l) => String(l).trim().toUpperCase().charCodeAt(0) - 65).filter((i) => i >= 0 && i < meta.optionObjs.length);
    } else if (item.texts && item.texts.length) {
      for (const t of item.texts) {
        const nt = String(t).replace(/\s/g, '');
        const found = meta.optionObjs.findIndex((o) => o.text.replace(/\s/g, '') === nt);
        if (found >= 0) indices.push(found);
      }
    }
    indices = [...new Set(indices)];
    if (!indices.length) return { ok: false, reason: '选项索引无法匹配' };

    for (const i of indices) {
      clickOption(meta.optionObjs[i]);
    }
    return { ok: true, appliedLetters: indices.map((i) => String.fromCharCode(65 + i)) };
  }

  function hasCaptchaVisible() {
    const selectors = ['#captcha', '.verifybox', '.geetest_panel', '.geetest_widget', 'iframe[src*="captcha"]', '#captcha-iframe'];
    for (const s of selectors) {
      const el = document.querySelector(s);
      if (el && isVisible(el)) return true;
    }
    return false;
  }

  function isExamPage() {
    return /exam\/test|reVersionTestStart|examTest/i.test(location.href);
  }

  function findActionButton(kind) {
    const btns = [...document.querySelectorAll('button, input[type="button"], input[type="submit"], a.btn, .btn')].filter(isVisible);
    for (const b of btns) {
      const text = (b.innerText || b.value || '').trim();
      if (kind === 'submit' && /^(提交|提交作业|提交答案)$/.test(text)) return b;
      if (kind === 'save' && /^(保存|暂存|保存答案)$/.test(text)) return b;
    }
    return null;
  }

  async function runQuizTask(opts = {}) {
    const metas = extractAllMeta();
    const result = { total: metas.length, answered: 0, skipped: 0, unsubmitted: false, details: [] };
    if (!metas.length) return result;

    for (const meta of metas) {
      if (!runtime.control.running) return { ...result, stopped: true };
      if (meta.encrypted) {
        result.skipped++;
        bridge({ type: 'questionResult', stem: meta.stem, type: meta.type, sourceLabel: '-', letters: [], texts: [], found: false, status: '跳过（疑似字体加密）' });
        sendLog(`题目疑似字体加密，已跳过：${meta.stem.slice(0, 30)}`, 'warn');
        continue;
      }
      const existingKey = meta.qid;
      const payload = { stem: meta.stem, type: meta.type, options: meta.options, context: document.title };
      const ans = await bridge({ type: 'solve', question: payload });
      if (!runtime.control.running) return { ...result, stopped: true };
      if (ans && ans.found) {
        const applied = applyAnswerToContainer({ qid: meta.qid, letters: ans.letters, texts: ans.texts });
        const ok = Boolean(applied && applied.ok);
        result.answered++;
        bridge({
          type: 'questionResult',
          stem: meta.stem,
          type: meta.type,
          sourceLabel: ans.sourceLabel,
          letters: ans.letters,
          texts: ans.texts,
          found: true,
          note: ans.note || '',
          trace: ans.trace || [],
          status: ok ? (opts.autoSubmit ? '已填入（待提交）' : '已填入（未提交）') : `填入失败：${applied?.reason || ''}`
        });
      } else {
        result.skipped++;
        bridge({
          type: 'questionResult',
          stem: meta.stem,
          type: meta.type,
          sourceLabel: ans?.sourceLabel || '无',
          letters: [],
          texts: [],
          found: false,
          status: `未找到答案${ans?.error ? `：${ans.error}` : ''}`,
          trace: ans?.trace || []
        });
      }
      if (opts.questionDelayMs) await cancellableSleep(opts.questionDelayMs);
      else await cancellableSleep(runtime.control.questionDelayMs);
    }

    if (opts.autoSubmit && !isExamPage() && runtime.control.running) {
      const btn = findActionButton('submit');
      if (btn) {
        btn.click();
        result.submitted = true;
        sendLog('已按配置点击提交按钮（未开启自动交卷）', 'warn');
      } else {
        const saveBtn = findActionButton('save');
        if (saveBtn) saveBtn.click();
        result.unsubmitted = true;
        sendLog('未找到提交按钮，答案已填入页面', 'warn');
      }
    } else {
      result.unsubmitted = true;
    }
    return result;
  }

  function inspectPage() {
    const videos = [...document.querySelectorAll('video')].filter((v) => v);
    const metas = extractAllMeta();
    const chapterCandidates = [...document.querySelectorAll('.chapter-item, .chapterList li, [data-job-id]')].filter(isVisible);
    const chapters = chapterCandidates.map((el, idx) => {
      const jobId = el.getAttribute('data-job-id') || el.getAttribute('jobid') || `idx_${idx}`;
      const title = (el.getAttribute('data-title') || el.innerText || '').trim().slice(0, 80);
      const cls = el.className || '';
      const done = /done|finish|isPassed|complete/i.test(cls) || Boolean(el.querySelector('.job-icon.done, .isPassed, .finish')) || el.getAttribute('data-completed') === 'true';
      return { index: idx, id: jobId, title, completed: done };
    });
    runtime.lastJobElements = chapterCandidates;

    const kind = videos.length ? 'video' : metas.length ? 'quiz' : chapters.length ? 'chapter-list' : document.querySelector('iframe') ? 'chapter-page' : 'unknown';
    return {
      url: location.href,
      title: document.title,
      frameTop: window === window.top,
      kind,
      hasVideo: videos.length > 0,
      videoDuration: videos[0] ? durationOf(videos[0]) : 0,
      videoCurrentTime: videos[0] && nativeGetCT ? nativeGetCT.call(videos[0]) : 0,
      questionCount: metas.length,
      encryptedCount: metas.filter((m) => m.encrypted).length,
      jobs: chapters.slice(0, 100),
      hasCaptcha: hasCaptchaVisible(),
      heartbeatCount: runtime.heartbeat.count,
      isExam: isExamPage()
    };
  }

  async function runVideoTask(opts = {}) {
    const videos = [...document.querySelectorAll('video')];
    if (!videos.length) return { ok: false, reason: '当前 frame 没有 video 元素' };
    const video = videos[0];
    const st = getVideoState(video);
    const dur = durationOf(video) || st.duration || opts.duration || 0;
    st.duration = dur;
    st.factor = runtime.control.speedFactor || opts.speedFactor || 2;
    st.virtualTime = nativeGetCT ? Math.max(st.virtualTime, nativeGetCT.call(video) || 0) : 0;
    st.lastTick = performance.now();
    st.finished = false;
    st.active = true;
    st.playing = true;

    video.muted = true;
    const safeMode = opts.safeMode !== false;
    try {
      if (nativeSetRate) nativeSetRate.call(video, Math.min(2, Math.max(1, st.factor)));
    } catch {
      // ignore
    }
    try {
      nativeSetCT.call(video, nativeGetCT.call(video) || 0);
    } catch {
      // ignore
    }
    if (safeMode) trySetLowQuality();
    const playPromise = video.play();
    if (playPromise && playPromise.catch) playPromise.catch(() => {});
    sendLog(`开始虚拟时钟刷视频：时长 ${Math.round(dur)}s，倍率 ${st.factor}x（${safeMode ? '防风控模式：低清省流/随机微停顿/鼠标微动' : '标准模式'}，原生心跳上报）`);

    const startedAt = Date.now();
    const maxMs = dur > 0 ? (dur / st.factor) * 1000 + 90000 : 20 * 60 * 1000;
    let popupTried = new Set();
    let lastProgressReport = 0;
    let lastMouseMove = Date.now();
    let nextHumanPause = st.virtualTime + 45 + Math.random() * 25;
    let lastRejectAt = 0;
    let rejectTimes = 0;
    let passed = false;

    while (runtime.control.running) {
      advanceState(video, st);
      const vdur = durationOf(video) || dur || 0;

      if (safeMode) {
        const nowT = Date.now();
        if (nowT - lastMouseMove > 18000) {
          lastMouseMove = nowT;
          document.dispatchEvent(new MouseEvent('mousemove', {
            clientX: 200 + Math.round(Math.random() * 600), clientY: 120 + Math.round(Math.random() * 400), bubbles: true
          }));
        }
        if (vdur > 0 && st.virtualTime >= nextHumanPause && vdur - st.virtualTime > 8) {
          st.playing = false;
          const pauseMs = Math.round(1000 + Math.random() * 1200);
          await cancellableSleep(pauseMs);
          st.lastTick = performance.now();
          st.playing = runtime.control.running;
          nextHumanPause = st.virtualTime + 50 + Math.random() * 30;
          if (!runtime.control.running) continue;
        }
      }

      if (runtime.heartbeat.lastServerRejectAt > lastRejectAt) {
        lastRejectAt = runtime.heartbeat.lastServerRejectAt;
        rejectTimes++;
        if (rejectTimes >= 2) {
          st.active = false;
          st.playing = false;
          try { video.pause(); } catch {}
          return { ok: false, speedRejected: true, reason: `服务端拒绝进度上报：${runtime.heartbeat.lastServerRejectMsg || '进度被服务端驳回'}` };
        }
      }

      // 检查中途弹窗题
      if (metasPopupPresent()) {
        const popKey = document.querySelector('.ans-form, .pop-question, [data-popup-quiz]')?.innerText?.slice(0, 60) || 'popup';
        if (!popupTried.has(popKey)) {
          popupTried.add(popKey);
          sendLog('检测到视频中途弹窗题，尝试自动作答...', 'warn');
          st.playing = false;
          await handlePopupQuiz(opts);
          st.lastTick = performance.now();
          st.playing = true;
          video.play()?.catch?.(() => {});
        }
      }

      if (hasCaptchaVisible()) {
        st.active = false;
        st.playing = false;
        try { video.pause(); } catch {}
        return { ok: false, captcha: true, reason: '出现验证码，已暂停，请人工处理后重新开始' };
      }

      if (vdur > 0 && st.virtualTime >= vdur - 0.3) {
        // 到达末尾：恢复真实位置、派发 ended 事件，让播放器原生完成逻辑接管
        st.virtualTime = vdur;
        st.finished = true;
        st.playing = false;
        try { nativeSetCT.call(video, Math.max(0, vdur - 0.2)); } catch {}
        video.dispatchEvent(new Event('ended'));
        const beforeHb = runtime.heartbeat.count;
        const endWaitStart = Date.now();
        while (Date.now() - endWaitStart < 8000 && runtime.control.running) {
          if (runtime.heartbeat.count > beforeHb) {
            await sleep(1000);
            passed = true;
            break;
          }
          await sleep(300);
        }
        st.active = false;
        if (!runtime.control.running) return { ok: false, stopped: true, reason: '被用户停止' };
        return {
          ok: true,
          reason: passed ? '已完成并收到心跳回执' : '已触发结束事件（未捕获明确心跳回执，请核对进度）',
          elapsedSec: Math.round((Date.now() - startedAt) / 1000),
          heartbeatCount: runtime.heartbeat.count
        };
      }

      if (Date.now() - startedAt > maxMs) {
        st.active = false;
        st.playing = false;
        try { video.pause(); } catch {}
        return { ok: false, reason: '视频任务超时未完成（可能平台按服务端真实时长校验，未加速进度）' };
      }

      if (Date.now() - lastProgressReport > 10000) {
        lastProgressReport = Date.now();
        sendLog(`视频进度 ${Math.round(st.virtualTime)}s / ${Math.round(vdur)}s（心跳 ${runtime.heartbeat.count} 次）`);
      }

      await cancellableSleep(300);
    }

    st.active = false;
    st.playing = false;
    return { ok: false, stopped: true, reason: '已暂停' };
  }

  function metasPopupPresent() {
    const pop = document.querySelector('[data-popup-quiz], .pop-question');
    if (pop && isVisible(pop)) return true;
    const popContainer = document.querySelector('.ans-form .questionLi, .popup-quiz .question-item');
    return Boolean(popContainer && isVisible(popContainer));
  }

  async function handlePopupQuiz(opts) {
    const metas = extractAllMeta();
    for (const meta of metas.slice(0, 5)) {
      if (meta.encrypted) continue;
      const ans = await bridge({ type: 'solve', question: { stem: meta.stem, type: meta.type, options: meta.options, context: document.title + '（视频弹窗题）' } });
      if (ans && ans.found) {
        applyAnswerToContainer({ qid: meta.qid, letters: ans.letters, texts: ans.texts });
        bridge({ type: 'questionResult', stem: meta.stem, type: meta.type, sourceLabel: ans.sourceLabel, letters: ans.letters, texts: ans.texts, found: true, status: '弹窗题已填入' });
      }
    }
    const btns = [...document.querySelectorAll('button, a.btn, input[type="button"]')].filter(isVisible);
    const closeBtn = btns.find((b) => /关闭|确定|继续|提交/.test((b.innerText || b.value || '').trim()) && b.closest('[data-popup-quiz], .pop-question, .popup-quiz, .ans-form'));
    if (closeBtn) {
      closeBtn.click();
      sendLog('弹窗题已作答并点击关闭/继续', 'info');
    }
    await sleep(500);
  }

  async function runDocumentTask(opts = {}) {
    const seconds = opts.docSeconds || runtime.control.docSeconds || 20;
    const target = document.scrollingElement || document.documentElement;
    const maxScroll = Math.max(0, target.scrollHeight - window.innerHeight);
    const steps = 10;
    for (let i = 1; i <= steps; i++) {
      if (!runtime.control.running) return { ok: false, stopped: true };
      window.scrollTo(0, Math.round((maxScroll * i) / steps));
      document.dispatchEvent(new Event('scroll', { bubbles: true }));
      await cancellableSleep((seconds * 1000) / steps);
    }
    return { ok: true };
  }

  function setControl(cfg = {}) {
    Object.assign(runtime.control, cfg);
    for (const st of videoStates.values()) {
      if (cfg.speedFactor) st.factor = cfg.speedFactor;
      if (cfg.running === false) {
        st.playing = false;
        st.active = false;
      }
    }
    return { ...runtime.control };
  }

  function trySetLowQuality() {
    try {
      const vjsMenuBtn = document.querySelector('.videojs-resolution-button, .vjs-resolution-button, [class*="definition"]');
      if (vjsMenuBtn) vjsMenuBtn.click();
      const items = [...document.querySelectorAll('.vjs-resolution-menu li, .vjs-menu li, [class*="resolution"] li, [class*="definition"] li')].filter(isVisible);
      const target = items.find((li) => /流畅|标清|360|P|540/i.test((li.innerText || '') + '') && /流畅|标清|360|540/.test(li.innerText || ''));
      if (target) {
        target.click();
        sendLog(`已切换低清线路：${(target.innerText || '').trim()}`);
      }
    } catch {
      // best effort
    }
  }

  async function runExamTask(opts = {}) {
    const metas = extractAllMeta();
    const result = { total: metas.length, answered: 0, skipped: 0, skippedEncrypted: 0, submitted: false, saved: false };
    if (!metas.length) return result;

    for (const meta of metas) {
      if (!runtime.control.running) return { ...result, stopped: true };
      if (meta.encrypted) {
        result.skipped++;
        result.skippedEncrypted++;
        bridge({ type: 'questionResult', stem: meta.stem, type: meta.type, sourceLabel: '-', letters: [], texts: [], found: false, status: '跳过（字体加密未解）' });
        continue;
      }
      const ans = await bridge({ type: 'solve', question: { stem: meta.stem, type: meta.type, options: meta.options, context: document.title + '（考试）' } });
      if (!runtime.control.running) return { ...result, stopped: true };
      if (ans && ans.found) {
        const applied = applyAnswerToContainer({ qid: meta.qid, letters: ans.letters, texts: ans.texts });
        if (applied && applied.ok) result.answered++;
        else result.skipped++;
        bridge({
          type: 'questionResult', stem: meta.stem, type: meta.type,
          sourceLabel: ans.sourceLabel, letters: ans.letters, texts: ans.texts, found: Boolean(applied && applied.ok),
          note: ans.note || '', trace: ans.trace || [],
          status: applied && applied.ok ? (opts.autoSubmit ? '已填入（待交卷）' : '已填入并保存') : `填入失败：${applied?.reason || ''}`
        });
      } else {
        result.skipped++;
        bridge({ type: 'questionResult', stem: meta.stem, type: meta.type, sourceLabel: ans?.sourceLabel || '无', letters: [], texts: [], found: false, status: '未找到答案' });
      }
      await cancellableSleep(opts.questionDelayMs || runtime.control.questionDelayMs || 600);
    }

    const saveBtn = findActionButton('save');
    if (saveBtn) {
      saveBtn.click();
      result.saved = true;
      await sleep(800);
    }

    if (opts.autoSubmit && runtime.control.running) {
      const btn = findSubmitPaperButton();
      if (btn) {
        btn.click();
        result.submitted = true;
        await sleep(1500);
        sendLog('已触发交卷按钮（请在考试列表核对交卷状态）', 'warn');
      } else {
        sendLog('未找到“交卷”按钮，答案已尝试保存但未交卷', 'warn');
      }
    }
    return result;
  }

  function findSubmitPaperButton() {
    const btns = [...document.querySelectorAll('button, input[type="button"], input[type="submit"], a.btn, a.blueBtn, a.redBtn, div.submit, [class*="btn"]')].filter(isVisible);
    for (const b of btns) {
      const t = (b.innerText || b.value || '').trim();
      if (t.length <= 12 && /^(交卷|交卷并提交|提交试卷|确认交卷)$/.test(t)) return b;
    }
    return null;
  }

  function enterExam() {
    const btns = [...document.querySelectorAll('button, a, input[type="button"], span')].filter(isVisible);
    for (const b of btns) {
      const t = (b.innerText || b.value || '').trim();
      if (t.length <= 10 && /^(开始考试|进入考试|继续考试|继续答题|立即考试|去考试)$/.test(t)) {
        b.click();
        return true;
      }
    }
    return false;
  }

  function closeModal() {
    const containers = [...document.querySelectorAll('.layui-layer, [class*="modal"], [class*="dialog"], .ans-modal')].filter(isVisible);
    for (const c of containers) {
      const closeBtn = [...c.querySelectorAll('.layui-layer-close, .layui-layer-close1, .layui-layer-close2, [class*="close"], a.close')].find(isVisible);
      if (closeBtn) {
        closeBtn.click();
        return true;
      }
    }
    return false;
  }

  function getQuestionSamples(limit = 8) {
    return extractAllMeta()
      .filter((m) => !m.encrypted && m.stem && (m.options.length || m.type === 'fill'))
      .slice(0, limit)
      .map((m) => ({ stem: m.stem, type: m.type, options: m.options, context: document.title }));
  }

  function nextExamPage() {
    const btns = [...document.querySelectorAll('button, a, input[type="button"], li')].filter(isVisible);
    for (const b of btns) {
      const t = (b.innerText || b.value || '').trim();
      if (t.length <= 8 && /^(下一页|下页)$/.test(t) && !/disabled/.test(b.className || '')) {
        b.click();
        return true;
      }
    }
    return false;
  }

  window.__cxAgent = {
    inspect: inspectPage,
    runVideoTask,
    runQuizTask,
    runExamTask,
    getQuestionSamples,
    nextExamPage,
    enterExam,
    closeModal,
    runDocumentTask,
    setControl,
    clickJob(index) {
      const el = runtime.lastJobElements[index];
      if (!el) return false;
      const clickable = el.querySelector('a') || el;
      clickable.click();
      return true;
    },
    submitWork() {
      const btn = findActionButton('submit');
      if (btn) { btn.click(); return true; }
      const save = findActionButton('save');
      if (save) { save.click(); return 'saved'; }
      return false;
    }
  };
})();
