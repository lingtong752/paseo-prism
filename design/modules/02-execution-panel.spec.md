# 模块 2：主会话执行面板（子任务列表 + L1/L2 嵌套子代理树）— 线上现状规范

> **定位与基线原则**：本规范 100% 忠实还原 `work/paseo-prism`（分支 `main` · `v1.3.1`，commit `8c4c984`，2026-12-30 同步校准）最新真实源码实现，不含任何未上线假设或额外装饰（例如：已完成子任务方块为纯绿实心、**无对勾**；`in_progress` 子任务行与 `running` 子代理行使用柔和浅蓝行底 `marks.running + "0f"`；主会话子代理行传入 `status={tone !== "done"}` 对非已完成行展示清晰状态词；全部图标均为真实 Lucide 12px SVG 或纯像素 View 绘制，**零 emoji**）。
>
> **核心源码索引**：
> - `index.client.tsx:166-170`（聊天页脚挂载点 `chatFooterItem`）
> - `client/matter/execution-panel-elements.tsx:1-313`（颜色表、基础组件、几何公式与样式表）
> - `client/matter/subagent-tree.tsx:1-509`（数据聚合、面板布局、展开/停止/内联审批状态机）
> - `client/matter/execution-panel-model.ts:1-889`（子任务时间线解析、壁钟耗时、标题聚合、L1/L2 树构建与审批绑定）
> - `client/matter/execution-timeline.ts:1-216`（主会话 `observeSubtasks` 与子代理节流采样 `createChildSampler`）
> - `shared/matter-timing.ts:1-132`（`completedSpan`、`formatCompactElapsed`、`resolveTurnClock`）
> - `client/matter/model.ts:212-335, 461-505`（模型名缩写、批次筛选、轮次起点追踪）
> - `client/matter/messages.ts:13-30, 44, 61-68, 174-188, 205, 249-266, 280, 297-308, 410-424, 441`（中英文双语文案）
> - `client/matter/board-panel.tsx:116-140`（对照组：侧边看板复用 `AgentRow` 传入 `status`）
> - `client/status/comet-border.tsx:128-132`（`isDarkTheme` 宿主亮度判定）

---

## 1. 挂载位置与显示守卫

- **挂载入口**：`index.client.tsx:166-170` 通过 `client.addChatFooterItem({ id: "matter-subagent-tree", Component: createMatterSubagentTreeFooter(client) })` 挂载于主会话输入框（Composer）正上方。
- **渲染守卫**（`subagent-tree.tsx:193-198, 211`）：
  1. 必须同时满足 `preferences.enableMatterBoard === true`（v1.3.0 起已并入原 `enableSubagentTree` 开关）、`self` 存在且 `hostId` 匹配、非辅助会话（`!helper(self)`，即非 `background`、非 `internal`、非旁聊、非 Review 代理）。
  2. 仅当 `tasks.tasks.length > 0 || batch.rows.length > 0` 时渲染 `<Panel>`；两者皆空时仅返回无 UI 的 `driver` 订阅驱动器。
  3. 同一轮结束后，面板会保留最新一批结果直到下一轮开启（`subagent-tree.tsx:210`）。

---

## 2. 颜色体系：`panelColors(theme)` 全部 16 个颜色值及宿主/派生色

暗色判定由 `isDarkTheme(theme)`（`client/status/comet-border.tsx:128-132`）按 `theme.colors.surface0` 的相对亮度 `(0.299*R + 0.587*G + 0.114*B) / 255 < 0.5` 决定。

### 2.1 `panelColors` 15 个色槽 + `Bot.eye` 固定白（共 16 个精确颜色值）

| # | 令牌键名 | 浅色模式（Light） | 深色模式（Dark） | 源码位置 | 实际用途 |
|---|---|---|---|---|---|
| 1 | `colors.running` | `#3730a3` | `#c7d2fe` | `execution-panel-elements.tsx:17` | 运行中徽章文字、运行中子任务/子代理计时器、标题 hover/focus/pressed 链接色 |
| 2 | `colors.done` | `#065f46` | `#6ee7b7` | `execution-panel-elements.tsx:18` | 已完成徽章文字（以及若传入 `status` 时的「已完成」文字） |
| 3 | `colors.permission` | `#854009` | `#fcd34d` | `execution-panel-elements.tsx:19` | 待审批徽章文字、区块头 `suffix`（`· 待审批 N`）、待审批行计时器与缩进详情文字 |
| 4 | `colors.permissionInk` | `#ffffff` | `#291b04` | `execution-panel-elements.tsx:20` | 实心 `允许` 填充按钮的前景文字色 |
| 5 | `colors.error` | `#991b1b` | `#fca5a5` | `execution-panel-elements.tsx:21` | 异常徽章文字、区块头 `停止`/`确认停止`/`停止中` 文字、异常行缩进详情红字 |
| 6 | `colors.stopped` | `#535c6c` | `#c3c8d5` | `execution-panel-elements.tsx:22` | 已停止徽章文字、`stopped` 行右侧「已停止」状态文字 |
| 7 | `colors.pending` | `#666e7d` | `#a1a7b3` | `execution-panel-elements.tsx:23` | `pending` 子任务 `1.4px` 空心线框边框色、收起态 `Segments` 中 `pending` 段底色 |
| 8 | `colors.marks.running` | `#4338ca` | `#a5b4fc` | `execution-panel-elements.tsx:25` | 运行中子任务实心方块、运行中 Bot/分支线/树干、Lucide `Box` 12px 图标、`Segments` 运行段 |
| 9 | `colors.marks.done` | `#08785b` | `#34d399` | `execution-panel-elements.tsx:26` | 已完成子任务纯绿实心方块（无勾）、已完成 Bot、`Segments` 完成段（**注意**：已完成分支线用 `colors.line` 而非 `marks.done`） |
| 10 | `colors.marks.permission` | `#a54a08` | `#fbbf24` | `execution-panel-elements.tsx:27` | 待审批 Bot/分支线/树干、实心 `允许` 按钮底色、`Segments` 待审批段 |
| 11 | `colors.marks.error` | `#bd2525` | `#f87171` | `execution-panel-elements.tsx:28` | 异常 Bot/分支线/树干、`Segments` 异常段 |
| 12 | `colors.marks.stopped` | `#666e7d` | `#a1a7b3` | `execution-panel-elements.tsx:29` | 已停止 Bot/分支线/树干、`Segments` 已停止段 |
| 13 | `colors.line` | `#787f8e` | `#878d9b` | `execution-panel-elements.tsx:31` | 已完成态（`tone === "done"`）树枝折线与竖干的中性灰线色（`line(tone)` 函数） |
| 14 | `colors.text` | `theme.colors.foreground` | `theme.colors.foreground` | `execution-panel-elements.tsx:32` | 区块标题、进行中子任务文字、活跃子代理标题（`running`/`permission`/`error`）、总耗时数值 |
| 15 | `colors.muted` | `#535c6c` | `#c3c8d5` | `execution-panel-elements.tsx:33` | 展开/收起按钮、次要 `suffix`、耗时标签、`pending`/`completed` 子任务文字、`done`/`stopped` 标题与计时器、`· progress`、元数据文字与 `Shield` 12px 图标 |
| 16 | `Bot.eye`（固定白） | `#fff` | `#fff` | `execution-panel-elements.tsx:312` | 像素 Bot 头部中央两只 `2×2` 白色圆点眼睛 |

### 2.2 宿主容器色与 Hex Alpha 派生色

| 令牌 / 表达式 | 浅色实际值 | 深色实际值 | 源码位置 | 用途 |
|---|---|---|---|---|
| `theme.colors.surface1` | 宿主一级浮层底色（基线 `#f8f9fb`） | 宿主暗色一级浮层底色（基线 `#1a1c23`） | `subagent-tree.tsx:369` | 执行面板外框 `panel` 背景色 |
| `theme.colors.border` | 宿主描边色（基线 `rgba(24,24,27,0.10)`） | 宿主暗色描边色（基线 `rgba(255,255,255,0.10)`） | `subagent-tree.tsx:369, 381` | `panel` `1px` 边框、子任务与子代理间 `1px` `divider` |
| `colors.marks[tone] + "1a"` | 8 位 Hex（透明度 `26/255 ≈ 10.2%`），如 `#4338ca1a` | 如 `#a5b4fc1a` | `execution-panel-elements.tsx:63` | `SectionHeader` 左侧圆角状态徽章背景 |
| `colors.runningRowBg` (`marks.running + "0f"`) | `#4338ca0f`（透明度 `15/255 ≈ 5.9%`） | `#a5b4fc0f`（透明度 `15/255 ≈ 5.9%`） | `execution-panel-elements.tsx` | `in_progress` 子任务行与 `running` 子代理行的柔和浅蓝圆角行底（`borderRadius: 5`） |
| `colors.permissionRowBg` (`marks.permission + "10"`) | `#a54a0810`（透明度 `16/255 ≈ 6.3%`） | `#fbbf2410`（透明度 `16/255 ≈ 6.3%`） | `execution-panel-elements.tsx` | `tone === "permission"` 子代理行的浅琥珀高亮行底色（`borderRadius: 5`） |

---

## 3. 控件精确尺寸、字号、圆角、间距与触控热区

### 3.1 容器与区块框架

| 控件 / 样式名 | 源码位置 | 桌面（Web / 非 compact） | 窄屏 / 移动（`compact` 或 `<470px`） | 说明 |
|---|---|---|---|---|
| `outer` | `subagent-tree.tsx:368, 502-503` | `width: 100%`, `paddingTop: 10`, `paddingBottom: 6` | `paddingTop: 6`, `paddingBottom: 4` | 页脚外边距包装器 |
| `panel` | `subagent-tree.tsx:369, 504-505` | `borderWidth: 1`, `borderRadius: 10`, `paddingHorizontal: 10`, `paddingVertical: 4`, `overflow: hidden` | `paddingVertical: 2`（其余不变） | 内边距 `10px` 是一切树坐标的相对原点 |
| `total`（顶部联合总耗时行） | `subagent-tree.tsx:371, 506` | `alignItems: flex-end`, `paddingTop: 4` | 同左 | 线上仅 `totals.combined != null` 时渲染；**设计稿已优化为取消独立顶行，内联至首区标题行右侧** |
| `divider` | `subagent-tree.tsx:381, 507` | `height: 1`, `marginVertical: 5` | 同左 | 仅 `tasksOpen && rows.length > 0` 时渲染 |
| `header` | `execution-panel-elements.tsx:60, 279` | `flexDirection: row`, `alignItems: center`, `gap: 9`, `minHeight: 30` | `gap: 5` | `SectionHeader` 外层容器 |
| `headerBody` | `execution-panel-elements.tsx:61, 280` | `flex: 1`, `minWidth: 0`, `gap: 6`, `minHeight: 32`（Native `44`） | `minHeight: 44` | 整块左侧区域可点击切换展开/收起 |
| `badge` | `execution-panel-elements.tsx:63, 281-282` | `minWidth: 72`, `padding: 2px 5px`, `borderRadius: 6`, `flexShrink: 0` | 同左 | 内文字 `10.5px / 15px`, `fontWeight: 600`, `tabular-nums`, 单行 |
| `purpose`（区块标题） | `execution-panel-elements.tsx:66, 283` | `fontSize: 11.5`, `fontWeight: 600`, `flexShrink: 1`, `minWidth: 0`, `numberOfLines: 1` | 同左 | 单行尾部省略 |
| `suffix` | `execution-panel-elements.tsx:67-69, 284` | `fontSize: 10.5`, `fontWeight: 400`, `flexShrink: 0`, `minWidth: 0`, `numberOfLines: 1` | 同左 | 仅审批/已停止态渲染 |
| `Action`（文字操作按钮） | `execution-panel-elements.tsx:38-51, 285-287` | `dense=true`: `minWidth: 44`, `minHeight: 32`（Web）/ `44`（Native）, `hitSlop: 4` | `minWidth: 44`, `minHeight: 44`, `hitSlop: 4` | 文字 `11px`, `fontWeight: 500`；`disabled \|\| pressed` 时 `opacity: 0.55` |
| `filledAction`（实心允许按钮） | `execution-panel-elements.tsx:47-48, 287` | `borderRadius: 5`, `padding: 4px 8px`, `fontWeight: 600`, `overflow: hidden` | 同左 | 叠加于 `Action` 内部 `<Text>` 上 |

### 3.2 子任务、计时器、进度条与子代理行几何常量

| 控件 / 常量 | 源码位置 | 精确数值 / 样式 |
|---|---|---|
| `task`（单行子任务） | `execution-panel-elements.tsx` | `height: 24`, `flexDirection: row`, `alignItems: center`, `gap: 5.5`；`in_progress` 附加 `backgroundColor: colors.runningRowBg`, `borderRadius: 5`, `paddingHorizontal: 4`, `marginHorizontal: -4`（保持方块 `x=0` 与树干 `axis=6.25` 精确对齐） |
| `square`（状态方块） | `execution-panel-elements.tsx:209-211, 289` | `width: 12.5`, `height: 12.5`, `borderRadius: 3`, `flexShrink: 0`（`pending` 附加 `borderWidth: 1.4`） |
| `taskText` | `execution-panel-elements.tsx:212-215, 290` | `flex: 1`, `minWidth: 0`, `fontSize: 11.5`, `numberOfLines: 1`（`in_progress`: `600` + `colors.text`；其余 `400` + `colors.muted`） |
| `TaskList` 滚动上限 | `execution-panel-elements.tsx:229-231` | `tasks.length > 8` 时启用 `ScrollView`，`maxHeight: 8 * 24 = 192`，`showsVerticalScrollIndicator={false}` |
| `Timer` | `execution-panel-elements.tsx:107-113, 291` | `fontSize: 11`, `fontWeight: 400`, `textAlign: right`, `flexShrink: 0`, `tabular-nums`, 等宽字体（Web: `ui-monospace, SFMono-Regular, Menlo, Monaco, monospace`）；非 `inline` 时 `minWidth: 48`（Native 乘 `PixelRatio.getFontScale()`） |
| `ElapsedTotal`（`.total`） | `execution-panel-elements.tsx:115-125, 292` | `flexDirection: row`, `alignItems: center`, `gap: 4`；标签 `10.5px / 14px` `fontWeight: 400` `colors.muted`，数值 `inline` `Timer` `11px` `fontWeight: 400` `colors.text` |
| `Segments`（`.track`） | `execution-panel-elements.tsx:78-85, 304` | `height: 2`, `marginVertical: 5`, `flexDirection: row`, `borderRadius: 1`, `overflow: hidden`, `gap: tones.length > 40 ? 0 : 2` |
| `agentRowHeight` | `execution-panel-elements.tsx:250` | Web: `32`；Native（iOS/Android）: `44` |
| `compactAgentRowHeight` | `execution-panel-elements.tsx:251` | `44` |
| `compactTitleHeight` | `execution-panel-elements.tsx:252` | `24`（窄屏双行堆叠时第一行标题高度） |
| `metadataLineHeight` | `execution-panel-elements.tsx:253` | `14`（`styles.small` 行高；`secondLine` `paddingBottom = 44 - 24 - 14 = 6`） |
| `axis` | `execution-panel-elements.tsx:254` | `12.5 / 2 = 6.25`（对齐上方子任务方块的中心竖轴） |
| `indent` | `execution-panel-elements.tsx:255` | `19`（每一层缩进步长） |
| `botLeft(depth)` | `execution-panel-elements.tsx:256` | `axis + depth * indent - 7` → **`botLeft(1) = 18.25`**，**`botLeft(2) = 37.25`** |
| 行内容 `paddingLeft` | `execution-panel-elements.tsx:161, 175` | `strip`: `23`；`depth=1`: `18.25 + 19 = 37.25`；`depth=2`: `37.25 + 19 = 56.25` |
| `AgentRow` 列表 `maxHeight` | `subagent-tree.tsx:394-398` | 展开桌面：`270`；展开 `compact`：有待审批 `5 * 44 = 220`、无待审批 `4 * 44 = 176`（隐藏滚动条）；收起态（待审批 `strip`）：桌面 `180`、`compact` `156`（显示滚动条） |
| `Bot` 尺寸 | `execution-panel-elements.tsx:308-312` | 容器 `14×14`；`ears` `14×4.5` (`borderRadius: 1.5`)；`head` `11×10` (`borderRadius: 3.7`)；`eyes` `gap: 2.5`；单眼 `2×2` (`borderRadius: 1`, `#fff`) |
| `detail`（缩进详情） | `execution-panel-elements.tsx:199`, `subagent-tree.tsx:508` | 容器 `marginLeft: indent`, `paddingBottom: 5`；文字 `fontSize: 11.5`, `lineHeight: 16`, `fontWeight: 400`, `selectable` |

---

## 4. 逐项组件与交互机制拆解

### 4.1 `ElapsedTotal`：顶部联合总耗时行与区块头内「耗时 / 总耗时」规则

1. **壁钟算法**（`execution-panel-model.ts:135-147`, `shared/matter-timing.ts:10-22`）：
   - `executionTotals(tasks, rows, now)` 分别构造子任务区间 `{ start: task.startedAtMs, end: completed ? task.completedAtMs : null }` 与子代理区间 `{ start: row.turnStartedAtMs, end: tone === "done" ? row.turnEndedAtMs : null }`。
   - `completedSpan(ranges, now)` 要求区间内**每一项都已完成**（`end != null && end <= now`）且至少有一项带有效起始时间戳（`start <= end`），才返回 `max(end) - min(start)`；只要有任意未完成项、异常项或已停止项未结束，结果即为 `null`（**不渲染**）。并行重叠时段只计算一次，审批等待时间计入总壁钟耗时。
2. **文案分流规则**（`subagent-tree.tsx:371-373, 378, 389`）：
   - **面板最顶部联合总耗时行（线上现状 → 设计稿优化）**：线上 `subagent-tree.tsx:371` 在双区全部完成时于顶部独立占一行显示 `总耗时`，空间利用率偏低；**设计稿已优化为取消独立顶行，将 `总耗时` 直接内联至首区标题行右侧「收起/展开」之前**（双区时首区显示联合 `总耗时` 且 hover 可看拆分明细，次区保留区头 `耗时`；单区时直接显示该区 `总耗时`）。
   - **子任务区块头内**：双区或单区均在 `收起/展开` 左侧内联显示 `总耗时`（避免独立顶行占空）。
   - **子代理区块头内**：`totals.agents != null` 时显示，`whole={!tasks.tasks.length}` → **无子任务区时显示「总耗时」，有子任务区时显示「耗时」**。
3. **时间格式化**（`shared/matter-timing.ts:38-45`）：
   - `< 60s` → `${seconds}s`（如 `8s`、`59s`）
   - `60s ~ 3599s` → `${minutes}m${seconds % 60}s`（如 `1m0s`、`3m42s`）
   - `≥ 3600s` → `${hours}h${minutes % 60}m`（如 `1h12m`）

### 4.2 `SectionHeader`：区块头、徽章、标题、`suffix` 与操作按钮

1. **视觉结构**（`execution-panel-elements.tsx:53-76`）：
   - 左侧可点击 `headerBody`：`[badge] [title（单行省略）] [suffix?]`。
   - 右侧插槽 `children`：按需放置 `<ElapsedTotal />` 和/或停止 `<Action />`。
   - 最右侧固定：纯文字无图标的 `展开` / `收起` `<Action />`（`colors.muted`）。
2. **两类区块的内容映射**（`subagent-tree.tsx:260-270, 375-393`）：
   - **子任务区**：
     - `badge`：`子任务 X/Y`（`panelTasks` + `ratio`）；
     - `tone`：`tasks.hasUnfinished ? "running" : "done"`；
     - `title`：`self.stage || translate(self.titleMessage) || self.title || selfTitle || "当前任务"`；
     - `suffix`：**始终不传**。
   - **子代理区**：
     - `badge`：`子代理 X/Y`（`panelAgents`，分子为 `tone === "done"` 数量）；
     - `tone` 优先级：`purpose.approvals > 0 ? "permission" : purpose.errors > 0 ? "error" : purpose.running > 0 ? "running" : done < rows.length ? "stopped" : "done"`；
     - `title`：**收起且全部完成时（`tone === "done" && !expanded`）切换为 `已完成`**，其余情况显示 `summarizeSubagentBatchPurpose(rows, { locale }).title`（自动去除 `[P1]`/`#1` 等前缀标签、提取公共主题与动词、3 项及以上合并为 `A、B等 N 项`）；
     - **`suffix` 严格限定**：仅 `purpose.approvals > 0` → `· 待审批 N`（着色 `colors.permission`）；否则仅 `tone === "stopped"` → `已停止`（着色 `colors.muted`）；**`running` / `error` / `done` 态均不渲染 `suffix`**。
3. **纯文字二次确认「停止」按钮**（`subagent-tree.tsx:254-256, 286-322, 390-392`）：
   - 仅当 `runningIds.length > 0`（处于 `running` 态且在当前工作区前台）显示，纯文字无图标，颜色 `colors.error`。
   - 三态文案：`停止`（默认）→ `确认停止`（首次点击向宿主 refresh 校验每个子代理的活跃前台 turn 后进入，有效期 **`3500ms`**，超时自动回退；若 `runningIds` 或任意子代理 `turnKey` 变化导致 `batchKey` 改变，确认态立即失效）→ `停止中`（二次点击执行 `handle.reload()`，`disabled: true`, `opacity: 0.55`），全程由 `createPanelLock()` 串行互斥防重入。
4. **默认展开与自动折叠规则**（`subagent-tree.tsx:230-234, 263-267`, `execution-panel-model.ts:110-112`）：
   - **子任务区**：未全部完成时，按 `computeDefaultSubtasksExpanded(todoCount, subCount)` 决定——无子代理时默认展开；有子代理时仅当 `todoCount <= 3 && todoCount + subCount <= 5` 默认展开，否则默认收起。全部完成后生成 `resultKey` 并自动折叠一次，手动展开仅绑定当前 `resultKey`。
   - **子代理区**：未全部完成时默认展开；全部 `done` 后生成 `resultKey` 并自动折叠一次（标题同时变为 `已完成`），用户可点击手动展开回看。

### 4.3 `TaskList` / `TaskLine`：三态方块、动效、8 条滚动与收起彩条

1. **三态方块精确规格**（`execution-panel-elements.tsx:204-219, 288-290`）：
   - `pending`：`12.5×12.5`, `borderRadius: 3`, **`borderWidth: 1.4`, `borderColor: colors.pending`, 透明空心**；文本常规 `400` `colors.muted`；无计时器。
   - `in_progress`：`12.5×12.5`, `borderRadius: 3`, 实心 `colors.marks.running`；整行叠加 `colors.runningRowBg`（`marks.running + "0f"`, `borderRadius: 5`, `paddingHorizontal: 4`, `marginHorizontal: -4`）；挂载 `useMotion(true, false)` 读取 `EXECUTION_MOTION_TOKENS` 执行 **`opacity: 1.0 → 0.45`（850ms）→ `1.0`（850ms）** 往返呼吸动画（总周期 **`1700ms`**，遵循 `prefers-reduced-motion` 自动停用）；文本加粗 `600` `colors.text`（优先展示 `activeForm`）；右侧 `Timer` 颜色 `colors.running` 由 `useSharedSecondClock` 统一每秒步进。
   - `completed`：`12.5×12.5`, `borderRadius: 3`, **纯绿实心 `colors.marks.done`，无对勾 `✓` 或任何内嵌图形**；文本常规 `400` `colors.muted`；右侧 `Timer` 颜色 `colors.muted` 显示定格耗时（仅在曾观察到起止时间时渲染）。
2. **滚动与收起态**（`execution-panel-elements.tsx:221-232`）：
   - 展开态超过 8 条（`tasks.length > 8`）自动切入 `ScrollView`，`maxHeight: 8 * 24 = 192`，`nestedScrollEnabled`，隐藏垂直滚动条。
   - 收起态渲染 `2px` 高 `Segments` 彩条（`completed → marks.done`，`in_progress → marks.running`，`pending → colors.pending`；`≤40` 段 `gap: 2`，`>40` 段 `gap: 0`）。

### 4.4 `AgentRow` / `Branch` / `Bot`：完整 L1 + L2 两级嵌套分支几何与状态规则

1. **两级嵌套分支几何公式**（`execution-panel-elements.tsx:248-276`, `execution-panel-model.ts:570-656`）：
   - 所有绝对定位均以 `panel` 内部 `10px` 水平内边距为 `x = 0` 原点；基准轴 `axis = 6.25`（对齐上方子任务方块中心），层缩进 `indent = 19`。
   - 线条着色：`line(tone) = tone === "done" ? colors.line : colors.marks[tone]`。
   - 信号传递优先级：`remainingTones` 从兄弟列表末尾反向聚合，等级 `permission (3) > error (2) > running (1) > done (0) = stopped (0)`。
   - **① L1 延续竖干**（`row.hasContinuingL1Trunk === true`）：
     - `width: 1`, `left: axis - 0.5`（`= 5.75px`）, `bottom: 0`, `backgroundColor: line(row.trunkTone)`。
     - `top`：`depth === 1` 时为 `center - 4`（从当前 L1 弯折衔接向下）；`depth === 2` 时为 `0`（在 L2 行内从顶到底贯穿，为后续 L1 兄弟保持连续主干）。
   - **② L2 第二层竖干**（`row.childTone != null`）：
     - `width: 1`, `left: axis + indent - 0.5`（`= 24.75px`）, `bottom: 0`, `backgroundColor: line(row.childTone)`。
     - `top`：`depth === 1` 时为 `center + 4`（从当前 L1 Bot 底部向下引出子树干）；`depth === 2` 时为 `center - 4`（连接下方同级 L2 兄弟）。
   - **③ 圆角折线 `elbow`**：
     - `position: absolute`, `top: 0`, `height: center`, `width: indent - 7.5`（`= 11.5px`）, `borderLeftWidth: 1`, `borderBottomWidth: 1`, `borderBottomLeftRadius: 3`，边框色 `line(row.branchTone)`。
     - `left = botLeft(depth) + 7 - indent - 0.5` → L1 时为 `5.75px`，L2 时为 `24.75px`（精准与对应层竖干重合）。
   - **④ 像素 `Bot` 图标**（`14×14`）：
     - 定位：`left: botLeft(depth)`（L1 为 `18.25px`，L2 为 `37.25px`），`top: center - 7`（其中心 X 坐标分别为 `25.25px = axis + indent`、`44.25px = axis + 2 * indent`）。
     - 组成：`ears`（`14×4.5`, `r=1.5`）+ `head`（`11×10`, `r=3.7`），同色 `colors.marks[row.tone]`；中央 `eyes`（`gap: 2.5`，两只 `2×2` 圆形 `#fff`）。
     - 眨眼动效：仅当 `row.tone === "running"` 且非 `strip` 时，对 `eyes` 执行 `useMotion(true, true)` 的 `scaleY` 循环（读取 `EXECUTION_MOTION_TOKENS`）：**静止 `3200ms` → `90ms` 压至 `0.18` → `130ms` 弹回 `1.0`**（整周期 `3420ms`，React Native `Animated.timing` 默认 `ease-in-out` 缓动，支持 `prefers-reduced-motion` 关闭）。
2. **交互热区、标题与子进度**（`execution-panel-elements.tsx:147-189`）：
   - **仅标题文字本身（`titleLink`）可点击**，行内其余弹性空白区域不可点；`hover || focus || pressed` 时文字变色 `colors.running` 并出现 `textDecorationLine: "underline"`。
   - 标题字重与颜色：`done`/`stopped`（`muted = true`）为 `400` + `colors.muted`；`running`/`permission`/`error` 为 `600` + `colors.text`。
   - `· progress`：位于 `titleArea` 内紧跟标题右侧，`10.5px` `tabular-nums` `colors.muted`，由 `createChildSampler`（`execution-timeline.ts:168-216`，活跃时 15s 节流、待审批时 2s 节流）读取子代理最新一轮 `todo` 进度得到（如 `· 2/4`）。
3. **元数据 `AgentMetadata`**（`execution-panel-elements.tsx:127-145, 162-164`）：
   - 仅 `!strip` 且存在 `model` 或 `mode` 时渲染，`pointerEvents="none"`。
   - 模型名经 `shortenModelLabel(provider, model)` 截去 `/` 前缀，配 Lucide **`Box` `12px`** 图标（颜色 `colors.marks.running` 蓝紫）+ `10.5px` `fontWeight: 500` `colors.muted`。
   - 权限模式取 `row.modeId.trim()`，配 Lucide **`Shield` `12px`** 图标（颜色 `colors.muted` 灰）+ `10.5px` `fontWeight: 400` `colors.muted`。
4. **桌面单行 vs 窄屏（`<470px` / `compact`）双行堆叠**（`execution-panel-elements.tsx:153-198`）：
   - 判定：`small = compact || narrow`（通过 `onLayout` 监测容器宽度 `< 470`）；`stacked = small && !strip && !!(metadata || action)`。
   - 行高 `height = stacked ? 24 : small ? 44 : agentRowHeight`（Web `32` / Native `44`）。
   - **桌面单行（`!small`）**：`[titleArea] [metadata(maxWidth:52%, columnGap:11, marginRight:5)] [status?] [Timer(minWidth:48)] [action?]` 水平同排；`Branch` 的 `center = height / 2 = 16`。
   - **窄屏 / 手机双行堆叠（`stacked`）**：
     - 第一行（`minHeight: 24`）：`[titleArea] [status?] [Timer]`；`Branch` 的 `center = 24 / 2 = 12`（即使第二行或审批详情很高，树枝拐点与 Bot 仍锚定在第一行标题中线，不发生下沉错位）。
     - 第二行 `secondLine`（`marginLeft: indent`, `paddingBottom: 6`, `justifyContent: flex-end`）：放换行式 `metadata`（`wrapped`: `maxWidth: 100%`, `columnGap: 7`, `rowGap: 2`，继承 `styles.metadata` 的 `marginRight: 5` 作为与右侧 `action` 之间的 5px 间距）与 `action` 按钮。
     - 若窄屏行无 `metadata` 且无 `action`（`stacked === false`），行高直接拉至 `44px` 以满足移动端触控热区。
5. **各状态特异渲染规则**（`execution-panel-elements.tsx`, `subagent-tree.tsx`）：
   - **`permission`（待审批）**：整行包裹 `backgroundColor: colors.permissionRowBg`（`marks.permission + "10"`）, `borderRadius: 5`；`Timer` 左侧显示 `待审批`（`fontWeight: "500"`, `colors.permission`）；满足 `boundApproval` 且非只读/非 `blocked` 时并排渲染实心琥珀 **`允许`** 与描边 **`拒绝`** 按钮（统一走服务端单写源 RPC `boardRespondPermissionRpc`，同工作区可操作、跨工作区行保持只读；提交中变为 `…` 并禁用）；下方缩进 `marginLeft: indent, paddingBottom: 5` 渲染 `colors.permission` 详情（可内联审批时不截断行数；不可内联审批时 `numberOfLines: 3` 并追加 `· 点击子代理标题，进入会话核对审批请求。`）。
   - **`running`（运行中）**：整行包裹柔和浅蓝底 `backgroundColor: colors.runningRowBg`（`marks.running + "0f"`）, `borderRadius: 5`；`Timer` 左侧显示 `运行中`（`fontWeight: "500"`, `colors.running`），与眨眼 Bot 及蓝紫计时器形成呼应；无详情区。
   - **`error`（异常）**：无行底色、无行内按钮，`Timer` 左侧显示 `出错`（`fontWeight: "500"`, `colors.error`），缩进区渲染最多 2 行 `colors.error` 红字详情（兜底 `运行异常，点击查看详情`）。
   - **`stopped`（已停止）**：在 `Timer` 左侧显示 `已停止`（`colors.stopped`）；无行底色、无详情区。
   - **`done`（已完成）**：保持克制静默——无行底色、主会话执行面板不显示状态文字（`status={tone !== "done"}`）、无详情区；`Timer` 着色规则为 `running || permission` 使用 `colors[tone]`，`done`/`error`/`stopped` 使用 `colors.muted`。
6. **收起态 `strip` 行 + `2px Segments`**（`execution-panel-model.ts:659-664`, `execution-panel-elements.tsx:161, 172-174, 193`, `subagent-tree.tsx:357-366, 394-399`）：
   - 当子代理区处于收起态（`!expanded`）时，`visibleTreeRows(rows, false)` 仅抽出所有 `tone === "permission"` 行并以 `strip={true}` 渲染：
     - 不绘制 `Branch` 树线，Bot 固定于 `left: 4, top: height / 2 - 7` 且不眨眼（`running={false}`）；
     - 内容缩进改为 `paddingLeft: 23`，不渲染 `metadata`；
     - 因 `(!small || strip)` 恒为真，实心 `允许` 按钮在桌面和手机窄屏下均留在第一行右侧；
     - 缩进 `23px` 展示审批详情；
     - 在列表底部紧接整批全部 `rows` 的 `2px` `Segments` 彩条，确保收起时仍可见全局状态分布并可直接审批。

---

## 5. 运行态增强、共享时钟、2 层多波次连续追加与两层完工自动唤醒（`v1.3.1`）

1. **运行态存在感增强（克制且一眼可辨）**：
   - 保留原有紧凑行高（任务行 `24px`、子代理行桌面 `32px` / 移动 `44px`），为 `in_progress` 任务行与 `running` 子代理行叠加柔和浅蓝圆角行底 `colors.runningRowBg`（`marks.running + "0f"`, `borderRadius: 5`），与待审批行 `marks.permission + "10"` 保持同一视觉语言。
   - 抽出 `EXECUTION_MOTION_TOKENS`：运行中方块呼吸由 `0.84 / 1150ms` 调优至 `0.45 / 850ms`（总周期 `1700ms`），运行态 Bot 眨眼间隔由 `4200ms` 调优至 `3200ms`（整周期 `3420ms`），全面遵守 `prefers-reduced-motion`。
   - 区块头 `SectionHeader` 维持紧凑原则，继续仅在待审批与已停止态渲染 `suffix`，不在标题栏重复展示「· N 运行中」。
2. **迁移至共享秒级时钟（`useSharedSecondClock`）**：
   - `client/matter/subagent-tree.tsx` 已移除自建 `1s` `setInterval`，改为复用 `client/matter/shared-clock.ts` 的 `useSharedSecondClock(ticking)`，与侧边任务看板共享单一全局时钟，消除多实例重复定时器。
3. **`AgentRow` 的 `status` 口径对齐**：
   - **主会话执行面板**（`client/matter/subagent-tree.tsx`）现显式传入 `status={tone !== "done"}`：运行中 / 待审批 / 出错 / 已停止均在 `Timer` 左侧显示清晰中文状态词，已完成（`done`）行继续保持静默以降低视觉噪点。
   - **侧边任务看板**（`client/matter/board-panel.tsx`）继续传入 `status`（`true`），在抽屉卡片内完整展示状态词，两处对活跃与异常状态的表达视觉一致。
4. **2 层多波次按未完结 `matterId` 连续追加与派发时间正序**：
   - 2 层直派 `worker` 在同一未完结 `matterId` 下分多波次运行（如 Wave 1 开发 → Wave 2 CR → Wave 3 修复）时，底部活卡片复用同一批次按派发时间正序（`createdAt` 升序、早派在上、新波次向下追加）持续追加新节点，与右侧任务看板（`batchMembers` / `subagents`）排列顺序 100% 一致；服务端延后合批并在显式终态（`matter_update` / `boardUpdateMatterRpc` / `resolveMatter`）、父回合结束或 15 秒宽限期满后落 1 张按波次收敛证据的汇总完成卡。
5. **两层完工自动唤醒兜底**：
   - **第一层**：L0/L1 提示词与 `matter_spawn_agent` 工具描述及返回值均强约束每次派发后立即调用 `subscribe_agent({ agentId })` 建立原生完工唤醒。
   - **第二层**：服务端 `onBatchSettled` 在整批落卡后调度 5 秒宽限期兜底（`parentWakeupFallbackMs`），若父会话未收到新回合（`parentLastTurnBeforeMs < lastEntryFinishedMs`）、处于空闲且无其他活跃子代理，自动将同一宽限窗内落卡的多批次合并为单条队列消息发送给父会话（优先复用长命 `serverPaseo` / 活跃订阅句柄），零重复唤醒、彻底消除漏调 `subscribe_agent` 卡住问题。

---

## 6. 精确中文文案、计时格式与 `about:srcdoc` 嵌入契约

- **计时格式**（`shared/matter-timing.ts:38-45`）：统一无空格英文单位缩写——`<60s` 输出 `${seconds}s`（`8s`），`60s~3599s` 输出 `${minutes}m${seconds % 60}s`（`1m32s`，**非** `1分32秒` / `1 分 32 秒`），`>=3600s` 输出 `${hours}h${minutes % 60}m`（`1h5m`）。
- **核心中文文案**（`client/matter/messages.ts:249-266, 280, 297-304, 410-421, 441`）：
  - `子任务 {{current}}/{{total}}`、`子代理 {{current}}/{{total}}`、`当前任务`、`已完成`、`总耗时`、`耗时`
  - `展开` / `收起`、`停止` / `确认停止` / `停止中`、`· 待审批 {{count}}`、`待审批`、`允许`、`已停止`
  - 兜底详情：`等待你的权限审批`、`点击子代理标题，进入会话核对审批请求。`、`运行异常，点击查看详情`
- **跨模块复用一致性（与模块 4 `04-board-completion-visual.html` 对照）**：
  - 共用 `panelColors` 色板及 `runningRowBg`/`permissionRowBg`、`SectionHeader`（`badge` `minWidth: 72`、`marks[tone] + "1a"`、`10.5px/15px/600`）、`TaskList` 三态方块（`12.5×12.5 r=3`、`pending` `1.4px` 空心、`in_progress` `1700ms ease-in-out` + 浅蓝柔底、`completed` 纯绿实心无勾）、`Segments`（`2px`）、`Timer`（`minWidth: 48`、`running`/`permission` 着状态色）与 `AgentRow`/`Branch`/`Bot` 几何（`axis=6.25`、`indent=19`、`botLeft(1|2)=18.25|37.25`、`elbow 11.5px r=3`）。
  - 差异点严格忠实源码：`subagent-tree.tsx` 传入 `status={tone !== "done"}`（活跃/待审批/出错/已停止显示状态词，`done` 行保持静默），`board-panel.tsx` 显式传 `status`（5 态全显示）；`AgentMetadata` 换行态 `wrapped` 保留 `flex: 1` 与 `marginRight: 5`；`Bot` 眨眼采用 `3420ms ease-in-out`（对应 RN `Animated.timing` 默认缓动）。
- **沙箱嵌入协议与 960px–1150px 预览约束**（`02-execution-panel.html`）：
  - 支持 `<html data-embedded="true">`、`?embed=1`、`about:` 协议及无 `allow-same-origin` 的 `<iframe srcdoc="...">`；所有 `window.location` / `window.top` 访问均由 `try/catch` 保护，不使用任何存储 API。
  - 完整响应 `postMessage({ type: "prism-baseline-sync", theme, device, effect, annotate, embedded })`：同步更新 `html`/`body` 的 `data-theme`、`data-device`/`data-viewport`、`data-effect`（记录宿主模式但不改写执行面板 `useMotion` 原生节拍）、`data-annotate`/`data-spec` 以及显式 `embedded: true | false` 的 `data-embedded` 属性。
  - 嵌入态在 `960px–1150px` 预览窗宽下隐藏冗余主题/视口/标注按钮，保留紧凑顶部调试条（左置实时计时状态，右置「计时步进」与「8s / 58s 边界跳转」）与可换行场景筛选条，配合 `overflow-x: clip`、`.ep-title-link` / `.ep-header-body` 溢出防护与 `overflow-wrap: break-word` 保证全场景无横向溢出。
