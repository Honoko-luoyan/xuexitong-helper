import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { startServer } from '../src/server.js';
import { updateConfig, DATA_DIR } from '../src/config.js';

let passed = 0;
function ok(name, detail = '') {
  passed++;
  console.log(`✅ ${name}${detail ? ' — ' + detail : ''}`);
}

const files = ['tiku-cache.json', 'config.json', 'courses-cache.json', 'runtime.json'];
const backups = {};
for (const f of files) {
  const p = path.join(DATA_DIR, f);
  backups[f] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

const app = await startServer({ port: 18999, token: 'v103-token', openBrowser: false, allowTestEndpointOverride: true });
const base = `http://127.0.0.1:${app.port}`;

async function api(p, method = 'GET', body) {
  const r = await fetch(`${base}${p}${p.includes('?') ? '&' : '?'}token=${app.token}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body !== undefined ? JSON.stringify(body) : undefined
  });
  return { status: r.status, data: await r.json() };
}

try {
  // 关闭外部免费接口避免非受控网络调用（本测试中需要测免费源时通过 endpointMap 指到本地模拟接口）
  await api('/api/config', 'POST', {
    providerEnabled: { icodef: true, icodef_go: false, buguake: false, bing_web: false, aidian_free: false, wanneng_free: false, muketool: false },
    providerTokens: { yanxi: '', lemon: '', tikuhai: '', icodef: '', icodef_go: '' }
  });

  // ---------- 1. Token 题库单独检测：未配置 / 新 Token 无效 / 新 Token 有效 ----------
  const noTok = (await api('/api/providers/test', 'POST', { providerId: 'yanxi' })).data.result;
  assert.equal(noTok.status, 'no_token');
  assert.equal(noTok.ok, false);

  const badTok = (await api('/api/providers/test', 'POST', {
    providerId: 'yanxi', token: 'wrong-unsaved-token',
    endpointOverride: `${base}/mock-yanxi-json?auth=1`
  })).data.result;
  assert.equal(badTok.status, 'auth_error', `无效 Token 应识别为 auth_error，实际：${JSON.stringify(badTok)}`);
  assert.equal(badTok.label, 'Token 无效 / 未授权');
  assert.equal(badTok.usedToken, '本次输入（未保存）');

  const goodTok = (await api('/api/providers/test', 'POST', {
    providerId: 'yanxi', token: 'good-token-unsaved',
    endpointOverride: `${base}/mock-yanxi-json?ans=${encodeURIComponent('北京')}`
  })).data.result;
  assert.equal(goodTok.status, 'ok');
  assert.equal(goodTok.ok, true);
  assert.ok(goodTok.answerPreview.includes('北京'));
  ok('Token 题库单独检测：未配置提示、未保存新 Token 鉴权失败识别、有效 Token 搜题成功');

  // ---------- 2. 免费题库单独检测 ----------
  const freeOk = (await api('/api/providers/test', 'POST', {
    providerId: 'icodef',
    endpointOverride: `${base}/mock-icodef-form?ans=${encodeURIComponent('北京')}`
  })).data.result;
  assert.equal(freeOk.status, 'ok');
  assert.ok(freeOk.answerPreview.includes('北京'));
  ok('免费题库单独检测按钮接口正常返回在线与答案样例');

  // ---------- 3. 全部检测按钮接口（含未配置 Token 项的快速标记） ----------
  const allRes = (await api('/api/providers/test-all', 'POST', {
    wait: true,
    providerIds: ['icodef', 'yanxi', 'lemon'],
    tokenOverrides: { yanxi: 'good-saved-token' },
    endpointMap: {
      icodef: `${base}/mock-icodef-form?ans=${encodeURIComponent('北京')}`,
      yanxi: `${base}/mock-yanxi-json?ans=${encodeURIComponent('北京')}`
    }
  })).data;
  assert.equal(allRes.summary.total, 3);
  assert.equal(allRes.summary.okCount, 2);
  assert.equal(allRes.summary.noTokenCount, 1, 'lemon 未配 Token 应立即归类到未配置 Token 统计');
  const stAfterAll = (await api('/api/state')).data;
  assert.ok(stAfterAll.tiku.providerStatuses.yanxi.lastTest, '自检结果应写入供应商状态供页面刷新后展示');
  ok('全部检测接口跑通并正确汇总正常/未配置 Token 数量');

  // ---------- 4. 主页“重新在题库搜索”：同时查询免费+Token、跳过本地缓存、投票判断 ----------
  // 开启两个免费源 icodef + icodef_go，一个 Token 源 yanxi
  await api('/api/config', 'POST', {
    providerEnabled: { icodef: true, icodef_go: true, yanxi: true },
    providerTokens: { yanxi: 'saved-yanxi-token' }
  });

  // 预先往本地缓存塞一个错误答案（验证“重新在题库搜索”不会偷懒命中本地缓存）
  await api('/api/tiku/import', 'POST', {
    format: 'json',
    text: JSON.stringify([{ question: '主页在线重搜投票测试题AAA', answer: '广州', type: 'single' }])
  });

  // 2 个免费题库给“北京”，1 个 Token 题库给“上海” -> 多数票一致
  const r1 = (await api('/api/tiku/research', 'POST', {
    wait: true,
    stem: '主页在线重搜投票测试题AAA',
    type: 'single',
    options: ['北京', '上海', '广州'],
    endpointMap: {
      icodef: `${base}/mock-icodef-form?ans=${encodeURIComponent('北京')}`,
      icodef_go: `${base}/mock-icodef-form?ans=${encodeURIComponent('北京')}`,
      yanxi: `${base}/mock-yanxi-json?ans=${encodeURIComponent('上海')}`
    }
  })).data.items[0];

  assert.equal(r1.stats.freeCount, 2, '应查询 2 个免费题库');
  assert.equal(r1.stats.tokenCount, 1, '应查询 1 个已配置 Token 题库');
  assert.equal(r1.results.some((x) => x.kind === 'free' && x.status === 'hit'), true, '免费题库应有命中');
  assert.equal(r1.results.some((x) => x.kind === 'token' && x.status === 'hit'), true, 'Token 题库应有命中');
  assert.equal(r1.found, true);
  assert.equal(r1.consensus, 'majority', `应为多数一致，实际：${r1.consensus}`);
  assert.equal(r1.best.votes, 2);
  assert.equal(r1.best.texts[0], '北京', '不能采用本地缓存里的广州，应采用在线多数票北京');
  ok('主页重搜同时查询免费+Token 题库并给出多数票判断（跳过本地缓存错误答案）');

  // 全票一致 unanimous 分支
  const rUnan = (await api('/api/tiku/research', 'POST', {
    wait: true, stem: '全票一致测试题BBB', type: 'single', options: ['正确选项甲', '干扰项乙'],
    endpointMap: {
      icodef: `${base}/mock-icodef-form?ans=${encodeURIComponent('正确选项甲')}`,
      icodef_go: `${base}/mock-icodef-form?ans=${encodeURIComponent('正确选项甲')}`,
      yanxi: `${base}/mock-yanxi-json?ans=${encodeURIComponent('正确选项甲')}`
    }
  })).data.items[0];
  assert.equal(rUnan.consensus, 'unanimous');
  assert.equal(rUnan.best.votes, 3);
  ok('重搜判断逻辑覆盖全票一致（unanimous）分支');

  // 平票分歧 disputed 分支：1 免费 vs 1 Token（临时关闭 icodef_go）
  await api('/api/config', 'POST', { providerEnabled: { icodef_go: false } });
  const rDis = (await api('/api/tiku/research', 'POST', {
    wait: true, stem: '分歧测试题CCC', type: 'single', options: ['甲答案', '乙答案'],
    endpointMap: {
      icodef: `${base}/mock-icodef-form?ans=${encodeURIComponent('甲答案')}`,
      yanxi: `${base}/mock-yanxi-json?ans=${encodeURIComponent('乙答案')}`
    }
  })).data.items[0];
  assert.equal(rDis.consensus, 'disputed', `平票应判分歧，实际 ${rDis.consensus}`);
  ok('重搜判断逻辑覆盖平票分歧（disputed）分支');

  // 自动抓取当前学习通页面题目（题干留空）
  await app.browserManager.start({ webuiUrl: app.url, url: `${base}/mock/realquiz` });
  await new Promise((r) => setTimeout(r, 1500));
  const rPage = (await api('/api/tiku/research', 'POST', {
    wait: true, stem: '',
    endpointMap: { icodef: `${base}/mock-icodef-form?code=-1` }
  })).data.items;
  assert.equal(rPage.length, 3, `题干留空应自动从当前页抓取 3 道题，实际 ${rPage.length}`);
  ok('主页重搜题干留空时自动读取当前学习通页面题目完成查询');

  // WebUI 前端按钮存在性检查（便携 Chrome 内 WebUI 页面渲染不报错）
  const wpage = app.browserManager.context.pages().find((p) => p.url().startsWith(app.url));
  await wpage.reload({ waitUntil: 'domcontentloaded' });
  await wpage.waitForSelector('#btnResearchTiku', { timeout: 5000 });
  assert.equal(await wpage.locator('#btnResearchTiku').innerText(), '重新在题库搜索');
  await wpage.click('[data-tab="tab-tiku"]');
  await wpage.waitForSelector('#btnTestAllProviders');
  const testBtnsCount = await wpage.locator('[data-test-provider]').count();
  assert.equal(testBtnsCount, 14, '7 个免费 + 7 个 Token 供应商每行都应有一个单独的检测按钮，实际 ' + testBtnsCount);
  ok('WebUI 主页“重新在题库搜索”按钮与题库页全部检测+14 个单独检测按钮全部渲染正常');

  console.log(`\n========== V1.0.3 测试全部通过（${passed} 项） ==========`);
} catch (err) {
  console.error('❌ V1.0.3 测试失败：', err.message);
  const s = (await api('/api/state')).data;
  s.logs.slice(-25).forEach((l) => console.log(`[${l.level}] ${l.text}`));
  process.exitCode = 1;
} finally {
  await app.close();
  for (const f of files) {
    const p = path.join(DATA_DIR, f);
    if (backups[f] !== null) fs.writeFileSync(p, backups[f]);
    else try { fs.unlinkSync(p); } catch {}
  }
}
