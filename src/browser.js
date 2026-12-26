import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { CFT_DIR, PROFILE_DIR, PROJECT_ROOT, loadConfig } from './config.js';

const execFileAsync = promisify(execFile);

const LAUNCH_ARGS = [
  '--start-maximized',
  '--disable-gpu',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--autoplay-policy=no-user-gesture-required',
  '--no-first-run',
  '--no-default-browser-check'
];

export class BrowserManager {
  constructor({ emitLog, emitEvent, onBridge, getSettings }) {
    this.emitLog = emitLog;
    this.emitEvent = emitEvent;
    this.onBridge = onBridge;
    this.getSettings = getSettings || (() => ({}));
    this.context = null;
    this.launching = false;
    this.downloading = false;
    this.exePath = null;
    this.webuiUrl = '';
    this.webuiOrigin = '';
    this.statusTimer = null;
    this.downloadState = { active: false, percent: 0, downloadedMB: 0, totalMB: 0 };
  }

  isRunning() {
    return Boolean(this.context);
  }

  isWebUiUrl(u) {
    if (!this.webuiOrigin || !u) return false;
    try {
      const p = new URL(u);
      return p.origin === this.webuiOrigin && (p.pathname === '/' || p.pathname === '/index.html');
    } catch {
      return false;
    }
  }

  getPreferredPage() {
    if (!this.context) return null;
    const pages = this.context.pages().filter((p) => !p.isClosed());
    if (!pages.length) return null;
    const nonWebUi = pages.filter((p) => !this.isWebUiUrl(p.url()));
    return (nonWebUi.length ? nonWebUi : pages)[(nonWebUi.length ? nonWebUi : pages).length - 1];
  }

  getState() {
    let url = '';
    let title = '';
    if (this.context) {
      const last = this.getPreferredPage();
      if (last) {
        url = last.url();
        try {
          last.title().then((t) => { title = t; }).catch(() => {});
        } catch {
          // ignore
        }
      }
    }
    return {
      running: Boolean(this.context),
      launching: this.launching,
      downloading: this.downloading,
      downloadState: { ...this.downloadState },
      exePath: this.exePath,
      detectedExe: this.findChromeExecutable(),
      profileDir: PROFILE_DIR,
      currentUrl: url,
      currentTitle: title,
      webuiUrl: this.webuiUrl,
      webuiTabOpen: this.context ? this.context.pages().some((p) => !p.isClosed() && this.isWebUiUrl(p.url())) : false
    };
  }

  findChromeExecutable() {
    const cfg = loadConfig();
    if (cfg.chromePath && fs.existsSync(cfg.chromePath)) return cfg.chromePath;

    const found = [];
    const walk = (dir, depth) => {
      if (depth > 4 || !fs.existsSync(dir)) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full, depth + 1);
        else if (e.isFile() && e.name.toLowerCase() === 'chrome.exe') found.push(full);
      }
    };
    walk(CFT_DIR, 0);
    if (!found.length) return '';
    found.sort((a, b) => (a.includes('chrome-win64') ? -1 : 1) - (b.includes('chrome-win64') ? -1 : 1));
    return found[0];
  }

  async ensureChrome() {
    const existing = this.findChromeExecutable();
    if (existing) {
      this.exePath = existing;
      return existing;
    }
    return this.downloadChrome();
  }

  async resolveDownloadUrls() {
    const fallbackVersion = '159.0.8154.112';
    let version = fallbackVersion;
    let officialUrl = `https://storage.googleapis.com/chrome-for-testing-public/${version}/win64/chrome-win64.zip`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const resp = await fetch('https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json', {
        signal: controller.signal
      });
      clearTimeout(timer);
      if (resp.ok) {
        const json = await resp.json();
        const stable = json.channels?.Stable;
        if (stable?.version) version = stable.version;
        const win64 = stable?.downloads?.chrome?.find((d) => d.platform === 'win64');
        if (win64?.url) officialUrl = win64.url;
      }
    } catch (err) {
      this.emitLog(`获取 Chrome for Testing 版本信息失败，使用固定版本 ${version}（${err.message}）`, 'warn');
    }
    const mirrorUrl = `https://cdn.npmmirror.com/binaries/chrome-for-testing/${version}/win64/chrome-win64.zip`;
    return [
      { label: 'npmmirror 国内镜像（同一官方包）', url: mirrorUrl },
      { label: 'Google 官方源', url: officialUrl }
    ];
  }

  async downloadChrome() {
    if (this.downloading) {
      throw new Error('Chrome for Testing 正在下载中，请稍候');
    }
    this.downloading = true;
    this.downloadState = { active: true, percent: 0, downloadedMB: 0, totalMB: 218 };
    const zipPath = path.join(CFT_DIR, 'chrome-win64.zip');
    const partPath = `${zipPath}.part`;

    try {
      fs.mkdirSync(CFT_DIR, { recursive: true });
      const candidates = await this.resolveDownloadUrls();
      let downloaded = false;
      let lastErr = null;

      for (const candidate of candidates) {
        this.emitLog(`开始从 ${candidate.label} 下载 Chrome for Testing：${candidate.url}`);
        try {
          await this.downloadFile(candidate.url, partPath);
          fs.renameSync(partPath, zipPath);
          downloaded = true;
          break;
        } catch (err) {
          lastErr = err;
          this.emitLog(`从 ${candidate.label} 下载失败：${err.message}，尝试备用源...`, 'warn');
        }
      }
      if (!downloaded) {
        throw new Error(`Chrome for Testing 下载失败：${lastErr?.message || '未知错误'}`);
      }

      this.emitLog('下载完成，正在解压到项目目录 chrome-for-testing/ ...');
      const escapedZip = zipPath.replace(/'/g, "''");
      const escapedDir = CFT_DIR.replace(/'/g, "''");
      await execFileAsync('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-Command',
        `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedDir}' -Force`
      ], { timeout: 180000 });

      try { fs.unlinkSync(zipPath); } catch { /* keep zip if locked */ }
      const exe = this.findChromeExecutable();
      if (!exe) throw new Error('解压后未找到 chrome.exe，请检查 chrome-for-testing 目录');
      this.exePath = exe;
      this.emitLog(`Chrome for Testing 就绪：${exe}（将长期保留在项目内）`, 'success');
      this.downloadState = { active: false, percent: 100, downloadedMB: this.downloadState.totalMB, totalMB: this.downloadState.totalMB };
      this.emitEvent({ kind: 'download', data: this.downloadState });
      return exe;
    } finally {
      this.downloading = false;
      this.downloadState.active = false;
      try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch { /* ignore */ }
    }
  }

  async downloadFile(url, destPart) {
    const controller = new AbortController();
    let stallTimer = setTimeout(() => controller.abort(), 20000);
    const resetStallTimer = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => controller.abort(), 20000);
    };
    try {
      const resp = await fetch(url, { signal: controller.signal });
      if (!resp.ok || !resp.body) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const total = Number(resp.headers.get('content-length')) || 218390088;
      this.downloadState.totalMB = Math.round((total / 1024 / 1024) * 10) / 10;
      const out = fs.createWriteStream(destPart);
      const reader = resp.body.getReader();
      let received = 0;
      let lastReport = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          resetStallTimer();
          out.write(Buffer.from(value));
          received += value.byteLength;
          const now = Date.now();
          if (now - lastReport > 1500) {
            lastReport = now;
            this.downloadState.downloadedMB = Math.round((received / 1024 / 1024) * 10) / 10;
            this.downloadState.percent = Math.min(99, Math.round((received / total) * 100));
            this.emitEvent({ kind: 'download', data: { ...this.downloadState } });
            this.emitLog(`浏览器下载进度：${this.downloadState.percent}%（${this.downloadState.downloadedMB}/${this.downloadState.totalMB} MB）`);
          }
        }
        await new Promise((resolve, reject) => {
          out.end((err) => (err ? reject(err) : resolve()));
        });
      } catch (err) {
        out.destroy();
        throw err;
      }
      if (received < 1000000) throw new Error(`下载文件异常（仅 ${received} 字节）`);
    } finally {
      clearTimeout(stallTimer);
    }
  }

  async start(options = {}) {
    if (options.webuiUrl) {
      this.webuiUrl = options.webuiUrl;
      try { this.webuiOrigin = new URL(options.webuiUrl).origin; } catch { /* ignore */ }
    }
    if (this.context) {
      if (options.webuiUrl && !this.context.pages().some((p) => !p.isClosed() && this.isWebUiUrl(p.url()))) {
        const wPage = await this.context.newPage();
        await wPage.goto(options.webuiUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
      }
      if (options.url) await this.openUrl(options.url);
      else {
        const preferred = this.getPreferredPage();
        if (preferred) await preferred.bringToFront().catch(() => {});
      }
      this.emitLog('便携 Chrome for Testing 已在运行中，已为你切到对应标签页', 'info');
      return this.getState();
    }
    if (this.launching) throw new Error('便携浏览器正在启动中');
    this.launching = true;
    this.emitEvent({ kind: 'status', data: this.getStatusSnapshot() });
    try {
      const exe = await this.ensureChrome();
      this.emitLog(`正在启动便携 Chrome：${exe}`);
      const context = await chromium.launchPersistentContext(PROFILE_DIR, {
        executablePath: exe,
        headless: false,
        viewport: null,
        acceptDownloads: false,
        args: LAUNCH_ARGS,
        ignoreDefaultArgs: ['--enable-automation']
      });
      this.context = context;

      context.on('close', () => {
        this.context = null;
        this.exePath = null;
        this.stopStatusLoop();
        this.emitLog('便携 Chrome 窗口已关闭', 'warn');
        this.emitEvent({ kind: 'status', data: this.getStatusSnapshot() });
      });

      await context.exposeBinding('__cxBridge', (source, msg) => this.onBridge(source, msg));
      await context.addInitScript({ path: path.join(PROJECT_ROOT, 'src/agent.js') });

      context.on('page', (page) => this.attachPage(page));
      for (const page of context.pages()) this.attachPage(page);

      const targetUrl = options.url || 'https://i.chaoxing.com';
      if (options.webuiUrl) {
        const webuiPage = context.pages()[0] || (await context.newPage());
        try {
          await webuiPage.goto(options.webuiUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        } catch (err) {
          this.emitLog(`WebUI 标签页打开异常：${err.message.split('\n')[0]}`, 'warn');
        }
        const coursePage = await context.newPage();
        try {
          await coursePage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        } catch (err) {
          this.emitLog(`学习通标签页加载未完成（未登录会自动跳转登录页或需要稍等）：${err.message.split('\n')[0]}`, 'warn');
        }
        await coursePage.bringToFront().catch(() => {});
      } else {
        const page = context.pages()[0] || (await context.newPage());
        try {
          await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        } catch (err) {
          this.emitLog(`打开初始页面超时或被重定向：${err.message.split('\n')[0]}（若出现登录/验证码属正常现象）`, 'warn');
        }
      }
      this.startStatusLoop();
      this.emitLog('便携 Chrome 已启动并完成脚本注入。如需登录请在便携窗口内扫码/登录，之后回到 WebUI 操作。', 'success');
      this.emitEvent({ kind: 'status', data: this.getStatusSnapshot() });
      return this.getState();
    } finally {
      this.launching = false;
    }
  }

  attachPage(page) {
    page.on('dialog', (dialog) => {
      this.emitLog(`页面弹出对话框：${dialog.message().slice(0, 150)}（已自动确认以继续流程）`, 'warn');
      dialog.accept().catch(() => {});
    });
    page.on('close', () => {
      this.emitEvent({ kind: 'status', data: this.getStatusSnapshot() });
    });
  }

  async reopenWebUi() {
    if (!this.context) throw new Error('便携浏览器未运行，请先双击“启动.bat”');
    if (!this.webuiUrl) throw new Error('WebUI 地址未初始化');
    const existing = this.context.pages().find((p) => !p.isClosed() && this.isWebUiUrl(p.url()));
    if (existing) {
      await existing.reload({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      await existing.bringToFront();
    } else {
      const p = await this.context.newPage();
      await p.goto(this.webuiUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      await p.bringToFront();
    }
    return true;
  }

  async openUrl(url) {
    if (!this.context) throw new Error('请先启动便携浏览器');
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    const pages = this.context.pages().filter((p) => !p.isClosed() && !this.isWebUiUrl(p.url()));
    const page = pages[pages.length - 1] || (await this.context.newPage());
    this.emitLog(`便携 Chrome 学习通标签页打开地址：${url}`);
    try {
      await page.bringToFront();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } catch (err) {
      this.emitLog(`页面加载未完成（可能是重定向或网络慢）：${err.message.split('\n')[0]}`, 'warn');
    }
    this.emitEvent({ kind: 'status', data: this.getStatusSnapshot() });
  }

  async stop() {
    if (!this.context) return;
    this.emitLog('正在关闭便携 Chrome...');
    try {
      await this.context.close();
    } catch {
      // ignore
    }
    this.context = null;
    this.stopStatusLoop();
    this.emitEvent({ kind: 'status', data: this.getStatusSnapshot() });
  }

  startStatusLoop() {
    this.stopStatusLoop();
    this.statusTimer = setInterval(() => {
      this.emitEvent({ kind: 'status', data: this.getStatusSnapshot() });
    }, 4000);
    this.statusTimer.unref?.();
  }

  stopStatusLoop() {
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
  }

  async getStatusSnapshot() {
    const state = this.getState();
    const settings = this.getSettings();
    state.taskStatus = settings.status || 'idle';
    state.questionsHandled = settings.questionsHandled || 0;
    state.deepseekCalls = settings.deepseekCalls || 0;
    if (this.context) {
      const pages = this.context.pages().filter((p) => !p.isClosed());
      state.tabs = pages.map((p) => ({ url: p.url(), isWebUi: this.isWebUiUrl(p.url()) }));
      const last = this.getPreferredPage();
      if (last) {
        state.currentUrl = last.url();
        try {
          state.currentTitle = await Promise.race([
            last.title(),
            new Promise((r) => setTimeout(() => r(''), 800))
          ]);
        } catch {
          // ignore
        }
      }
    } else {
      state.tabs = [];
    }
    return state;
  }

  async broadcastControl(cfg) {
    if (!this.context) return;
    for (const page of this.context.pages()) {
      if (page.isClosed()) continue;
      for (const frame of page.frames()) {
        try {
          await Promise.race([
            frame.evaluate((c) => window.__cxAgent?.setControl(c), cfg),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1500))
          ]);
        } catch {
          // ignore frames not ready / cross navigation
        }
      }
    }
  }
}
