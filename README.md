# xuexitong-helper V1.0.1（学习通刷课刷题辅助工具）
#小留言：目前还在维护阶段，不能保证不出bug（
基于 **页面内脚本执行+ 便携 Chrome for Testing + 本地 WebUI** 的学习通辅助工具。

- 项目名：`xuexitong-helper`
- 版本：`V1.0.1`
- 运行环境：Windows 10/11 x64，便携包内置 Node.js 与 Chrome for Testing，**解压即用，无需安装任何第三方软件**。

详细使用说明见 **`使用教程.md`**。

## 快速启动

1. 完整解压发布包 `xuexitong-helper-V1.0.1-便携免安装版.zip`。
2. 进入解压出的 `xuexitong-helper` 文件夹，双击 **`启动.bat`**。
3. 自动打开的便携 Chrome 内含两个标签页：WebUI 控制台与学习通课程界面。
4. 在学习通标签页登录后，WebUI 自动识别课程；点「查看详情」爬取章节/任务点/考试，勾选后一键全自动完成。

## V1.0.1 功能清单

- **自动登录识别与课程列表**：后台轮询 `_uid` Cookie 自动触发 `courselistdata`（含课程文件夹遍历）抓取，持久化缓存于 `data/courses-cache.json`。
- **课程/章节/任务点/考试抓取**：使用 `cheerio` 解析 `stucoursemiddle`（`enc`/`openc` 与考试入口）与 `studentcourse`（`chapter_unit` / `chapter_item` 结构），解析 `knowledge/cards` 中的 `mArg` attachments JSON；考试同时聚合 `examcode/examlist`（`tr.dataTr`）和课程内考试入口。全程使用 Playwright `context.request` 共享浏览器 Cookie 且不带跨域限制，带限速与 `antispider` 熔断保护。
- **全自动课程执行器（`src/course-runner.js`）**：课程题库预检 → 按小节顺序打开 `studentstudy` 学习页执行视频/测验/文档 → 闯关锁定章节多轮补刷 → 验证码最长 120 秒自动等待恢复 → 服务端 `isPassed` 回检与自适应降速 → 实时进度推送 WebUI。
- **考试执行器**：自动进入考试、识别主试卷 frame、分页作答、保存；默认只答不交，显式开启 `examAutoSubmit` 后自动交卷；跳过已交卷/已批阅考试。
- **题库供应商注册表（`src/providers.js`）**：
  - 5 个免费源：一之（HTTPS 表单格式实测可用）、百度不挂科（网页接口 + 密钥 XOR 差分解密 + 相似度过滤）、爱点免费、万能免费、muketool。
  - 7 个 Token 源（附官网）：言溪、题库海、万能付费、爱点 Token、柠檬、ZE、LIKE。
  - 每次查询通过 SSE 实时推送每个供应商名称与状态到 WebUI；记录每道题的供应商检索 trace；区分业务未命中与故障/限流并采用不同的熔断策略。
- **课程题库预检**：抽取最多 8 道真实测验题并发测试各题库命中率（不调 DeepSeek、不消耗 AI 额度），按命中率重排本轮课程在线查询顺序。
- **防风控视频提速**：虚拟时钟 + 原生 `playbackRate` 内部缓冲配合与对外 1x 伪装 + 低清切换 + 低频鼠标微动与随机微停顿 + 未通过自动降速重刷。

## 目录结构（便携包内）

```text
xuexitong-helper/
├── 启动.bat / 打开WebUI.bat     # 启动入口 / 找回 WebUI 标签
├── 使用教程.md / README.md
├── runtime/node.exe             # 内置便携 Node.js v24.20.0
├── chrome-for-testing/          # 内置 Chrome for Testing（不删除）
├── node_modules/                # playwright-core + cheerio 等
├── src/
│   ├── launcher.js              # 启动器（双标签自动打开、单实例保护）
│   ├── server.js                # HTTP/SSE 服务、路由与模拟接口
│   ├── browser.js               # Chrome 下载/定位/启动/多标签管理
│   ├── crawler.js               # 课程/章节/任务点/考试抓取
│   ├── course-runner.js         # 课程与考试全流程自动执行器
│   ├── providers.js             # 免费/Token 题库供应商适配器
│   ├── tiku.js                  # 题库降级链、实时状态、预检与本地缓存
│   ├── deepseek.js              # DeepSeek 官方 API 客户端
│   ├── bridge.js                # 任务控制器与页面桥接
│   └── agent.js                 # 注入页面/iframe 的执行脚本
├── public/                      # WebUI（原生 HTML/JS/CSS）
└── test/                        # 模拟页与端到端测试脚本（不含运行时 data）
```

## 开发与测试

源码环境有 Node 20+ 时：

```bash
npm install --registry=https://registry.npmmirror.com
npm start
npm run verify            # 原有离线端到端 16 项测试
npm run verify:launcher   # 启动器（无 PATH Node、双标签、单实例）测试
npm run verify:v101       # V1.0.1 课程/考试/题库预检/供应商状态全链路测试
```

测试注意：`verify` 和 `verify-launcher` 都使用同一个默认 profile 目录，请**串行运行**，不要并发执行。

打包便携 zip（自动排除 `data/`）：

```powershell
powershell -ExecutionPolicy Bypass -File test/package.ps1 -OutZip "输出路径.zip"
```
