<p align="center">
  <img src="assets/icon.png" alt="" width="88">
</p>
<h1 align="center">Prism · 棱镜工作台</h1>
<p align="center"><strong>支线问题单独聊，并行任务集中看。</strong></p>
<p align="center">
  Prism 是一个 <a href="https://paseo.sh/">Paseo</a> 插件，让你在同一工作区开启旁聊、内联交互可视化并跟踪多个智能体的进度。
</p>
<p align="center">
  <a href="README.md">English</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#功能一览">功能一览</a> ·
  <a href="#数据与权限">数据与权限</a>
</p>

![Paseo 中的棱镜工作台：左侧是状态流光侧栏，中间是交互图表和活跃子智能体树，右侧是任务看板。](assets/screenshot-zh-CN.png)

> 下方命令安装已发布的 `v1.1.0`（[更新日志](CHANGELOG.md) · [宣传视频与素材下载](https://github.com/lingtong752/paseo-prism/releases/tag/v1.1.0)）。本文功能说明与截图（`assets/screenshot-en.png`、`assets/screenshot-zh-CN.png`，采自 Paseo Web `0.22.4` `1440×900`）均以当前源码为准。已完成 Web 桌面与 `390×844` 窄屏验收；iOS / Android 原生真机验收待补充。

## 快速上手

需要 **Paseo 0.22.1 或更高版本**。Prism 复用 Paseo 中已配置的智能体服务。

在运行 Paseo 守护进程的机器上执行以下命令。插件的服务端代码会在这台主机上运行，只安装你信任的来源。

```bash
paseo plugin install git:lingtong752/paseo-prism --ref v1.1.0
```

使用插件无需安装 npm 依赖。可用 `paseo plugin ls paseo-prism` 确认插件已运行。若拿到的是源码压缩包，先在主机上解压，再用 `paseo plugin install /path/to/paseo-prism` 指向解压后的目录。市场上架状态见 [Paseo 审核 PR](https://github.com/getpaseo/plugins/pull/6896)。

### 在主会话里试试

1. 输入 `/visual-demo`，插入一张可以切换指标的示例图表，不调用模型。
2. 输入 `/side 这个重试逻辑怎么测？`，在右侧开一条继承主线上下文的旁聊，再把有用的结论带回主会话。
3. 点击输入框上方的 **任务看板**，查看并行任务的进展和待审批事项。

### 演示视频与核心动图（`v1.1.0`）

- **52 秒完整宣传片（中文大字卡 + 配乐音效）**：[16:9 横屏版 MP4](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/prism-wide-16x9.mp4) · [9:16 竖屏 / 视频号版 MP4](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/prism-wechat-9x16.mp4)
- **功能片段 MP4**：[跨仓全局行动收件箱](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/clip-1-global-inbox.mp4) · [`/side` 分叉旁聊带回](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/clip-2-side-chat.mp4) · [交付证据与确认验收](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/clip-3-evidence-accept.mp4)

| 跨仓全局行动收件箱 | `/side` 分叉旁聊与带回 | 任务看板交付证据与验收 |
| :---: | :---: | :---: |
| ![跨仓全局行动收件箱](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/gif-1-global-inbox.gif) | ![分叉旁聊](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/gif-2-side-chat.gif) | ![交付证据验收](https://github.com/lingtong752/paseo-prism/releases/download/v1.1.0/gif-3-evidence-accept.gif) |

## 功能一览

> 当前源码已完成事项领域模型（Matter / Agent / Turn / Batch / Result）与统一状态计算、右侧任务看板 v2.1、投递队列原子持久化、服务端事件驱动增量缓存与 `client/host-compat/` 宿主兼容层集中治理，离线类型检查与覆盖核心状态机、持久化及边界门禁的自动化单测全部通过；桌面端与移动端的真机渲染与触控验收仍待完成。

### 输入框上方的统一执行面板

面板把当前计划和 **L1 负责人 → L2 执行者** 双层分支树放在一起，标题自动提炼为本批全体子代理的自然短句总结；主会话插话时保留已完成节点并支持动态并入新拉起的子代理。「子任务 x/y」和「子代理 x/y」可以分别展开或收起。子任务按数量自动选择初始展开状态，收起后只保留标题、计数和分段进度条。

点击子代理的标题文字即可进入对应会话。模型、权限模式和耗时用于查看信息，窄屏下模型和权限移到标题下方。主会话只在待审批或发生异常时显示详情。

每组全部成功后自动收起，保留计数、进度和耗时，可再次展开。两组都完成时，面板还会显示从最早开始到最后结束的总耗时。并行时间只算一次，等待审批的时间也计入。单项缺少可靠起点时，耗时留空。

- 折叠分支树后，待审批条仍显示请求详情。行内批准前会重新核对请求和详情。若内容有变，请进入对应会话复核。
- 行内审批并排提供 **允许** 与 **拒绝** 按钮（同工作区可操作，跨仓行保持只读）；跨工作区跳转如遇失败或超时会给出明确提示。
- 停止前台轮次需要二次确认。面板遵循系统的「减少动态效果」偏好。

### 右侧任务看板

用 `/dispatch <任务>` 触发**动态 1/2/3 层编排**：小事在主会话直接完成；单项目内边界清晰、可一次交付的并发子任务直接派发 `role="worker"` 并共享 `matterId` 与 `matterTitle` 实现看板聚合（不套空壳中间层）；多项目并行或需多轮闭环的复杂主线按主线常驻 1 个 `role="lead"` L1 负责人充当自治降噪防火墙。已有活跃子代理运行时主会话保持总管控制态，按需动态拉起新子代理并入当前子代理树。自动主线视角优先跟随当前会话所属的可用主线。

看板 v2.1 以独立 `Matter` 为管理单位，按 **待处理 → 进行中 → 待验收 → 已完结 → 已归档** 5 个互斥分区组织，零重复展示；清晰区分实心按钮的「待审批（**允许** / **拒绝**）」与描边按钮的「待决策（**采纳建议** / **追问**）」，展示 `N 代理 · M 批 · K 结果` 聚合信息与结算总耗时，并在卡片及完成卡上提供**交付证据条**（验证状态徽标、可展开变更文件列表与测试摘要）。待验收卡片支持「确认验收」或「退回补证」（附退回说明直接回传执行者）；事项级二级确认「停止全部」会校验实时轮次 `turnId` 并在停止后回读核验，准确提示跳过轮次或部分失败。支持分组内手动排序及跨工作区/同事项联动归档恢复。对于无 L1 负责人的纯并列 Worker 聚合卡（多个共享 `matterId` 的 `role="worker"`），看板将其收口为批次容器——隐藏整卡「追问」「进入会话」「采纳建议」与「退回补证」，同时保留逐行进入会话与内联审批。断连后可在横幅中点击「重新同步」。

在父会话展开**完成卡**可查看简短结论、点击标题进入完整子会话、对失败/已停止子代理一键「重试」或直接跳转「查看看板」；出现异常时自动展开第一条错误。服务端通过事件驱动增量缓存与 `timeline.subscribe` 实时流推送更新（无 4 秒空闲全扫），并对完成批次与可视化卡片队列做原子持久化以抵御热重载和进程重启。

### 旁聊与划词引用

在主会话（L0）和 L1 事项负责人会话中均可用 `/side`、`/btw` 或 `Mod+Alt+A` 在 Explorer 打开旁聊。旁聊不计入任务看板或子智能体数量，网页端未读状态跨重载持久保留。**空旁聊需在旁聊列表中手动点击「清理空旁聊」**，插件逐条复核后归档，不会自动清理。

桌面端或网页上选中助手回复，可引用、批注或发到旁聊。引用优先使用原生附件，无法添加时保留在草稿胶囊中。受 Paseo 0.22.1 限制，输入框 **+** 历史回复搜索在宿主提供工作区上下文前保守返回空结果（划词引用不受影响）。降级引用可从抽屉插入草稿。网页端首次按 Enter 也会插入引用。核对正文和附件后，用 Paseo 原生发送按钮发送。
在非 Web 平台（iOS/Android/原生端）以及窄屏/手机 Web（`compact`）下，点击输入栏的 **引用** 胶囊即可展开近期助手回复的分块选择器，直接引用、批注或发往旁聊。

### 可视化卡片与状态流光侧栏

- **可视化卡片** 跟随 Paseo 主题。用 `/visual <主题>` 生成图表、架构图或界面预览，桌面/网页端支持一键复制或导出独立 HTML 文件，全端均支持打开源码弹窗查看/选中原始 HTML；如遇到脚本、加载或 CSP 异常，报错条直接提供 **查看源码** 与 **一键修复**，并自动携带原卡稳定 `id` 让 `render_visual` 原地覆写坏卡（历史无 ID 旧卡自动兼容降级）。缩放到下限 `0.35` 后仍超宽的内容可横向滚动，也可在弹窗按原尺寸查看。Prism 将 HTML 限制在 46 KB（46,000 字节）以内，完整时间线条目信封经 `JSON.stringify` 序列化后最多为 64 KiB（65,536 个 UTF-8 字节），包括 ID、元数据和 JSON 转义开销。轮次失败或取消时，Prism 会从队列中丢弃该轮尚未发布的卡片。
- 在 **设置 → 侧边栏 → 侧边栏视图** 选择 **状态流光侧栏**，可按项目、主机或状态分组（按严重度 `待审批 > 异常 > 运行中 > 未读 > 空闲` 排序）。每台在线主机仅维持 1 条轻量全局收件箱订阅，把**所有工作区（含从未点开的后台仓库）**的实时事项信号同步到侧栏卡片、原生侧栏工作区徽章以及侧栏顶部可折叠的**全局行动收件箱**（无待办时自动隐藏；支持就地 **允许** / **拒绝**、**采纳建议** 与跨仓直达跳转）。状态按宿主和工作区隔离，高对比度徽标提示活动，也可显示 PR、检查和服务。双星流光相位相差约 180°，呼吸态周期为 2100 ms，遵循系统的「减少动态效果」偏好。可随时切回原生侧栏。

## 设置与语言

1. 打开 **设置 → 插件 → 棱镜工作台**，顶部保留核心功能开关（关闭可视化回复时会同步停止服务端工具注入），侧栏细项默认收纳在可折叠的高级显示分组中（展示已自定义项数并支持一键恢复默认）。
2. 在可折叠的「并发上限」与「高级模型配置」分组中分别配置 **L1 事项负责人** 与 **L2 执行子智能体** 的默认策略：
   - **继承调用方**：新拉起的子智能体沿用当前会话的服务商、模型、模式和思考档位。
   - **自定义**：从 Paseo 守护进程已配置的选项中单独指定服务商、模型、模式或思考档位。
3. 按需设置 **并发 L1 事项负责人上限**（`maxL1Concurrency`，`0` 表示不限，`1–50` 表示限制单个 L0 主会话同时运行的 `role="lead"` 事项数量）与 **单会话并发 Worker 上限**（`maxL2Concurrency`，`0` 表示不限，`1–50` 表示限制单个 L0 或 L1 同时运行的 `role="worker"` 数量并分批调度）。编排指令已直接通过服务端动态提示词注入，无需额外安装外部 Skill。

界面跟随 Paseo 的 **设置 → 语言**，可在简体中文和英文之间切换，无需重载插件。已有对话、智能体输出和自定义内容保留原文。

## 数据与权限

- **发送给模型的内容** 包括已发送的引用和旁聊所需的父会话摘录。若宿主可用 Git，旁聊还可能带入当前分支和工作区状态摘要（可能含文件名）。请先检查敏感信息。
- **旁聊上下文** 预算为 48K（48,000 个 Unicode 码点），超长单条也会保留首尾。`<parent-reference>` 围栏把摘录标为只读参考，插件会遮盖可识别的敏感参数。Prism 在回查父会话历史前会校验旁聊与父会话的归属关系，历史覆盖不完整时会提示可能缺失记录。
- **本地存储**：任务看板状态（`matter-board-state.json`）及待投递恢复队列（`pending-completion-batches.json`、`pending-visual-queue.json`）保存在 `~/.paseo/plugin-data/paseo-prism/`（兼容 `PASEO_HOME`），偏好保存在 Paseo 本地插件设置中。无需另建账号或 API 密钥，也不上报遥测数据。
- **可视化**：HTML 卡片在 Paseo 的沙箱查看器中渲染，请使用自包含内容，不加载外部资源。

更多能力、数据流向和使用限制见[插件详细介绍](OVERVIEW.zh-CN.md)。

## 开发与验证

### 目录结构

```text
paseo-prism/
├── paseo-plugin.json               # 插件清单、版本要求与中英文元数据
├── index.client.tsx                # 客户端入口（侧栏、面板、胶囊、命令与设置页）
├── index.server.ts                 # 服务端入口（RPC、生命周期 Hook、可视化与看板服务）
├── client/
│   ├── host-compat/                # 统一 Web DOM、样式租约、观察器与宿主兼容适配层
│   ├── companion/                  # 旁聊、划词工具条与引用抽屉
│   ├── visual/                     # 沙箱主题可视化卡片、复制/导出 HTML 与示例
│   ├── matter/                     # 统一执行面板、任务看板 v2.1、全局收件箱 Store、共享时钟与完成结论卡
│   └── status/                     # 状态流光侧栏、未读持久化、徽标与流光边框
├── server/
│   ├── atomic-json-store.ts        # 串行写链 + 原子落盘工具
│   ├── fork-context.ts             # 旁聊上下文与父历史摘录
│   ├── visual-queue.ts             # 持久化可视化卡片队列
│   └── matter/                     # 增量目录缓存、看板引擎、Store v2、全局收件箱、交付证据与归档联动
├── shared/                         # 事项领域模型、统一状态派生、Zod RPC 契约与设置 Schema
├── skills/matter-board/            # 参考用动态 1/2/3 层 Skill 文档（不打入发布包，无自动安装器）
└── tests/                          # 自动化单元与集成测试（覆盖状态机、持久化与边界门禁）
```

### 本地测试与热重载

`@getpaseo/plugin` 0.22.1 要求 `zod` 4.6.7，Prism 的开发依赖也固定为这个版本。在 Node.js 22.24.0（npm 10.9.9）和 24.14.1（npm 11.11.0）下分别全新安装后，类型检查和全量测试均已通过。

在没有 `node_modules` 的新源码副本根目录执行以下命令。检查 `npm ls` 的输出，确认 Prism 和 SDK 共用同一份 `zod@4.6.7`。

```bash
npm install --ignore-scripts --no-package-lock
npm ls zod --all
npm run typecheck
npm test
```

从本地目录安装，并在修改后热重载（无需重启守护进程）：

```bash
paseo plugin install "$(pwd)"
npm run typecheck && paseo plugin reload paseo-prism
```

## 许可证与致谢

Prism 使用 [MIT 许可证](LICENSE)。任务看板和参考 Skill 部分改编自 [paseo-matter-board](https://github.com/immrk/paseo-matter-board)，详见[第三方声明](THIRD_PARTY_NOTICES.md)。
