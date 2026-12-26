import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeExe = path.join(root, 'runtime', 'node.exe');
const runtimeFile = path.join(root, 'data', 'runtime.json');
const cleanEnv = {
  SystemRoot: process.env.SystemRoot || 'C:\\Windows',
  WINDIR: process.env.WINDIR || 'C:\\Windows',
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  APPDATA: process.env.APPDATA,
  PATH: 'C:\\Windows\\System32;C:\\Windows',
  CX_START_URL: 'https://i.chaoxing.com'
};

if (fs.existsSync(runtimeFile)) fs.unlinkSync(runtimeFile);

let child = null;
try {
  // 1. 用内置 node.exe 且 PATH 中没有 node 启动 launcher
  child = spawn(nodeExe, [path.join(root, 'src', 'launcher.js')], {
    cwd: root,
    env: cleanEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { out += d.toString(); });

  let rtInfo = null;
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (fs.existsSync(runtimeFile)) {
      try {
        rtInfo = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
        const r = await fetch(`${rtInfo.url}`).catch(() => null);
        if (r && r.ok) break;
      } catch { /* retry */ }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok(rtInfo, 'runtime.json 应生成且服务可访问');

  const getState = async () => {
    const r = await fetch(`http://127.0.0.1:${rtInfo.port}/api/state?token=${rtInfo.token}`);
    return r.json();
  };

  let state = null;
  const dl2 = Date.now() + 60000;
  while (Date.now() < dl2) {
    state = await getState();
    if (state.browser.running && state.browser.tabs.length >= 2 && state.browser.tabs.some((t) => /chaoxing\.com/i.test(t.url))) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const tabs = state.browser.tabs.map((t) => t.url);
  const hasWebUi = state.browser.tabs.some((t) => t.isWebUi);
  const hasChaoxing = tabs.some((u) => /chaoxing\.com/i.test(u));
  assert.ok(hasWebUi, `应包含 WebUI 标签页，实际：${tabs.join(', ')}`);
  assert.ok(hasChaoxing, `应包含学习通标签页，实际：${tabs.join(', ')}`);
  assert.ok(!state.browser.webuiTabOpen || hasWebUi);
  console.log('✅ 内置 node.exe（无系统 Node PATH）启动成功，自动打开 WebUI + 学习通双标签页');
  console.log('   当前标签页：', tabs.join(' | '));

  // 2. 再次启动 launcher（模拟重复双击 启动.bat）不应起第二个服务或开新端口
  await new Promise((resolve, reject) => {
    const p2 = spawn(nodeExe, [path.join(root, 'src', 'launcher.js')], { cwd: root, env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let o2 = '';
    p2.stdout.on('data', (d) => (o2 += d.toString()));
    p2.on('exit', (code) => {
      assert.equal(code, 0, `第二次启动应正常退出，输出：${o2}`);
      resolve();
    });
    setTimeout(() => reject(new Error('第二次 launcher 未按时退出')), 15000);
  });
  const stAfter = await getState();
  assert.equal(stAfter.browser.tabs.length, tabs.length, '重复双击不应无限新增标签页');
  console.log('✅ 重复运行启动程序有单实例保护，不抢占 profile、不重复起服务');

  // 3. 调用 open-webui 接口（对应 打开WebUI.bat）
  const r = await fetch(`http://127.0.0.1:${rtInfo.port}/api/browser/open-webui?token=${rtInfo.token}`, { method: 'POST' });
  assert.ok(r.ok);
  console.log('✅ 补开/找回 WebUI 标签页接口正常');

  // 4. 学习通标签页内打开新地址（模拟 WebUI 点按钮）不影响 WebUI 标签页
  await fetch(`http://127.0.0.1:${rtInfo.port}/api/browser/open?token=${rtInfo.token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `http://127.0.0.1:${rtInfo.port}/mock/course` })
  });
  await new Promise((r) => setTimeout(r, 2000));
  const stOpen = await getState();
  assert.ok(stOpen.browser.tabs.some((t) => t.isWebUi), '打开学习通/模拟页地址后 WebUI 标签页仍然存在');
  assert.ok(stOpen.browser.tabs.some((t) => t.url.includes('/mock/course')), '学习通标签页已跳转到目标地址');
  console.log('✅ 在 WebUI 点击打开按钮只切换学习通标签页，不覆盖 WebUI');

  console.log('\n========== 启动流程验证全部通过 ==========');
} finally {
  if (child && child.pid) {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
  try { if (fs.existsSync(runtimeFile)) fs.unlinkSync(runtimeFile); } catch { /* ignore */ }
}
