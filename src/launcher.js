import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './server.js';
import { DATA_DIR } from './config.js';

const CHAOS_URL = process.env.CX_START_URL || 'https://i.chaoxing.com';
const runtimeFile = path.join(DATA_DIR, 'runtime.json');
const reopenOnly = process.argv.includes('--reopen-only');

async function findRunningInstance() {
  if (!fs.existsSync(runtimeFile)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
    if (!info.port || !info.token) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const resp = await fetch(`http://127.0.0.1:${info.port}/api/state?token=${encodeURIComponent(info.token)}`, {
        signal: controller.signal
      });
      if (resp.ok) {
        const data = await resp.json();
        if (data && data.ok) return info;
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // 未运行或无法连接
  }
  return null;
}

async function postApi(info, route, body) {
  const resp = await fetch(`http://127.0.0.1:${info.port}${route}?token=${encodeURIComponent(info.token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  return resp.json();
}

async function main() {
  console.log('正在启动学习通辅助工具...');
  const existing = await findRunningInstance();

  if (existing) {
    if (reopenOnly) {
      await postApi(existing, '/api/browser/open-webui', {});
      console.log('已在便携 Chrome 中重新打开 WebUI 标签页。');
      return;
    }
    console.log('检测到辅助工具已在运行，不会重复启动服务；正在拉起便携 Chrome 并补全 WebUI 和学习通标签页...');
    await postApi(existing, '/api/browser/start', { webuiUrl: existing.url, url: CHAOS_URL });
    console.log('完成。如果刚才不小心关掉了便携 Chrome 窗口，稍等片刻两个标签页会自动出现。');
    return;
  }

  if (reopenOnly) {
    console.log('辅助工具尚未运行，请先双击“启动.bat”。');
    process.exitCode = 1;
    return;
  }

  const app = await startServer({ openBrowser: false });
  console.log('====================================================');
  console.log('  学习通辅助工具已启动');
  console.log('  即将自动在便携 Chrome 中打开两个标签页：');
  console.log('    标签 1：WebUI 控制台');
  console.log('    标签 2：学习通课程界面（未登录会自动跳登录页）');
  console.log('  请保持本黑色命令窗口运行，关闭本窗口即停止辅助工具。');
  console.log('====================================================');

  try {
    await app.browserManager.start({ webuiUrl: app.url, url: CHAOS_URL });
  } catch (err) {
    app.emitLog(`自动启动便携 Chrome 失败：${err.message}`, 'error');
    console.error('自动启动便携 Chrome 失败：', err.message);
    console.error('你可以修复网络/下载问题后，再次双击“启动.bat”重试。');
  }

  const shutdown = async () => {
    try { await app.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('启动失败：', err);
  process.exit(1);
});
