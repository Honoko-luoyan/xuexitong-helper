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

  const mediaStates = new Map();
  const runtime = {
    control: { running: false, speedFactor: 2, questionDelayMs: 600 },
    lastJobElements: [],
    heartbeat: { count: 0, okCount: 0, failCount: 0, lastUrl: '', lastSummary: '', lastServerRejectAt: 0, lastServerRejectMsg: '' }
  };

  function bridge(msg) {
    try {
      if (typeof window.__cxBridge === 'function') return window.__cxBridge(msg);
    } catch {
      // ignore bridge errors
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

  // ---------------- 虚拟时钟（视频与音频通用，HTMLMediaElement） ----------------
  function getMediaState(el) {
    let st = mediaStates.get(el);
    if (!st) {
      st = {
        virtualTime: nativeGetCT ? nativeGetCT.call(el) || 0 : 0,
        lastTick: performance.now(),
        factor: runtime.control.speedFactor,
        active: false,
        playing: false,
        finished: false
      };
      mediaStates.set(el, st);
    }
    return st;
  }

  function durationOf(el) {
    const d = Number(el.duration);
    return Number.isFinite(d) && d > 0 ? d : 0;
  }

  function advanceState(el, st) {
    const now = performance.now();
    const dt = Math.max(0, (now - st.lastTick) / 1000);
    st.lastTick = now;
    const dur = durationOf(el) || st.duration || 0;
    if (st.active && st.playing && !st.finished) {
      st.virtualTime += dt * st.factor;
      if (dur > 0 && st.virtualTime >= dur - 0.15) st.virtualTime = dur;
    }
  }

  if (mediaProto && nativeGetCT && nativeSetCT) {
    Object.defineProperty(mediaProto, 'currentTime', {
      configurable: true,
      get() {
        const st = mediaStates.get(this);
        if (st && st.active) {
          advanceState(this, st);
          return st.virtualTime;
        }
        return nativeGetCT.call(this);
      },
      set(val) {
        const st = mediaStates.get(this);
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
          const st = mediaStates.get(this);
          return st && st.active ? 1 : nativeGetRate.call(this);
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
          const st = mediaStates.get(this);
          return st && st.active ? (st.finished ? true : !st.playing) : nativeGetPaused.call(this);
        }
      });
    }

    if (nativeGetEnded) {
      Object.defineProperty(mediaProto, 'ended', {
        configurable: true,
        get() {
          const st = mediaStates.get(this);
          return st && st.active ? st.finished : nativeGetEnded.call(this);
        }
      });
    }

    setInterval(() => {
      for (const [el, st] of mediaStates) {
        if (!document.documentElement.contains(el)) {
          mediaStates.delete(el);
          continue;
        }
        if (st.active) {
          advanceState(el, st);
          el.dispatchEvent(new Event('timeupdate'));
        }
      }
    }, 400);
  }

  // ---------------- 心跳观测 ----------------
  function isProgressUrl(url) {
    const u = String(url || '');
    if (!u) return false;
    return /multimedia\/log|multimedia\/status|\/mock\/heartbeat|musing|log\/\?/.test(u) ||
      (u.includes('jobid=') && (u.includes('time') || u.includes('status') || u.includes('log')));
  }

  function inspectHeartbeatPayload(url, status, ok, responseText) {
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
        if (j.status === 0 || j.retcode === -1 || j.success === false || j.code === -1 || j.error) hasError = true;
        if (j.msg && (j.status === 0 || j.success === false)) {
          runtime.heartbeat.lastServerRejectAt = Date.now();
          runtime.heartbeat.lastServerRejectMsg = String(j.msg).slice(0, 80);
        }
        if (j.isPassed === true || j.isPassed === 1) bridge({ type: 'videoPassed', isPassed: true });
      } catch {
        // non-JSON
      }
    }
    runtime.heartbeat.lastSummary = summary;
    bridge({ type: 'heartbeat', count: runtime.heartbeat.count, ok, hasError, url: runtime.heartbeat.lastUrl, summary });
    if (hasError) bridge({ type: 'heartbeatError', summary });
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
        this.addEventListener('loadend', () => {
          let txt = '';
          try {
            if (this.responseType === '' || this.responseType === 'text') txt = String(this.responseText || '');
          } catch { txt = ''; }
          inspectHeartbeatPayload(reqUrl, this.status, this.status >= 200 && this.status < 300, txt);
        });
      }
      return origSend.apply(this, arguments);
    };
  } catch { /* ignore */ }

  try {
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const p = origFetch.apply(this, arguments);
      if (isProgressUrl(url)) {
        p.then((resp) => {
          try {
            resp.clone().text().then((txt) => inspectHeartbeatPayload(url, resp.status, resp.ok, txt)).catch(() => {});
          } catch { /* ignore */ }
        }).catch((err) => bridge({ type: 'heartbeatError', summary: `请求网络错误: ${err.message}` }));
      }
      return p;
    };
  } catch { /* ignore */ }

  // ---------------- DOM 工具与真实超星题型识别 ----------------
  function isVisible(el) {
    if (!el) return false;
    if (el.offsetParent !== null) return true;
    return el.getClientRects().length > 0;
  }

  function cleanOptText(t) {
    return String(t || '')
      .replace(/\s+/g, ' ')
      .replace(/^\s*[A-Z]\s*[.、．:：]\s*/i, '')
      .replace(/\s*选择\s*$/g, '')
      .trim();
  }

  function cleanStemText(s) {
    return String(s || '')
      .replace(/\r|\t/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\d+[。、.]\s*/g, '')
      .replace(/^【[^】]{1,10}】\s*/g, '')
      .replace(/^\[[^\]]{1,8}\]\s*/g, '')
      .replace(/（[^（）]{0,10}题）\s*/g, '')
      .replace(/（\d+(?:\.\d+)?分）/g, '')
      .replace(/\(\d+(?:\.\d+)?分\)/g, '')
      .replace(/\([\s\S]{0,12}?题,\s*\d+(?:\.\d+)?分\)/g, '')
      .replace(/[[(【（](?:..题|名词解释|完形填空|阅读理解)[\])】）]/g, '')
      .trim();
  }

  function isFontEncrypted(text) {
    if (!text) return false;
    const chars = Array.from(text.replace(/\s+/g, ''));
    if (chars.length < 4) return false;
    let weird = 0;
    for (const ch of chars) {
      const cp = ch.codePointAt(0);
      const isCommon = (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x20 && cp <= 0x7e) ||
        (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff00 && cp <= 0xffef);
      if (!isCommon || (cp >= 0xe000 && cp <= 0xf8ff) || cp === 0xfffd) weird++;
    }
    return weird / chars.length > 0.35;
  }

  function mapTypeCode(code) {
    const s = String(code).trim();
    if (s === '0' || s === 'single') return 'single';
    if (s === '1' || s === 'multiple') return 'multiple';
    if (s === '2' || s === 'fill' || s === 'completion') return 'fill';
    if (s === '3' || s === 'judge' || s === 'judgement') return 'judge';
    if (s === '4' || s === 'essay' || s === 'shortanswer') return 'essay';
    if (/单/.test(s)) return 'single';
    if (/多/.test(s)) return 'multiple';
    if (/判/.test(s)) return 'judge';
    if (/填/.test(s)) return 'fill';
    if (/简|论述|名词/.test(s)) return 'essay';
    return s || '';
  }

  const Q_SELECTORS = [
    '.singleQuesId', '.question-item', '.questionLi', '.examQuestion', '.quesLi', '.topic',
    'div[id^="questionDiv_"]', '.work-question-item', 'div[id^="question_"]'
  ];

  function collectQuestionContainers() {
    const set = new Set();
    for (const sel of Q_SELECTORS) {
      document.querySelectorAll(sel).forEach((el) => set.add(el));
    }
    const all = [...set].filter(isVisible);
    const outer = all.filter((el) => !all.some((other) => other !== el && el.contains(other)));
    const timuOnly = [...document.querySelectorAll('.TiMu')].filter((el) => {
      if (!isVisible(el)) return false;
      if (outer.some((o) => o.contains(el) || el.contains(o))) return false;
      return ![...document.querySelectorAll('.TiMu')].some((o) => o !== el && o.contains(el));
    });
    return [...outer, ...timuOnly];
  }

  function isOptChecked(optMeta) {
    if (optMeta.input && (optMeta.input.checked || optMeta.input.getAttribute('checked') === 'checked')) return true;
    const els = [optMeta.el, optMeta.rowEl, optMeta.input && optMeta.input.parentElement].filter(Boolean);
    for (const el of els) {
      if (el.getAttribute && el.getAttribute('aria-checked') === 'true') return true;
      if (el.querySelector && el.querySelector('[aria-checked="true"]')) return true;
      const cls = el.className || '';
      if (/selected|active|checked|on\b/.test(cls) && optMeta.noInput) return true;
    }
    return false;
  }

  function parseContainerMeta(container, index) {
    if (!container.getAttribute('data-cx-qid')) {
      container.setAttribute('data-cx-qid', `q_${index}_${Math.random().toString(36).slice(2, 7)}`);
    }
    const qid = container.getAttribute('data-cx-qid');

    // 题型优先读超星隐藏 input[id^="answertype"]
    let type = '';
    const typeInput = container.querySelector('input[id^="answertype"], input[name^="type"]');
    if (typeInput && typeInput.value !== '') type = mapTypeCode(typeInput.value);
    if (!type) type = mapTypeCode(container.getAttribute('data-qtype') || container.dataset?.type || '');

    // 选项：1. radio/checkbox（兼容自定义隐藏 input 配 label 的情况，不强制 input 自身可见）
    let optionObjs = [];
    const inputs = [...container.querySelectorAll('input[type="radio"], input[type="checkbox"]')]
      .filter((inp) => inp.type !== 'hidden');
    if (inputs.length) {
      optionObjs = inputs.map((inp, idx) => {
        let labelEl = inp.closest('label');
        if (!labelEl && inp.id) {
          labelEl = [...document.querySelectorAll('label')].find((l) => l.htmlFor === inp.id && container.contains(l)) || null;
        }
        const rowEl = inp.closest('li') || labelEl || inp.parentElement;
        if (!labelEl) labelEl = rowEl || inp.parentElement;
        const raw = labelEl ? (labelEl.innerText || labelEl.textContent) : '';
        return { text: cleanOptText(raw), letter: String.fromCharCode(65 + idx), input: inp, el: labelEl || inp, rowEl };
      }).filter((o) => o.text);
    }

    if (!optionObjs.length) {
      // 2. 超星真实卡片无 input 的 ul li 结构（.after / label:not(.before)）
      const uls = [...container.querySelectorAll('ul')].filter((u) => u.querySelectorAll('li').length >= 2 && isVisible(u));
      const ul = uls.find((u) => !uls.some((other) => other !== u && u.contains(other))) || uls[0];
      if (ul) {
        const lis = [...ul.children].filter((el) => el.tagName === 'LI');
        optionObjs = lis.map((li, idx) => {
          const after = li.querySelector('.after');
          const label = li.querySelector('label:not(.before)') || li.querySelector('label');
          const anchor = li.querySelector('a');
          const textEl = after || label || anchor || li;
          const clickEl = li.querySelector('label a, a, label, .after') || li;
          return { text: cleanOptText(textEl.innerText || textEl.textContent), letter: String.fromCharCode(65 + idx), input: null, el: clickEl, rowEl: li, noInput: true };
        }).filter((o) => o.text);
      }
    }

    if (!optionObjs.length) {
      // 3. 兜底自定义 .option 结构
      const cand = [...container.querySelectorAll('.option, .answer-option, [data-option-index]')].filter(isVisible);
      const uniq = cand.filter((el) => !cand.some((o) => o !== el && el.contains(o)));
      optionObjs = uniq.map((el, idx) => ({ text: cleanOptText(el.innerText || el.textContent), letter: String.fromCharCode(65 + idx), input: null, el, rowEl: el, noInput: true }));
    }

    // 填空与简答输入：input text / textarea / 富文本 iframe
    const textInputs = [...container.querySelectorAll('input[type="text"]')].filter((el) => !el.readOnly);
    const textareas = [...container.querySelectorAll('textarea')];
    const richIframes = [...container.querySelectorAll('iframe')].filter((f) => {
      try { return Boolean(f.contentDocument && f.contentDocument.body); } catch { return false; }
    });
    const fillTargets = [
      ...textareas.map((el) => ({ kind: 'field', el })),
      ...textInputs.map((el) => ({ kind: 'field', el }))
    ];
    if (!fillTargets.length) {
      richIframes.forEach((f) => fillTargets.push({ kind: 'iframe', el: f }));
    }

    if (!type) {
      if (inputs.some((i) => i.type === 'checkbox')) type = 'multiple';
      else if (inputs.length) type = 'single';
      else if (fillTargets.length) type = 'fill';
      else if (optionObjs.length === 2) type = 'judge';
      else type = 'single';
    }

    const allText = (container.innerText || '').slice(0, 400);
    if (!type) {
      const tm = allText.match(/(单选题|多选题|判断题|填空题|简答题|单选|多选|判断|填空|简答)/);
      if (tm) type = mapTypeCode(tm[1]);
    }
    if (optionObjs.length === 2) {
      const txts = optionObjs.map((o) => o.text.replace(/[.、\s]/g, '')).join('|');
      if (/^(正确\|错误|对\|错|是\|否|√\|×|True\|False|true\|false)$/.test(txts) && type !== 'essay') type = 'judge';
    }

    let rawStem = '';
    const stemSelectors = ['.Zy_TItle .clearfix', '.Zy_TItle', '[data-role="stem"]', '.stem', '.question-stem', '.qtContent', '.tiMuContent', '.q-title', '.topic-title'];
    for (const s of stemSelectors) {
      const el = container.querySelector(s);
      if (el) {
        rawStem = (el.innerText || el.textContent || '').trim();
        if (rawStem) break;
      }
    }
    if (!rawStem) {
      const clone = container.cloneNode(true);
      clone.querySelectorAll('input, button, textarea, li, label, ul, .option, iframe').forEach((n) => n.remove());
      rawStem = (clone.innerText || clone.textContent || '').trim();
    }
    const stem = cleanStemText(rawStem);
    const options = optionObjs.map((o) => o.text);

    return {
      qid, type: type || 'single', stem, options,
      encrypted: isFontEncrypted(stem),
      optionObjs, fillTargets,
      hasImages: Boolean(container.querySelector('img'))
    };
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
    if (isOptChecked(optMeta)) return true;
    // 优先点击 label / 可点击容器（超星常用 label 包裹）
    const clickTargets = [optMeta.el, optMeta.rowEl, optMeta.input].filter(Boolean);
    for (const t of clickTargets) {
      try {
        t.click();
      } catch { /* ignore */ }
      if (isOptChecked(optMeta)) break;
    }
    if (!isOptChecked(optMeta) && optMeta.input) {
      try { optMeta.input.click(); } catch { /* ignore */ }
      optMeta.input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return isOptChecked(optMeta);
  }

  function applyAnswerToContainer(item) {
    const containers = collectQuestionContainers();
    let container = containers.find((c) => c.getAttribute('data-cx-qid') === item.qid);
    if (!container) {
      container = document.querySelector(`[data-cx-qid="${item.qid}"]`);
    }
    if (!container) return { ok: false, reason: '找不到题目容器' };
    const meta = parseContainerMeta(container, 0);

    if (meta.type === 'fill' || meta.type === 'essay') {
      const texts = (item.texts && item.texts.length ? item.texts : item.letters) || [];
      if (!meta.fillTargets.length || !texts.length) return { ok: false, reason: '填空/简答输入框或答案为空' };
      meta.fillTargets.forEach((t, i) => {
        const val = texts[i] ?? texts[0] ?? '';
        if (t.kind === 'field') nativeSetInputValue(t.el, val);
        else if (t.kind === 'iframe' && t.el.contentDocument) t.el.contentDocument.body.innerHTML = val.replace(/</g, '&lt;');
      });
      // 单题保存按钮
      const saveBtn = container.querySelector('[onclick*="saveQuestion"]');
      if (saveBtn) {
        try { saveBtn.click(); } catch { /* ignore */ }
      }
      return { ok: true };
    }

    let indices = [];
    if (item.letters && item.letters.length) {
      indices = item.letters.map((l) => String(l).trim().toUpperCase().charCodeAt(0) - 65).filter((i) => i >= 0 && i < meta.optionObjs.length);
    } else if (item.texts && item.texts.length) {
      for (const t of item.texts) {
        const nt = String(t).replace(/\s/g, '');
        const found = meta.optionObjs.findIndex((o) => o.text.replace(/\s/g, '') === nt || o.text.replace(/\s/g, '').includes(nt));
        if (found >= 0) indices.push(found);
      }
    }
    indices = [...new Set(indices)];
    if (!indices.length) return { ok: false, reason: '选项索引无法匹配' };

    let okCount = 0;
    for (const i of indices) {
      if (clickOption(meta.optionObjs[i])) okCount++;
    }
    return { ok: okCount > 0, appliedLetters: indices.map((i) => String.fromCharCode(65 + i)), okCount };
  }

  function hasCaptchaVisible() {
    const selectors = ['#captcha', '.verifybox', '.geetest_panel', '.geetest_widget', 'iframe[src*="captcha"]', '#captcha-iframe', '#verifyBox'];
    for (const s of selectors) {
      const el = document.querySelector(s);
      if (el && isVisible(el)) return true;
    }
    return false;
  }

  function isExamPage() {
    return /exam\/test|reVersionTestStart|examTest|exam\/preview/i.test(location.href);
  }

  function isQuizCompletedPage() {
    return Boolean(document.querySelector('.testTit_status.testTit_status_complete')) ||
      Boolean(document.querySelector('.testTit_status_complete')) ||
      /\/work\/view|\/work\/record-detail/i.test(location.href);
  }

  function findVisibleButtonByText(patterns) {
    const els = [...document.querySelectorAll('button, input[type="button"], input[type="submit"], a, div, span')].filter(isVisible);
    for (const b of els) {
      // 排除包含大量子元素的大容器
      if (b.querySelector('button, table, form, ul')) continue;
      const text = (b.innerText || b.value || '').trim();
      if (text.length > 14) continue;
      for (const re of patterns) {
        if (re.test(text)) return b;
      }
    }
    return null;
  }

  async function nativeSubmitQuiz() {
    // 优先使用超星原生全局提交函数（OCS 同款）
    if (typeof window.btnBlueSubmit === 'function') {
      window.btnBlueSubmit();
      await sleep(1800);
      try {
        if (typeof window.submitCheckTimes === 'function') window.submitCheckTimes();
      } catch { /* ignore */ }
      try {
        if (window.top && window.top.jQuery) window.top.jQuery('#workpop').hide();
        const wp = document.querySelector('#workpop');
        if (wp) wp.style.display = 'none';
      } catch { /* ignore */ }
      await sleep(2000);
      return true;
    }
    const btn = findVisibleButtonByText([/^(提交|提交作业|提交答案)$/]);
    if (btn) {
      btn.click();
      await sleep(800);
      const confirmBtn = findVisibleButtonByText([/^(确定|确认|确认提交)$/]);
      if (confirmBtn && isVisible(confirmBtn)) confirmBtn.click();
      await sleep(1500);
      return true;
    }
    return false;
  }

  async function nativeSaveQuiz() {
    if (typeof window.noSubmit === 'function') {
      try {
        window.noSubmit();
        await sleep(800);
        return true;
      } catch { /* ignore */ }
    }
    const btn = findVisibleButtonByText([/^(保存|暂存|保存答案)$/]);
    if (btn) {
      btn.click();
      await sleep(600);
      return true;
    }
    return false;
  }

  async function runQuizTask(opts = {}) {
    if (isQuizCompletedPage()) {
      return { total: 0, answered: 0, skipped: 0, alreadyCompleted: true, unsubmitted: false };
    }
    const metas = extractAllMeta();
    const result = { total: metas.length, answered: 0, skipped: 0, unsubmitted: false, submitted: false };
    if (!metas.length) return result;

    for (const meta of metas) {
      if (!runtime.control.running) return { ...result, stopped: true };
      if (meta.encrypted) {
        result.skipped++;
        bridge({ type: 'questionResult', stem: meta.stem || '(加密题干)', type: meta.type, sourceLabel: '-', letters: [], texts: [], found: false, status: '跳过（字体加密未解）' });
        continue;
      }
      if (!meta.stem || meta.stem.length < 2) {
        result.skipped++;
        continue;
      }
      const payload = { stem: meta.stem, type: meta.type, options: meta.options, context: document.title };
      const ans = await bridge({ type: 'solve', question: payload });
      if (!runtime.control.running) return { ...result, stopped: true };
      if (ans && ans.found) {
        const applied = applyAnswerToContainer({ qid: meta.qid, letters: ans.letters, texts: ans.texts });
        const ok = Boolean(applied && applied.ok);
        if (ok) result.answered++;
        else result.skipped++;
        bridge({
          type: 'questionResult', stem: meta.stem, type: meta.type,
          sourceLabel: ans.sourceLabel, letters: ans.letters, texts: ans.texts, found: ok,
          note: ans.note || '', trace: ans.trace || [],
          status: ok ? (opts.autoSubmit ? '已填入（待提交）' : '已填入并保存') : `填入失败：${applied?.reason || ''}`
        });
      } else {
        result.skipped++;
        bridge({
          type: 'questionResult', stem: meta.stem, type: meta.type,
          sourceLabel: ans?.sourceLabel || '无', letters: [], texts: [], found: false,
          status: `未找到答案${ans?.error ? `：${ans.error}` : ''}`, trace: ans?.trace || []
        });
      }
      await cancellableSleep(opts.questionDelayMs || runtime.control.questionDelayMs || 600);
    }

    if (!runtime.control.running) return { ...result, stopped: true };
    if (opts.autoSubmit && !isExamPage()) {
      const ok = await nativeSubmitQuiz();
      result.submitted = ok;
      result.unsubmitted = !ok;
      if (isQuizCompletedPage()) result.submitVerified = true;
      bridge({ type: 'log', level: ok ? 'info' : 'warn', text: ok ? '已执行原生提交（btnBlueSubmit + submitCheckTimes）' : '未找到提交按钮/函数，答案已填入页面' });
    } else {
      result.unsubmitted = true;
      await nativeSaveQuiz();
      result.saved = true;
    }
    return result;
  }

  function inspectPage() {
    const videos = [...document.querySelectorAll('video, audio')];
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

    const kind = videos.length ? 'video' : metas.length ? (isExamPage() ? 'exam' : 'quiz') : chapters.length ? 'chapter-list' : document.querySelector('iframe') ? 'chapter-page' : 'unknown';
    const unFinishInput = document.querySelector('input.jobUnfinishCount');
    return {
      url: location.href,
      title: document.title,
      frameTop: window === window.top,
      kind,
      hasVideo: videos.length > 0,
      videoDuration: videos[0] ? durationOf(videos[0]) : 0,
      videoCurrentTime: videos[0] && nativeGetCT ? nativeGetCT.call(videos[0]) : 0,
      questionCount: metas.length,
      quizCompleted: isQuizCompletedPage(),
      unFinishCount: unFinishInput ? Number(unFinishInput.value) : null,
      jobs: chapters.slice(0, 100),
      hasCaptcha: hasCaptchaVisible(),
      heartbeatCount: runtime.heartbeat.count,
      isExam: isExamPage(),
      hasReader: Boolean(document.querySelector('#img.imglook, .swiper-container, #hyperlink, [id*="reader"]'))
    };
  }

  // ---------------- 视频内嵌答题处理（.ans-videoquiz） ----------------
  async function handleVideoEmbeddedQuiz(opts) {
    // 1. 先处理超星新版弹窗结构
    if (metasPopupPresent()) {
      sendLog('检测到视频中途弹窗题，尝试自动作答...', 'warn');
      await handlePopupQuiz(opts);
      return;
    }
    // 2. 处理超星 .ans-videoquiz 内嵌题（带 #videoquiz-submit）
    const vq = document.querySelector('.ans-videoquiz');
    if (vq) {
      const labels = [...vq.querySelectorAll('.ans-videoquiz-opt label, label')].filter(isVisible);
      const submit = document.querySelector('#videoquiz-submit');
      if (labels.length && submit) {
        labels[0].click();
        submit.click();
        await sleep(800);
      }
      const container = document.querySelector('#video .ans-videoquiz, .ans-videoquiz');
      if (container) container.style.display = 'none';
      document.querySelectorAll('.x-component-default').forEach((el) => { el.style.display = 'none'; });
    }
  }

  function metasPopupPresent() {
    const pop = document.querySelector('[data-popup-quiz], .pop-question');
    if (pop && isVisible(pop)) return true;
    const popContainer = document.querySelector('.ans-form .questionLi, .popup-quiz .question-item');
    if (popContainer && isVisible(popContainer)) return true;
    const vq = document.querySelector('.ans-videoquiz #videoquiz-submit');
    return Boolean(vq && isVisible(vq));
  }

  async function handlePopupQuiz(opts) {
    if (document.querySelector('.ans-videoquiz #videoquiz-submit')) {
      const labels = [...document.querySelectorAll('.ans-videoquiz-opt label, .ans-videoquiz label')].filter(isVisible);
      if (labels.length) labels[0].click();
      const s = document.querySelector('#videoquiz-submit');
      if (s) s.click();
      await sleep(600);
      return;
    }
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
    if (closeBtn) closeBtn.click();
    await sleep(500);
  }

  // ---------------- 视频 / 音频虚拟时钟任务 ----------------
  async function runVideoTask(opts = {}) {
    const medias = [...document.querySelectorAll('video, audio')];
    if (!medias.length) return { ok: false, reason: '当前 frame 没有音视频元素' };
    const video = medias[0];
    const st = getMediaState(video);
    const dur = durationOf(video) || st.duration || opts.duration || 0;
    st.duration = dur;
    st.factor = opts.speedFactor || runtime.control.speedFactor || 2;
    st.virtualTime = nativeGetCT ? Math.max(st.virtualTime, nativeGetCT.call(video) || 0) : 0;
    st.lastTick = performance.now();
    st.finished = false;
    st.active = true;
    st.playing = true;

    video.muted = true;
    const safeMode = opts.safeMode !== false;
    try {
      if (nativeSetRate) nativeSetRate.call(video, Math.min(2, Math.max(1, st.factor)));
      nativeSetCT.call(video, nativeGetCT.call(video) || 0);
    } catch { /* ignore */ }
    if (safeMode) trySetLowQuality();
    const playPromise = video.play();
    if (playPromise && playPromise.catch) playPromise.catch(() => {});
    sendLog(`开始虚拟时钟刷音视频：时长 ${Math.round(dur)}s，倍率 ${st.factor}x（${safeMode ? '防风控智能模式' : '标准模式'}，原生心跳上报）`);

    const startedAt = Date.now();
    const maxMs = dur > 0 ? (dur / st.factor) * 1000 + 90000 : 20 * 60 * 1000;
    const popupTried = new Set();
    let lastProgressReport = 0;
    let lastMouseMove = Date.now();
    let nextHumanPause = st.virtualTime + 45 + Math.random() * 25;
    let lastRejectAt = 0;
    let rejectTimes = 0;

    while (runtime.control.running) {
      advanceState(video, st);
      const vdur = durationOf(video) || dur || 0;

      if (safeMode) {
        const nowT = Date.now();
        if (nowT - lastMouseMove > 18000) {
          lastMouseMove = nowT;
          document.dispatchEvent(new MouseEvent('mousemove', { clientX: 200 + Math.round(Math.random() * 600), clientY: 120 + Math.round(Math.random() * 400), bubbles: true }));
        }
        if (vdur > 0 && st.virtualTime >= nextHumanPause && vdur - st.virtualTime > 8) {
          st.playing = false;
          await cancellableSleep(Math.round(1000 + Math.random() * 1200));
          st.lastTick = performance.now();
          st.playing = runtime.control.running;
          nextHumanPause = st.virtualTime + 50 + Math.random() * 30;
          if (!runtime.control.running) continue;
        }
      }

      if (metasPopupPresent()) {
        const popKey = (document.querySelector('.ans-videoquiz, [data-popup-quiz], .pop-question')?.innerText || 'popup').slice(0, 60);
        if (!popupTried.has(popKey)) {
          popupTried.add(popKey);
          st.playing = false;
          await handleVideoEmbeddedQuiz(opts);
          st.lastTick = performance.now();
          st.playing = true;
          video.play()?.catch?.(() => {});
        }
      }

      if (hasCaptchaVisible()) {
        st.active = false;
        st.playing = false;
        try { video.pause(); } catch { /* ignore */ }
        return { ok: false, captcha: true, reason: '出现验证码，已暂停，请人工处理后重新开始' };
      }

      if (runtime.heartbeat.lastServerRejectAt > lastRejectAt) {
        lastRejectAt = runtime.heartbeat.lastServerRejectAt;
        rejectTimes++;
        if (rejectTimes >= 2) {
          st.active = false;
          st.playing = false;
          return { ok: false, speedRejected: true, reason: `服务端拒绝进度上报：${runtime.heartbeat.lastServerRejectMsg || '进度被驳回'}` };
        }
      }

      if (vdur > 0 && st.virtualTime >= vdur - 0.3) {
        st.virtualTime = vdur;
        st.finished = true;
        st.playing = false;
        try { nativeSetCT.call(video, Math.max(0, vdur - 0.2)); } catch { /* ignore */ }
        video.dispatchEvent(new Event('ended'));
        const beforeHb = runtime.heartbeat.count;
        const endWaitStart = Date.now();
        while (Date.now() - endWaitStart < 8000 && runtime.control.running) {
          if (runtime.heartbeat.count > beforeHb) {
            await sleep(1000);
            st.active = false;
            return { ok: true, reason: '已完成并收到心跳回执', elapsedSec: Math.round((Date.now() - startedAt) / 1000), heartbeatCount: runtime.heartbeat.count };
          }
          await sleep(300);
        }
        st.active = false;
        if (!runtime.control.running) return { ok: false, stopped: true, reason: '被用户停止' };
        return { ok: true, reason: '已触发结束事件（未捕获明确心跳回执）', elapsedSec: Math.round((Date.now() - startedAt) / 1000), heartbeatCount: runtime.heartbeat.count };
      }

      if (Date.now() - startedAt > maxMs) {
        st.active = false;
        st.playing = false;
        return { ok: false, reason: '音视频任务超时未完成（平台可能按真实时长校验）' };
      }

      if (Date.now() - lastProgressReport > 10000) {
        lastProgressReport = Date.now();
        sendLog(`音视频进度 ${Math.round(st.virtualTime)}s / ${Math.round(vdur)}s（心跳 ${runtime.heartbeat.count} 次）`);
      }

      await cancellableSleep(300);
    }

    st.active = false;
    st.playing = false;
    return { ok: false, stopped: true, reason: '已暂停' };
  }

  function trySetLowQuality() {
    try {
      const vjsMenuBtn = document.querySelector('.videojs-resolution-button, .vjs-resolution-button, [class*="definition"]');
      if (vjsMenuBtn) vjsMenuBtn.click();
      const items = [...document.querySelectorAll('.vjs-resolution-menu li, .vjs-menu li, [class*="resolution"] li')].filter(isVisible);
      const target = items.find((li) => /流畅|标清|360|540/.test(li.innerText || ''));
      if (target) target.click();
    } catch { /* ignore */ }
  }

  // ---------------- 阅读/PPT 原生完成函数 finishJob ----------------
  async function callFinishJob() {
    let called = false;
    try {
      if (typeof window.finishJob === 'function') {
        window.finishJob();
        called = true;
      }
      // 部分阅读页暴露 readweb / reader 对象，尝试跳末页触发阅读完成
      if (!called && typeof window.readweb !== 'undefined' && window.readweb && typeof window.readweb.goto === 'function') {
        const pages = document.querySelectorAll('#pagejump option').length;
        if (pages > 1) window.readweb.goto(pages);
        called = true;
      }
    } catch (err) {
      sendLog(`调用原生 finishJob 异常：${err.message}`, 'warn');
    }
    return called;
  }

  async function simulateDocJobOnce(jobid) {
    const candidates = [];
    if (jobid) {
      const safeId = String(jobid).replace(/"/g, '');
      document.querySelectorAll(`[jobid="${safeId}"], [data-jobid="${safeId}"], [job="${safeId}"]`).forEach((el) => { if (isVisible(el)) candidates.push(el); });
    }
    if (!candidates.length) {
      document.querySelectorAll('.ans-job-icon, .job-icon, [data-role="job-icon"]').forEach((el) => {
        if (isVisible(el) && !el.closest('.isPassed')) candidates.push(el);
      });
    }
    const target = candidates[0];
    if (target) target.click();
    await sleep(1100);

    const fj = await callFinishJob();
    // 若本 frame 没有 finishJob，在弹出的文档区域里点按一次
    const modals = [...document.querySelectorAll('.layui-layer, [class*="modal"], [class*="dialog"], .ans-modal')].filter(isVisible);
    if (modals.length) {
      const body = modals[0].querySelector('.layui-layer-content, .modal-body, iframe, .document') || modals[0];
      body.click();
    }
    await sleep(500);
    closeModal();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return { clicked: Boolean(target), exited: true, finishJobCalled: fj };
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

  async function runDocumentTask(opts = {}) {
    const secs = opts.docSeconds || 3;
    const fj = await callFinishJob();
    await sleep(secs * 1000);
    return { ok: true, finishJobCalled: fj };
  }

  // ---------------- 考试作答 ----------------
  function findSubmitPaperButton() {
    const btns = [...document.querySelectorAll('button, input[type="button"], input[type="submit"], a.btn, a.blueBtn, a.redBtn, div.submit')].filter(isVisible);
    for (const b of btns) {
      const t = (b.innerText || b.value || '').trim();
      if (t.length <= 12 && /^(交卷|交卷并提交|提交试卷|确认交卷)$/.test(t)) return b;
    }
    return null;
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
        bridge({ type: 'questionResult', stem: meta.stem || '(加密)', type: meta.type, sourceLabel: '-', letters: [], texts: [], found: false, status: '跳过（字体加密未解）' });
        continue;
      }
      const ans = await bridge({ type: 'solve', question: { stem: meta.stem, type: meta.type, options: meta.options, context: document.title + '（考试）' } });
      if (!runtime.control.running) return { ...result, stopped: true };
      if (ans && ans.found) {
        const applied = applyAnswerToContainer({ qid: meta.qid, letters: ans.letters, texts: ans.texts });
        const ok = Boolean(applied && applied.ok);
        if (ok) result.answered++; else result.skipped++;
        bridge({ type: 'questionResult', stem: meta.stem, type: meta.type, sourceLabel: ans.sourceLabel, letters: ans.letters, texts: ans.texts, found: ok, trace: ans.trace || [], status: ok ? '已填入' : '填入失败' });
      } else {
        result.skipped++;
        bridge({ type: 'questionResult', stem: meta.stem, type: meta.type, sourceLabel: ans?.sourceLabel || '无', letters: [], texts: [], found: false, status: '未找到答案', trace: ans?.trace || [] });
      }
      await cancellableSleep(opts.questionDelayMs || runtime.control.questionDelayMs || 600);
    }

    await nativeSaveQuiz();
    result.saved = true;
    if (opts.autoSubmit && runtime.control.running) {
      const btn = findSubmitPaperButton();
      if (btn) {
        btn.click();
        result.submitted = true;
        await sleep(1500);
      }
    }
    return result;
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

  function getQuestionSamples(limit = 8) {
    return extractAllMeta()
      .filter((m) => !m.encrypted && m.stem && (m.options.length || m.type === 'fill'))
      .slice(0, limit)
      .map((m) => ({ stem: m.stem, type: m.type, options: m.options, context: document.title }));
  }

  function nextExamPage() {
    const btns = [...document.querySelectorAll('button, a, input[type="button"]')].filter(isVisible);
    for (const b of btns) {
      const t = (b.innerText || b.value || '').trim();
      if (t.length <= 8 && /^(下一页|下页)$/.test(t) && !/disabled/.test(b.className || '')) {
        b.click();
        return true;
      }
    }
    return false;
  }

  function setControl(cfg = {}) {
    Object.assign(runtime.control, cfg);
    for (const st of mediaStates.values()) {
      if (cfg.speedFactor) st.factor = cfg.speedFactor;
      if (cfg.running === false) {
        st.playing = false;
        st.active = false;
      }
    }
    return { ...runtime.control };
  }

  window.__cxAgent = {
    simulateDocJobOnce,
    callFinishJob,
    nativeSubmitQuiz,
    nativeSaveQuiz,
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
    async submitWork() {
      return await nativeSubmitQuiz();
    }
  };
})();
