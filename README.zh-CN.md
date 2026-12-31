<p align="center">
  <img src="assets/icon.png" alt="" width="88">
</p>
<h1 align="center">Prism · 棱镜工作台</h1>
<p align="center"><strong>支线问题单独聊，并行任务集中看。</strong></p>
<p align="center">
  Prism 是一个 <a href="https://paseo.sh/">Paseo</a> 插件，提供主会话高密精排、分叉旁聊、内联交互可视化、跨仓全局收件箱与多智能体任务看板。
</p>
<p align="center">
  <a href="README.md">English</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#功能一览">功能一览</a> ·
  <a href="#数据与权限">数据与权限</a>
</p>

![Paseo 中的棱镜工作台：左侧是状态流光侧栏，中间是交互图表和活跃子智能体树，右侧是任务看板。](assets/screenshot-zh-CN.png)

> 下方命令安装当前已发布的 GitHub Release `v1.3.2`（[更新日志](CHANGELOG.md) · [宣传视频与素材下载](https://github.com/lingtong752/paseo-prism/releases/tag/v1.2.0)），与下文功能说明完全一致。截图（`assets/screenshot-en.png`、`assets/screenshot-zh-CN.png`）采自 Paseo Web `0.22.4` `1440×900`。已完成 Web 桌面与 `390×844` 窄屏验收；完整 iOS / Android 原生真机回归仍持续补充中。

## 快速上手

需要 **Paseo 0.22.1 或更高版本**。Prism 复用 Paseo 中已配置的智能体服务。

在运行 Paseo 守护进程的机器上执行以下命令。插件的服务端代码会在这台主机上运行，只安装你信任的来源。

```bash
paseo plugin install git:lingtong752/paseo-prism --ref v1.3.2
```

使用插件无需安装 npm 依赖。可用 `paseo plugin ls paseo-prism` 确认插件已运行。若拿到的是源码压缩包，先在主机上解压，再用 `paseo plugin install /path/to/paseo-prism` 指向解压后的目录。市场上架状态见 [Paseo 审核 PR](https://github.com/getpaseo/plugins/pull/7635)。

### 在主会话里试试

1. 输入 `/visual-demo`，插入一张可以切换指标的示例图表，不调用模型。
2. 输入 `/side 这个重试逻辑怎么测？`，在右侧开一条继承主线上下文的旁聊，再把有用的结论带回主会话。
3. 点击输入框上方的 **任务看板**，查看当前工作区的并行进展，或切到顶栏 **全局待处理** 处理跨仓待办。
4. 打开 **设置 → 插件 → 棱镜工作台 → 主会话高密精排**，切换 **超密 / 高效 / 均衡** 三档密度，在不更改软件主题色的前提下直观拉明主会话结论与过程条的主次层次。

### 演示视频与核心动图（`v1.2.0`）

- **52 秒完整宣传片（中文大字卡 + 配乐音效）**：[16:9 横屏版 MP4](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/prism-wide-16x9.mp4) · [9:16 竖屏 / 视频号版 MP4](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/prism-wechat-9x16.mp4)
- **功能片段 MP4**：[主会话高密精排](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/clip-4-dense-chat.mp4) · [跨仓全局行动收件箱](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/clip-1-global-inbox.mp4) · [`/side` 分叉旁聊带回](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/clip-2-side-chat.mp4) · [交付证据与确认验收](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/clip-3-evidence-accept.mp4)

| 主会话高密精排（不改主题色） | 跨仓全局行动收件箱 |
| :---: | :---: |
| ![主会话高密精排](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/gif-4-dense-chat.gif) | ![跨仓全局行动收件箱](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/gif-1-global-inbox.gif) |
| **`/side` 分叉旁聊与带回** | **任务看板交付证据与验收** |
| ![分叉旁聊](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/gif-2-side-chat.gif) | ![交付证据验收](https://github.com/lingtong752/paseo-prism/releases/download/v1.2.0/gif-3-evidence-accept.gif) |

## 功能一览

> 当前 `v1.3.2` 源码已完成主会话高密精排（Web + 原生双端实现）、事项领域模型（Matter / Agent / Turn / Batch / Result）与统一状态计算、内置顶栏 **当前工作区 / 全局待处理** 切换视图（`approval > error > decision > review`）、待验收快捷归档与统一单写源审批的右侧任务看板 v2.1、按最新有效验证批次收敛状态并支持原生 `paseo/file` / `paseo/diff` 跳转与内联验收的有界多轮交付证据、按当前主机单订阅防重与 `itemId` 兜底去重及原生 `WorkspaceRef` 工作区名解析、移动端紧致侧边栏工作区卡片、4 类去重节流智能通知、投递队列原子持久化、服务端事件驱动增量缓存与 `client/host-compat/` 宿主兼容层集中治理，离线类型检查与覆盖核心状态机、排版边界、持久化及宿主门禁的自动化单测全部通过；桌面端与移动端的真机渲染与触控验收仍待完成。

### 主会话高密精排

针对长对话与多工具调用下“纯文本主次不分、结论埋在过程噪音里”的痛点，Prism 提供 **主会话高密精排**，在不覆写也不切换 Paseo 全局主题的前提下，通过三阶对比度显著提升同屏信息密度与扫读效率：

- **100% 跟随宿主主题色**：所有底色、细边、弱化正文与结论色条均基于宿主语义 CSS 变量与 `color-mix()` / 透明度动态派生，自动适配 Paseo 任意浅色、深色及自定义主题。
- **三阶主次层次（不靠虚胖放大）**：
  - **强关注层（100% 主前景）**：标题、加粗结论、表格表头与带主题色左竖标的 `blockquote` 结论块，让核心判断一眼跳出；报错与待审批豁免退让。
  - **常规正文层（约 78% 柔化前景）**：紧致行高与邻接留白、紧致表格与 `tabular-nums` 等宽数字、refined 代码块，以及与 Prism 引用气泡统一轻描边风格的紧凑用户气泡。
  - **弱化过程层**：折叠态顶层工具/过程条去外框、归零水平负边距并齐平渲染 `1.5px` 中性左侧细轨（保持 AA 级可读，展开后的工具卡片与 `tool-call-group` 嵌套子项零双边框）。
- **三轨链接分流与子仓文件芯片自动解析**：外链采用柔线下划线与 `↗` 标记；本地源码路径/行内代码路径采用中性灰等宽芯片（悬停亮主色）；页内锚点独立视觉区分。在桌面/网页端多仓工作区中，点击主会话聊天容器内的本地文件芯片时，桥接层会按容器 DOM 锚点精确归属并经 `boardResolveFileRpc` 自动补全嵌套子仓路径与行号跳转（单仓零介入，未命中或打开失败时自动回放原生点击）。
- **双端实现与安全降级**：桌面/网页端通过 `client/host-compat/chat-typography.ts` 集中式多消费者零 FOUC CSS 租约与 CSS Color 4 主题色识别实时生效，零 DOM 改写、零破坏划词引用与原生交互；iOS/Android 原生端在 AI 完成态回复中由 React Native Markdown 渲染器（`client/native-chat-renderer.tsx`）提供对应精排，支持 Markdown 表格统一列宽、跨平台安全等宽字体映射、关闭总开关彻底退场，遇到复杂语法块自动无缝回退至宿主原生 `<Markdown>`。
- **收敛式设置**：提供 1 个总开关与 3 档紧凑度（**超密 / 高效（推荐）/ 均衡**），收敛并入设备偏好 `preferences` 存储，细节微调由所选档位统一编排，并平滑零报错升级 v1.2 历史配置。

### 输入框上方的统一执行面板

面板（随右侧看板一并由 **任务看板与子智能体协作** `enableMatterBoard` 开关统一控制）把当前计划和 **L1 负责人 → L2 执行者** 双层分支树放在一起，标题自动提炼为本批全体子代理的自然短句总结；主会话插话时保留已完成节点并支持动态并入新拉起的子代理。「子任务 x/y」和「子代理 x/y」可以分别展开或收起。子任务按数量自动选择初始展开状态，收起后只保留标题、计数和分段进度条。

点击子代理的标题文字即可进入对应会话。模型、权限模式和耗时用于查看信息，窄屏下模型和权限移到标题下方。主会话只在待审批或发生异常时显示详情。

每组全部成功后自动收起，保留计数、进度和耗时，可再次展开。两组都完成时，面板还会显示从最早开始到最后结束的总耗时。并行时间只算一次，等待审批的时间也计入。单项缺少可靠起点时，耗时留空。

- 折叠分支树后，待审批条仍显示请求详情。行内批准前会重新核对请求和详情。若内容有变，请进入对应会话复核。
- 行内审批并排提供 **允许** 与 **拒绝** 按钮，经由服务端统一单写源 RPC（`boardRespondPermissionRpc`）提交（同工作区可操作，跨仓行保持只读）；跨工作区跳转如遇失败或超时会给出明确提示。
- 停止前台轮次需要二次确认。面板遵循系统的「减少动态效果」偏好。

### 右侧任务看板

用 `/dispatch <任务>` 触发**动态 1/2/3 层编排**：小事在主会话直接完成；单项目并行子任务或单项目中小改动（含单轮 CR）优先 2 层直派 `role="worker"` 并共享 `matterId` 与 `matterTitle` 实现看板聚合（不套空壳 L1）；仅在多项目/跨仓、多阶段大需求或需多轮自治降噪闭环的主线时才派常驻 `role="lead"` L1 负责人。已有活跃子代理运行时主会话保持总管控制态，按需动态拉起新子代理并入当前子代理树。自动主线视角优先跟随当前会话所属的可用主线。

看板 v2.1 以独立 `Matter` 为管理单位，按 **待处理 → 进行中 → 待验收 → 已完结 → 已归档** 5 个互斥分区组织，零重复展示，并在顶栏内置紧凑的 **当前工作区 / 全局待处理** 两档切换视图（附实时待处理计数徽章）用于跨仓待办分流。切换到 **全局待处理** 后，基于当前视图所在主机的单订阅（带 `itemId` 兜底去重，并统一通过原生 `WorkspaceRef` 与 `useWorkspaces()` 解析真实工作区名）聚合**全部工作区（含从未点开的后台仓库）**的待办条目，严格按 `审批 > 异常 > 待决策 > 待验收`（`approval > error > decision > review`）排序，支持一键 **允许** / **拒绝**（经统一单写源 RPC `boardRespondPermissionRpc`）、**采纳建议**、**验收通过（确认验收）**，并在待验收（`review`）卡片操作栏的 **确认验收** 与 **前往查看** 旁提供轻量 **归档** 按钮（复用服务端 `boardArchiveMatterRpc` 跨工作区直接清理历史僵尸卡，不发送多余会话指令，随时可在 **已归档** 区恢复），以及空态引导与跨仓直达。看板清晰区分实心审批按钮与描边决策按钮（**采纳建议** / **追问**），展示 `N 代理 · M 批 · K 结果` 聚合信息与结算总耗时，并在卡片及完成卡上提供经服务端有界多轮采集（带时间线读取超时保护、失败重试上限，并按最新有效验证批次收敛状态且同一并发批次内仍严格一票否决）提取的**交付证据条**（验证状态徽标、可展开变更文件列表与测试摘要）。点击变更文件会自动补全嵌套子仓相对路径（`boardResolveFileRpc`）后直达 Paseo 原生 `paseo/file` 面板；**查看 Diff** 在普通单仓工作区优先打开原生 `paseo/diff`，遇到嵌套子仓或 0-commit 未初始化 HEAD 工作区时自动兜底至 Prism 只读 **子仓 Diff** 面板（`paseo-prism/subrepo-diff`，经 `boardInspectDiffRpc` 采集；跨工作区目标或面板不可用时给出清晰打开提示）。待验收卡片支持「验收通过（确认验收）」或「退回补证」（附退回说明直接回传执行者），并由 `resolutionToken` 防并发冲突校验兜底；事项级二级确认「停止全部」会校验实时轮次 `turnId` 并在停止后回读核验，准确提示跳过轮次或部分失败。支持分组内手动排序及跨工作区/同事项联动归档恢复。对于无 L1 负责人的纯并列 Worker 聚合卡（多个共享 `matterId` 的 `role="worker"`），看板保留逐行进入会话与内联审批并隐藏整卡「进入会话」与「退回补证」；存在 `parentAgentId` 时，2 层待决策卡支持「按建议执行 → 主会话」与「追问」直连父主会话（含经 `parentWorkspaceId` 的跨工作区路由）并实时联动清提醒、切回进行中，仅在缺少 `parentAgentId` 时屏蔽上述入口。断连后可在横幅中点击「重新同步」。

在父会话展开**完成卡**可查看简短结论与实时交付证据、点击文件或 Diff 按钮直达原生 `paseo/file` / `paseo/diff` 面板（同步支持嵌套子仓路径补全与只读 `paseo-prism/subrepo-diff` 兜底）、就地执行内联「验收通过（确认验收）/ 退回补证」（带 `resolutionToken` 并发校验；纯并列 Worker 聚合卡不暴露卡片级验收/退回）、点击标题进入完整子会话、对失败/已停止子代理一键「重试」或直接跳转「查看看板」；出现异常时自动展开第一条错误。服务端通过事件驱动增量缓存与 `timeline.subscribe` 实时流推送更新（无 4 秒空闲全扫），并对完成批次与可视化卡片队列做原子持久化以抵御热重载和进程重启。

### 旁聊与划词引用

在主会话（L0）和 L1 事项负责人会话中均可用 `/side` 或 `Mod+Alt+A` 在 Explorer 打开旁聊。旁聊不计入任务看板或子智能体数量，网页端未读状态跨重载持久保留。**空旁聊需在旁聊列表中手动点击「清理空旁聊」**，插件逐条复核后归档，不会自动清理。

桌面端或网页上选中助手回复，可引用、批注或发到旁聊。引用优先使用原生附件，无法添加时保留在草稿胶囊中。受 Paseo 0.22.1 限制，输入框 **+** 历史回复搜索在宿主提供工作区上下文前保守返回空结果（划词引用不受影响）。降级引用可从抽屉插入草稿。网页端首次按 Enter 也会插入引用。核对正文和附件后，用 Paseo 原生发送按钮发送。
在非 Web 平台（iOS/Android/原生端）以及窄屏/手机 Web（`compact`）下，点击输入栏的 **引用** 胶囊即可展开近期助手回复的分块选择器，直接引用、批注或发往旁聊。**划词引用栏与移动端快捷引用**（`enableSelectionBar`）与 **主线分叉旁聊** 独立保留：关闭旁聊时，桌面/网页划词栏与移动端快捷引用照常向主会话引用与批注，仅隐藏 **问旁聊** 入口。

### 可视化卡片与状态流光侧栏

- **可视化卡片** 完整保留 11 个 `--paseo-*` 主题变量（在 `render_visual` 中单源去重维护）以跟随 Paseo 主题。用 `/visual <主题>`（或离线示例 `/visual-demo`）生成图表、架构图或界面预览，桌面/网页端支持一键复制或导出独立 HTML 文件，全端（含 iOS/Android）均支持在源码弹窗中查看并一键复制原始 HTML。默认情况下 L2 Worker 既不挂载 `render_visual` 工具也不注入其提示词（L0/L1 与普通会话正常可用）。如遇到脚本、加载或 CSP 异常，报错条直接提供 **查看源码** 与 **一键修复**，并自动携带原卡稳定 `id` 让 `render_visual` 原地覆写坏卡（历史无 ID 旧卡自动兼容降级）。缩放到下限 `0.35` 后仍超宽的内容可横向滚动，也可在弹窗按原尺寸查看。Prism 将 HTML 限制在 46 KB（46,000 字节）以内，完整时间线条目信封经 `JSON.stringify` 序列化后最多为 64 KiB（65,536 个 UTF-8 字节），包括 ID、元数据和 JSON 转义开销。轮次失败或取消时，Prism 会从队列中丢弃该轮尚未发布的卡片。
- **状态流光侧栏**：在 **设置 → 侧边栏 → 侧边栏视图** 选择 **状态流光侧栏**，让左侧栏回归纯粹的工作区列表与行级流光边框/实时状态微徽章，按项目、主机或状态分组（按严重度 `待审批 > 异常 > 运行中 > 未读 > 空闲` 排序），不再在侧栏顶部堆积收件箱卡片挤占首屏。点击侧栏顶栏 **显示设置** 弹窗，可在顶部切换 **信息密度预设**（**紧凑 / 标准 / 完整**，附 **已自定义** 徽标与一键 **恢复默认**），13 个低频卡片字段收进默认折叠的 **自定义卡片字段** 抽屉中按需微调。视图仅对当前所在在线主机维持 1 条轻量全局收件箱订阅（过滤高频 `live-activity` 噪音并做防抖合并、仅扫描活跃/未归档工作区、带 `itemId` 兜底去重并保持断线保活与定时对账），把**所有工作区（含从未点开的后台仓库）**的实时事项信号同步到左侧工作区行级徽章与原生侧栏徽标；跨仓集中待办处理（**全局待处理**）则统一收口在右侧任务看板顶栏切换视图中。状态按宿主和工作区隔离，高对比度徽标提示活动，也可显示 PR、检查和服务。双星流光相位相差约 180°，呼吸态周期为 2100 ms，遵循系统的「减少动态效果」偏好。可随时切回原生侧栏。
- **智能通知**：原生通知覆盖 4 类高价值事件（**审批**、**异常**、**决策**、**待验收**），内置 TTL 去重、按目标节流并严守 L1 降噪防火墙，避免执行过程噪音刷屏打扰。

## 设置与语言

1. 打开 **设置 → 插件 → 棱镜工作台**，首屏收敛为 **7 项核心控件** + **1 个默认折叠抽屉**：
   - **核心功能（4 项开关）**：**主线分叉旁聊**、**划词引用栏与移动端快捷引用**（`enableSelectionBar` 独立保留——关闭旁聊时桌面划词栏与移动端快捷引用照常向主会话引用与批注，仅隐藏 **问旁聊**）、**对话内可视化卡片**（`enableVisualReplies` 以主机 `matter-orchestration` 为单一真源，关闭时同步停止服务端 `render_visual` 注入）、**任务看板与子智能体协作**（`enableMatterBoard`，已将输入框上方的活跃子智能体树并入其中）。
   - **主会话高密精排（2 项控件）**：1 个总开关与 3 档紧凑度（**超密 / 高效（推荐）/ 均衡**），保存在设备偏好 `preferences` 中。
   - **任务看板 · L1 / L2 主机编排（1 项开关 + 1 个折叠抽屉）**：**启用智能分流与子代理编排工具**，以及默认折叠的 **高级编排（并发与角色模型）** 抽屉（收起态展示当前 L1/L2 并发与模型摘要，首次展开才懒加载主机 Provider 与模型列表）：
     - **并发上限**：按需设置 **并发 L1 事项负责人上限**（`maxL1Concurrency`，`0` 表示不限，`1–50` 限制单个 L0 主会话）与 **单会话并发 Worker 上限**（`maxL2Concurrency`，`0` 表示不限，`1–50` 限制单个 L0 或 L1 会话）。
     - **角色模型（L1 事项负责人与 L2 执行子代理）**：选择 **继承调用方**（沿用当前会话的服务商、模型、模式与思考档位）或 **自定义**（从 Paseo 守护进程已配置的选项中单独覆盖）。
2. **侧栏信息密度预设**（**紧凑 / 标准 / 完整** + **已自定义** 徽标 + **恢复默认**）迁至左侧 **状态流光侧栏** 顶栏 **显示设置** 弹窗顶部，13 个低频卡片字段收进默认折叠的 **自定义卡片字段** 抽屉。
3. **3 套配置存储与 3 个服务端工具**：插件配置存储由 4 套收敛为 **3 套**（`preferences` 设备偏好含高密精排、`sidebar_display` 侧栏显示、`matter-orchestration` 主机编排含 `enableVisualReplies` 单一真源），v1.2 老配置平滑零报错升级。服务端工具由 5 个收敛为 **3 个**（`render_visual`、`matter_update` 含 `clearAttention: true` 清提醒且 L0 保留以支持 2 层直派收口、`matter_spawn_agent` 超限报错直出实时 `maxL1Concurrency` / `maxL2Concurrency` 上限）。瘦身后的 L0/L1 编排指令与工具描述直接由服务端动态注入（L2 Worker 不挂载 `render_visual`），无需额外安装外部 Skill。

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
│   ├── chat-typography-bridge.tsx  # 主会话高密精排设置同步桥接
│   ├── monospace-font.ts           # 跨平台安全等宽字体映射
│   ├── native-chat-markdown.ts     # 移动端高密 Markdown 解析与宿主色混合工具
│   ├── native-chat-renderer.tsx    # iOS/Android 原生完成态精排渲染器（自动回退原生 Markdown）
│   ├── host-compat/                # 统一 Web DOM、CSS Color 4 主题识别、零 FOUC 排版 CSS 租约与观察器
│   ├── companion/                  # 旁聊、划词工具条与引用抽屉
│   ├── visual/                     # 沙箱主题可视化卡片、复制/导出 HTML 与示例
│   ├── matter/                     # 统一执行面板、任务看板 v2.1、全局收件箱 Store、共享时钟与完成结论卡
│   └── status/                     # 状态流光侧栏、未读持久化、徽标与流光边框
├── server/
│   ├── atomic-json-store.ts        # 串行写链 + 原子落盘工具
│   ├── fork-context.ts             # 旁聊上下文与父历史摘录
│   ├── visual-queue.ts             # 持久化可视化卡片队列
│   └── matter/                     # 增量目录缓存、看板引擎、Store v2、全局收件箱、交付证据、智能通知与归档联动
├── shared/                         # 事项领域模型、统一状态派生、3 套设置存储（preferences / sidebar_display / matter-orchestration）与 Zod RPC 契约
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

## 许可证

Prism 使用 [MIT 许可证](LICENSE)。
