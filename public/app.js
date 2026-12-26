(() => {
  const TOKEN = new URLSearchParams(location.search).get('token') || '';
  const $ = (id) => document.getElementById(id);

  let providerCatalog = [];
  let providerStatuses = {};
  let coursesOverview = { courses: [], globalExams: [], login: {} };
  let currentDetail = null;
  let selectedCourseKey = null;
  let tikuStatsCache = { cacheCount: 0, stats: {} };
  let customApis = [];
  const capiStatuses = {};

  async function api(path, method = 'GET', body) {
    const sep = path.includes('?') ? '&' : '?';
    const resp = await fetch(`${path}${sep}token=${encodeURIComponent(TOKEN)}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-cx-token': TOKEN },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const data = await resp.json().catch(() => ({ ok: false, error: '响应解析失败' }));
    if (!resp.ok || data.ok === false) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function labelLevel(l) {
    return { info: '信息', success: '成功', warn: '警告', error: '错误' }[l] || l;
  }

  // ---------------- Tabs ----------------
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(btn.dataset.tab).classList.add('active');
    };
  });

  // ---------------- Logs ----------------
  function appendLog(entry) {
    const box = $('logBox');
    const filter = $('logLevelFilter').value;
    const div = document.createElement('div');
    div.className = `log-line log-${entry.level}`;
    div.dataset.level = entry.level;
    if (filter !== 'all' && entry.level !== filter) div.classList.add('hidden');
    div.innerHTML = `<span class="log-time">${escapeHtml(entry.time)}</span><span>[${labelLevel(entry.level)}]</span> ${escapeHtml(entry.text)}`;
    box.appendChild(div);
    while (box.children.length > 700) box.removeChild(box.firstChild);
    if ($('autoScroll').checked) box.scrollTop = box.scrollHeight;
  }

  $('logLevelFilter').onchange = () => {
    const f = $('logLevelFilter').value;
    document.querySelectorAll('.log-line').forEach((el) => {
      el.classList.toggle('hidden', f !== 'all' && el.dataset.level !== f);
    });
  };
  $('btnClearLogs').onclick = () => { $('logBox').innerHTML = ''; };

  // ---------------- Config ----------------
  function applyConfig(cfg) {
    $('videoSpeedFactor').value = cfg.videoSpeedFactor;
    $('speedLabel').textContent = `${cfg.videoSpeedFactor}x`;
    $('speedWarn').textContent = cfg.videoSpeedFactor > 3 ? '（偏高，有被清进度风险）' : '';
    $('skipCompleted').checked = Boolean(cfg.skipCompleted);
    $('safeVideoMode').checked = cfg.safeVideoMode !== false;
    $('courseAutoSubmit').checked = Boolean(cfg.courseAutoSubmit);
    $('examAutoSubmit').checked = Boolean(cfg.examAutoSubmit);
    $('deepseekWebSearch').checked = cfg.deepseekWebSearch !== false;
    $('deepseekModel').value = cfg.deepseekModel || 'deepseek-chat';
    $('dsKeyHint').textContent = cfg.deepseekApiKeyMasked ? `（已保存：${cfg.deepseekApiKeyMasked}）` : '（未配置）';
    $('dsBadge').textContent = cfg.hasDeepseekKey ? 'DeepSeek 已配置' : 'DeepSeek 未配置';
    $('dsBadge').className = 'badge ' + (cfg.hasDeepseekKey ? 'badge-success' : 'badge-muted');

    for (const [id, masked] of Object.entries(cfg.providerTokensMasked || {})) {
      const inp = document.querySelector(`[data-token-input="${id}"]`);
      if (inp) inp.placeholder = masked ? `已保存 ${masked}` : (id.startsWith('icodef') ? '可选 Token 提额（留空免费）' : '粘贴 Token');
    }
    if (Array.isArray(cfg.customApis)) {
      customApis = cfg.customApis.map((c) => ({ ...c, token: '' }));
      renderCustomApis();
    }
  }

  function applyTiku(tiku) {
    tikuStatsCache = tiku;
    $('cacheCount').textContent = tiku.cacheCount ?? 0;
    $('dsBadge').title = `DeepSeek 已调用 ${tiku.stats?.deepseekCalls || 0} 次`;
    if (tiku.providerStatuses) {
      providerStatuses = tiku.providerStatuses;
      updateProviderStatusCells();
    }
    if (Array.isArray(tiku.customApiStatuses)) {
      for (const s of tiku.customApiStatuses) capiStatuses[s.providerId] = s;
      renderCustomApis();
    }
  }

  function providerStatusBadge(pst, meta) {
    const st = pst?.status || pst?.lastStatus || 'idle';
    const map = {
      querying: ['badge-info badge-pulse', '查询中...'],
      hit: ['badge-success', '命中/可用'],
      miss: ['badge-muted', '未命中(接口正常)'],
      ratelimit: ['badge-warn', '限流冷却中'],
      cooldown: ['badge-warn', '故障冷却中'],
      error: ['badge-danger', '异常/不可用'],
      disabled: ['badge-muted', '已停用'],
      'no-token': ['badge-muted', '未配置Token']
    };
    if (meta?.kind === 'token' && !pst?.tokenConfigured && st === 'no-token') return `<span class="badge badge-muted">未配置Token</span>`;
    const [cls, text] = map[st] || ['badge-muted', '待机'];
    return `<span class="badge ${cls}">${text}</span>`;
  }

  function updateProviderStatusCells() {
    for (const meta of providerCatalog) {
      const pst = providerStatuses[meta.id] || {};
      const sEl = document.querySelector(`[data-pstatus="${meta.id}"]`);
      if (sEl) sEl.innerHTML = providerStatusBadge(pst, meta);
      const dEl = document.querySelector(`[data-pdetail="${meta.id}"]`);
      if (dEl) dEl.textContent = pst.lastDetail || '待机';
      const lEl = document.querySelector(`[data-platency="${meta.id}"]`);
      if (lEl) lEl.textContent = pst.lastLatencyMs ? `${pst.lastLatencyMs}ms` : '-';
      const cb = document.querySelector(`[data-penabled="${meta.id}"]`);
      if (cb && document.activeElement !== cb) cb.checked = Boolean(pst.enabled);
    }
  }

  function renderProviderTables() {
    const freeBody = $('freeProviderTbody');
    const tokBody = $('tokenProviderTbody');
    const freeList = providerCatalog.filter((p) => p.kind === 'free');
    const tokList = providerCatalog.filter((p) => p.kind === 'token');

    freeBody.innerHTML = freeList.map((p) => {
      const optTok = (p.id === 'icodef' || p.id === 'icodef_go')
        ? `<div class="mt6"><input type="password" class="tok-input" data-token-input="${p.id}" placeholder="可选 Token 提额（留空免费）" autocomplete="off" /></div>`
        : '';
      return `<tr>
        <td><input type="checkbox" data-penabled="${p.id}" ${providerStatuses[p.id]?.enabled !== false ? 'checked' : ''} /></td>
        <td><b>${escapeHtml(p.name)}</b></td>
        <td><a href="${escapeHtml(p.siteUrl)}" target="_blank" rel="noopener">${escapeHtml(p.siteUrl)}</a><div class="muted small">${escapeHtml(p.note)}</div>${optTok}</td>
        <td data-pstatus="${p.id}"></td>
        <td data-pdetail="${p.id}" class="small"></td>
        <td data-platency="${p.id}" class="small">-</td>
        <td><button class="btn btn-sm" data-test-provider="${p.id}">检测</button><div class="mt6 small" data-ptest="${p.id}">未自检</div></td>
      </tr>`;
    }).join('');

    tokBody.innerHTML = tokList.map((p) => `
      <tr>
        <td><input type="checkbox" data-penabled="${p.id}" ${providerStatuses[p.id]?.enabled !== false ? 'checked' : ''} /></td>
        <td><b>${escapeHtml(p.name)}</b></td>
        <td><a href="${escapeHtml(p.siteUrl)}" target="_blank" rel="noopener">获取 Token / 官网 ↗</a><div class="muted small">${escapeHtml(p.siteUrl)}</div><div class="muted small">${escapeHtml(p.note)}</div></td>
        <td><input type="password" class="tok-input" data-token-input="${p.id}" placeholder="粘贴 Token" autocomplete="off" /></td>
        <td data-pstatus="${p.id}"></td>
        <td data-pdetail="${p.id}" class="small"></td>
        <td><button class="btn btn-sm" data-test-provider="${p.id}">检测</button><div class="mt6 small" data-ptest="${p.id}">未自检</div></td>
      </tr>`).join('');

    updateProviderStatusCells();
  }

  // ---------------- 自定义机构接口 ----------------
  function renderCustomApis() {
    const tbody = $('customApiTbody');
    if (!tbody) return;
    if (!customApis.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="muted">尚未添加自定义接口</td></tr>';
      return;
    }
    tbody.innerHTML = customApis.map((c) => {
      const st = capiStatuses[`custom_${c.id}`] || {};
      return `<tr>
        <td><input type="checkbox" data-capi-enabled="${escapeHtml(c.id)}" ${c.enabled !== false ? 'checked' : ''} /></td>
        <td><b>${escapeHtml(c.name)}</b><div class="muted small">${escapeHtml(c.method)} · ${escapeHtml(c.style)}</div></td>
        <td class="small break">${escapeHtml(c.url)}</td>
        <td class="small">${c.tokenSet ? '已配置 ' + escapeHtml(c.tokenMasked || '') : '无 Token'}</td>
        <td><div data-capi-status="${escapeHtml(c.id)}">${providerStatusBadge(st, { kind: 'custom' })}</div><div class="muted small">${escapeHtml(st.lastDetail || st.detail || '')}</div><div class="mt6 small" data-capi-ptest="${escapeHtml(c.id)}"></div></td>
        <td><button class="btn btn-sm btn-primary" data-capi-test="${escapeHtml(c.id)}">检测</button> <button class="btn btn-sm btn-danger-outline" data-capi-del="${escapeHtml(c.id)}">删除</button></td>
      </tr>`;
    }).join('');

    document.querySelectorAll('[data-capi-del]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.capiDel;
        customApis = customApis.filter((x) => x.id !== id);
        await persistCustomApis();
      };
    });
  }

  async function persistCustomApis() {
    const payload = customApis.map((c) => ({
      id: c.id, name: c.name, url: c.url, method: c.method, style: c.style,
      answerPath: c.answerPath || '', enabled: c.enabled !== false, token: c.token || ''
    }));
    const r = await api('/api/config', 'POST', { customApis: payload });
    applyConfig(r.config);
    applyTiku(r.tiku);
  }

  $('btnAddCustomApi').onclick = async () => {
    const name = $('customName').value.trim();
    const url = $('customUrl').value.trim();
    if (!name || !url) return alert('请填写供应商名称和接口 URL');
    if (!/^https?:\/\//i.test(url)) return alert('接口 URL 需以 http:// 或 https:// 开头');
    customApis.push({
      id: Math.random().toString(36).slice(2, 10),
      name,
      url,
      method: $('customMethod').value,
      style: $('customStyle').value,
      token: $('customToken').value.trim(),
      answerPath: $('customPath').value.trim(),
      enabled: true
    });
    $('customName').value = '';
    $('customUrl').value = '';
    $('customToken').value = '';
    $('customPath').value = '';
    try {
      await persistCustomApis();
    } catch (e) { alert(e.message); }
  };

  $('btnSaveCustomApis').onclick = async () => {
    document.querySelectorAll('[data-capi-enabled]').forEach((cb) => {
      const item = customApis.find((x) => x.id === cb.dataset.capiEnabled);
      if (item) item.enabled = cb.checked;
    });
    try {
      await persistCustomApis();
      alert('已保存自定义接口列表');
    } catch (e) { alert(e.message); }
  };

  // ---------------- Courses ----------------
  function renderCourses() {
    const courses = coursesOverview.courses || [];
    const login = coursesOverview.login || {};
    const lb = $('loginBadge');
    lb.textContent = login.loggedIn ? `已登录（UID ${login.uid || ''}）` : '未检测到登录';
    lb.className = 'badge ' + (login.loggedIn ? 'badge-success' : 'badge-muted');

    if (!courses.length) {
      $('courseTbody').innerHTML = '<tr><td colspan="5" class="muted">暂无课程数据（确认已在旁边的学习通标签页登录，或点“刷新课程列表”）</td></tr>';
      return;
    }
    $('courseTbody').innerHTML = courses.map((c) => {
      const prog = c.progress ? `已做 ${c.progress.done ?? '-'}/${c.progress.total ?? '-'}` : '点击查看';
      const pct = c.progress && c.progress.total ? Math.round((c.progress.done / c.progress.total) * 100) + '%' : '';
      return `<tr class="course-row ${selectedCourseKey === c.courseKey ? 'active-course' : ''}">
        <td><b>${escapeHtml(c.title)}</b></td>
        <td>${escapeHtml(c.teacher || '-')}</td>
        <td>${prog} <span class="muted small">${pct}</span></td>
        <td>${c.examsCount !== null && c.examsCount !== undefined ? c.examsCount : '-'}</td>
        <td><button class="btn btn-sm btn-primary" data-detail-btn="${escapeHtml(c.courseKey)}">${c.loadingDetail ? '加载中...' : '查看详情'}</button></td>
      </tr>`;
    }).join('');

    document.querySelectorAll('[data-detail-btn]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        loadCourseDetail(btn.dataset.detailBtn, false);
      };
    });
  }

  async function loadCourseDetail(courseKey, force) {
    selectedCourseKey = courseKey;
    renderCourses();
    $('detailTitle').textContent = '正在加载课程章节、任务点与考试信息（限速爬取中，请稍候）...';
    $('detailBody').innerHTML = '<span class="muted">后台正在爬取章节和任务点数据...</span>';
    $('detailActions').style.display = 'none';
    try {
      const r = await api('/api/courses/detail', 'POST', { courseKey, includeJobs: true, force: Boolean(force) });
      if (r.overview) coursesOverview = r.overview;
      if (selectedCourseKey === r.detail.courseKey) {
        currentDetail = r.detail;
        renderCourseDetail();
        renderCourses();
      }
    } catch (err) {
      $('detailTitle').textContent = '加载失败';
      $('detailBody').innerHTML = `<span class="danger-text">${escapeHtml(err.message)}</span>`;
    }
  }

  function renderCourseDetail() {
    if (!currentDetail) return;
    const d = currentDetail;
    selectedCourseKey = d.courseKey;
    const chs = d.chapters || [];
    const exams = d.exams || [];
    $('detailTitle').textContent = `《${d.course.title}》（${d.course.teacher || ''}） · 已做任务点 ${d.progress?.done ?? '-'}/${d.progress?.total ?? '-'} · ${chs.length} 个小节 · ${exams.length} 场考试`;
    $('detailActions').style.display = 'flex';

    const prevChChecked = new Set([...document.querySelectorAll('.ch-cb:checked')].map((x) => x.dataset.chId));
    const prevExChecked = new Set([...document.querySelectorAll('.exam-cb:checked')].map((x) => x.value));
    const sameCourseRendered = Boolean(document.querySelector('.ch-cb'));

    const unitMap = new Map();
    for (const ch of chs) {
      const u = ch.unitTitle || '章节';
      if (!unitMap.has(u)) unitMap.set(u, []);
      unitMap.get(u).push(ch);
    }
    let chHtml = '<h3 class="mt16">章节与任务点（勾选要完成的章节；默认全选）</h3>';
    for (const [unit, list] of unitMap) {
      chHtml += `<div class="ch-unit"><div class="ch-unit-title">${escapeHtml(unit)}</div>`;
      for (const ch of list) {
        const checked = sameCourseRendered ? prevChChecked.has(ch.id) : true;
        const statusBadge = ch.locked ? '<span class="badge badge-muted">未开放/锁定</span>' : (ch.completed ? '<span class="badge badge-success">已完成</span>' : '<span class="badge badge-warn">未完成</span>');
        const jobsHtml = (ch.jobs && ch.jobs.length)
          ? ch.jobs.map((j) => {
            const lbl = j.statusLabel || (j.isPassed ? '已完成' : '未完成');
            const cls = lbl.startsWith('已完成') ? 'passed' : (lbl === '未完成' ? 'failed' : '');
            return `<span class="job-tag ${cls}">[${escapeHtml(j.typeLabel || j.type)}] ${escapeHtml(j.title || '')}（${escapeHtml(lbl)}）</span>`;
          }).join('')
          : `<span class="muted small">（${ch.locked ? '章节未开放' : `未完成 ${ch.unFinishCount ?? ch.jobCount ?? '-'} 项`}）</span>`;
        const ufText = ch.unFinishCount !== null && ch.unFinishCount !== undefined ? ` · 待完成 ${ch.unFinishCount}` : '';
        chHtml += `<div class="ch-row">
          <label class="check inline"><input type="checkbox" class="ch-cb" data-ch-id="${escapeHtml(ch.id)}" ${checked ? 'checked' : ''} />
          <b>${ch.order}.</b> ${escapeHtml(ch.title)}</label> ${statusBadge} <span class="muted small">${ufText}</span>
          <div class="mt6">${jobsHtml}</div>
        </div>`;
      }
      chHtml += '</div>';
    }

    chHtml += '<h3 class="mt16">课程考试信息（默认勾选未交卷的考试）</h3>';
    if (!exams.length) {
      chHtml += '<div class="muted small">暂未解析到该课程的考试记录（可能老师未发布考试，可点“重新爬取”重试）。</div>';
    } else {
      chHtml += `<div class="table-wrap mt6"><table>
        <thead><tr><th>选择</th><th>考试名称</th><th>时间</th><th>时长</th><th>考试状态</th><th>作答状态</th><th>分数</th><th>方式</th></tr></thead>
        <tbody>` + exams.map((ex) => {
          const checked = sameCourseRendered ? prevExChecked.has(ex.id) : !ex.finished;
          return `<tr>
            <td><input type="checkbox" class="exam-cb" value="${escapeHtml(ex.id)}" ${checked ? 'checked' : ''} /></td>
            <td>${escapeHtml(ex.title)}</td>
            <td class="small">${escapeHtml(ex.startTime || '-')}</td>
            <td class="small">${escapeHtml(ex.duration || '-')}</td>
            <td>${escapeHtml(ex.status || '-')}</td>
            <td>${escapeHtml(ex.answerStatus || '-')}</td>
            <td>${escapeHtml(ex.score || '-')}</td>
            <td class="small">${escapeHtml(ex.method || '-')}</td>
          </tr>`;
        }).join('') + '</tbody></table></div>';
    }

    $('detailBody').innerHTML = chHtml;
    renderGlobalExams();
  }

  function renderGlobalExams() {
    const list = coursesOverview.globalExams || [];
    const box = $('globalExamCard');
    if (!list.length) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    $('globalExamTbody').innerHTML = list.slice(0, 100).map((ex) => `<tr>
      <td><input type="checkbox" class="gexam-cb" value="${escapeHtml(ex.id)}" /></td>
      <td>${escapeHtml(ex.title)}</td>
      <td class="small">${escapeHtml(ex.startTime || '-')}</td>
      <td class="small">${escapeHtml(ex.duration || '-')}</td>
      <td>${escapeHtml(ex.status || '-')}</td>
      <td>${escapeHtml(ex.answerStatus || '-')}</td>
      <td>${escapeHtml(ex.score || '-')}</td>
    </tr>`).join('');
  }

  function renderPrecheck(report) {
    if (!report) return;
    const box = $('precheckBox');
    box.classList.remove('hidden');
    if (report.skipped || !report.sampleCount) {
      box.innerHTML = `<b>课程题库预检未抽取到样本题</b>（${escapeHtml(report.note || '未找到测验题')}）。不影响刷课，将使用默认题库与 DeepSeek 兜底。`;
      return;
    }
    const rows = (report.providers || []).map((p) => {
      const color = p.rate >= 50 ? '#22c55e' : p.rate > 0 ? '#f59e0b' : '#64748b';
      return `<div class="pc-row">
        <span>${escapeHtml(p.name)}</span>
        <div class="progress-bar"><div style="width:${p.rate}%;background:${color};"></div></div>
        <span class="small">${p.hits}/${p.tested}（${p.rate}%）· ${p.avgMs}ms</span>
      </div>`;
    }).join('');
    box.innerHTML = `<div class="row space-between"><b>课程题库预检结果（样本 ${report.sampleCount} 题，开刷时优先使用命中率高的题库）</b></div>${rows}`;
  }

  // ---------------- Progress & Task ----------------
  function applyProgress(p) {
    if (!p) return;
    const pct = Math.round(p.percent || 0);
    $('progressBar').style.width = `${pct}%`;
    $('progressPercent').textContent = `${pct}%`;
    $('progressTitle').textContent = p.courseTitle ? `${p.courseTitle} — ${p.currentItemTitle || ''}` : (p.phase === 'idle' ? '当前空闲' : '任务执行中');
    $('progressDetail').textContent = p.detailText || '';
    if (p.precheck && (p.mode === 'course' || p.mode === 'precheck')) renderPrecheck(p.precheck);
  }

  function applyTask(t) {
    const tb = $('taskBadge');
    tb.className = 'badge ' + (t.status === 'running' ? 'badge-success' : t.status === 'paused' ? 'badge-warn' : 'badge-muted');
    tb.textContent = t.status === 'running' ? `运行中：${(t.currentAction || '').slice(0, 16)}` : t.status === 'paused' ? '已暂停' : '任务空闲';
  }

  function applyBrowser(b) {
    const bb = $('browserBadge');
    const running = Boolean(b.running);
    bb.textContent = b.downloading ? '下载浏览器中' : running ? '便携浏览器运行中' : '便携浏览器未运行';
    bb.className = 'badge ' + (running ? 'badge-success' : 'badge-muted');
  }

  // ---------------- Question table ----------------
  const STATUS_SHORT = { hit: '✓', miss: '未中', error: '错', ratelimit: '限流', cooldown: '冷却', disabled: '关' };
  const NAME_SHORT = { '一之题库（免费直连）': '一之', '百度不挂科网页题库': '不挂科', '爱点题库（免费接口）': '爱点免费', '万能题库（免费接口）': '万能免费', 'muketool 公共接口': 'muketool', 'Bing 全网网页答案检索': 'Bing', 'GO题 / 网课小工具题库': 'GO题' };

  function traceHtml(trace) {
    if (!trace || !trace.length) return '<span class="muted">-</span>';
    return trace.map((t) => {
      const short = NAME_SHORT[t.name] || t.name.slice(0, 6);
      return `<span class="trace-badge ${escapeHtml(t.status)}" title="${escapeHtml(t.name)}：${escapeHtml(t.detail || '')}">${escapeHtml(short)}:${STATUS_SHORT[t.status] || t.status}</span>`;
    }).join('');
  }

  function prependQuestion(q) {
    const tbody = $('questionTbody');
    const tr = document.createElement('tr');
    const typeNames = { single: '单选', multiple: '多选', judge: '判断', fill: '填空', essay: '简答' };
    tr.innerHTML = `<td>${escapeHtml(q.time || '')}</td><td>${escapeHtml(q.stem)}</td><td>${typeNames[q.type] || q.type}</td><td>${escapeHtml(q.sourceLabel)}<div class="muted small">${escapeHtml(q.status || '')}</div></td><td>${escapeHtml(q.answer)}</td><td>${traceHtml(q.trace)}</td>`;
    tbody.insertBefore(tr, tbody.firstChild);
    while (tbody.children.length > 100) tbody.removeChild(tbody.lastChild);
  }

  // ---------------- Events ----------------
  function connectEvents() {
    const es = new EventSource(`/api/events?token=${encodeURIComponent(TOKEN)}`);
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.kind === 'log') appendLog(msg.data);
        else if (msg.kind === 'status') applyBrowser(msg.data);
        else if (msg.kind === 'task') applyTask(msg.data);
        else if (msg.kind === 'progress') applyProgress(msg.data);
        else if (msg.kind === 'config') applyConfig(msg.data);
        else if (msg.kind === 'courses') {
          coursesOverview = msg.data;
          renderCourses();
        } else if (msg.kind === 'courseDetail') {
          if (selectedCourseKey === msg.data.courseKey) {
            currentDetail = msg.data;
            renderCourseDetail();
          }
        } else if (msg.kind === 'crawlProgress') {
          $('crawlProgressText').textContent = `正在爬取课程任务点：第 ${msg.data.chapterDone}/${msg.data.chapterTotal} 节 —— ${msg.data.title}`;
        } else if (msg.kind === 'precheck') {
          renderPrecheck(msg.data.report);
        } else if (msg.kind === 'providerStatus') {
          const st = msg.data;
          if (st.providerId === 'deepseek') {
            $('dsLiveStatus').textContent = `AI 状态：${st.detail || st.status}${st.latencyMs ? `（${st.latencyMs}ms）` : ''}`;
          } else if (st.kind === 'custom') {
            capiStatuses[st.providerId] = { status: st.status, lastDetail: st.detail, lastLatencyMs: st.latencyMs };
            const el = document.querySelector(`[data-capi-status="${st.providerId.replace('custom_', '')}"]`);
            if (el) el.innerHTML = `${providerStatusBadge({ status: st.status }, { kind: 'custom' })}<div class="muted small">${escapeHtml(st.detail || '')}</div>`;
          } else {
            providerStatuses[st.providerId] = { ...(providerStatuses[st.providerId] || {}), ...st, lastStatus: st.status, lastDetail: st.detail, lastLatencyMs: st.latencyMs };
            providerStatuses[st.providerId].status = st.status;
            updateProviderStatusCells();
          }
          if (st.status === 'querying' || st.status === 'hit') {
            $('lastQueryInfo').textContent = `最近查题活动：[${st.name}] ${st.status === 'querying' ? '查询中' : '命中'} — ${st.detail || ''}（题干：${st.questionShort || '-'}）`;
          }
        } else if (msg.kind === 'providerStatusBatch') {
          providerStatuses = { ...providerStatuses, ...msg.data };
          updateProviderStatusCells();
        } else if (msg.kind === 'providerTestStart') {
          setTestCellLoading(msg.data.providerId);
        } else if (msg.kind === 'providerTestResult') {
          renderProviderTestResult(msg.data);
        } else if (msg.kind === 'providerTestAllStart') {
          const btn = $('btnTestAllProviders');
          btn.disabled = true;
          btn.textContent = '全部检测中...';
          $('testAllSummary').textContent = `正在并发限速检测 ${msg.data.total} 个题库供应商（请稍候，结果逐行刷新）...`;
          document.querySelectorAll('[data-ptest]').forEach((el) => { el.textContent = '待检测 / 检测中...'; });
        } else if (msg.kind === 'providerTestAllDone') {
          const btn = $('btnTestAllProviders');
          btn.disabled = false;
          btn.textContent = '全部检测题库';
          const s = msg.data.summary;
          $('testAllSummary').textContent = `全部检测完成（共 ${s.total} 个）：✅正常可搜 ${s.okCount} 个 ｜ 接口正常但测试题未中 ${s.missOnlyCount} 个 ｜ 未配置 Token ${s.noTokenCount} 个 ｜ 异常/限流/超时 ${s.failCount} 个`;
        } else if (msg.kind === 'researchBatchStart') {
          $('researchTbody').innerHTML = '';
          $('researchStatusText').textContent = `准备在线搜索 ${msg.data.total} 道题（免费 + 已配置 Token 题库）...`;
        } else if (msg.kind === 'researchItemStart') {
          $('researchStatusText').textContent = `正在搜索第 ${msg.data.index + 1}/${msg.data.total} 题：${msg.data.stem.slice(0, 36)}...`;
          const tr = document.createElement('tr');
          tr.innerHTML = `<td>${escapeHtml(msg.data.stem.slice(0, 40))}</td><td colspan="4" class="muted">正在向各题库查询...</td>`;
          researchRowEls[msg.data.index] = tr;
          $('researchTbody').appendChild(tr);
        } else if (msg.kind === 'researchItemResult') {
          const newTr = buildResearchRow(msg.data.result);
          if (researchRowEls[msg.data.index]) {
            researchRowEls[msg.data.index].replaceWith(newTr);
            researchRowEls[msg.data.index] = newTr;
          } else {
            $('researchTbody').appendChild(newTr);
          }
        } else if (msg.kind === 'researchDone') {
          const btn = $('btnResearchTiku');
          btn.disabled = false;
          btn.textContent = '重新在题库搜索';
          $('researchStatusText').textContent = `在线搜索完成，共 ${msg.data.count} 道题（仅搜索题库与判断，未调用 AI，未改动页面已填答案）`;
        } else if (msg.kind === 'question') {
          prependQuestion(msg.data);
          refreshTikuOnly();
        }
      } catch {
        // ignore
      }
    };
    es.onerror = () => {
      $('connBadge').className = 'badge badge-warn';
      $('connBadge').textContent = '重连中';
    };
    es.onopen = () => {
      $('connBadge').className = 'badge badge-success';
      $('connBadge').textContent = 'WebUI 已连接';
    };
  }

  let tikuTimer = null;
  function refreshTikuOnly() {
    clearTimeout(tikuTimer);
    tikuTimer = setTimeout(async () => {
      try {
        const d = await api('/api/config');
        applyTiku(d.tiku);
      } catch { /* ignore */ }
    }, 1200);
  }

  // ---------------- Buttons ----------------
  document.querySelectorAll('[data-open-url]').forEach((btn) => {
    btn.onclick = async () => {
      try { await api('/api/browser/open', 'POST', { url: btn.dataset.openUrl }); } catch (e) { alert(e.message); }
    };
  });
  $('btnMockCourse').onclick = async () => {
    try { await api('/api/browser/open', 'POST', { url: `${location.origin}/mock/course` }); } catch (e) { alert(e.message); }
  };

  $('btnRefreshCourses').onclick = async () => {
    const btn = $('btnRefreshCourses');
    btn.disabled = true;
    btn.textContent = '正在抓取...';
    try {
      const r = await api('/api/courses/refresh', 'POST', {});
      coursesOverview = r.overview;
      renderCourses();
    } catch (e) {
      alert('刷新课程失败：' + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '同步登录 / 刷新课程列表';
    }
  };

  $('btnRefreshDetail').onclick = async () => {
    if (selectedCourseKey) loadCourseDetail(selectedCourseKey, true);
  };

  $('btnPrecheckCourse').onclick = async () => {
    if (!currentDetail) return alert('请先选择一门课程');
    const btn = $('btnPrecheckCourse');
    btn.disabled = true;
    btn.textContent = '预检中（抽样本题+查各题库）...';
    try {
      const r = await api('/api/course/precheck', 'POST', { courseKey: currentDetail.courseKey });
      renderPrecheck(r.report);
    } catch (e) {
      alert('预检失败：' + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '预检题库内有没有本课程';
    }
  };

  $('btnSelectAllCh').onclick = () => document.querySelectorAll('.ch-cb').forEach((c) => (c.checked = true));
  $('btnSelectNoneCh').onclick = () => document.querySelectorAll('.ch-cb').forEach((c) => (c.checked = false));
  $('btnSelectActiveExams').onclick = () => document.querySelectorAll('.exam-cb').forEach((c) => (c.checked = true));

  $('btnRunSelectedChapters').onclick = async () => {
    if (!currentDetail) return alert('请先在课程列表点击一门课程的“查看详情”');
    const ids = [...document.querySelectorAll('.ch-cb:checked')].map((x) => x.dataset.chId);
    if (!ids.length) return alert('请至少勾选一个章节（或点“完成全部未完成章节”）');
    if (!confirm(`将对《${currentDetail.course.title}》勾选的 ${ids.length} 个小节自动按顺序完成。确定开始？`)) return;
    try {
      await api('/api/course/start', 'POST', { courseKey: currentDetail.courseKey, chapterIds: ids, onlyUnfinished: false });
    } catch (e) { alert(e.message); }
  };

  $('btnRunAllChapters').onclick = async () => {
    if (!currentDetail) return alert('请先在课程列表点击一门课程的“查看详情”');
    if (!confirm(`将从课程《${currentDetail.course.title}》未完成的章节开始按顺序自动完成到底，是否开始？`)) return;
    try {
      await api('/api/course/start', 'POST', { courseKey: currentDetail.courseKey, chapterIds: null, onlyUnfinished: true });
    } catch (e) { alert(e.message); }
  };

  $('btnRunSelectedExams').onclick = async () => {
    if (!currentDetail) return alert('请先在课程列表点击一门课程的“查看详情”');
    const ids = [...document.querySelectorAll('.exam-cb:checked')].map((x) => x.value);
    if (!ids.length) return alert('请至少勾选一场考试');
    const autoHand = $('examAutoSubmit').checked;
    if (!confirm(`即将自动进入勾选的 ${ids.length} 场考试作答。\n考试自动交卷当前为【${autoHand ? '开启（将自动交卷！）' : '关闭（仅作答保存，不交卷）'}】。\n确定继续？`)) return;
    try {
      await api('/api/exam/start', 'POST', { courseKey: currentDetail.courseKey, examIds: ids });
    } catch (e) { alert(e.message); }
  };

  $('btnRunGlobalExams').onclick = async () => {
    const checkedIds = new Set([...document.querySelectorAll('.gexam-cb:checked')].map((x) => x.value));
    const exams = (coursesOverview.globalExams || []).filter((e) => checkedIds.has(e.id));
    if (!exams.length) return alert('请勾选要执行的全局考试');
    if (!confirm(`将对勾选的 ${exams.length} 场考试自动作答（自动交卷：${$('examAutoSubmit').checked ? '开' : '关'}），确定？`)) return;
    try {
      await api('/api/exam/start', 'POST', { exams });
    } catch (e) { alert(e.message); }
  };

  $('btnTaskPause').onclick = () => api('/api/task/pause', 'POST', {}).catch((e) => alert(e.message));
  $('btnTaskStop').onclick = () => api('/api/task/stop', 'POST', {}).catch((e) => alert(e.message));
  $('btnCurrentPageStart').onclick = () => api('/api/task/start', 'POST', {}).catch((e) => alert(e.message));
  $('btnSubmitWork').onclick = async () => {
    if (!confirm('确定提交当前页作业？')) return;
    try { await api('/api/task/submit', 'POST', {}); } catch (e) { alert(e.message); }
  };

  const savePart = (patch) => api('/api/config', 'POST', patch).catch((e) => alert(e.message));
  $('videoSpeedFactor').oninput = (e) => { $('speedLabel').textContent = `${e.target.value}x`; };
  $('videoSpeedFactor').onchange = (e) => savePart({ videoSpeedFactor: Number(e.target.value) });
  $('skipCompleted').onchange = (e) => savePart({ skipCompleted: e.target.checked });
  $('safeVideoMode').onchange = (e) => savePart({ safeVideoMode: e.target.checked });
  $('courseAutoSubmit').onchange = (e) => savePart({ courseAutoSubmit: e.target.checked });
  $('examAutoSubmit').onchange = (e) => {
    if (e.target.checked && !confirm('【高风险确认】开启后，考试模式答完将自动点击“交卷”，交卷后通常不可修改。确定开启？')) {
      e.target.checked = false;
      return;
    }
    savePart({ examAutoSubmit: e.target.checked });
  };

  $('btnSaveProviders').onclick = async () => {
    const tokens = {};
    document.querySelectorAll('[data-token-input]').forEach((inp) => {
      if (inp.value.trim()) tokens[inp.dataset.tokenInput] = inp.value.trim();
    });
    const enabled = {};
    document.querySelectorAll('[data-penabled]').forEach((cb) => {
      enabled[cb.dataset.penabled] = cb.checked;
    });
    try {
      const r = await api('/api/config', 'POST', { providerTokens: tokens, providerEnabled: enabled });
      applyConfig(r.config);
      applyTiku(r.tiku);
      document.querySelectorAll('[data-token-input]').forEach((inp) => (inp.value = ''));
      alert('已保存题库 Token 与启用开关');
    } catch (e) { alert(e.message); }
  };

  $('btnProbe').onclick = async () => {
    try {
      const r = await api('/api/tiku/probe', 'POST', {});
      providerStatuses = r.providerStatuses;
      updateProviderStatusCells();
    } catch (e) { alert(e.message); }
  };

  $('btnSaveDs').onclick = async () => {
    const patch = { deepseekModel: $('deepseekModel').value.trim(), deepseekWebSearch: $('deepseekWebSearch').checked };
    const key = $('deepseekApiKey').value.trim();
    if (key) patch.deepseekApiKey = key;
    try {
      const r = await api('/api/config', 'POST', patch);
      applyConfig(r.config);
      $('deepseekApiKey').value = '';
      $('dsTestResult').textContent = '已保存';
    } catch (e) { alert(e.message); }
  };
  $('deepseekWebSearch').onchange = (e) => savePart({ deepseekWebSearch: e.target.checked });
  $('btnClearDs').onclick = () => savePart({ deepseekApiKey: '__CLEAR__' });
  $('btnTestDs').onclick = async () => {
    $('dsTestResult').textContent = '正在测试...';
    try {
      const body = { model: $('deepseekModel').value.trim() };
      const key = $('deepseekApiKey').value.trim();
      if (key) body.apiKey = key;
      const res = await api('/api/deepseek/test', 'POST', body);
      if (res.config) applyConfig(res.config);
      $('deepseekApiKey').value = '';
      $('dsTestResult').textContent = res.message || '';
    } catch (e) { $('dsTestResult').textContent = '测试失败：' + e.message; }
  };

  $('tikuFile').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    $('tikuText').value = await f.text();
    if (f.name.endsWith('.json')) $('tikuFormat').value = 'json';
    else if (f.name.endsWith('.csv')) $('tikuFormat').value = 'csv';
  };
  $('btnImportTiku').onclick = async () => {
    const text = $('tikuText').value.trim();
    if (!text) return alert('请粘贴题库文本或选择文件');
    try {
      const r = await api('/api/tiku/import', 'POST', { text, format: $('tikuFormat').value });
      alert(`成功导入 ${r.added} 条题目`);
      $('tikuText').value = '';
      refreshTikuOnly();
    } catch (e) { alert('导入失败：' + e.message); }
  };
  $('btnClearCache').onclick = async () => {
    if (!confirm('确定清空本地所有缓存与已导入题库？')) return;
    await api('/api/tiku/clear', 'POST', {});
    refreshTikuOnly();
  };

  // ---------------- 题库自检与主页在线重搜 ----------------
  let researchRowEls = {};

  function testStatusBadgeCls(st) {
    if (st === 'ok') return 'badge-success';
    if (st === 'miss') return 'badge-info';
    if (st === 'ratelimit') return 'badge-warn';
    if (st === 'no_token') return 'badge-muted';
    return 'badge-danger';
  }

  function setTestCellLoading(providerId) {
    const el = document.querySelector(`[data-ptest="${providerId}"]`);
    if (el) el.innerHTML = '<span class="badge badge-info badge-pulse">自检中...</span>';
    const cid = providerId.startsWith('custom_') ? providerId.replace('custom_', '') : null;
    const cEl = cid ? document.querySelector(`[data-capi-ptest="${cid}"]`) : null;
    if (cEl) cEl.innerHTML = '<span class="badge badge-info badge-pulse">自检中...</span>';
  }

  function renderProviderTestResult(r) {
    const html = `<div><span class="badge ${testStatusBadgeCls(r.status)}">${escapeHtml(r.label)}</span></div>
      <div class="muted small">${r.latencyMs ? r.latencyMs + 'ms · ' : ''}${escapeHtml(r.usedToken || '')}</div>
      ${r.answerPreview ? `<div class="small" style="color:#4ade80;">样例答案：${escapeHtml(r.answerPreview)}</div>` : ''}
      ${(!r.ok && r.detail) || r.status === 'miss' ? `<div class="muted small">${escapeHtml(r.detail || '')}</div>` : ''}`;
    const el = document.querySelector(`[data-ptest="${r.providerId}"]`);
    if (el) el.innerHTML = html;
    if (r.providerId.startsWith('custom_')) {
      const cid = r.providerId.replace('custom_', '');
      const cEl = document.querySelector(`[data-capi-ptest="${cid}"]`);
      if (cEl) cEl.innerHTML = html;
    }
  }

  document.addEventListener('click', async (ev) => {
    const tBtn = ev.target.closest('[data-test-provider]');
    if (tBtn) {
      const pid = tBtn.dataset.testProvider;
      const row = tBtn.closest('tr');
      const tokInp = row ? row.querySelector('.tok-input') : null;
      const body = { providerId: pid };
      if (tokInp && tokInp.value.trim()) body.token = tokInp.value.trim();
      tBtn.disabled = true;
      tBtn.textContent = '检测中';
      setTestCellLoading(pid);
      try {
        const res = await api('/api/providers/test', 'POST', body);
        if (res.result) renderProviderTestResult(res.result);
      } catch (e) {
        const el = document.querySelector(`[data-ptest="${pid}"]`);
        if (el) el.innerHTML = `<span class="badge badge-danger">检测失败</span><div class="muted small">${escapeHtml(e.message)}</div>`;
      } finally {
        tBtn.disabled = false;
        tBtn.textContent = '检测';
      }
      return;
    }

    const cBtn = ev.target.closest('[data-capi-test]');
    if (cBtn) {
      const cid = cBtn.dataset.capiTest;
      const pid = `custom_${cid}`;
      cBtn.disabled = true;
      cBtn.textContent = '检测中';
      setTestCellLoading(pid);
      try {
        const res = await api('/api/providers/test', 'POST', { providerId: pid });
        if (res.result) renderProviderTestResult(res.result);
      } catch (e) {
        const cEl = document.querySelector(`[data-capi-ptest="${cid}"]`);
        if (cEl) cEl.textContent = '检测失败：' + e.message;
      } finally {
        cBtn.disabled = false;
        cBtn.textContent = '检测';
      }
    }
  });

  $('btnTestAllProviders').onclick = async () => {
    try {
      const r = await api('/api/providers/test-all', 'POST', {});
      if (r.started) {
        const btn = $('btnTestAllProviders');
        btn.disabled = true;
        btn.textContent = '全部检测中...';
      }
    } catch (e) { alert(e.message); }
  };

  function buildResearchRow(item) {
    const q = item.question || {};
    const freeHits = (item.results || []).filter((r) => r.kind === 'free' && r.status === 'hit');
    const tokHits = (item.results || []).filter((r) => r.kind === 'token' && r.status === 'hit');
    const others = (item.results || []).filter((r) => r.status !== 'hit');

    const hitTags = (arr) => arr.length
      ? arr.map((r) => `<span class="job-tag passed" title="返回：${escapeHtml(r.rawPreview || '')}">${escapeHtml(r.name)} → ${escapeHtml((r.texts.join('/') || r.letters.join('')) || r.rawPreview).slice(0, 26)}</span>`).join('')
      : '<span class="muted small">无命中</span>';
    const otherTags = others.length
      ? others.map((r) => {
        const icon = r.status === 'ratelimit' ? '限流' : r.status === 'miss' ? '未中' : r.status === 'error' ? '异常' : '未测';
        return `<span class="trace-badge ${r.status === 'miss' ? 'miss' : r.status}" title="${escapeHtml(r.detail || '')}">${escapeHtml(r.name.slice(0, 8))}:${icon}</span>`;
      }).join('')
      : '<span class="muted small">-</span>';

    let judgeHtml = '';
    if (item.consensus === 'none') {
      judgeHtml = `<span class="badge badge-muted">未找到答案</span><div class="muted small">${escapeHtml(item.consensusLabel)}</div>`;
    } else {
      const cls = item.consensus === 'disputed' ? 'badge-warn' : 'badge-success';
      const ansText = item.best.texts.length ? item.best.texts.join(' / ') : item.best.letters.join('');
      judgeHtml = `<div><span class="badge ${cls}">${escapeHtml(item.consensusLabel.split('（')[0])}</span></div>
        <div class="mt6"><b>建议答案：${escapeHtml(ansText.slice(0, 60)) || (item.best.letters || []).join('')}</b></div>
        <div class="muted small">支持 ${item.best.votes}/${item.best.totalHits} 票（${escapeHtml((item.best.supporters || []).join('、'))}）</div>`;
    }

    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${escapeHtml(q.stem)}<div class="muted small">${escapeHtml((q.options || []).map((o, i) => String.fromCharCode(65 + i) + '.' + o).join('  ')).slice(0, 120)}</div></td>
      <td>${hitTags(freeHits)}</td><td>${hitTags(tokHits)}</td><td>${otherTags}</td><td>${judgeHtml}</td>`;
    return tr;
  }

  $('btnResearchTiku').onclick = async () => {
    const btn = $('btnResearchTiku');
    btn.disabled = true;
    btn.textContent = '正在搜索题库...';
    researchRowEls = {};
    $('researchStatusText').textContent = '正在发起在线题库搜索（免费 + 已配置 Token 题库）...';
    try {
      await api('/api/tiku/research', 'POST', {
        stem: $('researchStem').value.trim(),
        type: $('researchType').value,
        options: $('researchOptions').value.trim()
      });
    } catch (e) {
      btn.disabled = false;
      btn.textContent = '重新在题库搜索';
      $('researchStatusText').textContent = '搜索失败：' + e.message;
      alert(e.message);
    }
  };

  // ---------------- Init ----------------
  async function init() {
    try {
      const data = await api('/api/state');
      providerCatalog = data.providerCatalog || [];
      coursesOverview = data.coursesOverview || { courses: [], globalExams: [], login: {} };
      applyConfig(data.config);
      renderProviderTables();
      applyTiku(data.tiku);
      renderCourses();
      applyBrowser(data.browser);
      applyTask(data.task);
      applyProgress(data.task.progress);
      $('logBox').innerHTML = '';
      (data.logs || []).forEach(appendLog);
      (data.task.questions || []).slice().reverse().forEach(prependQuestion);
      $('connBadge').className = 'badge badge-success';
      $('connBadge').textContent = 'WebUI 已连接';
      connectEvents();
    } catch (err) {
      $('connBadge').className = 'badge badge-danger';
      $('connBadge').textContent = '连接失败：' + err.message;
    }
  }

  init();
})();
