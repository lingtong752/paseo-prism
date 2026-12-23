# Prism（棱镜工作台 · `paseo-prism`）

A unified interaction & multi-agent orchestration plugin for **Paseo (`>= 0.22.1`)**.

Prism brings forked side chats, desktop inline quote & annotate, independent cross-model AI code review, theme-aware visual cards, an optional aurora status sidebar, and a high-density multi-subagent task board into one cohesive, modular Paseo plugin.

Prism's interface follows **Settings → Language** in Paseo, with English and Simplified Chinese. Switching languages updates the interface without reloading the plugin. Existing messages, user content, and agent output are not translated.

## Features

1. **Forked Side Chats (`/side`, `/btw`, `Mod+Alt+A`)** — 48K three-part parent context injection + `read_parent_history` / `get_parent_latest_updates` tools, opened in Paseo's native Explorer pane with `background: true` (zero pollution to native subagent counts).
2. **Inline Quote & Annotate** — Desktop/Web floating 3-button selection bar (`Quote / Annotate / Ask Side Chat`), staged quote tray pill, structured quote timeline cards, mobile drawer quote actions, and `+` historical reply search.
3. **Independent AI Code Review (`/review`, `Mod+Alt+R`)** — Fresh-context background reviewer for uncommitted changes or full branch diff, persisted cross-model selection, inline timeline result cards with automatic collapse on zero high/medium findings, and one-click fix insertion/send.
4. **Themed Visual Cards (`render_visual`, `/visual`, `/visual-demo`)** — Sandboxed `<HtmlFrame>` cards with live light/dark Paseo theme sync via `postMessage` and full-screen zoom modal.
5. **Aurora Status Sidebar (`status-sidebar`)** — Switchable workspace sidebar view featuring Dual-Star Silk border animations, project/host/status grouping, daemon PR / CI checks / services / waiting / heartbeat badges, and one-click return to Paseo's default sidebar.
6. **Task Board & Live Subagent Tree (`/dispatch`)** — Unified 5-state Task Board composer pill, compact Explorer board for L0/L1/L2 hierarchies with bottom-up Paseo archive linkage, inline active subagent tree with live turn timing and `reload()` stop control, inline completion summary cards, host-level L1/L2 model & concurrency orchestration, and explicit opt-in installation of the bundled `matter-board` skill.

## Installation

### From Paseo Plugin Registry (after approval)
```bash
paseo plugin add <owner>/paseo-prism
```

### From GitHub / Git
```bash
paseo plugin install git:lingtong752/paseo-prism --ref v1.0.1
```

### From a Local Directory / Archive
```bash
paseo plugin install /path/to/paseo-prism
```

## Development & Verification

Install the development dependencies from the `package.json` in this directory. They are not needed to install Prism in Paseo.

```bash
npm install --ignore-scripts
npm run typecheck
npm test
```

## Third-Party Notices & License

Licensed under the [MIT License](LICENSE). Multi-agent matter board server modules and bundled `matter-board` skill are adapted from [`immrk/paseo-matter-board`](https://github.com/immrk/paseo-matter-board) (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
