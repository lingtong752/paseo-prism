<p align="center">
  <img src="assets/icon.png" alt="" width="88">
</p>
<h1 align="center">Prism · 棱镜工作台</h1>
<p align="center"><strong>支线问题单独聊，并行任务集中看。</strong></p>
<p align="center">
  Prism 是一个 <a href="https://paseo.sh/">Paseo</a> 插件，让你在同一工作区开启旁聊、独立审阅代码、跟踪多个智能体的进度。
</p>
<p align="center">
  <a href="README.md">English</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#功能一览">功能一览</a> ·
  <a href="#数据与权限">数据与权限</a>
</p>

![Paseo 中的棱镜工作台：左侧是状态流光侧栏，中间是交互图表和活跃子智能体树，右侧是任务看板。](assets/screenshot-zh-CN.png)

## 快速上手

需要 **Paseo 0.22.1 或更高版本**。Prism 使用 Paseo 中已配置的智能体服务；代码审阅还需要主机上有 `git`，且当前工作区是 Git 仓库。

在运行 Paseo 守护进程的机器上执行以下命令。插件的服务端代码会在这台主机上运行，只安装你信任的来源。

```bash
paseo plugin install git:lingtong752/paseo-prism --ref v1.0.0
```

使用插件无需安装 npm 依赖。可用 `paseo plugin ls paseo-prism` 确认插件已运行。若拿到的是源码压缩包，先在主机上解压，再用 `paseo plugin install /path/to/paseo-prism` 指向解压后的目录。市场上架状态见 [Paseo 审核 PR](https://github.com/getpaseo/plugins/pull/6896)。

### 在主会话里试试

1. 输入 `/visual-demo`，插入一张可以切换指标的示例图表，不调用模型。
2. 输入 `/side 这个重试逻辑怎么测？`，在右侧开一条继承主线上下文的旁聊，再把有用的结论带回主会话。
3. 点击输入框上方的 **任务看板**，查看并行任务的进展和待审批事项。

## 功能一览

### 工作区布局

```text
Paseo 工作区
├── 左侧 · 状态流光侧栏
│   ├── 按项目、主机或状态分组整理工作区
│   ├── 流光边框高亮正在运行的工作区
│   └── 展示 PR、检查状态与本地服务徽标
├── 中间 · 主会话
│   ├── /visual、/visual-demo：跟随浅/深色主题的交互可视化卡片
│   ├── /review、/review branch：跨模型独立 AI 代码审阅
│   ├── 划词引用、批注与历史回复检索
│   └── 活跃子智能体树 + 任务完成结论卡
└── 右侧 · Explorer 面板
    ├── /side、/btw：继承主线上下文的分叉旁聊
    └── 任务看板（进行中 / 已完结 / 已归档）+ 待审批与异常向上冒泡

底部协同
├── 设置 → 插件 → 棱镜工作台：按需开关模块、L1/L2 模型编排、并发上限（0 或 1–50）
└── 可选配套 Skill（skills/matter-board/）：L0 → L1 → L2 多智能体协同规范，确认后才同步
```

| 功能 | 使用场景 |
| --- | --- |
| **旁聊** | 用 `/side`、`/btw` 或 `Mod+Alt+A` 把支线问题放到右侧。旁聊带有主线上下文，不计入任务看板和子智能体数量。 |
| **划词引用与批注** | 在桌面端或网页上选中助手回复，可引用、加批注或发到旁聊。用输入框的 **+** 搜索历史回复；手机上可在引用抽屉里插入或发送已选片段。 |
| **独立 AI 代码审阅** | `/review` 审阅未提交改动，`/review branch` 审阅相对基线分支的改动。可在 **AI 审阅** 中选用不同模型，结果回到主会话，由你选择要跟进的修复。 |
| **交互可视化** | 用 `/visual <主题>` 让智能体在对话里生成图表、架构图或界面预览。卡片跟随 Paseo 浅色或深色主题，可放大查看。 |
| **并行任务** | 在 **任务看板** 查看进展和待审批事项，直接打开对应会话、标记完成或归档已结束任务。输入框上方的子智能体树显示运行耗时，完成后主会话会收到结论卡。用 `/dispatch <任务>` 让当前智能体拆解并派发。 |
| **状态流光侧栏** | 按项目、主机或状态整理工作区。流光边框标记正在运行的工作区，也可显示拉取请求、检查和服务等信息。在 **设置 → 侧边栏 → 侧边栏视图** 选择 **状态流光侧栏**，也可随时切回原生侧栏。 |

## 设置、配套 Skill 与语言

1. 打开 **设置 → 插件 → 棱镜工作台**，按需开启或关闭各个功能模块。
2. 分别配置 **L1 事项负责人** 与 **L2 执行子智能体** 的默认策略：
   - **继承调用方**：新拉起的子智能体沿用当前会话的服务商、模型、模式和思考档位。
   - **自定义**：从 Paseo 守护进程已配置的选项中单独指定服务商、模型、模式或思考档位。
3. 按需设置 **L2 最大并发数**（`0` 表示不限制，`1–50` 表示分批并行调度）。
4. **可选 `matter-board` Skill**：未确认前不会自动安装。确认后会把 `skills/matter-board/` 同步到本机常用 Skill 目录（`~/.agents/skills`、`~/.claude/skills`、`~/.gemini/config/skills`），并自动跳过已有的自建同名目录；也可手动复制或软链。

界面跟随 Paseo 的 **设置 → 语言**，可在简体中文和英文之间切换，无需重载插件。已有对话、智能体输出和自定义内容保留原文。

## 数据与权限

- **智能体服务**：发起旁聊时，主会话摘录可能会发给所选服务；发起 AI 审阅时，Git 差异会发给所选审阅模型。发送的引用会成为会话内容。
- **本地存储**：任务看板状态保存在 `~/.paseo/plugin-data/paseo-prism/matter-board-state.json`（兼容 `PASEO_HOME`），偏好保存在 Paseo 本地插件设置中。无需另建账号或 API 密钥，也不上报遥测数据。
- **可视化**：HTML 卡片在 Paseo 的沙箱查看器中渲染，请使用自包含内容，不加载外部资源。

更多能力、数据流向和使用限制见[插件详细介绍](OVERVIEW.zh-CN.md)。

## 开发与验证

### 目录结构

```text
paseo-prism/
├── paseo-plugin.json               # 插件清单、版本要求与中英文元数据
├── index.client.tsx                # 客户端入口（侧栏、面板、胶囊、命令与设置页）
├── index.server.ts                 # 服务端入口（RPC、生命周期 Hook、审阅与看板服务）
├── client/
│   ├── companion/                  # 旁聊、划词工具条与引用抽屉
│   ├── review/                     # 独立 AI 代码审阅胶囊与结果卡片
│   ├── visual/                     # 沙箱主题可视化卡片与示例
│   ├── matter/                     # 任务看板、子智能体树与完成结论卡
│   └── status/                     # 状态流光侧栏、徽标与流光边框
├── server/                         # 分叉上下文、看板引擎、本地存储、归档联动与工具
├── shared/                         # Zod RPC 契约与设置 Schema
├── skills/matter-board/            # 可选跨 Agent 的 L0 → L1 → L2 Skill 包
└── tests/                          # 单元与集成测试
```

### 本地测试与热重载

在仓库根目录使用 Node.js 22 和 npm：

```bash
npm install --ignore-scripts
npm run typecheck
npm test
```

从本地目录安装，并在修改后热重载（无需重启守护进程）：

```bash
paseo plugin install "$(pwd)"
npm run typecheck && paseo plugin reload paseo-prism
```

## 许可证与致谢

Prism 使用 [MIT 许可证](LICENSE)。任务看板和配套 Skill 部分改编自 [paseo-matter-board](https://github.com/immrk/paseo-matter-board)，详见[第三方声明](THIRD_PARTY_NOTICES.md)。
