import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { DATA_DIR, atomicWriteJson } from './config.js';
import { textSimilarity } from './tiku-sim.js';

const DEFAULT_BASES = {
  courseListUrl: 'https://mooc2-ans.chaoxing.com/mooc2-ans/visit/courselistdata',
  interactionUrl: 'https://mooc2-ans.chaoxing.com/mooc2-ans/visit/interaction',
  stuMiddleUrl: 'https://mooc1.chaoxing.com/visit/stucoursemiddle',
  studentCourseUrl: 'https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse',
  cardsUrl: 'https://mooc1.chaoxing.com/mooc-ans/knowledge/cards',
  examListUrl: 'https://mooc1-api.chaoxing.com/exam-ans/exam/test/examcode/examlist',
  studyPageBase: 'https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentstudy',
  ananasBase: 'https://mooc1.chaoxing.com/ananas'
};

const TYPE_LABELS = {
  video: '视频', audio: '音频', document: '文档', workid: '作业/测验', read: '阅读', live: '直播', hyperlink: '链接', other: '其他'
};

export function courseKeyOf(c) {
  return `${c.courseId}_${c.clazzId}`;
}

export class CourseCrawler {
  constructor({ browserManager, emitLog, emitEvent, baseUrls }) {
    this.browser = browserManager;
    this.emitLog = emitLog;
    this.emitEvent = emitEvent;
    this.bases = { ...DEFAULT_BASES, ...(baseUrls || {}) };
    this.courses = [];
    this.courseDetails = {};
    this.globalExams = [];
    this.globalExamsAt = 0;
    this.loginState = { loggedIn: false, uid: '', checkedAt: 0 };
    this.refreshingCourses = false;
    this.refreshingDetailKeys = new Set();
    this.cacheFile = path.join(DATA_DIR, 'courses-cache.json');
    this.loadCache();
  }

  loadCache() {
    try {
      if (fs.existsSync(this.cacheFile)) {
        const j = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
        if (Array.isArray(j.courses)) this.courses = j.courses;
        if (j.courseDetails) this.courseDetails = j.courseDetails;
        if (Array.isArray(j.globalExams)) this.globalExams = j.globalExams;
      }
    } catch {
      // ignore corrupt cache
    }
  }

  saveCache() {
    try {
      atomicWriteJson(this.cacheFile, {
        courses: this.courses,
        courseDetails: this.courseDetails,
        globalExams: this.globalExams,
        savedAt: new Date().toISOString()
      });
    } catch (err) {
      this.emitLog(`保存课程缓存失败：${err.message}`, 'warn');
    }
  }

  getContext() {
    return this.browser.context;
  }

  async checkLogin() {
    const ctx = this.getContext();
    if (!ctx) {
      this.loginState = { loggedIn: false, uid: '', checkedAt: Date.now() };
      return this.loginState;
    }
    try {
      const cookies = await ctx.cookies();
      const uidCookie = cookies.find((c) => (c.name === '_uid' || c.name === 'UID') && /chaoxing/i.test(c.domain)) ||
        cookies.find((c) => (c.name === '_uid' || c.name === 'UID'));
      const uid = uidCookie ? String(uidCookie.value) : '';
      this.loginState = { loggedIn: Boolean(uid), uid: uid ? uid.slice(0, 3) + '****' : '', checkedAt: Date.now() };
    } catch {
      // keep previous
    }
    return this.loginState;
  }

  async ensureRequest() {
    const ctx = this.getContext();
    if (!ctx || !this.browser.isRunning()) throw new Error('便携浏览器未运行');
    return ctx.request;
  }

  async getHtml(url, params, headers = {}) {
    const request = await this.ensureRequest();
    const resp = await request.get(url, { params, headers, timeout: 20000 });
    const text = await resp.text();
    if (resp.status() === 429 || resp.status() === 403 || /antispider|访问过于频繁|请完成安全验证/i.test(text)) {
      throw new Error(`触发平台访问限制（HTTP ${resp.status()}），已自动停止本轮抓取以防封号`);
    }
    return { text, url: resp.url(), status: resp.status() };
  }

  async postFormHtml(url, form, headers = {}) {
    const request = await this.ensureRequest();
    const resp = await request.post(url, { form, headers, timeout: 20000 });
    const text = await resp.text();
    if (resp.status() === 429 || resp.status() === 403 || /antispider|访问过于频繁/i.test(text)) {
      throw new Error(`触发平台访问限制（HTTP ${resp.status()}）`);
    }
    return { text, url: resp.url(), status: resp.status() };
  }

  sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  parseCourseListHtml(html) {
    const $ = cheerio.load(html);
    const out = [];
    const seen = new Set();
    const addCourse = (c) => {
      if (!c.courseId || !c.clazzId) return;
      const key = courseKeyOf(c);
      if (seen.has(key)) return;
      seen.add(key);
      c.id = key;
      out.push(c);
    };

    $('div.course').each((_, el) => {
      const $el = $(el);
      if ($el.find('.not-open-tip').length) return;
      const href = $el.find('a[href*="courseid"]').first().attr('href') || '';
      const cpiM = href.match(/cpi=(\d+)/);
      const courseId = $el.find('input.courseId').first().attr('value') || (href.match(/courseid=(\d+)/) || [])[1] || '';
      const clazzId = $el.find('input.clazzId').first().attr('value') || (href.match(/clazzid=(\d+)/) || [])[1] || '';
      const title = $el.find('span.course-name').first().attr('title') || $el.find('span.course-name').first().text().trim() || $el.find('a.clicktitle').first().text().trim();
      const teacherEl = $el.find('p.line2.color3, p.color3, p.margint10').filter((i, p) => !/color2/.test($(p).attr('class') || '')).last();
      const teacher = teacherEl.attr('title') || teacherEl.text().trim() || '';
      addCourse({
        courseId: String(courseId), clazzId: String(clazzId), cpi: cpiM ? cpiM[1] : '',
        title: title || `课程 ${courseId}`, teacher, desc: '', status: '正常', hasDetail: Boolean(this.courseDetails[`${courseId}_${clazzId}`])
      });
    });

    if (!out.length) {
      const re = /stucoursemiddle\?courseid=(\d+)&clazzid=(\d+)&cpi=(\d+)/g;
      let m;
      while ((m = re.exec(html))) {
        const seg = html.slice(m.index, m.index + 2600);
        const nm = seg.match(/course-name[^>]*title="([^"]+)"/);
        const tp = seg.match(/<p class="line2 color3"[^>]*title="([^"]+)"/);
        addCourse({
          id: `${m[1]}_${m[2]}`, courseId: m[1], clazzId: m[2], cpi: m[3],
          title: nm ? decodeEntities(nm[1]) : `课程 ${m[1]}`,
          teacher: tp ? decodeEntities(tp[1]) : '', desc: '', status: '正常'
        });
      }
    }
    return out;
  }

  async refreshCourses({ includeFolders = true } = {}) {
    if (this.refreshingCourses) return this.courses;
    this.refreshingCourses = true;
    try {
      await this.checkLogin();
      if (!this.loginState.loggedIn && !this.bases.isMock) {
        throw new Error('尚未检测到学习通登录状态（缺少 _uid Cookie），请先在便携 Chrome 标签页登录');
      }
      this.emitLog('开始抓取学习通课程列表...');
      const headers = { Referer: 'https://mooc2-ans.chaoxing.com/mooc2-ans/visit/interaction' };
      const form = { courseType: '1', courseFolderId: '0', query: '', superstarClass: '0' };
      const { text, url } = await this.postFormHtml(this.bases.courseListUrl, form, headers);
      if (/passport2\.chaoxing\.com\/login|用户登录/.test(url) || /用户登录/.test(text.slice(0, 2000))) {
        this.loginState.loggedIn = false;
        throw new Error('Cookie 已失效（页面跳转登录页），请在便携 Chrome 重新登录');
      }
      const list = this.parseCourseListHtml(text);

      if (includeFolders) {
        try {
          const folderHtml = (await this.getHtml(this.bases.interactionUrl)).text;
          const $ = cheerio.load(folderHtml);
          const folderIds = [];
          $('ul.file-list > li[fileid]').each((_, li) => {
            const fid = $(li).attr('fileid');
            if (fid) folderIds.push(fid);
          });
          for (const fid of folderIds.slice(0, 30)) {
            await this.sleep(120);
            try {
              const fHtml = (await this.postFormHtml(this.bases.courseListUrl, {
                courseType: '1', courseFolderId: String(fid), query: '', superstarClass: '0'
              }, headers)).text;
              list.push(...this.parseCourseListHtml(fHtml));
            } catch (err) {
              this.emitLog(`读取课程文件夹 ${fid} 失败：${err.message}`, 'warn');
            }
          }
        } catch (err) {
          this.emitLog(`课程文件夹列表读取失败（忽略，已保留主列表）：${err.message}`, 'warn');
        }
      }

      const merged = new Map();
      for (const c of list) {
        const key = courseKeyOf(c);
        const detail = this.courseDetails[key];
        const prev = this.courses.find((p) => courseKeyOf(p) === key);
        merged.set(key, {
          ...c,
          progress: detail?.progress || prev?.progress || null,
          hasDetail: Boolean(detail || prev?.hasDetail),
          examsCount: detail?.exams?.length ?? prev?.examsCount ?? null
        });
      }
      this.courses = [...merged.values()];
      this.saveCache();
      this.emitLog(`课程列表抓取完成，共 ${this.courses.length} 门课程`, 'success');
      this.emitEvent({ kind: 'courses', data: this.getOverview() });
      return this.courses;
    } finally {
      this.refreshingCourses = false;
    }
  }

  parseChaptersHtml(html) {
    const $ = cheerio.load(html);
    let progress = null;
    // 去掉所有标签后匹配，兼容多层 span 嵌套、空格与全角冒号
    const plain = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const pm = plain.match(/已完成任务点\s*[:：]?\s*(\d+)\s*\/\s*(\d+)/);
    if (pm) progress = { done: Number(pm[1]), total: Number(pm[2]) };

    const chapters = [];
    const seenIds = new Set();
    let order = 0;

    const extractFromLi = (li, unitTitle) => {
      const $li = $(li);
      const $p = $li.find('div[id^="cur"]').first();
      const itemDiv = $li.find('div.chapter_item[title]').first();
      if (!$p.length && !itemDiv.length) return;
      let id = '';
      if ($p.length) {
        const m = ($p.attr('id') || '').match(/cur(\d+)/);
        id = m ? m[1] : '';
      }
      if (!id) {
        id = String(itemDiv.attr('data') || itemDiv.attr('id') || '').replace(/^cur/, '');
      }
      if (!id || seenIds.has(id)) return;

      const text = $li.text().replace(/\s+/g, ' ');
      const title = ($p.find('a.clicktitle').first().text() || itemDiv.attr('title') || $li.find('a.clicktitle').first().text() || '').trim();
      if (!title) return;
      const jobVal = $li.find('input.knowledgeJobCount').first().attr('value');
      const ufVal = $li.find('input.jobUnfinishCount, .jobUnfinishCount').first().attr('value');
      const unFinishCount = ufVal !== undefined && ufVal !== '' && Number.isFinite(Number(ufVal)) ? Number(ufVal) : null;
      const pendingText = $li.find('.catalog_points_yi').first().text() || '';
      const pendingM = pendingText.match(/\d+/);
      const pendingCount = pendingM ? Number(pendingM[0]) : unFinishCount;
      const jobCount = Number(jobVal) || (pendingCount !== null ? pendingCount : 0);
      const tipsText = ($li.find('span.bntHoverTips').text() || '').trim();
      const htmlFrag = $li.html() || '';
      const hasDoneIcon = $li.find('.icon_yiwanc, .icon-yiwanc, .icon_pass, .icon_wanc').length > 0 || htmlFrag.includes('icon_yiwanc');
      // 注意不能用简单的 includes('已完成')，因为“未完成”“已完成1/2”都会包含该子串
      const strictTipDone = tipsText.includes('已完成') && !tipsText.includes('未完成') && !/\d+\s*[\/／]\s*\d+/.test(tipsText);
      let completed;
      if (unFinishCount !== null) completed = unFinishCount === 0;
      else if (hasDoneIcon) completed = true;
      else if (pendingCount !== null) completed = pendingCount === 0;
      else completed = strictTipDone;

      const locked = !completed && (tipsText.includes('未开放') || tipsText.includes('解锁') || text.includes('暂未开放') || text.includes('未开放') || /icon_suo/.test(htmlFrag));
      seenIds.add(id);
      order++;
      chapters.push({
        id, order, unitTitle: unitTitle || `第 ${Math.ceil(order / 10)} 组`,
        title: decodeEntities(title),
        jobCount: jobCount || 0,
        unFinishCount,
        pendingCount,
        pageCompleted: Boolean(completed),
        completed: Boolean(completed),
        locked: Boolean(locked && !completed),
        jobs: [],
        jobsLoaded: false
      });
    };

    const units = $('div.chapter_unit');
    if (units.length) {
      units.each((uIdx, unit) => {
        const $u = $(unit);
        const unitTitle = $u.find('.newCatalog_name a.clicktitle span[title], .catalog_name a.clicktitle').first().attr('title') ||
          $u.find('.newCatalog_name, .catalog_name, .chapter-title').first().text().trim() ||
          `第 ${uIdx + 1} 单元`;
        $u.find('li').each((_, li) => extractFromLi(li, unitTitle));
      });
    }
    if (!chapters.length) {
      $('li').each((_, li) => {
        if ($(li).find('li').length > 0 && $(li).find('div[id^="cur"], div.chapter_item').length === 0) return;
        extractFromLi(li, '全部章节');
      });
    }
    // 若没有官方进度文本但有小节未完成数输入框，按 OCS 的 unFinishCount 汇总已做任务数
    if (!progress && chapters.some((c) => c.unFinishCount !== null)) {
      let total = 0;
      let done = 0;
      for (const c of chapters) {
        const uf = c.unFinishCount;
        const tc = c.jobCount || uf || 0;
        if (uf !== null) {
          total += Math.max(tc, uf);
          done += Math.max(0, Math.max(tc, uf) - uf);
        } else if (c.pageCompleted) {
          total += tc;
          done += tc;
        } else {
          total += tc;
        }
      }
      progress = { done, total };
    }
    return { chapters, progress };
  }

  extractMArg(html) {
    const compact = html.replace(/\r/g, '');
    const m = compact.match(/mArg\s*=\s*(\{[\s\S]*?\});/);
    if (!m) return null;
    try {
      return JSON.parse(m[1]);
    } catch {
      // 尝试花括号配对
      const start = compact.indexOf('mArg');
      const braceStart = compact.indexOf('{', start);
      let depth = 0;
      let inStr = false;
      let esc = false;
      for (let i = braceStart; i < compact.length; i++) {
        const ch = compact[i];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            try { return JSON.parse(compact.slice(braceStart, i + 1)); } catch { return null; }
          }
        }
      }
      return null;
    }
  }

  async fetchChapterJobs(course, pointId) {
    const allJobs = [];
    const seenJobs = new Set();
    let notOpen = false;
    for (let num = 0; num < 6; num++) {
      if (num > 0) await this.sleep(90);
      const { text } = await this.getHtml(this.bases.cardsUrl, {
        clazzid: course.clazzId, courseid: course.courseId, knowledgeid: pointId,
        ut: 's', cpi: course.cpi, v: '2025-0424-1038-3', mooc2: '1', num: String(num),
        _dc: String(Date.now() + num)
      });
      if (text.includes('章节未开放') || text.includes('未开放')) {
        notOpen = true;
        break;
      }
      const mArg = this.extractMArg(text);
      const attachments = Array.isArray(mArg?.attachments) ? mArg.attachments : [];
      let newCount = 0;
      attachments.forEach((card, cardIdx) => {
        const prop = card.property || {};
        const typeRaw = String(card.type || '').toLowerCase();
        const isLive = typeRaw.includes('live') || prop.liveId || prop.streamName;
        // 任务类型对照超星真实模块（OCS：insertbook/insertdoc/insertflash/work/insertaudio/insertvideo）
        const mod = String(prop.module || '').toLowerCase();
        let type = isLive ? 'live' : (['video', 'audio', 'document', 'workid', 'read'].includes(typeRaw) ? typeRaw : '');
        if (!type) {
          if (typeRaw === 'work') type = 'workid';
          else if (mod === 'work') type = 'workid';
          else if (mod === 'insertaudio') type = 'audio';
          else if (mod === 'insertvideo') type = 'video';
          else if (mod === 'insertdoc' || mod === 'insertbook' || mod === 'insertflash') type = 'document';
          else type = 'other';
        }

        // 关键：超星 jobid 或 _jobid 存在才是任务点；测验不是任务点时没有 jobid 或为空字符串
        const jobidRaw = card.jobid || prop._jobid || prop.jobid || '';
        const isJobFlag = toBool(card.job);
        const hasWorkId = Boolean(prop.workid) && type === 'workid';
        if (!jobidRaw && !isJobFlag && !hasWorkId) return; // 非任务点嵌入资源不计入任务点列表
        const jobid = String(jobidRaw || prop.workid || `job_${pointId}_${cardIdx}`);
        if (seenJobs.has(jobid)) return;
        seenJobs.add(jobid);
        newCount++;

        // isPassed 只有音视频有；非媒体不拿它硬判，记 statusKnown 由小节完成状态推导
        let isPassed = false;
        let statusKnown = false;
        if (type === 'video' || type === 'audio') {
          isPassed = toBool(card.isPassed);
          statusKnown = true;
        } else {
          const explicit = card.isPassed !== undefined && card.isPassed !== null ? toBool(card.isPassed) : toBool(prop.isPassed ?? prop.isPass);
          const readDone = type === 'read' && toBool(prop.read);
          if (explicit || readDone) {
            isPassed = true;
            statusKnown = true;
          }
        }
        allJobs.push({
          jobid, type, typeLabel: TYPE_LABELS[type] || type,
          module: mod || '',
          title: prop.name || prop.title || prop.bookname || TYPE_LABELS[type] || type,
          objectid: card.objectId || prop.objectid || '',
          mid: card.mid || '',
          isPassed,
          explicitPassed: isPassed,
          statusKnown,
          otherinfo: card.otherInfo || card.otherinfo || '',
          jtoken: card.jtoken || prop.jtoken || '',
          enc: card.enc || ''
        });
      });
      if (num === 0 && !attachments.length) break;
      if (num >= 1 && newCount === 0) break;
    }
    return { jobs: allJobs, notOpen };
  }

  async fetchCourseDetail(courseKey, { includeJobs = true, force = false } = {}) {
    let course = this.courses.find((c) => courseKeyOf(c) === courseKey);
    if (!course) {
      // 尝试仅按 courseId 匹配
      const cid = String(courseKey).split('_')[0];
      course = this.courses.find((c) => String(c.courseId) === cid);
    }
    if (!course) throw new Error(`未找到课程 ${courseKey}，请先刷新课程列表`);
    const key = courseKeyOf(course);
    const existing = this.courseDetails[key];
    if (existing && !force && (!includeJobs || existing.jobsLoaded)) {
      return existing;
    }
    if (this.refreshingDetailKeys.has(key)) {
      return existing || { course, chapters: [], exams: [], loading: true };
    }
    this.refreshingDetailKeys.add(key);
    try {
      this.emitLog(`开始抓取课程《${course.title}》的章节、任务点和考试信息...`);
      // 1. 课程中间页拿 enc/openc 和考试/作业入口
      let enc = '';
      let openc = '';
      const examLinks = [];
      try {
        const midHtml = (await this.getHtml(this.bases.stuMiddleUrl, { courseid: course.courseId, clazzid: course.clazzId, cpi: course.cpi })).text;
        const hidden = (id) => {
          const m = midHtml.match(new RegExp(`id=["']${id}["'][^>]*value=["']([^"']*)["']`)) ||
            midHtml.match(new RegExp(`value=["']([^"']*)["'][^>]*id=["']${id}["']`));
          return m ? m[1] : '';
        };
        enc = hidden('enc');
        openc = hidden('openc');
        const $ = cheerio.load(midHtml);
        $('a[href]').each((_, a) => {
          const href = $(a).attr('href') || '';
          const t = $(a).text().trim();
          if ((/exam|考试/i.test(href) || t.includes('考试')) && !/javascript:|#/.test(href)) {
            try { examLinks.push(new URL(href, this.bases.stuMiddleUrl).href); } catch { /* ignore */ }
          }
        });
      } catch (err) {
        this.emitLog(`课程中间页读取异常（继续尝试直接读章节）：${err.message}`, 'warn');
      }

      // 2. 章节列表
      const params = { courseid: course.courseId, clazzid: course.clazzId, cpi: course.cpi, ut: 's', t: String(Date.now()) };
      if (enc) params.enc = enc;
      if (openc) params.openc = openc;
      const stu = await this.getHtml(this.bases.studentCourseUrl, params);
      if (stu.text.includes('没有此页面访问权限') || stu.text.includes('passport2.chaoxing.com')) {
        throw new Error('章节页权限校验失败或 Cookie 失效，请重新登录后重试');
      }
      const parsed = this.parseChaptersHtml(stu.text);
      const chapters = parsed.chapters;

      // 3. 各小节任务点（限速）
      if (includeJobs) {
        for (let i = 0; i < chapters.length; i++) {
          const ch = chapters[i];
          this.emitEvent({ kind: 'crawlProgress', data: { courseKey: key, chapterDone: i, chapterTotal: chapters.length, title: ch.title } });
          if (ch.locked) {
            ch.jobsLoaded = true;
            ch.notOpen = true;
            await this.sleep(40);
            continue;
          }
          try {
            const res = await this.fetchChapterJobs(course, ch.id);
            ch.jobs = res.jobs;
            ch.notOpen = res.notOpen;
            ch.jobsLoaded = true;
            this.resolveChapterJobs(ch);

          } catch (err) {
            this.emitLog(`读取章节 ${ch.title} 任务点失败：${err.message}`, 'warn');
            if (err.message.includes('访问限制')) break;
          }
          await this.sleep(130);
        }
      }

      // 4. 考试信息
      let exams = [];
      try {
        exams = await this.fetchExamsForCourse(course, examLinks);
      } catch (err) {
        this.emitLog(`课程考试信息读取失败：${err.message}`, 'warn');
      }

      // 若之前已抓过任务点且本次未要求抓任务点，保留原有 jobs 数据
      let mergedJobsLoaded = Boolean(includeJobs);
      if (!includeJobs && existing?.jobsLoaded) {
        mergedJobsLoaded = true;
        for (const ch of chapters) {
          const oldCh = existing.chapters?.find((c) => c.id === ch.id);
          if (oldCh?.jobsLoaded) {
            ch.jobs = oldCh.jobs;
            ch.jobsLoaded = true;
            ch.jobsTotal = oldCh.jobs.length;

          }
        }
      }

      for (const ch of chapters) {
        if (ch.jobsLoaded && ch.jobs.length) {
          ch.completed = !ch.locked && (ch.jobs.every((j) => j.isPassed) || ch.pageCompleted);
        }
      }

      const detail = {
        courseKey: key,
        course: { ...course },
        chapters,
        serverProgress: parsed.progress,
        progress: null,
        exams,
        fetchedAt: new Date().toISOString(),
        jobsLoaded: mergedJobsLoaded
      };
      this.courseDetails[key] = detail;
      this.recomputeDetailProgress(key);
      const listEntry = this.courses.find((c) => courseKeyOf(c) === key);
      if (listEntry) {
        listEntry.progress = detail.progress;
        listEntry.hasDetail = true;
        listEntry.examsCount = exams.length;
      }
      this.saveCache();
      this.emitEvent({ kind: 'courseDetail', data: detail });
      this.emitEvent({ kind: 'courses', data: this.getOverview() });
      this.emitLog(`《${course.title}》解析完成：${chapters.length} 个小节，${exams.length} 场考试记录`, 'success');
      return detail;
    } finally {
      this.refreshingDetailKeys.delete(key);
    }
  }

  recomputeDetailProgress(courseKey) {
    const detail = this.courseDetails[courseKey];
    if (!detail) return null;
    const chs = detail.chapters || [];
    let jobsDone = 0;
    let jobsTotal = 0;
    for (const ch of chs) {
      const jobs = ch.jobs || [];
      if (ch.jobsLoaded && jobs.length) {
        jobsTotal += jobs.length;
        jobsDone += jobs.filter((j) => j.isPassed).length;
      } else {
        jobsTotal += ch.jobCount || 0;
        if (ch.pageCompleted) jobsDone += ch.jobCount || 0;
      }
    }
    const sp = detail.serverProgress;
    detail.progress = {
      done: sp ? sp.done : jobsDone,
      total: sp ? sp.total : jobsTotal,
      jobsDone,
      jobsTotal
    };
    const listEntry = this.courses.find((c) => courseKeyOf(c) === courseKey);
    if (listEntry) listEntry.progress = detail.progress;
    return detail.progress;
  }

  resolveChapterJobs(ch) {
    const jobs = ch || {};
    const list = jobs.jobs || [];
    const sectionDone = jobs.pageCompleted || jobs.unFinishCount === 0;
    for (const j of list) {
      j.isPassed = Boolean(j.explicitPassed ?? j.isPassed);
      j.inferred = false;
      if (j.type === 'video' || j.type === 'audio') {
        j.statusLabel = j.isPassed ? '已完成' : '未完成';
        continue;
      }
      if (j.isPassed) {
        j.statusLabel = '已完成';
      } else if (sectionDone) {
        j.isPassed = true;
        j.inferred = true;
        j.statusLabel = '已完成(按小节)';
      } else {
        j.statusLabel = '状态按小节核对';
      }
    }
  }

  async refreshProgressFromPage(courseKey) {
    const detail = this.courseDetails[courseKey];
    if (!detail) return null;
    try {
      const meta = await this.peekChapterMeta(courseKey);
      detail.serverProgress = meta.progress || detail.serverProgress;
      for (const ch of detail.chapters) {
        const fresh = meta.chapters.find((c) => c.id === ch.id);
        if (fresh) {
          ch.locked = fresh.locked;
          ch.pageCompleted = fresh.pageCompleted ?? fresh.completed;
          ch.unFinishCount = fresh.unFinishCount ?? null;
          if (!ch.jobsLoaded || !ch.jobs.length) ch.jobCount = fresh.jobCount || ch.jobCount;
        }
      }
      // 汇总每节“已完成”：任务点全部通过，或服务器页小节标记已完成且无剩余未过任务
      for (const ch of detail.chapters) {
        const jobs = ch.jobs || [];
        this.resolveChapterJobs(ch);
        const allJobsPassed = jobs.length > 0 && jobs.every((j) => j.isPassed);
        ch.completed = !ch.locked && (ch.pageCompleted || ch.unFinishCount === 0 || allJobsPassed);
      }
      this.recomputeDetailProgress(courseKey);
      this.saveCache();
      this.emitEvent({ kind: 'courseDetail', data: detail });
      this.emitEvent({ kind: 'courses', data: this.getOverview() });
    } catch (err) {
      this.emitLog(`刷新官方已做进度失败：${err.message}`, 'warn');
    }
    return detail.progress;
  }

  async completeDocumentOrRead(course, chapter, job) {
    const ananas = this.bases.ananasBase || 'https://mooc1.chaoxing.com/ananas';
    const kidM = (job.otherinfo || '').match(/nodeId_(\d+)-/);
    const knowledgeid = kidM ? kidM[1] : String(chapter.id);
    const baseParams = {
      jobid: job.jobid,
      knowledgeid,
      courseid: course.courseId,
      clazzid: course.clazzId,
      jtoken: job.jtoken || ''
    };
    const headers = {
      Referer: this.getStudyUrl(course, chapter.id),
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36'
    };
    try {
      if (job.type === 'read') {
        const { text, status } = await this.getHtml(`${ananas}/job/readv2`, baseParams, headers);
        return { ok: status === 200, msg: text.slice(0, 120), type: 'read' };
      }
      // 默认按 PDF/文档任务处理
      const { text, status } = await this.getHtml(`${ananas}/job/document`, { ...baseParams, _dc: String(Date.now()) }, headers);
      return { ok: status === 200, msg: text.slice(0, 120), type: 'document' };
    } catch (err) {
      return { ok: false, msg: err.message, type: job.type };
    }
  }

  async peekChapterMeta(courseKey) {
    const course = this.courses.find((c) => courseKeyOf(c) === courseKey);
    if (!course) throw new Error(`未找到课程 ${courseKey}`);
    const params = { courseid: course.courseId, clazzid: course.clazzId, cpi: course.cpi, ut: 's', t: String(Date.now()), fromMiddle: '1' };
    try {
      const midHtml = (await this.getHtml(this.bases.stuMiddleUrl, { courseid: course.courseId, clazzid: course.clazzId, cpi: course.cpi })).text;
      const encM = midHtml.match(/id=["']enc["'][^>]*value=["']([^"']*)["']/);
      if (encM) params.enc = encM[1];
    } catch { /* ignore */ }
    const html = (await this.getHtml(this.bases.studentCourseUrl, params)).text;
    return this.parseChaptersHtml(html);
  }

  async fetchExamsForCourse(course, extraLinks = []) {
    const exams = [];
    const seen = new Set();
    const pushExam = (e) => {
      if (!e || !e.title) return;
      const dedup = `${e.title}|${e.startTime || ''}|${e.url || ''}`;
      if (seen.has(dedup)) return;
      seen.add(dedup);
      exams.push({ id: dedup, ...e });
    };

    // A. 全校考试列表接口
    if (Date.now() - this.globalExamsAt > 5 * 60 * 1000) {
      try {
        const gHtml = (await this.getHtml(this.bases.examListUrl)).text;
        this.globalExams = parseExamTableHtml(gHtml, this.bases.examListUrl);
        this.globalExamsAt = Date.now();
      } catch (err) {
        this.emitLog(`全校考试列表读取失败（将继续查课程内考试入口）：${err.message}`, 'warn');
      }
    }
    for (const g of this.globalExams) {
      const urlStr = g.url || '';
      const matchCourse = urlStr.includes(`courseid=${course.courseId}`) || urlStr.includes(`courseId=${course.courseId}`) ||
        (course.title && course.title.length >= 3 && (g.rawText?.includes(course.title) || textSimilarity(g.rawText || '', course.title) > 0.5));
      if (matchCourse) pushExam({ ...g, matchedBy: '全校考试表匹配' });
    }

    // B. 课程页内考试链接
    const links = [...new Set(extraLinks)].slice(0, 4);
    for (const link of links) {
      try {
        await this.sleep(120);
        const { text, url } = await this.getHtml(link);
        const list = parseExamTableHtml(text, url || link);
        for (const item of list) pushExam(item);
        if (!list.length) {
          // 兜底：链接卡片式列表
          const $ = cheerio.load(text);
          $('a[href]').each((_, a) => {
            const href = $(a).attr('href') || '';
            const t = $(a).text().trim();
            if (href.includes('/exam/') && t && t.length >= 4 && t.length < 120 && !t.includes('返回')) {
              try {
                pushExam({ title: t, url: new URL(href, url || link).href, startTime: '', duration: '', status: '', answerStatus: '', score: '', method: '', source: '课程考试链接' });
              } catch { /* ignore */ }
            }
          });
        }
      } catch (err) {
        this.emitLog(`课程考试入口 ${link.slice(0, 80)} 读取失败：${err.message}`, 'warn');
      }
    }

    for (const e of exams) {
      const st = `${e.status} ${e.answerStatus}`;
      e.finished = /已交卷|已完成|已批阅|已结束作答|已提交/.test(st);
      e.canEnter = Boolean(e.url) && !/未开始/.test(st);
    }
    return exams;
  }

  getStudyUrl(course, chapterId) {
    const sep = this.bases.studyPageBase.includes('?') ? '&' : '?';
    return `${this.bases.studyPageBase}${sep}chapterId=${chapterId}&courseid=${course.courseId}&clazzid=${course.clazzId}&cpi=${course.cpi}&ut=s`;
  }

  getOverview() {
    return {
      courses: this.courses.map((c) => ({
        courseKey: courseKeyOf(c),
        courseId: c.courseId, clazzId: c.clazzId, cpi: c.cpi,
        title: c.title, teacher: c.teacher,
        progress: this.courseDetails[courseKeyOf(c)]?.progress || c.progress || null,
        hasDetail: Boolean(this.courseDetails[courseKeyOf(c)]?.jobsLoaded),
        examsCount: this.courseDetails[courseKeyOf(c)]?.exams?.length ?? null,
        loadingDetail: this.refreshingDetailKeys.has(courseKeyOf(c))
      })),
      globalExams: this.globalExams,
      login: this.loginState,
      refreshingCourses: this.refreshingCourses
    };
  }
}

export function parseExamTableHtml(html, baseUrl) {
  const $ = cheerio.load(html);
  const rows = [];
  const pushRow = ($tr) => {
    const tds = [];
    $tr.find('td').each((_, td) => {
      tds.push($(td).text().replace(/\s+/g, ' ').trim());
    });
    if (!tds.length) return;
    const links = [];
    $tr.find('a[href]').each((_, a) => {
      const href = $(a).attr('href') || '';
      if (/exam|test/i.test(href) && !href.includes('javascript:')) {
        try { links.push(new URL(href, baseUrl).href); } catch { /* ignore */ }
      }
    });
    const textAll = tds.join(' ');
    // 跳过表头或无关行
    if (/^(序号|名称|考试名称)$/.test(tds[0]) || (!/考试|测试|测验|期末|期中|作业|\d{4}-/.test(textAll) && !links.length)) return;
    let title = '';
    let startTime = '';
    let duration = '';
    let status = '';
    let answerStatus = '';
    let score = '';
    let method = '';
    if (tds.length >= 8) {
      title = tds[1];
      startTime = tds[2];
      duration = tds[3];
      status = tds[4];
      answerStatus = tds[5];
      score = tds[6];
      method = tds[7];
    } else {
      title = tds.find((t) => t.length >= 4 && !/^\d+$/.test(t) && !/^\d{4}-/.test(t)) || tds[0];
      startTime = tds.find((t) => /\d{4}-\d{2}-\d{2}/.test(t)) || '';
      status = tds.find((t) => /进行中|未开始|已结束|已结束考试/.test(t)) || '';
      answerStatus = tds.find((t) => /未作答|已作答|已交卷|未参加|可作答/.test(t)) || '';
    }
    if (!title) return;
    rows.push({
      title, startTime, duration, status, answerStatus, score, method,
      url: links[0] || '', source: '考试列表页', rawText: textAll
    });
  };

  $('tr.dataTr').each((_, tr) => pushRow($(tr)));
  if (!rows.length) {
    $('table tbody tr, table tr').each((_, tr) => pushRow($(tr)));
  }
  return rows;
}

function toBool(v) {
  if (v === true || v === 1) return true;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'yes';
  }
  return false;
}

function decodeEntities(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
}
