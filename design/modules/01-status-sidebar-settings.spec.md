# Prism 模块 1 线上现状设计规范：工作区状态侧栏、1B 极光流光、状态胶囊外壳、设计令牌与插件设置页

> **源码基线**：仓库 `work/paseo-prism`，分支 `main` · `v1.3.1`（commit `8c4c984`，2026-12-30 同步校准）。本文档 100% 忠实于线上真实源码，不含任何未上线改动；面向后续多模块总融合提供可直接复用的共享 `<symbol>` 图标表、数学公式、色板矩阵与组件解剖。

---

## 一、源码映射索引

| 模块/职责 | 真实源码路径 | 关键导出 / 行号 |
| --- | --- | --- |
| 统一 SVG 图标注册表（40 个） | `shared/icons.ts` / `client/icons.ts` | `companionIcons` (`:16-253`), `inlineSvgMarkup` (`:258-263`) |
| 极光流光几何与颜色预混 | `client/status/comet-math.ts` | `blendOverSurface` (`:275-289`), `parseColorRgb` (`:246-263`), `buildNativeTrailTracks` (`:131-244`) |
| 1B 双弧逆向 alpha 丝光 & 表面色板 & 卡片框架 | `client/status/comet-border.tsx` | `buildInverseAlphaSilkLayers` (`:74-105`), `COMET_LAYERS` (`:111-117`), `DUAL_ECHO_LAYERS` (`:120-126`), `isDarkTheme` (`:128-132`), `statusSurfaceColors` (`:140-330`), `COMET_KEYFRAMES_CSS` (`:332-349`), `CometCardFrame` (`:613-694`), `RunningCometOverlay` (`:700-755`) |
| Web SVG 构造与挂载 / 胶囊和谐度 | `client/host-compat/overlay-host.ts` / `client/status/web-motion.ts` / `client/pill-harmony.ts` | `createCometSvgNode` (`:181-257`), `mountWebCometOverlay` (`:259-298`), `mountStatusComposerPillChrome` (`:309-389`), `buildOpaqueActivePillTokens` (`:568-592`) |
| 统一状态胶囊外壳 | `client/status/status-pill.tsx` | `statusPillPalette` (`:38-101`), `STATUS_PILL_WEB_CSS` (`:103-245`), `StatusComposerPill` (`:278-396`) |
| 极光工作区状态侧栏与 4 个弹窗 | `client/status/sidebar-view.tsx` | `SidebarWorkspaceCard` (`:161-507`), `ProjectSectionHeader` (`:509-584`), `createStatusFlowSidebarView` (`:586-1482`), `styles` (`:1484-1695`) |
| 侧栏显示设置 Schema & Hook | `shared/sidebar-display-settings.ts` / `client/status/display-prefs.ts` | `runningEffectSchema` (`:4`), `sidebarDisplaySchema` (`:7-27`), `sidebarDisplaySettings` (`:53-59`, scope `"device"`, v2) |
| 状态机与格式化模型 | `client/status/model.ts` / `client/status/runtime-parser.ts` / `client/status/messages.ts` | `classifyAgentLiveStatus`, `mergeStatusPriority`, `summarizeWorkspaceStatus`, `formatWorkspaceStatusBadge`, `formatCompactAge`, `extractWorkspaceRuntime` |
| 原生侧栏旁聊状态徽章 | `client/status/workspace-badge.tsx` | `CompanionWorkspaceStatusBadge` (`:16-63`) |
| 通用 UI 工具 | `client/ui-kit.tsx` | `captionStyle` (`:7-9`), `headingStyle` (`:11-13`), `CompactButton` (`:15-82`) |
| 插件功能开关设置页 | `client/settings.tsx` / `client/messages.ts` | `preferencesSchema` (`:12-18`, scope `"device"`, v1), `CompanionSettingsScreen` (`:66-194`) |
| L1/L2 主机编排设置区 | `client/matter/settings-section.tsx` / `shared/matter-settings.ts` / `client/matter/messages.ts` | `matterOrchestrationSettings` (scope `"host"`, v3), `RoleConfigRow` (`:30-378`), `MatterOrchestrationSettingsSection` (`:394-584`) |
| 客户端入口注册 | `index.client.tsx` | `addSettingsScreen` (`:56-61`), `addSidebarView` (`:139-143`), `addWorkspaceRowBadgeItem` (`:148-153`) |

---

## 二、统一 SVG 图标注册表（`shared/icons.ts`，共 40 个）

所有图标均由 `shared/icons.ts`（经 `client/icons.ts` 重导出）统一定义，禁止使用 Emoji 替代：

- **画布规范**：`xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none"`
- **光学安全框**：`1.75 .. 14.25`
- **统一描边属性常量 `S`**：`stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"`
- **唯一实心节点例外**：`tag` 的内孔圆点 `<circle cx="5.25" cy="5.25" r="0.85" fill="currentColor"/>` 使用 `fill="currentColor"`。
- **总融合复用方式**：将下表每条 `SVG 内部节点` 包装为 `<symbol id="prism-icon-{key}" viewBox="0 0 16 16" fill="none">...</symbol>`（统一在 `<symbol>` 或子元素上保留 `stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"`），使用时直接 `<svg width="14" height="14"><use href="#prism-icon-{key}"/></svg>`。

| # | 图标 Key | 语义用途 | 精确 SVG 内部节点（`S` = `stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"`） |
| - | --- | --- | --- |
| 1 | `subagent` | 子智能体分叉节点 | `<circle ${S} cx="4.25" cy="3.5" r="1.65"/><circle ${S} cx="4.25" cy="12.5" r="1.65"/><circle ${S} cx="11.75" cy="8" r="1.65"/><path ${S} d="M4.25 5.15v5.7"/><path ${S} d="M4.25 5.5c0 1.6 1.25 2.5 3.1 2.5h2.75"/>` |
| 2 | `sideChat` | 主线分叉旁聊气泡 | `<path ${S} d="M2.25 3.65A1.9 1.9 0 0 1 4.15 1.75h7.7a1.9 1.9 0 0 1 1.9 1.9v5.9a1.9 1.9 0 0 1-1.9 1.9H6.45L3.1 14c-.34.26-.85.02-.85-.41V3.65Z"/><path ${S} d="M5.25 5.45h5.5"/><path ${S} d="M5.25 8.15h3.5"/>` |
| 3 | `quote` | 左侧竖线引用块 | `<path ${S} d="M2.5 2.75v10.5"/><path ${S} d="M6 4.5h7.5"/><path ${S} d="M6 8h6"/><path ${S} d="M6 11.5h4.25"/>` |
| 4 | `note` | 行内批注 / 重命名画笔 | `<path ${S} d="M11 2.25a1.45 1.45 0 0 1 2.05 0l.7.7a1.45 1.45 0 0 1 0 2.05L6.25 12.5 2.5 13.4l.9-3.75 7.6-7.4Z"/>` |
| 5 | `bringBack` | 旁聊结论带回主会话 | `<path ${S} d="M5.6 3.75 2.25 7.1l3.35 3.35"/><path ${S} d="M2.25 7.1h7.25a4 4 0 0 1 4 4V13"/>` |
| 6 | `insertDraft` | 插入草稿回车箭头 | `<path ${S} d="M13.25 3.5v4a2.25 2.25 0 0 1-2.25 2.25H3"/><path ${S} d="M6 6.75 3 9.75l3 3"/>` |
| 7 | `visual` | 可视化卡片柱状图 | `<path ${S} d="M2 13.5h12"/><path ${S} d="M4.25 13.5V8.75"/><path ${S} d="M8 13.5V3.5"/><path ${S} d="M11.75 13.5V6.25"/>` |
| 8 | `settings` | 显示设置 / 设置滑块（非齿轮） | `<path ${S} d="M2 5h2.5M7.5 5H14"/><circle ${S} cx="6" cy="5" r="1.5"/><path ${S} d="M2 11h6.5M11.5 11H14"/><circle ${S} cx="10" cy="11" r="1.5"/>` |
| 9 | `plus` | 新建 / 加号 | `<path ${S} d="M8 2.75v10.5M2.75 8h10.5"/>` |
| 10 | `archive` | 归档箱 | `<rect ${S} x="2" y="2.75" width="12" height="3" rx="1"/><path ${S} d="M3.25 5.75v6.5A1.25 1.25 0 0 0 4.5 13.5h7a1.25 1.25 0 0 0 1.25-1.25v-6.5"/><path ${S} d="M6.25 9h3.5"/>` |
| 11 | `close` | 关闭 / 移除 | `<path ${S} d="M3.75 3.75 12.25 12.25M12.25 3.75 3.75 12.25"/>` |
| 12 | `trash` | 清理 / 删除 | `<path ${S} d="M2.75 4.25h10.5"/><path ${S} d="M5.75 4.25V3a.85.85 0 0 1 .85-.85h2.8a.85.85 0 0 1 .85.85v1.25"/><path ${S} d="M4 4.25l.7 8.4a1.2 1.2 0 0 0 1.2 1.1h4.2a1.2 1.2 0 0 0 1.2-1.1l.7-8.4"/>` |
| 13 | `send` | 发送纸飞机 | `<path ${S} d="M13.75 2.25 7.35 8.65"/><path ${S} d="M13.75 2.25 9.75 13.75 7.35 8.65 2.25 6.25 13.75 2.25Z"/>` |
| 14 | `expand` | 放大 / 全屏 | `<path ${S} d="M9.75 2.25h4v4"/><path ${S} d="M13.75 2.25 9.25 6.75"/><path ${S} d="M6.25 13.75h-4v-4"/><path ${S} d="M2.25 13.75 6.75 9.25"/>` |
| 15 | `chevronDown` | 向下展开箭头 | `<path ${S} d="M3.75 6 8 10.25 12.25 6"/>` |
| 16 | `chevronUp` | 向上收起箭头 | `<path ${S} d="M3.75 10 8 5.75 12.25 10"/>` |
| 17 | `alert` | 警告三角（审批/风险） | `<path ${S} d="M8 2.1 14 12.8a.8.8 0 0 1-.7 1.2H2.7a.8.8 0 0 1-.7-1.2L8 2.1Z"/><path ${S} d="M8 6.25v3.25"/><path ${S} d="M8 11.6h.01"/>` |
| 18 | `checkbox` | 复选框（未选） | `<rect ${S} x="2.25" y="2.25" width="11.5" height="11.5" rx="2.5"/>` |
| 19 | `checkboxChecked` | 复选框（已选） | `<rect ${S} x="2.25" y="2.25" width="11.5" height="11.5" rx="2.5"/><path ${S} d="M5.25 8.15 7.1 10l3.7-3.85"/>` |
| 20 | `more` | 横向三点更多菜单 | `<circle ${S} cx="3.75" cy="8" r="0.75"/><circle ${S} cx="8" cy="8" r="0.75"/><circle ${S} cx="12.25" cy="8" r="0.75"/>` |
| 21 | `chevronRight` | 向右折叠箭头 | `<path ${S} d="M6 3.75 10.25 8 6 12.25"/>` |
| 22 | `branch` | Git 分支 | `<circle ${S} cx="4.5" cy="3.5" r="1.5"/><circle ${S} cx="4.5" cy="12.5" r="1.5"/><circle ${S} cx="11.5" cy="5.5" r="1.5"/><path ${S} d="M4.5 5v6"/><path ${S} d="M11.5 7c0 2.5-2 3.5-7 3.5"/>` |
| 23 | `folder` | 项目文件夹 | `<path ${S} d="M2 4.25A1.25 1.25 0 0 1 3.25 3h3l1.4 1.6h5.1A1.25 1.25 0 0 1 14 5.85v6.4a1.25 1.25 0 0 1-1.25 1.25h-9.5A1.25 1.25 0 0 1 2 12.25v-8Z"/>` |
| 24 | `host` | 主机服务器 | `<rect ${S} x="2.25" y="2.5" width="11.5" height="4.25" rx="1"/><rect ${S} x="2.25" y="9.25" width="11.5" height="4.25" rx="1"/><path ${S} d="M4.75 4.62h.01M4.75 11.38h.01"/>` |
| 25 | `pr` | Pull Request | `<circle ${S} cx="4.25" cy="3.75" r="1.5"/><circle ${S} cx="4.25" cy="12.5" r="1.5"/><circle ${S} cx="11.75" cy="12.5" r="1.5"/><path ${S} d="M4.25 5.25v5.75M9 3.75h1.5a1.25 1.25 0 0 1 1.25 1.25v6M10.25 2.5 8.75 3.75 10.25 5"/>` |
| 26 | `service` | Web 服务地球 | `<circle ${S} cx="8" cy="8" r="5.75"/><path ${S} d="M2.25 8h11.5"/><path ${S} d="M8 2.25c1.8 1.65 2.5 3.6 2.5 5.75S9.8 12.1 8 13.75C6.2 12.1 5.5 10.15 5.5 8S6.2 3.9 8 2.25Z"/>` |
| 27 | `tag` | 标签吊牌 | `<path ${S} d="M2.25 8.2V3.5A1.25 1.25 0 0 1 3.5 2.25h4.7l5.55 5.55a1.25 1.25 0 0 1 0 1.77l-4.18 4.18a1.25 1.25 0 0 1-1.77 0L2.25 8.2Z"/><circle cx="5.25" cy="5.25" r="0.85" fill="currentColor"/>` |
| 28 | `waiting` | 等待沙漏 | `<path ${S} d="M4.25 2.25h7.5M4.25 13.75h7.5"/><path ${S} d="M5 2.25v2.2a2.5 2.5 0 0 0 1.1 2.08L8 8l-1.9 1.47A2.5 2.5 0 0 0 5 11.55v2.2"/><path ${S} d="M11 2.25v2.2a2.5 2.5 0 0 1-1.1 2.08L8 8l1.9 1.47A2.5 2.5 0 0 1 11 11.55v2.2"/>` |
| 29 | `heartbeat` | 心跳 | `<path ${S} d="M8 13.5S2.25 10 2.25 5.85A3.1 3.1 0 0 1 8 4.2a3.1 3.1 0 0 1 5.75 1.65C13.75 10 8 13.5 8 13.5Z"/>` |
| 30 | `checkCircle` | CI 通过勾圆 | `<circle ${S} cx="8" cy="8" r="5.75"/><path ${S} d="m5.6 8.1 1.65 1.65 3.3-3.5"/>` |
| 31 | `xCircle` | CI 失败 / 错误叉圆 | `<circle ${S} cx="8" cy="8" r="5.75"/><path ${S} d="m5.75 5.75 4.5 4.5m0-4.5-4.5 4.5"/>` |
| 32 | `diff` | Diff 统计加减 | `<path ${S} d="M8 3.25v5.5M5.25 6h5.5M5.25 12h5.5"/>` |
| 33 | `clock` | 时钟 / CI 检查中 / 最近活动 | `<circle ${S} cx="8" cy="8" r="5.75"/><path ${S} d="M8 4.75V8l2.25 1.35"/>` |
| 34 | `pin` | 置顶图钉 | `<path ${S} d="M9.75 2.5 13.5 6.25l-1.5 1.5-1.25-.4-2.1 2.1.4 1.8-1.3 1.3-2.25-2.25-3 3 3-3-2.25-2.25 1.3-1.3 1.8.4 2.1-2.1-.4-1.25 1.7-1.3Z"/>` |
| 35 | `copy` | 复制路径 | `<rect ${S} x="5.5" y="5.5" width="8" height="8" rx="1.25"/><path ${S} d="M3.75 10.5H3.5A1.25 1.25 0 0 1 2.25 9.25v-5.75A1.25 1.25 0 0 1 3.5 2.25h5.75A1.25 1.25 0 0 1 10.5 3.5v.25"/>` |
| 36 | `download` | 导出下载 | `<path ${S} d="M8 2.5v7.25"/><path ${S} d="m5.25 7.25 2.75 2.75 2.75-2.75"/><path ${S} d="M2.5 11.75v1a1.25 1.25 0 0 0 1.25 1.25h8.5a1.25 1.25 0 0 0 1.25-1.25v-1"/>` |
| 37 | `switchView` | 切换原生/状态侧栏双向箭头 | `<path ${S} d="M3 5.25h10M10.5 2.75 13 5.25l-2.5 2.5"/><path ${S} d="M13 10.75H3M5.5 8.25 3 10.75l2.5 2.5"/>` |
| 38 | `kanban` | 任务看板三栏 | `<rect ${S} x="2.25" y="2.5" width="11.5" height="11" rx="1.75"/><path ${S} d="M6 2.5v11M10 2.5v7"/>` |
| 39 | `stop` | 停止方块 | `<rect ${S} x="3.5" y="3.5" width="9" height="9" rx="1.5"/>` |
| 40 | `search` | 搜索放大镜 | `<circle ${S} cx="7.25" cy="7.25" r="4.5"/><path ${S} d="m10.75 10.75 3 3"/>` |

---

## 三、1B 极光双弧丝光流光算法（`comet-border.tsx` + `overlay-host.ts`）

### 3.1 逆向 Alpha 合成公式（`buildInverseAlphaSilkLayers`, `comet-border.tsx:74-105`）

为避免 SVG 叠加路径出现色阶断层（banding），算法求解每层独立透明度 `layerAlpha`（记作 $a_i$），使第 $i \in [0, 11]$ 层叠加后的累积透明度精确服从 $u^{1.98}$ 曲线：

$$
u_i = \frac{i + 1}{12}, \quad
T_i = 0.03 + u_i^{1.98} \times 0.93, \quad
a_i = \operatorname{clamp}\!\left(\frac{T_i - T_{i-1}}{\max(0.035,\, 1 - T_{i-1})},\; 0.025,\; 0.95\right) \quad (T_{-1} = 0)
$$

弧段比例与线宽从尾（$i=0$）向头（$i=11$）递增收敛：

$$
\text{tailFrac}_i = \frac{i}{11}, \quad
\text{ratio}_i = \max\!\left(0.05,\; \operatorname{round}_4\!\left((1 - \text{tailFrac}_i \times 0.90)^{1.16}\right)\right), \quad
\text{width}_i = \operatorname{round}_2\!\left(\text{headWidth} \times (0.45 + 0.55 \times \text{tailFrac}_i)\right)
$$

颜色经 `sampleStops(stops, tailFrac)` 沿 5 色标做分段线性 RGB 插值（`lerpHex`）。

### 3.2 浅/深色色标与逐层精确参数（12 + 12 = 24 层）

- **主弧 `COMET_LAYERS`（0° 相位，`headWidth = 0.95px`, `tailScale = 0.45` → `0.43px ~ 0.95px`，`arcOpacityMul = 1.0`）**
  - 浅色 5 色标（尾 → 头）：`#818cf8` → `#3b82f6` → `#2563eb` → `#0ea5e9` → `#06b6d4`
  - 深色 5 色标（尾 → 头）：`#818cf8` → `#60a5fa` → `#38bdf8` → `#67e8f9` → `#f0f9ff`
- **回声弧 `DUAL_ECHO_LAYERS`（180° 对向相位，`headWidth = 0.75px`, `tailScale = 0.45` → `0.34px ~ 0.75px`，`arcOpacityMul = 0.72`）**
  - 浅色 5 色标（尾 → 头）：`#c4b5fd` → `#a5b4fc` → `#818cf8` → `#60a5fa` → `#38bdf8`
  - 深色 5 色标（尾 → 头）：`#a78bfa` → `#818cf8` → `#93c5fd` → `#bae6fd` → `#eef2ff`

| 层 `i` | `ratio` | `opacity` (`a_i`) | 主弧 `width` | 主弧浅色 | 主弧深色 | 回声 `width` | 回声浅色 | 回声深色 |
| -: | -: | -: | -: | --- | --- | -: | --- | --- |
| 0 | `1.0000` | `0.037` | `0.43` | `#818cf8` | `#818cf8` | `0.34` | `#c4b5fd` | `#a78bfa` |
| 1 | `0.9057` | `0.025` | `0.47` | `#6888f7` | `#7595f9` | `0.38` | `#b9b5fd` | `#998bf9` |
| 2 | `0.8128` | `0.035` | `0.52` | `#4e85f7` | `#699ef9` | `0.41` | `#adb4fc` | `#8b8cf9` |
| 3 | `0.7213` | `0.050` | `0.57` | `#397ff5` | `#5ca7fa` | `0.45` | `#a2b0fc` | `#8391f8` |
| 4 | `0.6314` | `0.068` | `0.62` | `#3174f1` | `#4eb0f9` | `0.49` | `#95a2fa` | `#89a6fa` |
| 5 | `0.5432` | `0.089` | `0.66` | `#2969ed` | `#3fb9f8` | `0.52` | `#8893f9` | `#90bbfc` |
| 6 | `0.4570` | `0.115` | `0.71` | `#216feb` | `#41c5f8` | `0.56` | `#7b91f8` | `#9acbfd` |
| 7 | `0.3729` | `0.149` | `0.76` | `#1887ea` | `#52d4f9` | `0.60` | `#6f9af9` | `#a8d7fd` |
| 8 | `0.2914` | `0.198` | `0.81` | `#109fe9` | `#63e4f9` | `0.64` | `#63a3fa` | `#b6e3fd` |
| 9 | `0.2130` | `0.275` | `0.86` | `#0caae3` | `#8cedfb` | `0.68` | `#55acf9` | `#c8e9fe` |
| 10 | `0.1384` | `0.418` | `0.90` | `#09b0dc` | `#bef3fd` | `0.71` | `#47b4f9` | `#dbeefe` |
| 11 (head) | `0.0692` | `0.786` | `0.95` | `#06b6d4` | `#f0f9ff` | `0.75` | `#38bdf8` | `#eef2ff` |

### 3.3 Web SVG 装配参数（`createCometSvgNode`, `overlay-host.ts:181-257`）

1. **SVG 容器**：`position: absolute; inset: ${inset}px; width/height: calc(100% + 2*|inset|px)`（当 `inset===0` 为 `100%`），`pointer-events: none; overflow: visible`，设置自定义属性 `data-paseo-comet-overlay="1"|"subtle"` 及 `--pc-dur: ${effectiveDur}s`。
2. **中心线圆角**：`radius = Math.max(0, rx - Math.abs(insetPx))`。
3. **1 层底轨 `<rect>`**：`x=0 y=0 width="100%" height="100%" rx=radius ry=radius fill="none" stroke-width="0.85"`；浅色 `rgba(99, 102, 241, 0.10)`，深色 `rgba(125, 211, 252, 0.11)`。
4. **24 层流光 `<rect class="pc-comet-seg">`**（`pathLength="100"`, `fill="none"`, `stroke-linecap="round"`）：
   - `primaryLen = Math.max(30, Math.min(40, Math.round(lenPct * 0.7)))`
   - `echoLen = Math.max(22, Math.round(primaryLen * 0.72))`
   - 每层 `segLen = +(arcLen * layer.ratio).toFixed(2)`、`gap = +(100 - segLen).toFixed(2)`、`stroke-dasharray="${segLen} ${gap}"`
   - 头部对齐相位偏移：`leadShift = arcLen - segLen + phaseOffsetPct`，`animationDelay = -((leadShift / 100) * effectiveDur).toFixed(5) + "s"`
   - 主弧：`phaseOffsetPct = 0, arcOpacityMul = 1`；回声弧：`phaseOffsetPct = 50 + primaryLen - echoLen, arcOpacityMul = 0.72`
   - `stroke-opacity = +(layer.opacity * arcOpacityMul * opacityScale).toFixed(3)`
5. **关键帧与无障碍/省电控制**（`comet-border.tsx:332-349`）：
   - `@keyframes paseoCompanionComet { from { stroke-dashoffset: 100; } to { stroke-dashoffset: 0; } }`
   - 页面切后台时 `html[data-paseo-comet-paused="true"]` 强制 `animation-play-state: paused !important`。
   - `@media (prefers-reduced-motion: reduce)` 隐藏 `.pc-comet-seg`，底轨改为 `stroke: #3b82f6; stroke-opacity: 0.65`。

### 3.4 三种运行态动效模式与载体参数对照

| 模式 (`runningEffect`) | 中文文案 (`sidebar.*`) | 周期 `effectiveDur` | 透明度系数 `opacityScale` | 渲染机制 |
| --- | --- | --- | --- | --- |
| `comet`（默认） | `边框流光` / `Border glow` | `durSec`（卡片 `3.4s` / 胶囊 `2.8s`） | `1.0` | 24 层双弧逆向 alpha SVG 流光；Web 卡片与胶囊边框置 `transparent` |
| `subtle` | `柔和流光` / `Soft glow` | `durSec * 1.45`（卡片 `4.93s` / 胶囊 `4.06s`） | `0.62` | 同 24 层双弧 SVG，降速 45% + 柔化透明度 38% |
| `breathe` | `柔和呼吸` / `Soft pulse` | 固定 `2.1s ease-in-out infinite` | — | 浅色 `rgba(37,99,235,0.18)` 至 `rgba(14,165,233,0.65)`；深色 `rgba(96,165,250,0.22)` 至 `rgba(125,211,252,0.78)`。卡片挂载 `div[data-pc-breathe]` 1.5px 边框环；胶囊直接动画自身 `border-color` |

| 载体 | `rx` | `lenPct` | `durSec` | `insetPx` | `centerlineRadius` | `primaryLen / echoLen` | `echo phaseOffset` |
| --- | -: | -: | -: | -: | -: | --- | -: |
| 侧栏卡片 (`SidebarWorkspaceCard`) | `9` | `42` | `3.4s` | `-0.75` | `8.25` | `30 / 22` | `58` |
| 通用 `CometCardFrame` 默认 | `10` | `42` | `3.2s` | `-0.75` | `9.25` | `30 / 22` | `58` |
| 状态胶囊 Web (`StatusComposerPill`) | `16` | `52` | `2.8s` | `0` | `16` | `36 / 26` | `60` |
| 状态胶囊 Mobile (`NativeTruePerimeterComet`) | `16` | `52` | `2.8s` | `-0.5` | `15.5` | RN 弦段 `21+1` 主 / `15+1` 回声 (`span 0.26 / 0.19`) | `180°` |

---

## 四、设计令牌、状态表面色与胶囊外壳

### 4.1 宿主主题变量与亮度判定

- `isDarkTheme(theme)`（`comet-border.tsx:128-132`）：取 `theme.colors.surface0` 的 RGB，当 `(0.299*R + 0.587*G + 0.114*B) / 255 < 0.5` 时判定为深色模式。
- `blendOverSurface(baseColor, tintR, tintG, tintB, alpha, fallbackBaseHex)`（`comet-math.ts:275-289`）：
  $$C_{\text{out}} = \operatorname{round}\!\left(C_{\text{base}} \cdot (1 - a) + C_{\text{tint}} \cdot a\right), \quad a = \operatorname{clamp}(\alpha, 0, 1)$$
  输出 100% 不透明 `#rrggbb`，防止悬浮在聊天流上方的胶囊透出底层文字。
- 典型宿主基线参考值（对应 `client/visual/theme-doc.ts:51-67`）：
  - 浅色：`surface0: #ffffff`, `surface1: #f8f9fb`, `surface2: #eef0f4`, `foreground: #18181b`, `foregroundMuted: #535c6c`, `border: rgba(24,24,27,0.10)`, `accent: #2563eb`, `accentForeground: #ffffff`, `statusSuccess: #16a34a`, `statusWarning: #d97706`, `statusDanger: #dc2626`。
  - 深色：`surface0: #14151a`（fallback `#141416` / `#141417`）, `surface1: #1a1c23`, `surface2: #232631`, `foreground: #f4f5f7`, `foregroundMuted: #c3c8d5`, `border: rgba(255,255,255,0.10)`, `accent: #3b82f6`, `accentForeground: #ffffff`, `statusSuccess: #4ade80`, `statusWarning: #fbbf24`, `statusDanger: #f87171`（与模块 3 / 模块 4 状态胶囊深色前景色 100% 统一）。

### 4.2 `statusSurfaceColors` 完整矩阵（`comet-border.tsx:140-330`）

#### 浅色模式（基准 `surface0 = #ffffff`）

| 状态 | `backgroundColor`（默认 / Hover / 选中） | `solidBackgroundColor` 默认预混 | `borderColor`（默认 / Hover / 选中） | `accentColor` | `barColor` |
| --- | --- | --- | --- | --- | --- |
| `running` | `rgba(37,99,235, 0.048 / 0.085 / 0.105)` | `#eff4fe` (`α=min(0.16, α+0.025)`) | `rgba(37,99,235, 0.16 / 0.24 / 0.30)` | `#1d4ed8` | `#1d4ed8` |
| `permission` | `rgba(217,119,6, 0.072 / 0.105 / 0.125)` | `#fcf2e8` (`α+0.02`) | `rgba(217,119,6, 0.22 / 0.34 / 0.34)` | `statusWarning` | `statusWarning` |
| `unread` | `rgba(22,163,74, 0.068 / 0.095 / 0.115)` | `#eaf7ef` (`α+0.02`) | `rgba(22,163,74, 0.20 / 0.32 / 0.32)` | `statusSuccess` | `statusSuccess` |
| `error` | `rgba(220,38,38, 0.068 / 0.095 / 0.115)` | `#fcecec` (`α+0.02`) | `rgba(220,38,38, 0.22 / 0.34 / 0.34)` | `statusDanger` | `statusDanger` |
| `idle` | `rgba(255,255,255,0.48)` / `rgba(255,255,255,0.85)` / `#ffffff` | `surface1` / `surface2` / `#ffffff` | `rgba(24,24,27,0.06)` / `rgba(24,24,27,0.10)` / `rgba(99,102,241,0.34)` | `foregroundMuted` | `#6366f1` |

#### 深色模式（基准 `surface0 = #14151a`）

| 状态 | `backgroundColor`（默认 / Hover / 选中） | `solidBackgroundColor` 默认预混 | `borderColor`（默认 / Hover / 选中） | `accentColor` | `barColor` |
| --- | --- | --- | --- | --- | --- |
| `running` | `rgba(56,189,248, 0.085 / 0.135 / 0.16)` | `#182834` (`α=min(0.22, α+0.03)`) | `rgba(96,165,250, 0.20 / 0.28 / 0.36)` | `#60a5fa` | `#60a5fa` |
| `permission` | `rgba(245,158,11, 0.12 / 0.155 / 0.18)` | `#342818` (`α+0.02`) | `rgba(245,158,11, 0.28 / 0.38 / 0.38)` | `statusWarning` | `statusWarning` |
| `unread` | `rgba(34,197,94, 0.11 / 0.145 / 0.17)` | `#162c23` (`α+0.02`) | `rgba(34,197,94, 0.26 / 0.36 / 0.36)` | `statusSuccess` | `statusSuccess` |
| `error` | `rgba(248,113,113, 0.12 / 0.155 / 0.18)` | `#342226` (`α+0.02`) | `rgba(248,113,113, 0.28 / 0.38 / 0.38)` | `statusDanger` | `statusDanger` |
| `idle` | `rgba(255,255,255,0.02)` / `rgba(255,255,255,0.055)` / `#22252f` | `surface1` / `surface2` / `#22252f` | `rgba(255,255,255,0.06)` / `rgba(255,255,255,0.10)` / `rgba(129,140,248,0.42)` | `foregroundMuted` | `#818cf8` |

> **源码实情重要标注（选中态左竖条）**：`comet-border.tsx:291` 注释写着 `"Clean symmetric elevated focus (zero left bar)"`，但 `CometCardFrame`（`comet-border.tsx:682-690, 759-767`）在线上真实代码里**仍会渲染 `styles.selectedBar`**（`position: absolute; left: 2.5px; top: 7px; bottom: 7px; width: 2.5px; border-radius: 999px; z-index: 3; background-color: barColor || (#6366f1 / #818cf8)`），且附带选中阴影（浅 `shadowOpacity: 0.09, shadowRadius: 6, offsetY: 1.5`；深 `shadowOpacity: 0.34, shadowRadius: 9, offsetY: 1.5`，色值运行态 `#2563eb` / 非运行态 `#4f46e5`）。卡片内边距 `paddingLeft: 10.5px / paddingRight: 9px` 也为此左竖条预留了 1.5px 偏移。后续若决定真正去掉左竖条，应单独立提案对照此基线修改。

### 4.3 `statusPillPalette` 与 `StatusComposerPill` 外壳规格（`status-pill.tsx`）

- **结构尺寸**：`min-height: 32px`, `max-width: 260px`, `border-radius: 16px`, 图标 `14×14px`, 字号 `theme.fontSize?.sm ?? 13px`, 非 `idle` 状态字重 `500`（`idle` 为 `400`），过渡 `140ms ease`。
- **边框与间距分层**：
  - `idle`：`border-width: 1px`, 桌面 `padding: 0 12px`, `gap: 6px`（移动端 `padding: 4px 10px, gap: 5px`）
  - `running`：`border-width: 1px`, 桌面 `padding: 0 11px 0 10px`, `gap: 5px`（非 `breathe` 时 Web 默认/悬停/`aria-expanded="true"` 均置 `border-color: transparent; overflow: visible` 并叠加 `insetPx=0, rx=16` 24 层 SVG；移动端 `padding: 4px 10px, gap: 4.5px, insetPx=-0.5`）
  - `permission / unread / error`：`border-width: 1.25px`, 桌面 `padding: 0 11px 0 10px`, `gap: 5px`（移动端 `padding: 4px 10px, gap: 4.5px`）
  - **交互态**（`status-pill.tsx:170-217, 359`）：Web `:hover` 与 `[aria-expanded="true"]` 同步切换 `hoverBg` / `hoverFg`（含内部 SVG `stroke`）及非运行态 `hoverBorder`；移动端按压态 `opacity: 0.88`。
- **全不透明预混调色板（`statusPillPalette`, `status-pill.tsx:38-101`）**：

| 状态 | `bg`（浅 / 深） | `hoverBg` 预混（浅 / 深） | `border` → `hoverBorder`（浅 / 深） | `fg` → `hoverFg`（浅 / 深） |
| --- | --- | --- | --- | --- |
| `running` | `#eff4fe` / `#182834` | `blend(37,99,235, 0.14)` `#e0e9fc` / `blend(96,165,250, 0.21)` `#243349` | `0.16→0.32` / `0.20→0.36` | `#1d4ed8→#1e40af` / `#60a5fa→#93c5fd` |
| `permission` | `#fcf2e8` / `#342818` | `blend(217,119,6, 0.16)` `#f9e9d7` / `blend(245,158,11, 0.22)` `#463317` | `0.22→0.36` / `0.28→0.38` | `statusWarning` 不变 |
| `unread` | `#eaf7ef` / `#162c23` | `blend(22,163,74, 0.15)` `#dcf1e4` / `blend(34,197,94, 0.20)` `#173828` | `0.20→0.34` / `0.26→0.36` | `statusSuccess` 不变 |
| `error` | `#fcecec` / `#342226` | `blend(220,38,38, 0.15)` `#fadede` / `blend(248,113,113, 0.22)` `#46292d` | `0.22→0.36` / `0.28→0.38` | `statusDanger` 不变 |
| `idle` | `surface1` | `surface2` | `border` → `border` | `foregroundMuted` → `foreground` |

- **原生宿主胶囊和谐度（`client/pill-harmony.ts` & `overlay-host.ts:568-592`）**：对 Paseo 原生 `subagents-track-header` 与 `composer-parent-agent-pill` 注入 `companionIcons.subagent` (14px)、隐藏灰点，并通过 `buildOpaqueActivePillTokens` 按浅 `9%/14%`（边框 `28%/40%`）、深 `16%/23%`（边框 `34%/46%`）预混不透明背景，且用 `readableAccent` 循环步进确保文字对比度 ≥ WCAG 4.5:1。

---

## 五、左侧极光工作区状态侧栏逐元素拆解（`sidebar-view.tsx` + `workspace-badge.tsx`）

### 5.1 顶栏（`sidebar-view.tsx:853-888`）

- 容器：底部分割线 `hairlineWidth` (`theme.colors.border`)；桌面 `padding: 8px 12px`，手机紧凑态 `padding: 8px 14px`（且整个侧栏根容器 `rootCompact` 带 `marginBottom: 12` 与底部 `hairlineWidth` 边框）。
- 左侧标题：`工作区` / `Workspaces`（`headingStyle`：`14px`, `fontWeight: 600`, `flex: 1`）。
- 右侧操作区 `topBarActions`（`gap: 4px`，按钮尺寸 `24×24`, `borderRadius: 5`, `hitSlop: ±6px`）：
  1. **显示设置按钮**（左）：图标 `companionIcons.settings`（横向双滑块，`15px`，`foregroundMuted`），点击打开「工作区显示设置」弹窗。
  2. **切回 Paseo 原生侧栏按钮**（右）：图标 `companionIcons.switchView`（双向切换箭头，`14px`，`foregroundMuted`），点击执行 `client.sidebarView.selectDefault()`。

### 5.2 列表区、置顶区与分组头（`sidebar-view.tsx:509-584, 890-981`）

- 列表内边距：桌面 `padding: 5px 6px, gap: 5px`；手机紧凑态 `padding: 6px 10px, gap: 5px`。
- **空态**（`isEmpty`）：居中竖排，`companionIcons.folder` (20px) + `暂无工作区` / `当前筛选条件下暂无工作区` (`12.5px`) + 有激活筛选时渲染 `CompactButton("清除筛选")`。
- **置顶区**（`pinnedRefs.length > 0`）：`groupBlock` (`gap: 3px`)，顶部 `sectionTitleRow`（`paddingHorizontal: 4, paddingTop: 2, gap: 5`）：`companionIcons.pin` (12px) + `已置顶 · {{count}}` (`captionStyle` 12px muted)，不可折叠。
- **分组模式**（`groupMode`: `project` | `host` | `status` | `none`）：
  - `none` 不渲染分组头；其余模式渲染 `ProjectSectionHeader`（`minHeight: 26, padding: 2px 4px, borderRadius: 6`）：
    - 左侧 `projectHeaderLeft`（`gap: 6`）：若存在 `projectRef` 渲染宿主 `<ProjectIcon size={16} />`（Paseo `ProjectIconView`：`16×16`, `borderRadius: Math.round(16×0.25)=4px`, `fontSize: Math.max(9, Math.round(0.5×16))=9px`, `fontWeight: 600`, `#ffffff` 首字母，底色取宿主 10 色 `identityColor`：`#7a6aa8 / #3d7ea6 / #388068 / #a4673a / #b05c80 / #6a70b8 / #368080 / #b06260 / #8f7838 / #5179b0`），后接 `displayName`（`12.5px, fontWeight: 600, numberOfLines=1`）。
    - 右侧 `projectHeaderRight`（`gap: 2, height: 24`）：若存在 `projectRef` 渲染 `+` 新建工作区槽位 `24×24`（`companionIcons.plus` 13px，hover 背景浅 `rgba(15,23,42,0.055)` / 深 `rgba(255,255,255,0.08)`，点击调用 `openProject`）；最右侧折叠箭头槽位 `18×24`（`chevronRight` / `chevronDown` 13px）。
  - **每组折叠截断**：默认每组最多显示 **7** 个工作区（`group.items.slice(0, 7)`），超出时底部渲染透明底文本按钮 `showMoreBtn`（`padding: 4px 6px`, `captionStyle` 12px muted）：`再显示 {{count}} 个`。

### 5.3 工作区卡片完整状态与布局（`SidebarWorkspaceCard`, `sidebar-view.tsx:161-507`）

- **状态合成规则**（`sidebar-view.tsx:208-215`, `model.ts:131-181`）：
  - 原生 `indicator` 映射：`needs_input→permission`, `failed→error`, `running|waiting→running`, `attention→unread`, 其余 `idle`。
  - 优先级合并 `mergeStatusPriority`：`permission (0) > error (1) > running (2) > unread (3) > idle (4)`。
  - 同时融合 `AsideCounts`（受 `prefs.companionStatus` 控制）与 `useCachedWorkspaceBoardSnapshot`（任务看板缓存信号 `summarizeBoardSnapshotSignal`）。
- **外框**：`CometCardFrame`（`rx=9, borderWidth=1.5, lenPct=42, durSec=3.4`）。内容器 `wsCardInner`：`paddingLeft: 10.5, paddingRight: 9, paddingVertical: 6, gap: 2`。
- **顶行 `wsTopRow`**（`minHeight: 18, gap: 6`）：
  - 标题 `wsTitle`：`flex: 1, fontSize: 12.5, lineHeight: 17`，当 `combinedStatus !== "idle" || active` 时 `fontWeight: 500`，否则 `400`；受 `prefs.titleMode` 切换 `ws.title` / `ws.name`。
  - 右侧槽位 `wsTrailingCluster`（`gap: 5, flexShrink: 0`）：
    1. `waiting` 计数芯片（`prefs.waiting && waitingOn > 0`）：`companionIcons.waiting` (11px) + 数字（`11px`, `gap: 2`）。
    2. `heartbeat` 计数芯片（`prefs.heartbeat && heartbeatCount > 0`）：`companionIcons.heartbeat` (11px) + 数字（`11px`, `gap: 2`）。
    3. `wsRightSlot`（`minWidth: 24`, 右对齐）：
       - **桌面 hover 时**（`hovered && !layout.compact`）：原地替换为快速归档按钮（`24×24`, `borderRadius: 5`, `companionIcons.archive` 13px），零位移抖动。
       - **非 hover 或手机态**：显示 `ActivityAge`（`11px`, `foregroundMuted`，60 秒全局共享时钟，格式：`刚刚` / `N 分钟` / `N 小时` / `N 天`；`prefs.lastActivity=false` 时不渲染）。
    4. **常显更多按钮 `more`**：桌面与手机均常驻挂载（`companionIcons.more` 14px，`hitSlop: ±6px`）；桌面 `24×24 (r=5)`，手机 `compact` 为 `28×28 (r=7)`（叠加 `hitSlop` 实际触控区 `40×40`）。
- **底部元数据行 `metaRow`**（`flexWrap: "wrap", gap: 6`，严格按以下 9 项顺序渲染）：
  1. **分支 `branch`**（默认关）：`companionIcons.branch` (11px) + 分支名（`captionStyle` 12px muted）。
  2. **项目 `project`**（默认关）：`companionIcons.folder` (11px) + 项目名（12px muted）。
  3. **主机 `host`**（默认开）：`companionIcons.host` (11px) + 主机标签（12px muted）。
  4. **可点 PR `pr`**（默认开）：`Pressable` 链接（阻止冒泡调用 `openExternalUrl`），`companionIcons.pr` (11px) + `11px` 文本；已合并态（`isMerged`）使用 `theme.colors.accent`，开放/草稿态使用 `foregroundMuted`；格式：`#142` / `#142 已合并` / `#142 草稿`。
  5. **服务 `service`**（默认开）：`companionIcons.service` (11px) + `11px` 文本；`runningCount > 0` 使用 `statusSuccess`，否则 `foregroundMuted`；格式：`runningCount > 1` → `N 个服务`，否则有 `firstPort` → `:3000`，否则单运行服务显示 `firstName`，否则 `totalCount 个服务`。
  6. **CI 检查 `checks`**（默认开）：`11px` 图标+文本；`failure` → `xCircle` + `statusDanger`（`N 失败` / `CI 失败`），`pending` → `clock` + `statusWarning`（`N 检查中` / `CI 检查中`），`success` → `checkCircle` + `statusSuccess`（`CI 通过`）。
  7. **标签胶囊 `labels`**（默认开，最多取前 3 个 `slice(0, 3)`）：无图标，`backgroundColor: surface2, padding: 1px 5px, borderRadius: 4, fontSize: 10.5px, color: foreground`。
  8. **旁聊活态徽章 `companionStatus`**（默认开）：仅当旁聊存在 `permission/error/running/unread` 时渲染；`11px, fontWeight: 600`，颜色取 `statusSurfaceColors(companion, theme).accentColor`；图标映射：`AlertCircle→xCircle`, `ShieldAlert→alert`, 其余 `sideChat`；文案：`旁聊待审批` / `旁聊 N 待审批` / `旁聊出错` / `旁聊运行中` / `旁聊新回复`。
  9. **等宽 Diff 统计 `diffStat`**（默认关，仅 `additions > 0 || deletions > 0` 时渲染）：`11px`, `Menlo / monospace`，`+X`（`statusSuccess`）+ 空格 + `−Y`（`statusDanger`，注意使用 Unicode 减号 `U+2212` `−`）。

### 5.4 四大交互弹窗拆解（`sidebar-view.tsx:984-1479`）

1. **显示设置弹窗**（`title="工作区显示设置"`, `modalList: gap 12, paddingBottom 24`）：
   - **顶部「信息密度预设」区块**（`shared/sidebar-display-settings.ts`）：提供 `紧凑`（`compact`）/ `标准`（`standard`，默认）/ `完整`（`full`）三档预设，用户微调任意子项后自动亮出 `已自定义`（`custom`）徽标，右侧提供一键 `恢复默认`（`presetReset`）复位至 `standard`。
   - 4 组 `CompactButton` 单选块（标题 `headingStyle`, 按钮 `gap: 6`）：
     - `分组`：`项目` (默认) / `主机` / `状态` / `无`
     - `排序`：`创建时间` (默认) / `最近活动`
     - `标题`：`标题` (默认) / `名称`
     - `运行态流光偏好`：`边框流光` (默认) / `柔和流光` / `柔和呼吸`
   - 2 组条件筛选块：`按主机筛选`（仅 `hosts.length > 1` 显示）、`按项目筛选`（仅 `projectFilterOptions.length > 1` 显示），均含 `全部` 选项。
   - 分割线 + **默认折叠「自定义卡片字段（已开 M / 13 项）」抽屉**（点击展开后含全部 13 枚字段复选行，`minHeight: 36, paddingVertical: 6, gap: 8`，左 14px 图标 + 13px 文案 + 右 15px `checkbox` / `checkboxChecked`）：
     - 9 个核心字段：`分支(off)`、`项目(off)`、`主机(on)`、`拉取请求(on)`、`服务(on)`、`标签(on)`、`等待处理数(on)`、`心跳(on)`、`检查（CI）(on)`；
     - 4 个扩展字段：`旁聊运行状态(on)`、`差异统计(off)`、`最近活动(on)`、`显示后台工作区(off)`。
   - *注：v1.3.1 起左侧状态侧栏回归纯粹的工作区列表（顶部不再堆叠全局待处理卡片），仅对当前在线主机维护 1 条轻量 `GlobalInboxDriver` 订阅以驱动左侧工作区行级状态与原生侧栏微徽章；跨仓待处理视图统一收口于右侧任务看板顶栏切换。*
2. **工作区操作表**（`title={menuTarget.title}`, `actionSheetList: gap 8`）：
   - 每行 `actionSheetRow`：`minHeight: 44, padding: 11px 13px, borderRadius: 10, borderWidth: hairline, backgroundColor: surface1, gap: 10`，图标 `15px`，文字 `13.5px fontWeight 500`：
     1. `pin` + `置顶工作区` / `取消置顶`
     2. `note` + `重命名工作区`
     3. `copy` + `复制工作区路径`
     4. （有分支时）`branch` + `复制分支名（{{branch}}）`
     5. `archive` + `归档工作区`（危险高亮：浅底 `rgba(220,38,38,0.07)` 边 `rgba(220,38,38,0.24)`；深底 `rgba(239,68,68,0.14)` 边 `rgba(239,68,68,0.34)`；图标与文字 `statusDanger`）
3. **重命名弹窗**（`title="重命名工作区"`）：
   - `TextInput`：`minHeight: 38, borderRadius: 9, padding: 7px 10px, fontSize: 13`，placeholder `输入新的工作区标题`。
   - 底部等宽双按钮 `sheetActionRow`（`gap: 10`）：`取消`（`surface1`）与 `保存`（`accent` 实心白字），桌面 `minHeight: 38` / 手机 `44`。
4. **归档确认 / 风险确认弹窗**（标题：`确认归档` 或有警告时 `存在风险 · 确认归档工作区`）：
   - **摘要卡 `archiveSummaryCard`**（`surface1`, `borderRadius: 10`, `padding: 10px 12px`）：工作区标题（`13.5px, 600`）+ `metaRow`（主机、分支、若 `running` 则渲染 `accent` 色 `sideChat` + `进行中`）。
   - **风险警告框 `archiveWarnBox`**（`archiveWarnings.length > 0` 时显示）：浅色底 `rgba(217,119,6,0.08)` 边 `rgba(217,119,6,0.28)`；深色底 `rgba(245,158,11,0.13)` 边 `rgba(245,158,11,0.34)`；顶部 `alert` 14px + `归档前请确认以下影响`（`statusWarning`, `12.5px, 600`），下方 `• ` 项目列表（运行中默认警告或守护进程返回的多条未提交/未完成风险警告）。
   - **说明文字 `archiveHint`**（`12.5px`, `foregroundMuted`）：`归档后会移出默认工作区列表，随时可在原生「已归档」中查看或恢复。`
   - **底部等宽双 CTA**：`取消` vs 危险实心按钮（`statusDanger` + 白色 `archive` 14px + `确认归档` / `忽略风险并归档` / `归档中…`），桌面 `38px` / 手机 `44px`。

### 5.5 原生侧栏 `CompanionWorkspaceStatusBadge`（`workspace-badge.tsx`）

- 注册为 `addWorkspaceRowBadgeItem`（id `companion-live-status`）；仅当 `preferences.enableCompanion === true` 且存在活跃旁聊状态时渲染宿主 `<WorkspaceRowBadge icon={resolvedIcon} label={badge.label} tone={badge.tone} />`，空闲态返回 `null`。
- **状态 → 图标 / Tone 映射**：
  - `permission`：`companionIcons.alert` + `tone="warning"` + `旁聊待审批` / `旁聊 N 待审批`
  - `error`：`companionIcons.alert`（注意：此处与状态侧栏用 `xCircle` 不同！）+ `tone="danger"` + `旁聊出错` / `旁聊 N 出错`
  - `running`：`companionIcons.sideChat` + `tone="info"` + `旁聊运行中` / `旁聊 N 运行中`
  - `unread`：`companionIcons.sideChat` + `tone="success"` + `旁聊新回复` / `旁聊 N 新回复`

---

## 六、插件设置页逐元素拆解（`settings.tsx` + `settings-section.tsx` + `ui-kit.tsx`）

### 6.1 通用基础组件（`client/ui-kit.tsx`）

- `headingStyle`：`fontSize: 14, fontWeight: "600", color: foreground`
- `captionStyle`：`fontSize: 12, color: foregroundMuted`
- `CompactButton`：`borderRadius: 6, paddingHorizontal: 9, gap: 5, borderWidth: hairline, fontSize: 12, fontWeight: "500"`；桌面 `minHeight: 30, paddingVertical: 4`，手机/非 Web（`compact || Platform.OS !== "web"`）`minHeight: 44, minWidth: 44, paddingVertical: 6`；纯图标模式 `paddingHorizontal: 7`；选中态 `active` 为 `borderColor: accent, backgroundColor: surface2, color: accent`；禁用态 `opacity: 0.55`。

### 6.2 `CompanionSettingsScreen` 收敛首屏：4 项核心开关 + 主会话高密精排（`client/settings.tsx`）

- 页面容器：`ScrollView` 背景 `surface0`，`contentContainerStyle: { padding: 16, gap: 16 }`（compact `{ padding: 10, gap: 10 }`）。v1.3.0 起设置存储由 4 套收敛为 **3 套**（`preferences` v2、`sidebar_display` v2、`matter-orchestration` v3），首屏整体收敛为 **7 项核心控件 + 1 个默认折叠「高级编排（并发与角色模型）」抽屉**（利用 Zod strip + `migrate` 平滑兼容 v1.2 老配置零报错）。
- 分组 1：`SettingsSection(title="功能模块", info="可分别开启或关闭各模块，也可以随时切回 Paseo 原生侧栏。")` → `SettingsCard` 内含 **4 个核心 `SettingsSwitch`**：
  1. **`enableCompanion`**（默认 `true`）：`主线分叉旁聊` — `用 /side 在右侧开启继承主线前情的独立对话。可在旁聊列表中手动清理空旁聊。`
  2. **`enableSelectionBar`**（默认 `true`，**与 `enableCompanion` 解耦、独立可用**）：`划词引用栏与移动端快捷引用` — `在桌面/网页端划词或在移动端快捷引用助手回复并添加批注；开启旁聊时，还可一键问旁聊。`
  3. **`enableVisualReplies`**（默认 `true`，**单一真源位于主机 `matter-orchestration.enableVisualReplies`**）：`对话内可视化卡片` — `渲染通过 render_visual 或 /visual 生成的主题自适应 HTML 和图表，支持弹窗放大。`
  4. **`enableMatterBoard`**（默认 `true`，**已并入原「活跃子智能体树」开关**）：`任务看板与子智能体协作` — `在右侧面板跟踪任务、审批和归档状态，并在输入框上方显示活跃子智能体树。旁聊不会进看板。`
- 分组 2：`ChatTypographySettingsSection`（`主会话高密精排`，隶属 `preferences` 设备存储）→ `SettingsCard` 内含 **2 项核心控件**：
  5. **`chatTypographyEnabled`**（默认 `true`）：`开启主会话高密强主次` — `突出核心结论、加粗要点与三轨链接；桌面/网页端走纯 CSS，手机原生 App 精排 AI 完成态回复。`
  6. **`chatTypographyDensity`**（默认 `"efficient"`，`!chatTypographyEnabled` 时禁用）：`紧凑度` 三档 `CompactButton`：**超密（`tight`）** / **高效（推荐，`efficient`）** / **均衡（`balanced`）**。
- 条件提示：当 `!enableMatterBoard` 时，在两组之间展示 `12px` 灰色提示：`关闭本设备的看板不会关闭主机编排。可在下方单独关闭编排，改动对连接这台主机的所有设备生效。`
- 错误恢复条：若 `settings.status === "error" | "invalid"`，渲染 `statusDanger` 报错文案 + `重试` `CompactButton`。

### 6.3 `MatterOrchestrationSettingsSection` 主机级 L1/L2 编排区与折叠抽屉（`client/matter/settings-section.tsx`）

- 作用域：`scope: "host"`, `id: "matter-orchestration"`, `version: 3`。
- 标题：`任务看板 · L1 / L2 主机编排`；说明：`动态 1/2/3 层分流默认开启：小事在主会话直做，单项目明确并行任务直派 Worker，多项目或多轮闭环主线由常驻 L1 负责人充当降噪防火墙。`
- **第 7 项核心控件：总开关 `SettingsSwitch`**（`enableOrchestration`，默认 `true`）：
  - 标题：`启用智能分流与子代理编排工具（默认开启）`
  - 说明：`向主会话注入「小事直做、复杂/并行任务自动派可见子代理」调度规则及 matter_spawn_agent / matter_update 工具（旁聊不受影响）。`（服务端代理工具已收敛为 `render_visual` / `matter_update` / `matter_spawn_agent` 共 3 个。）
  - 当总开关关闭时，下方高级抽屉包裹于 `styles.dimmedSection (opacity: 0.45)` 且全部控件置 `disabled`。
- **默认折叠「高级编排（并发与角色模型）」抽屉**：
  - 收起态单行展示当前 L1/L2 并发上限与角色模型摘要（如 `L1 不限 / L2 不限 · 继承调用方`）；**仅首次点击展开时懒加载** `boardProviderOptionsRpc` 主机 Provider 与模型列表，避免设置页首屏额外 RPC。
  - 展开后包含以下角色模型与并发上限配置：
- **角色模型配置行 `RoleConfigRow` × 2**（`padding: 12, gap: 8, borderBottomWidth: hairline`）：
  - Row 1：`L1 事项负责人（LD）默认模型`（`由 L0 拉起常驻事项主会话 / 降噪防火墙（matter.role=lead）时的推荐模型、模式与思考深度`）
  - Row 2：`L2 执行子代理（Worker）默认模型`（`由 L0 单项目直派或 L1 并发派发执行子任务（matter.role=worker）时的推荐模型、模式与思考深度`）
  - 策略双按钮（`roleBtns`, `gap: 6`）：`继承调用方`（点击清空自定义字段并收起选择器）vs `自定义模型`（自定义后动态展示摘要 `provider/model · modeId · thinkingOptionId`，点击展开/收起选择器）。
  - **展开态选择器结构**：
    1. Provider 网格（`modelGrid: flexWrap wrap, gap 6`）：`CompactButton` 列表，不可用 Provider 置灰禁用。
    2. 模型芯片网格：每枚 `modelChip`（`padding: 5px 8px, borderRadius: 7, borderWidth: hairline, fontSize: 11.5px`，选中态 `borderColor: accent, backgroundColor: surface2, fontWeight: 600`）。**初始仅展示前 8 个（`INITIAL_VISIBLE_MODELS = 8`）**，超出时下方渲染 `展开全部（共 N 个模型）` / `收起模型列表` 按钮。
    3. 执行模式（`执行模式（modeId）`）：仅当 `ready && modes.length > 0` 显示；首项 `默认` + Provider 模式列表；若未选中有效模型，小标题变为 `执行模式（modeId） · 请先选择具体模型` 且按钮全部禁用。
    4. 思考深度（`思考深度（thinking）`）：仅当所选模型返回 `thinkingOptions.length > 0` 时显示；首项 `默认` + 深度档位按钮。
    5. 加载/异常/空态内联行（`inlineStateRow`）：含 `ActivityIndicator` 或 `statusDanger` 报错 + `重试` 按钮。
- **L1 / L2 并发上限双行 `ConcurrencyLimitRow` × 2**（`padding: 12, gap: 8`；L1 行带底部分隔线 `hairline`）：
  - Row 1（`maxL1Concurrency`，`testIDPrefix="matter-l1-concurrency"`）：标题 `并发 L1 事项负责人上限`；说明 `限制单个 L0 主会话同时运行的 role=lead 常驻事项数量，可设为「不限」或按机器资源调整`。
  - Row 2（`maxL2Concurrency`，`testIDPrefix="matter-l2-concurrency"`）：标题 `单会话并发 Worker 上限`；说明 `限制单个 L0 或 L1 同时运行的 role=worker 数量，可设为「不限」或按机器资源调整`。
  - 共享预设与校验：预设 `CompactButton` 为 `[0, 2, 4, 6, 8]`（`0` 显示为 `不限`；若当前自定义值不在预设中，动态追加到按钮末尾）；数字输入框 `TextInput`：`width: 72, minHeight: 36, borderRadius: 6, borderWidth: 1, paddingHorizontal: 8`，placeholder `0–50`，仅允许 `/^\d{0,2}$/` 且 `<= 50`，失焦或回车提交；当 `enableOrchestration` 关闭时同步置灰禁用。

### 6.4 主会话高密精排与子仓文件芯片直达（`chat-typography.ts` + `native-chat-renderer.tsx` + `subrepo-file-link.ts`）

- **视觉原则**：100% 跟随宿主 Paseo 当前浅/深色与第三方主题变量（通过 `color-mix()` 与透明度派生），绝不切主题或覆写全局主色；拉明「标题/`strong`/表头/结论 `blockquote`（100% 强关注）」→「约 78% 柔化正文 + 紧致行高/表格/代码块」→「折叠工具条 `1.5px` 左细轨弱化（展开与嵌套零双边框）+ 三轨链接分流」三阶层次。
- **Web 零 FOUC 租约与分屏子仓文件芯片**：`client/host-compat/chat-typography.ts` 通过 `Symbol.for` 多消费者引用计数租约注入样式；`client/host-compat/subrepo-file-link.ts` 配合 `client/chat-typography-bridge.tsx` 在 `[data-testid="agent-chat-scroll"]` 内渲染零尺寸 DOM 锚点（`useId()` 生成 `markerId`），单仓零介入，多仓/分屏按聊天容器唯一归属调用只读 `boardResolveFileRpc` 自动解析嵌套子仓相对路径并跳行直达 `paseo/file`（打开失败回放原生点击不吞事件）。
- **iOS / Android 原生渲染**：`client/native-chat-renderer.tsx` 对 AI 完成态回复应用原生高密精排，支持统一列宽 Markdown 表格、跨平台等宽字体、卸载守卫（防卸载后异步回写/Toast）与关闭总开关彻底退场，复杂块安全降级宿主 `<Markdown>`。

---

## 七、源码核查关键细节与易错点

1. **选中卡片左竖条的注释与实现差异**：`statusSurfaceColors` (`comet-border.tsx:291`) 注释写了 `zero left bar`，但 `CometCardFrame` (`comet-border.tsx:682-690`) 实际仍会渲染 `2.5px` 宽圆角 `selectedBar`（`left: 2.5, top: 7, bottom: 7`）。
2. **顶栏显示设置图标是滑块非齿轮**：使用 `companionIcons.settings`（双横滑块），且排在 `switchView` 左侧。
3. **卡片右侧 `more` 按钮永不隐藏**：桌面与手机均常显；桌面 hover 仅把 `wsRightSlot` 中的 `ActivityAge` 原地替换为 `archive` 图标，确保零抖动。
4. **状态侧栏 vs 原生侧栏的旁聊错误图标细微差异**：`sidebar-view.tsx:484` 将 `AlertCircle` 映射为 `companionIcons.xCircle`，而 `workspace-badge.tsx:59-60` 将 `AlertCircle` 与 `ShieldAlert` 均映射为 `companionIcons.alert`。
5. **Diff 减号字符**：`client/status/messages.ts:53,190` 使用数学减号 `−`（`U+2212`）而非 ASCII `-`。
6. **`maxL1Concurrency` 与 `maxL2Concurrency` 双向打通**：`shared/matter-settings.ts` 与 `client/matter/settings-section.tsx` 通过复用 `ConcurrencyLimitRow` 同时暴露 L1（`matter-l1-concurrency-*`）与 L2（`matter-l2-concurrency-*`）两档并发上限，超限时由 `matter_spawn_agent`（`server/matter/tools.ts`）直接返回实时并发上限值。
7. **标签胶囊上限与无图标**：卡片仅渲染前 3 个标签（`ws.labels.slice(0, 3)`）且不带 `tag` 图标；`companionIcons.tag` 仅用于显示设置弹窗的复选行。
8. **图标按钮 hover 提亮范围**：`sidebar-view.tsx` 仅在卡片快速归档按钮（`:329`）与分组 `+` 新建按钮（`:568`）hover 时将图标色从 `foregroundMuted` 切换为 `foreground`；顶栏双按钮（`:869, :885`）与卡片常显 `more` 按钮（`:352`）始终保持 `foregroundMuted`。

---

## 八、全景工作台（`current-baseline.html`）左侧栏精确 CSS 令牌与嵌入契约

### 8.1 左侧栏排版、间距与文案速查（逐行对照 `sidebar-view.tsx` / `comet-border.tsx` / `ui-kit.tsx` / `messages.ts`）

| 元素 | 源码行号 | 字号 / 字重 / 行高 | 间距 / 尺寸 / 圆角 | 真实中文文案 |
| --- | --- | --- | --- | --- |
| 顶栏容器 | `sidebar-view.tsx:1491-1506` | — | 桌面 `padding: 8px 12px`；手机 `padding: 8px 14px`；底边 `1px solid var(--border)` | — |
| 顶栏标题 | `sidebar-view.tsx:859`, `ui-kit.tsx:12`, `messages.ts:193` | `14px` / `600` / normal | `flex: 1; min-width: 0` | `工作区`（非「极光工作区」） |
| 顶栏操作区 | `sidebar-view.tsx:860-887, 1507` | — | `gap: 4px`，按钮 `24×24px, r=5px`；图标 `settings(15px)` + `switchView(14px)`，`muted` | `显示设置` / `切回 Paseo 原生侧栏` |
| 列表容器 | `sidebar-view.tsx:1508-1509` | — | 桌面 `padding: 5px 6px; gap: 5px`；手机 `padding: 6px 10px; gap: 5px` | — |
| 分组块容器 | `sidebar-view.tsx:1510` | — | `gap: 3px` | — |
| 置顶区标题行 | `sidebar-view.tsx:912-915, 1511`, `messages.ts:214` | `12px` / `400` / normal | `padding: 2px 4px 0; gap: 5px`；图标 `pin(12px)` | `已置顶 · {{count}}`（非「置顶」） |
| 分组头 | `sidebar-view.tsx:533-582, 1512-1524` | `12.5px` / `600` / normal | `min-height: 26px; padding: 2px 4px; r=6px; gap: 4px`；左 `gap: 6px`（`ProjectIcon 16×16, r=4px, 9px/600`），右 `gap: 2px, h=24px`（`projectAddSlot 24×24` 包裹 `+` + `chevron 18×24`, 图标 `13px`） | 项目名 / 主机名 / 状态名 |
| 卡片外框 | `sidebar-view.tsx:257-270`, `comet-border.tsx:660-667` | — | `border-radius: 9px; border: 1.5px solid ...`（Web 运行态非呼吸边框置 `transparent`） | — |
| 选中左竖条 | `comet-border.tsx:682-690, 759-767` | — | `left: 2.5px; top: 7px; bottom: 7px; width: 2.5px; border-radius: 999px; z-index: 3` | — |
| 卡片内边距 | `sidebar-view.tsx:1525-1531` | — | `padding: 6px 9px 6px 10.5px; gap: 2px` | — |
| 卡片顶行 | `sidebar-view.tsx:1532-1544` | — | `min-height: 18px; gap: 6px`；右侧集群 `gap: 5px` | — |
| 卡片标题 `wsTitle` | `sidebar-view.tsx:280-291, 1538` | `12.5px` / **活跃或选中 `500`，空闲未选中 `400`（绝非 `600`）** / `17px` | `flex: 1; min-width: 0` 单行省略 | `ws.title` 或 `ws.name` |
| 等待/心跳/时间 `wsAge` | `sidebar-view.tsx:294-305, 133, 1545-1551` | `11px` / `400` | 计数芯片 `gap: 2px`（图标 `11px`）；右槽 `min-width: 24px` | `刚刚` / `N 分钟` / `N 小时` / `N 天` |
| 元数据行 `metaRow` | `sidebar-view.tsx:358-502, 1566-1580` | 分支/项目/主机 `12px/400`；PR/服务/CI `11px/400`；标签 `10.5px/400`；旁聊状态 `11px/600`；Diff `11px/400` 等宽 | `gap: 6px`；芯片 `gap: 3px`（图标 `11px`）；标签 `padding: 1px 5px; r=4px; bg: surface2` | `#218` / `#194 已合并` / `:5173` / `CI 通过` / `旁聊待审批` / `+184 −42` |
| 展开更多按钮 | `sidebar-view.tsx:967-975, 1592`, `messages.ts:215-216` | `12px` / `400` | `padding: 4px 6px` | `再显示 {{count}} 个` |

### 8.2 `about:srcdoc` 沙箱与双向同步契约

- 运行于 `sandbox="allow-scripts"`（无 `allow-same-origin`）时不访问 `localStorage` / `sessionStorage` / `window.parent` / `document.cookie`；对 `window.location.search` 与 `navigator.clipboard` 均包裹 `try/catch` 兜底。
- 嵌入模式同时支持 `<html data-embedded="true">`、`?embed=1`、`about:srcdoc` 及 `postMessage({ type: "prism-baseline-sync", embedded: true | false })`，命中后自动隐藏 `.proto-bar` 并将 `.proto-shell` 切换为 `max-width: 100%; padding: 12px`，保证 `960px–1150px` 预览窗宽下零横向裁剪、零右侧溢出。
- 响应 `window.addEventListener("message")` 的 `{ type: "prism-baseline-sync", theme, device, effect, annotate, embedded }` 同步指令，实时联动主题、视口形态、流光模式与源码标注，并自动重绘所有已打开的侧栏弹窗（显示设置 / 操作表 / 重命名 / 归档确认）。
- 全文件零图标 Emoji、零外部资源链接（除 SVG 命名空间 `http://www.w3.org/2000/svg` 外无任何 `http(s)://` 字符串）。
