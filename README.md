# xuexitong-helper V1.0.3（学习通辅助工具）

基于 **页面内脚本执行+ 便携 Chrome for Testing + 本地 WebUI** 的学习通辅助工具。

- 项目名：`xuexitong-helper`
- 版本：`V1.0.3`
- 仓库：https://github.com/Honoko-luoyan/xuexitong-helper
- 便携免安装包：`xuexitong-helper-V1.0.3-便携免安装版.zip`（内置 Node.js 与 Chrome for Testing，Windows 解压即用，无需安装第三方软件）。

详细说明与操作步骤见 **`使用教程.md`**。

## V1.0.3 更新摘要（题库自检与主页重搜）

- **题库自检体系**：
  - 题库页新增 **「全部检测题库」** 按钮：并发限制为 3 个防止流控，自动测所有免费题库、所有 Token 题库（未配 Token 的立即标出「未配置 Token」，不空耗网络）和自定义接口，实时逐行刷新并汇总（正常可搜 / 接口正常未中 / 未配置 Token / 异常限流超时数）。
  - 每个免费题库、Token 题库行都配有 **单独「检测」按钮**：Token 题库支持**直接粘贴还没保存的新 Token 先检测**，按钮结果明确显示本次用的是「本次输入（未保存）」还是「已保存 Token」。Token 无效/凭证错误、接口超时、限流、接口正常未命中、正常搜到均独立分类展示，并附带耗时与样例答案。
  - 自定义机构接口也支持单独检测。
- **主页「重新在题库搜索」按钮**：
  - 位于「课程与考试」主页的控制区下方。支持填入题干+题型+选项搜单题，或题干留空自动读取旁边学习通标签页当前题目（最多 10 道）。
  - 点击后**跳过本地缓存与 DeepSeek**，并发在线查询所有已启用的免费题库和已配置 Token 的题库，实时在表格中展示：
    - 免费题库命中明细（哪家给了什么答案）、Token 题库命中明细、未命中/限流/异常标签；
    - **投票一致性判断**：全部命中一致（`unanimous`）、多数票一致采用最高票建议答案（`majority`）、平票分歧请人工核对（`disputed`）、全部未找到（`none`）。只展示结果与判断，不擅自改动页面已填答案。


## 快速使用（免安装包）

1. **完整解压 zip** 到本地文件夹（不要在压缩软件里直接双击 bat）。
2. 双击 **`启动.bat`**，便携 Chrome 自动打开两个标签页：WebUI 控制台 + 学习通课程界面。
3. 在学习通标签页登录，WebUI 自动识别课程；点课程「查看详情」爬取章节/任务点/考试，勾选后一键自动完成。

## V1.0.2 更新摘要

- **章节测验误报未完成根因修复**：
  - 超星卡片 `isPassed` 仅音视频有效；非媒体任务改看小节 `input.jobUnfinishCount`（未完成数=0 即全完成）以及卡片内 `.testTit_status_complete` 或 `/work/view` 已提交页。
  - 提交改调超星原生 `btnBlueSubmit()` + `submitCheckTimes()`（并隐藏 `#workpop`），保存用 `noSubmit()`，填空单题触发 `saveQuestion`；已提交页自动跳过不再重复答题。
- **真实超星 DOM 全适配**：支持 `.singleQuesId`/`.TiMu`、`.Zy_TItle .clearfix` 题干清洗、`input[id^="answertype"]` 题型码、无 input 的 `.after`/`ul li` 选项与 `aria-checked` 状态、富文本 iframe 填空、简答文本作答；支持 `<audio>` 与视频内嵌 `.ans-videoquiz` 防卡。
- **防乱序缓存修复**：本地缓存统一用文字答案对当前页面选项重映射，不再直接套旧字母导致乱序填错。
- **通识课题库扩充**：
  - 免费源扩到 7 个（新增 **Bing 网页答案提取**、**GO题 `q.icodef.com` 独立节点**，一之系加节流与流控优先识别）。
  - 7 个 Token 源全部附官网链接。
  - 新增**自定义机构/三方 API 接口**（WebUI 自助增删，支持 OCS / tikuAdapter 格式及多结构响应解析）。
  - 新增**DeepSeek 联网检索增强**：题库全未命中时先用 Bing 免费搜索摘要辅助 AI 判断（默认开，可关）。
  - 查询题干自动清洗并带括号空位变体重试。
- **其他修复**：一之流控文案优先判冷却不再当未命中、CSV/TXT 自动识别误判英文逗号、万能免费未命中误报异常、开跑强制拉最新任务点状态、浏览器意外关闭中止保护不再假报完成。

## 源码与测试

```bash
npm install --registry=https://registry.npmmirror.com
npm start

# 测试（串行运行，勿并发共享同一 chrome-profile）：
npm run verify          # 基础 16 项回归
npm run verify:v101     # 课程/章节/考试/已做数/PDF 测试
npm run verify:v102     # V1.0.2 缓存乱序/真实DOM/原生提交/Bing/自定义API/全类型审计
npm run verify:launcher # 启动器双标签与单实例测试
```

打包便携 zip（自动排除 `data/`、`node_modules` 之外的大目录按内置规则处理）：

```powershell
powershell -ExecutionPolicy Bypass -File test/package.ps1 -OutZip "输出路径\xuexitong-helper-V1.0.2-便携免安装版.zip"
```
