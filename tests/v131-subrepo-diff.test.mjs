import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import * as ReactJsxRuntime from "react/jsx-runtime";
import * as sdk from "@getpaseo/plugin";
import { z } from "zod";
import * as realRpcContext from "../node_modules/@getpaseo/plugin/dist/client/rpc-context.js";
import * as matterContracts from "../shared/matter-contracts.ts";
import {
  clearWorkspaceFileResolveCache,
  inspectWorkspaceDiff,
  resolveWorkspaceFilePath,
} from "../server/matter/diff-inspector.ts";
import { registerMatterBoardServer } from "../server/matter/register.ts";
import { MatterBoardStore } from "../server/matter/store.ts";
import { prismMessages } from "../client/messages.ts";
import {
  SUBREPO_DIFF_PANEL_ID,
  SUBREPO_DIFF_PUBLIC_PANEL_ID,
  clearSmartWorkspaceFileResolveCacheForTests,
  installExplorerLinkRedirector,
  openSmartWorkspaceDiffInMainPane,
  openSmartWorkspaceFileInMainPane,
  openSubrepoDiffInMainPane,
  openWorkspaceFileInMainPane,
} from "../client/matter/open-agent.ts";
import {
  acquireSubrepoChatFileLinkBridge,
  extractChatFileLinkCandidate,
  installSubrepoChatFileLinkBridge,
  resetSubrepoChatFileLinkCacheForTests,
} from "../client/host-compat/index.ts";
import {
  DARK_THEME,
  LIGHT_THEME,
  clearTranspileCache,
  collectText,
  createHostContextStub,
  createMiniReactHarness,
  createReactNativeStub,
  findAll,
  findByTestId,
  flattenStyle,
  transpileAndLoadModule,
} from "./_helpers/client-harness.mjs";

function runGit(cwd, args) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Prism Test",
      GIT_AUTHOR_EMAIL: "prism@test.local",
      GIT_COMMITTER_NAME: "Prism Test",
      GIT_COMMITTER_EMAIL: "prism@test.local",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
}

function initGitRepo(dir, branch = "main") {
  mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-b", branch]);
}

function createTempWorkspace(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function flushMicrotasks(turns = 6) {
  for (let idx = 0; idx < turns; idx += 1) {
    await Promise.resolve();
  }
}

// ============================================================================
// 1. 普通单仓（有 commit + 未提交修改）-> mode: "host_native"
// ============================================================================

test("1. diff-inspector: 普通单仓（有 commit + 未提交修改）返回 host_native，显式 repoPath='.' 时返回只读 Diff", async () => {
  const ws = createTempWorkspace("prism-diff-single-");
  try {
    initGitRepo(ws.dir, "main");
    mkdirSync(path.join(ws.dir, "src"), { recursive: true });
    writeFileSync(path.join(ws.dir, "src/index.ts"), "export const version = 1;\n", "utf8");
    runGit(ws.dir, ["add", "."]);
    runGit(ws.dir, ["commit", "-m", "initial"]);
    writeFileSync(path.join(ws.dir, "src/index.ts"), "export const version = 2;\n", "utf8");

    const result = await inspectWorkspaceDiff({
      workspaceCwd: ws.dir,
      candidateFiles: ["src/index.ts"],
    });
    const parsed = matterContracts.boardInspectDiffOutputSchema.parse(result);
    assert.equal(parsed.mode, "host_native");
    assert.equal(parsed.repoPath, ".");
    assert.equal(parsed.branch, "main");
    assert.equal(parsed.hasCommits, true);
    assert.deepEqual(parsed.files, []);

    const forced = await inspectWorkspaceDiff({
      workspaceCwd: ws.dir,
      repoPath: ".",
    });
    const parsedForced = matterContracts.boardInspectDiffOutputSchema.parse(forced);
    assert.equal(parsedForced.mode, "subrepo_fallback");
    assert.equal(parsedForced.repoPath, ".");
    assert.equal(parsedForced.hasCommits, true);
    assert.equal(parsedForced.files.length, 1);
    assert.equal(parsedForced.files[0].path, "src/index.ts");
    assert.equal(parsedForced.files[0].workspacePath, "src/index.ts");
    assert.match(parsedForced.files[0].patch, /\+export const version = 2;/);
  } finally {
    ws.cleanup();
  }
});

// ============================================================================
// 2. 0-commit unborn HEAD 仓库（如 home-repo）-> subrepo_fallback / unborn_head
// ============================================================================

test("2. diff-inspector: 0-commit unborn HEAD 仓库返回 subrepo_fallback (unborn_head) 并正确输出暂存/未跟踪中文与二进制文件 Diff", async () => {
  const ws = createTempWorkspace("prism-diff-unborn-");
  try {
    initGitRepo(ws.dir, "main");
    writeFileSync(path.join(ws.dir, "staged.ts"), "export const ready = true;\n", "utf8");
    runGit(ws.dir, ["add", "staged.ts"]);
    writeFileSync(path.join(ws.dir, "说明文档.md"), "# 标题\n第一行\n", "utf8");
    writeFileSync(path.join(ws.dir, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const result = await inspectWorkspaceDiff({ workspaceCwd: ws.dir });
    const parsed = matterContracts.boardInspectDiffOutputSchema.parse(result);

    assert.equal(parsed.mode, "subrepo_fallback");
    assert.equal(parsed.repoPath, ".");
    assert.equal(parsed.branch, "main");
    assert.equal(parsed.hasCommits, false);
    assert.equal(parsed.reason, "unborn_head");

    const byPath = new Map(parsed.files.map((file) => [file.path, file]));
    assert.ok(byPath.has("staged.ts"));
    assert.equal(byPath.get("staged.ts").status, "added");
    assert.match(byPath.get("staged.ts").patch, /\+export const ready = true;/);

    assert.ok(byPath.has("说明文档.md"), "使用 -z 后中文文件名不得被引号转义");
    assert.equal(byPath.get("说明文档.md").status, "untracked");
    assert.match(byPath.get("说明文档.md").patch, /\+# 标题/);
    assert.equal(byPath.get("说明文档.md").additions, 2);

    assert.ok(byPath.has("bin.dat"));
    assert.match(byPath.get("bin.dat").patch, /Binary file/);
    assert.equal(byPath.get("bin.dat").additions, 0);
  } finally {
    ws.cleanup();
  }
});

// ============================================================================
// 3. 嵌套子仓场景（外层 0-commit + .gitignore 忽略 /work/，内层 work/subproj）
// ============================================================================

test("3. diff-inspector: 嵌套子仓自动定位 work/subproj、解析裸路径 resolvedFiles、支持 evidence/all 过滤与无候选兜底", async () => {
  const ws = createTempWorkspace("prism-diff-nested-");
  try {
    initGitRepo(ws.dir, "main");
    writeFileSync(path.join(ws.dir, ".gitignore"), "/work/\n", "utf8");

    const subrepo = path.join(ws.dir, "work", "subproj");
    initGitRepo(subrepo, "feat/sub");
    mkdirSync(path.join(subrepo, "src"), { recursive: true });
    writeFileSync(path.join(subrepo, "src/a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(path.join(subrepo, "src/other.ts"), "export const other = 1;\n", "utf8");
    runGit(subrepo, ["add", "."]);
    runGit(subrepo, ["commit", "-m", "subrepo init"]);

    writeFileSync(path.join(subrepo, "src/a.ts"), "export const a = 42;\nexport const b = 2;\n", "utf8");
    writeFileSync(path.join(subrepo, "src/new.ts"), "export const created = true;\n", "utf8");
    writeFileSync(path.join(subrepo, "src/other.ts"), "export const other = 99;\n", "utf8");

    // 3a. 传入裸路径 src/a.ts，自动定位 work/subproj 并填充 resolvedFiles
    const resAll = await inspectWorkspaceDiff({
      workspaceCwd: ws.dir,
      candidateFiles: ["src/a.ts", "src/new.ts"],
    });
    const parsedAll = matterContracts.boardInspectDiffOutputSchema.parse(resAll);
    assert.equal(parsedAll.mode, "subrepo_fallback");
    assert.equal(parsedAll.repoPath, "work/subproj");
    assert.equal(parsedAll.branch, "feat/sub");
    assert.equal(parsedAll.hasCommits, true);
    assert.equal(parsedAll.reason, "subrepo_changes");
    assert.equal(parsedAll.resolvedFiles["src/a.ts"], "work/subproj/src/a.ts");
    assert.equal(parsedAll.resolvedFiles["src/new.ts"], "work/subproj/src/new.ts");
    assert.equal(parsedAll.files.length, 3);

    const fileA = parsedAll.files.find((file) => file.path === "src/a.ts");
    assert.ok(fileA);
    assert.equal(fileA.workspacePath, "work/subproj/src/a.ts");
    assert.equal(fileA.status, "modified");
    assert.match(fileA.patch, /-export const a = 1;/);
    assert.match(fileA.patch, /\+export const a = 42;/);

    // 3b. scope: "evidence" 只显示匹配的批次文件
    const resEvidence = await inspectWorkspaceDiff({
      workspaceCwd: ws.dir,
      candidateFiles: ["src/a.ts"],
      scope: "evidence",
    });
    assert.deepEqual(
      resEvidence.files.map((file) => file.path),
      ["src/a.ts"],
    );

    // 3c. scope: "evidence" 过滤后若为空自动回退全部未提交变更，不让面板空白
    const resEvidenceFallback = await inspectWorkspaceDiff({
      workspaceCwd: ws.dir,
      repoPath: "work/subproj",
      candidateFiles: ["src/non-existent.ts"],
      scope: "evidence",
    });
    assert.equal(resEvidenceFallback.files.length, 3);

    // 3d. 无 candidateFiles 且外层 0-commit 根无实质改动（即使仅有嵌套子仓目录条目，或 .git/info/exclude 忽略 /work/）
    rmSync(path.join(ws.dir, ".gitignore"));
    const resNoCandidates = await inspectWorkspaceDiff({ workspaceCwd: ws.dir });
    assert.equal(resNoCandidates.mode, "subrepo_fallback");
    assert.equal(resNoCandidates.repoPath, "work/subproj");
    assert.equal(resNoCandidates.reason, "subrepo_changes");

    writeFileSync(path.join(ws.dir, ".git", "info", "exclude"), "/work/\n", "utf8");
    const resCleanRoot = await inspectWorkspaceDiff({ workspaceCwd: ws.dir });
    assert.equal(resCleanRoot.mode, "subrepo_fallback");
    assert.equal(resCleanRoot.repoPath, "work/subproj");
    assert.equal(resCleanRoot.reason, "subrepo_changes");
  } finally {
    ws.cleanup();
  }
});

// ============================================================================
// 4. 路径穿越与符号链接越狱拦截
// ============================================================================

test("4. diff-inspector: 严格拦截 repoPath 路径穿越、符号链接越狱与非法 candidateFiles", async () => {
  const ws = createTempWorkspace("prism-diff-sec-");
  const outside = createTempWorkspace("prism-diff-outside-");
  try {
    initGitRepo(ws.dir, "main");
    initGitRepo(outside.dir, "main");
    writeFileSync(path.join(outside.dir, "secret.txt"), "top-secret\n", "utf8");
    runGit(outside.dir, ["add", "."]);
    runGit(outside.dir, ["commit", "-m", "outside"]);
    writeFileSync(path.join(outside.dir, "secret.txt"), "leaked\n", "utf8");

    mkdirSync(path.join(ws.dir, "work"), { recursive: true });
    symlinkSync(outside.dir, path.join(ws.dir, "work", "escape-link"));

    // 4a. ../../etc 越界拦截
    const traversal = await inspectWorkspaceDiff({
      workspaceCwd: ws.dir,
      repoPath: "../../etc",
    });
    assert.equal(traversal.mode, "unavailable");
    assert.equal(traversal.reason, "invalid_repo_path");
    assert.equal(traversal.repoPath, null);

    // 4b. 绝对路径拦截
    const absPathRes = await inspectWorkspaceDiff({
      workspaceCwd: ws.dir,
      repoPath: outside.dir,
    });
    assert.equal(absPathRes.mode, "unavailable");
    assert.equal(absPathRes.reason, "invalid_repo_path");

    // 4c. 符号链接指向工作区外拦截
    const symlinkRes = await inspectWorkspaceDiff({
      workspaceCwd: ws.dir,
      repoPath: "work/escape-link",
    });
    assert.equal(symlinkRes.mode, "unavailable");
    assert.equal(symlinkRes.reason, "invalid_repo_path");

    // 4d. candidateFiles 过滤 ..、绝对路径、~/、URL，且不泄漏外部 symlink 仓
    const filtered = await inspectWorkspaceDiff({
      workspaceCwd: ws.dir,
      candidateFiles: [
        "../secret.txt",
        "/etc/passwd",
        "~/private.key",
        "file:///etc/passwd",
        "https://example.com/a.ts",
        "secret.txt",
      ],
    });
    assert.equal(filtered.resolvedFiles["../secret.txt"], undefined);
    assert.equal(filtered.resolvedFiles["/etc/passwd"], undefined);
    assert.equal(filtered.resolvedFiles["~/private.key"], undefined);
    assert.equal(filtered.resolvedFiles["secret.txt"], undefined);
    assert.notEqual(filtered.repoPath, "work/escape-link");
  } finally {
    ws.cleanup();
    outside.cleanup();
  }
});

// ============================================================================
// 5. 超长 Diff 截断保护（单文件 20KB、未跟踪 200 行 / 128KB、最多 40 文件、总计 140KB）
// ============================================================================

test("5. diff-inspector: 超长 Diff、超多文件与大未跟踪文件严格触发 truncated 保护", async () => {
  const ws = createTempWorkspace("prism-diff-trunc-");
  try {
    initGitRepo(ws.dir, "main");
    writeFileSync(path.join(ws.dir, "huge.txt"), "base\n", "utf8");
    runGit(ws.dir, ["add", "."]);
    runGit(ws.dir, ["commit", "-m", "base"]);

    // 写入 >30KB 的已跟踪文件变更
    const bigLine = "x".repeat(120);
    const hugeContent = Array.from({ length: 300 }, (_, i) => `line-${i}-${bigLine}`).join("\n") + "\n";
    writeFileSync(path.join(ws.dir, "huge.txt"), hugeContent, "utf8");

    // 写入 >200 行的未跟踪文本文件
    const untrackedLong = Array.from({ length: 260 }, (_, i) => `row-${i}`).join("\n") + "\n";
    writeFileSync(path.join(ws.dir, "long-untracked.txt"), untrackedLong, "utf8");

    // 写入 >128KB 未跟踪大文件
    writeFileSync(path.join(ws.dir, "oversize.txt"), "A".repeat(140 * 1024), "utf8");

    const res = await inspectWorkspaceDiff({
      workspaceCwd: ws.dir,
      repoPath: ".",
    });
    const parsed = matterContracts.boardInspectDiffOutputSchema.parse(res);
    assert.equal(parsed.truncated, true);

    const hugeFile = parsed.files.find((f) => f.path === "huge.txt");
    assert.ok(hugeFile);
    assert.equal(hugeFile.truncated, true);
    assert.ok(Buffer.byteLength(hugeFile.patch, "utf8") <= 20 * 1024);

    const longUntracked = parsed.files.find((f) => f.path === "long-untracked.txt");
    assert.ok(longUntracked);
    assert.equal(longUntracked.truncated, true);
    assert.equal(longUntracked.additions, 260);

    const oversize = parsed.files.find((f) => f.path === "oversize.txt");
    assert.ok(oversize);
    assert.equal(oversize.truncated, true);
    assert.match(oversize.patch, /128KB/);

    // 超过 40 个文件时限流到 40 个并设置 truncated: true
    for (let idx = 0; idx < 42; idx += 1) {
      writeFileSync(path.join(ws.dir, `extra-${String(idx).padStart(2, "0")}.txt`), `v=${idx}\n`, "utf8");
    }
    const manyRes = await inspectWorkspaceDiff({
      workspaceCwd: ws.dir,
      repoPath: ".",
    });
    assert.equal(manyRes.truncated, true);
    assert.equal(manyRes.files.length, 40);
    const totalBytes = manyRes.files.reduce(
      (sum, file) => sum + Buffer.byteLength(file.patch, "utf8"),
      0,
    );
    assert.ok(totalBytes <= 140 * 1024);
  } finally {
    ws.cleanup();
  }
});

// ============================================================================
// 6. openSmartWorkspaceDiffInMainPane 三分支路由与 Explorer 重定向
// ============================================================================

test("6. open-agent: openSmartWorkspaceDiffInMainPane 在 host_native / subrepo_fallback / RPC 抛错 / 无 inspectDiff 下的精确路由", async () => {
  const opened = [];
  const client = {
    workspaceLayout: (wsId) => ({
      open: (target, options) => {
        opened.push({ wsId, target, options });
        return { paneId: "main", tabId: `tab-${opened.length}` };
      },
      focus: () => {},
      explorer: { hide() {}, show() {} },
    }),
  };

  // 6a. 未传 inspectDiff -> 100% 同步兼容原生 paseo/diff
  const syncRes = await openSmartWorkspaceDiffInMainPane(client, {
    targetWorkspaceId: "ws-1",
    currentWorkspaceId: "ws-1",
  });
  assert.deepEqual(syncRes, { ok: true });
  assert.deepEqual(opened.at(-1), {
    wsId: "ws-1",
    target: { panelId: "paseo/diff" },
    options: { placement: { type: "focused" } },
  });

  // 6b. host_native -> 打开 paseo/diff
  const hostNativeRes = await openSmartWorkspaceDiffInMainPane(client, {
    targetWorkspaceId: "ws-2",
    currentWorkspaceId: "ws-2",
    candidateFiles: ["src/a.ts"],
    inspectDiff: async () => ({
      mode: "host_native",
      workspaceCwd: "/tmp/repo",
      repoPath: ".",
      branch: "main",
      hasCommits: true,
      reason: null,
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      files: [],
      resolvedFiles: {},
    }),
  });
  assert.deepEqual(hostNativeRes, { ok: true });
  assert.deepEqual(opened.at(-1).target, { panelId: "paseo/diff" });

  // 6c. subrepo_fallback -> 打开 paseo-prism/subrepo-diff 并透传 repoPath + filesCsv
  const inspectInputs = [];
  const fallbackRes = await openSmartWorkspaceDiffInMainPane(client, {
    targetWorkspaceId: "ws-3",
    currentWorkspaceId: "ws-other",
    candidateFiles: ["src/a.ts", "src/b.ts"],
    focusPath: "work/subproj/src/a.ts",
    inspectDiff: async (input) => {
      inspectInputs.push(input);
      return {
        mode: "subrepo_fallback",
        workspaceCwd: "/tmp/home-repo",
        repoPath: "work/subproj",
        branch: "feat/sub",
        hasCommits: true,
        reason: "subrepo_changes",
        totalAdditions: 3,
        totalDeletions: 1,
        truncated: false,
        files: [],
        resolvedFiles: {
          "src/a.ts": "work/subproj/src/a.ts",
          "src/b.ts": "work/subproj/src/b.ts",
        },
      };
    },
  });
  assert.deepEqual(fallbackRes, { ok: true, openedInOtherWorkspace: true });
  assert.deepEqual(inspectInputs, [
    { workspaceId: "ws-3", candidateFiles: ["src/a.ts", "src/b.ts"] },
  ]);
  assert.equal(SUBREPO_DIFF_PANEL_ID, "subrepo-diff");
  assert.equal(SUBREPO_DIFF_PUBLIC_PANEL_ID, "paseo-prism/subrepo-diff");
  assert.deepEqual(opened.at(-1), {
    wsId: "ws-3",
    target: {
      panelId: "paseo-prism/subrepo-diff",
      params: {
        repoPath: "work/subproj",
        focusPath: "work/subproj/src/a.ts",
        filesCsv: "work/subproj/src/a.ts,work/subproj/src/b.ts",
      },
    },
    options: { placement: { type: "focused" } },
  });

  // 6d. RPC 抛错 -> 吞错并静默回退到 paseo/diff
  const errorRes = await openSmartWorkspaceDiffInMainPane(client, {
    targetWorkspaceId: "ws-4",
    currentWorkspaceId: "ws-4",
    inspectDiff: async () => {
      throw new Error("rpc_unavailable");
    },
  });
  assert.deepEqual(errorRes, { ok: true });
  assert.deepEqual(opened.at(-1), {
    wsId: "ws-4",
    target: { panelId: "paseo/diff" },
    options: { placement: { type: "focused" } },
  });

  // 6e. openSubrepoDiffInMainPane 省略空参数
  const directRes = openSubrepoDiffInMainPane(client, {
    targetWorkspaceId: "ws-5",
    currentWorkspaceId: "ws-5",
    repoPath: "  ",
  });
  assert.deepEqual(directRes, { ok: true });
  assert.deepEqual(opened.at(-1).target, {
    panelId: "paseo-prism/subrepo-diff",
    params: {},
  });

  // 6f. Explorer 链接重定向器将新开的 paseo-prism/subrepo-diff 迁回主面板
  const moved = [];
  let subscriber = null;
  let layoutState = {
    panes: [
      { id: "main", kind: "main" },
      { id: "exp", kind: "explorer" },
    ],
    tabs: [],
  };
  const unsubscribe = installExplorerLinkRedirector({
    workspaceId: "ws-redirect",
    get: () => layoutState,
    subscribe: (fn) => {
      subscriber = fn;
      return () => {
        subscriber = null;
      };
    },
    move: (tabId, placement) => moved.push({ tabId, placement }),
    focus: () => {},
  });
  layoutState = {
    ...layoutState,
    tabs: [{ id: "t-subdiff", panelId: SUBREPO_DIFF_PUBLIC_PANEL_ID, paneId: "exp", params: {} }],
  };
  subscriber();
  assert.deepEqual(moved, [{ tabId: "t-subdiff", placement: { type: "focused" } }]);
  unsubscribe();
});

// ============================================================================
// 7. SubrepoDiffPanel 与 completion-card 在 mini harness + 真实 React 19 下的渲染与交互
// ============================================================================

test("7a. SubrepoDiffPanel: mini harness 渲染文件列表、scope 切换、文件选择、打开原文件与宿主 Diff 回退", async () => {
  const harness = createMiniReactHarness();
  const rnStub = createReactNativeStub({ os: "ios" });
  const host = createHostContextStub({ locale: "zh-CN" });
  const rpcCalls = [];
  const openedPanels = [];

  const sampleOutput = {
    mode: "subrepo_fallback",
    workspaceCwd: "/tmp/home-repo",
    repoPath: "work/paseo-prism",
    branch: "fix/v1.3.1",
    hasCommits: true,
    reason: "subrepo_changes",
    totalAdditions: 5,
    totalDeletions: 2,
    truncated: true,
    resolvedFiles: {
      "src/a.ts": "work/paseo-prism/src/a.ts",
    },
    files: [
      {
        path: "src/a.ts",
        workspacePath: "work/paseo-prism/src/a.ts",
        status: "modified",
        additions: 3,
        deletions: 2,
        patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n-old\n+new\n context",
      },
      {
        path: "src/b.ts",
        workspacePath: "work/paseo-prism/src/b.ts",
        status: "untracked",
        additions: 2,
        deletions: 0,
        patch: "--- /dev/null\n+++ b/src/b.ts\n@@ -0,0 +1,2 @@\n+line1\n+line2",
      },
    ],
  };

  const panelMod = transpileAndLoadModule(
    "client/matter/subrepo-diff-panel.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: harness.react,
      "react/jsx-runtime": harness.jsxRuntime,
      "react-native": rnStub,
      "@getpaseo/plugin/client": {
        ...host.clientModule,
        defineTranslations: (def) => def,
        useRpc: () => async (input) => {
          rpcCalls.push(input);
          return sampleOutput;
        },
      },
      "@getpaseo/plugin/client/ui": host.uiModule,
      "../../shared/matter-contracts": matterContracts,
    },
    { useCache: false },
  );

  try {
    assert.equal(panelMod.SUBREPO_DIFF_PANEL_ID, "subrepo-diff");
    assert.deepEqual(
      panelMod.subrepoDiffPanelParamsSchema.parse({
        repoPath: "work/paseo-prism",
        focusPath: "work/paseo-prism/src/a.ts",
        filesCsv: "work/paseo-prism/src/a.ts",
      }),
      {
        repoPath: "work/paseo-prism",
        focusPath: "work/paseo-prism/src/a.ts",
        filesCsv: "work/paseo-prism/src/a.ts",
      },
    );

    const client = {
      workspaceLayout: (wsId) => ({
        open: (target, options) => {
          openedPanels.push({ wsId, target, options });
          return { paneId: "main", tabId: "tab-1" };
        },
        focus: () => {},
        explorer: { hide() {}, show() {} },
      }),
    };
    const Panel = panelMod.createSubrepoDiffPanel(client);
    const props = {
      workspaceId: "ws-home",
      params: {
        repoPath: "work/paseo-prism",
        filesCsv: "work/paseo-prism/src/a.ts",
      },
      revision: 1,
      theme: DARK_THEME,
      layout: { compact: false, platform: "ios" },
      host: { id: "host-1", label: "Local" },
    };

    const outer = harness.render(Panel, props, "panel-outer");
    harness.render(outer.type, outer.props, "panel-live");
    await flushMicrotasks();

    const renderPatch = (liveTree, key) => {
      const patchEl = findAll(
        liveTree,
        (node) => typeof node?.type === "function" && node.type.name === "SubrepoDiffPatchView",
      )[0];
      assert.ok(patchEl, "应渲染 SubrepoDiffPatchView 子组件");
      return harness.render(patchEl.type, patchEl.props, key);
    };

    const tree1 = harness.rerender(outer.type, outer.props, "panel-live");
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].scope, "evidence");
    assert.equal(collectText(findByTestId(tree1, "subrepo-diff-repo-path")), "work/paseo-prism");
    assert.equal(collectText(findByTestId(tree1, "subrepo-diff-branch")), "fix/v1.3.1");
    assert.ok(findByTestId(tree1, "subrepo-diff-truncated-hint"));
    const patchTree1 = renderPatch(tree1, "patch-1");
    assert.equal(
      collectText(findByTestId(patchTree1, "subrepo-diff-selected-path")),
      "work/paseo-prism/src/a.ts",
    );

    // 切换到第二个文件
    findByTestId(tree1, "subrepo-diff-file-1").props.onPress();
    const tree2 = harness.rerender(outer.type, outer.props, "panel-live");
    const patchTree2 = renderPatch(tree2, "patch-2");
    assert.equal(
      collectText(findByTestId(patchTree2, "subrepo-diff-selected-path")),
      "work/paseo-prism/src/b.ts",
    );

    // 点击「打开原文件」
    findByTestId(patchTree2, "subrepo-diff-open-file").props.onPress();
    assert.deepEqual(openedPanels.at(-1), {
      wsId: "ws-home",
      target: {
        panelId: "paseo/file",
        params: { path: "work/paseo-prism/src/b.ts" },
      },
      options: { placement: { type: "focused" } },
    });

    // 点击「宿主 Diff」手动回退
    findByTestId(tree2, "subrepo-diff-open-host").props.onPress();
    assert.deepEqual(openedPanels.at(-1), {
      wsId: "ws-home",
      target: { panelId: "paseo/diff" },
      options: { placement: { type: "focused" } },
    });

    // 切换 scope 为 "all" 并重新请求 RPC
    findByTestId(tree2, "subrepo-diff-scope-all").props.onPress();
    harness.rerender(outer.type, outer.props, "panel-live");
    await flushMicrotasks();
    assert.equal(rpcCalls.at(-1).scope, "all");

    // 点击「刷新」重新触发 RPC
    const beforeRefresh = rpcCalls.length;
    findByTestId(tree2, "subrepo-diff-refresh").props.onPress();
    harness.rerender(outer.type, outer.props, "panel-live");
    await flushMicrotasks();
    assert.equal(rpcCalls.length, beforeRefresh + 1);

    // 窄屏 compact: true + 浅色主题无报错渲染
    const compactOuter = harness.render(
      Panel,
      { ...props, theme: LIGHT_THEME, layout: { compact: true, platform: "android" } },
      "panel-compact-outer",
    );
    harness.render(compactOuter.type, compactOuter.props, "panel-compact-live");
    await flushMicrotasks();
    const compactTree = harness.rerender(
      compactOuter.type,
      compactOuter.props,
      "panel-compact-live",
    );
    assert.ok(findByTestId(compactTree, "subrepo-diff-body"));
  } finally {
    harness.unmount();
    clearTranspileCache();
  }
});

test("7b. Real React 19: SubrepoDiffPanel 与 completion-card 在有无 PluginRpcProvider 下零 Hook 违规，且完成卡命中 subrepo_fallback 时路由到 subrepo-diff", async () => {
  const REACT_INTERNALS = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const REACT_FRAGMENT_TYPE = Symbol.for("react.fragment");
  const REACT_CONTEXT_TYPE = Symbol.for("react.context");
  const REACT_PROVIDER_TYPE = Symbol.for("react.provider");

  function depsChanged(prevDeps, nextDeps) {
    if (!prevDeps || !nextDeps) return true;
    if (prevDeps.length !== nextDeps.length) return true;
    for (let idx = 0; idx < nextDeps.length; idx += 1) {
      if (!Object.is(prevDeps[idx], nextDeps[idx])) return true;
    }
    return false;
  }

  function createSimpleReact19Renderer() {
    const fibers = new Map();
    const contextStacks = new Map();
    const hookViolations = [];
    let activeFiber = null;
    let pendingLayout = [];
    let pendingPassive = [];
    let rootEl = null;

    const readContext = (ctx) => {
      const stack = contextStacks.get(ctx);
      return stack && stack.length > 0 ? stack[stack.length - 1] : ctx._currentValue;
    };
    const claim = (kind) => {
      const fiber = activeFiber;
      if (!fiber) {
        const err = new Error(`Invalid hook ${kind}`);
        hookViolations.push(err);
        throw err;
      }
      const idx = fiber.cursor++;
      if (fiber.hookKinds !== null) {
        if (idx >= fiber.hookKinds.length || fiber.hookKinds[idx] !== kind) {
          const err = new Error(`Hook order violation in ${fiber.name} at ${idx} (${kind})`);
          hookViolations.push(err);
          throw err;
        }
      } else {
        fiber.passHookKinds.push(kind);
      }
      return { fiber, idx };
    };

    const dispatcher = {
      readContext,
      useContext(ctx) {
        const { fiber, idx } = claim("useContext");
        if (!(idx in fiber.hooks)) fiber.hooks[idx] = { kind: "context" };
        return readContext(ctx);
      },
      useState(initial) {
        const { fiber, idx } = claim("useState");
        if (!(idx in fiber.hooks)) {
          fiber.hooks[idx] = typeof initial === "function" ? initial() : initial;
        }
        const setState = (next) => {
          if (fiber.unmounted) return;
          const prev = fiber.hooks[idx];
          fiber.hooks[idx] = typeof next === "function" ? next(prev) : next;
        };
        return [fiber.hooks[idx], setState];
      },
      useRef(initial) {
        const { fiber, idx } = claim("useRef");
        if (!(idx in fiber.hooks)) fiber.hooks[idx] = { current: initial };
        return fiber.hooks[idx];
      },
      useMemo(fn, deps) {
        const { fiber, idx } = claim("useMemo");
        const prev = fiber.hooks[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          const value = fn();
          fiber.hooks[idx] = { deps, value };
          return value;
        }
        return prev.value;
      },
      useCallback(fn, deps) {
        const { fiber, idx } = claim("useCallback");
        const prev = fiber.hooks[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          fiber.hooks[idx] = { deps, value: fn };
          return fn;
        }
        return prev.value;
      },
      useLayoutEffect(fn, deps) {
        const { fiber, idx } = claim("useLayoutEffect");
        const prev = fiber.hooks[idx];
        const changed = !prev || depsChanged(prev.deps, deps);
        if (!prev) fiber.hooks[idx] = { deps, cleanup: undefined };
        if (changed) {
          pendingLayout.push(() => {
            prev?.cleanup?.();
            const cleanup = fn();
            fiber.hooks[idx] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
          });
        }
      },
      useEffect(fn, deps) {
        const { fiber, idx } = claim("useEffect");
        const prev = fiber.hooks[idx];
        const changed = !prev || depsChanged(prev.deps, deps);
        if (!prev) fiber.hooks[idx] = { deps, cleanup: undefined };
        if (changed) {
          pendingPassive.push(() => {
            prev?.cleanup?.();
            const cleanup = fn();
            fiber.hooks[idx] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
          });
        }
      },
    };

    function renderNode(node, pathKey, visited) {
      if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
        return node;
      }
      if (Array.isArray(node)) {
        return node.map((child, idx) => renderNode(child, `${pathKey}[${idx}]`, visited));
      }
      if (typeof node !== "object") return node;
      const { type, props } = node;
      if (type === REACT_FRAGMENT_TYPE) {
        return renderNode(props?.children, `${pathKey}:frag`, visited);
      }
      if (type && typeof type === "object" && (type.$$typeof === REACT_PROVIDER_TYPE || type.$$typeof === REACT_CONTEXT_TYPE)) {
        const ctx = type.$$typeof === REACT_PROVIDER_TYPE ? type._context : type;
        let stack = contextStacks.get(ctx);
        if (!stack) {
          stack = [];
          contextStacks.set(ctx, stack);
        }
        stack.push(props.value);
        try {
          return renderNode(props.children, `${pathKey}:ctx`, visited);
        } finally {
          stack.pop();
        }
      }
      if (typeof type === "function" && type.prototype && type.prototype.isReactComponent) {
        const key = `${pathKey}:cls:${type.name}`;
        visited.add(key);
        let fiber = fibers.get(key);
        if (!fiber) {
          fiber = { instance: new type(props), isClass: true };
          fibers.set(key, fiber);
        } else {
          fiber.instance.props = props;
        }
        try {
          const rendered = fiber.instance.render();
          return renderNode(rendered, `${key}>`, visited);
        } catch (err) {
          if (typeof type.getDerivedStateFromError === "function") {
            fiber.instance.state = {
              ...fiber.instance.state,
              ...type.getDerivedStateFromError(err),
            };
            fiber.instance.componentDidCatch?.(err, { componentStack: "" });
            return renderNode(fiber.instance.render(), `${key}>fallback`, visited);
          }
          throw err;
        }
      }
      if (typeof type === "function") {
        const key = `${pathKey}:fn:${type.name || "anon"}:${node.key ?? ""}`;
        visited.add(key);
        let fiber = fibers.get(key);
        if (!fiber) {
          fiber = {
            name: type.name || "anon",
            hooks: [],
            hookKinds: null,
            passHookKinds: [],
            cursor: 0,
            unmounted: false,
          };
          fibers.set(key, fiber);
        }
        fiber.cursor = 0;
        fiber.passHookKinds = [];
        const prevFiber = activeFiber;
        const prevDisp = REACT_INTERNALS.H;
        activeFiber = fiber;
        REACT_INTERNALS.H = dispatcher;
        let out;
        try {
          out = type(props);
        } finally {
          activeFiber = prevFiber;
          REACT_INTERNALS.H = prevDisp;
        }
        if (fiber.hookKinds === null) fiber.hookKinds = fiber.passHookKinds;
        return renderNode(out, `${key}>`, visited);
      }
      const nextProps =
        props && "children" in props
          ? { ...props, children: renderNode(props.children, `${pathKey}:${String(type)}`, visited) }
          : props;
      return { ...node, props: nextProps };
    }

    function commit(el) {
      rootEl = el;
      pendingLayout = [];
      pendingPassive = [];
      const visited = new Set();
      const tree = renderNode(el, "root", visited);
      for (const [key, fiber] of [...fibers.entries()]) {
        if (!visited.has(key)) {
          fiber.unmounted = true;
          if (!fiber.isClass) {
            for (const slot of fiber.hooks) slot?.cleanup?.();
          }
          fibers.delete(key);
        }
      }
      for (const run of pendingLayout) run();
      for (const run of pendingPassive) run();
      return tree;
    }

    return {
      render: commit,
      rerender: () => commit(rootEl),
      hookViolations,
      unmount() {
        for (const fiber of fibers.values()) {
          fiber.unmounted = true;
          if (!fiber.isClass) {
            for (const slot of fiber.hooks) slot?.cleanup?.();
          }
        }
        fibers.clear();
      },
    };
  }

  const rn = createReactNativeStub({ os: "ios" });
  const host = createHostContextStub({ locale: "zh-CN" });
  const clientModule = {
    ...host.clientModule,
    defineTranslations: (def) => def,
    useRpc: realRpcContext.useRpc,
    useAgents: () => [],
    useAgent: (_id, select) =>
      select({ id: "root-l0", workspaceId: "ws-home", labels: {} }),
  };
  const sharedStubs = {
    "@getpaseo/plugin": sdk,
    zod: { z },
    react: React,
    "react/jsx-runtime": ReactJsxRuntime,
    "react-native": rn,
    "@getpaseo/plugin/client": clientModule,
    "@getpaseo/plugin/client/ui": host.uiModule,
    "../../shared/matter-contracts": matterContracts,
    "../icons": { companionIcons: {} },
    "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
    "./board-store": { useCachedWorkspaceBoardSnapshot: () => null },
  };

  const panelMod = transpileAndLoadModule("client/matter/subrepo-diff-panel.tsx", sharedStubs, {
    useCache: false,
  });
  const completionMod = transpileAndLoadModule("client/matter/completion-card.tsx", sharedStubs, {
    useCache: false,
  });

  const openedPanels = [];
  const client = {
    workspaceLayout: (wsId) => ({
      open: (target, options) => {
        openedPanels.push({ wsId, target, options });
        return { paneId: "main", tabId: `tab-${openedPanels.length}` };
      },
      focus: () => {},
      explorer: { hide() {}, show() {} },
    }),
  };

  const SubrepoPanel = panelMod.createSubrepoDiffPanel(client);
  const SubagentResultCard = completionMod.createSubagentResultCard(client);

  const subrepoInspectOutput = {
    mode: "subrepo_fallback",
    workspaceCwd: "/tmp/home-repo",
    repoPath: "work/paseo-prism",
    branch: "fix/v1.3.1",
    hasCommits: true,
    reason: "subrepo_changes",
    totalAdditions: 4,
    totalDeletions: 1,
    truncated: false,
    resolvedFiles: {
      "server/matter/diff-inspector.ts": "work/paseo-prism/server/matter/diff-inspector.ts",
    },
    files: [
      {
        path: "server/matter/diff-inspector.ts",
        workspacePath: "work/paseo-prism/server/matter/diff-inspector.ts",
        status: "added",
        additions: 4,
        deletions: 1,
        patch: "--- /dev/null\n+++ b/server/matter/diff-inspector.ts\n@@ -0,0 +1,1 @@\n+export {};",
      },
    ],
  };

  const rpcInvoke = async (method) => {
    if (method === matterContracts.boardInspectDiffRpc.name) {
      return subrepoInspectOutput;
    }
    return { ok: true };
  };

  const completionItem = {
    type: "plugin",
    kind: "subagent-result",
    version: 1,
    data: {
      agentId: "worker-sub-1",
      workspaceId: "ws-home",
      matterId: "m-sub-1",
      title: "Subrepo Worker",
      provider: "codex",
      model: "gpt-5",
      outcome: "completed",
      headline: "Done",
      excerpt: "Done",
      finishedAt: "2026-12-29T09:00:00.000Z",
      evidence: {
        changedFiles: ["server/matter/diff-inspector.ts"],
        commands: ["npm test"],
        testSummary: "All passed",
        verificationStatus: "passed",
      },
    },
  };

  const renderer = createSimpleReact19Renderer();
  try {
    // 无 PluginRpcProvider 时 SubrepoDiffPanel 通过 ErrorBoundary 安全降级
    const noRpcTree = renderer.render(
      React.createElement(SubrepoPanel, {
        workspaceId: "ws-home",
        params: {},
        revision: 1,
        theme: LIGHT_THEME,
        layout: { compact: false, platform: "ios" },
        host: { id: "host-1", label: "Local" },
      }),
    );
    assert.ok(findByTestId(noRpcTree, "paseo-subrepo-diff-fallback"));

    // 有 PluginRpcProvider 时同时渲染 SubrepoDiffPanel 与 SubagentResultCard
    const withRpcElement = React.createElement(
      realRpcContext.PluginRpcProvider,
      { invoke: rpcInvoke, subscribe: () => () => {} },
      React.createElement(
        React.Fragment,
        null,
        React.createElement(SubrepoPanel, {
          workspaceId: "ws-home",
          params: { repoPath: "work/paseo-prism" },
          revision: 1,
          theme: LIGHT_THEME,
          layout: { compact: false, platform: "ios" },
          host: { id: "host-1", label: "Local" },
        }),
        React.createElement(SubagentResultCard, {
          agentId: "root-l0",
          host: { id: "host-1", label: "Local" },
          theme: LIGHT_THEME,
          layout: { compact: false, platform: "ios" },
          timestamp: new Date("2026-12-29T09:00:00.000Z"),
          item: completionItem,
        }),
      ),
    );

    renderer.render(withRpcElement);
    await flushMicrotasks(8);
    const liveTree = renderer.rerender();

    assert.ok(findByTestId(liveTree, "paseo-subrepo-diff-panel"));
    assert.equal(
      collectText(findByTestId(liveTree, "subrepo-diff-selected-path")),
      "work/paseo-prism/server/matter/diff-inspector.ts",
    );

    // 点击完成卡的「查看 Diff」-> 命中 subrepo_fallback 并打开 paseo-prism/subrepo-diff
    const diffBtn = findByTestId(liveTree, "matter-completion-evidence-diff-worker-sub-1");
    assert.ok(diffBtn);
    diffBtn.props.onPress();
    await flushMicrotasks(6);

    assert.deepEqual(openedPanels.at(-1), {
      wsId: "ws-home",
      target: {
        panelId: "paseo-prism/subrepo-diff",
        params: {
          repoPath: "work/paseo-prism",
          filesCsv: "work/paseo-prism/server/matter/diff-inspector.ts",
        },
      },
      options: { placement: { type: "focused" } },
    });
    assert.deepEqual(renderer.hookViolations, []);
  } finally {
    renderer.unmount();
    clearTranspileCache();
  }
});

test("8. register.ts boardInspectDiffRpc handler: 解析 workspaceCwd（workspaces.ref / hostCache 回退）并在缺失或归档时返回合法 unavailable", async () => {
  const ws = createTempWorkspace("prism-register-inspect-diff-");
  const store = new MatterBoardStore({ persist: false });
  const rpcs = new Map();
  const server = {
    registerSettings() {
      return {
        read: async () => ({ status: "ready", values: { enableOrchestration: true } }),
        subscribe: () => () => {},
      };
    },
    handle(contract, handler) {
      rpcs.set(contract.name, handler);
    },
    addHook() {
      return () => {};
    },
    notifications: {
      async send() {
        return { status: "sent", notificationId: "n-diff" };
      },
    },
  };
  const dispose = registerMatterBoardServer(server, store);
  try {
    const subDir = path.join(ws.dir, "work", "sub-a");
    initGitRepo(subDir);
    mkdirSync(path.join(subDir, "src"), { recursive: true });
    writeFileSync(path.join(subDir, "src", "a.ts"), "export const a = 1;\n", "utf8");
    runGit(subDir, ["add", "."]);
    runGit(subDir, ["commit", "-m", "init"]);
    writeFileSync(path.join(subDir, "src", "a.ts"), "export const a = 2;\n", "utf8");

    const inspectHandler = rpcs.get(matterContracts.boardInspectDiffRpc.name);
    assert.ok(inspectHandler, "registerMatterBoardServer 必须注册 boardInspectDiffRpc");

    // 1. 通过 paseo.workspaces.ref(wsId).current() 解析 workspaceDirectory
    const workspaceSnapshots = new Map([
      ["ws-home", { id: "ws-home", workspaceDirectory: ws.dir, workspaceKind: "local" }],
      [
        "ws-archiving",
        {
          id: "ws-archiving",
          workspaceDirectory: ws.dir,
          workspaceKind: "local",
          archivingAt: "2026-12-29T09:00:00.000Z",
        },
      ],
    ]);
    const paseoWithWorkspaces = {
      workspaces: {
        ref(id) {
          return {
            current: () => workspaceSnapshots.get(id) ?? null,
            refresh: async () => workspaceSnapshots.get(id) ?? null,
          };
        },
        list: async () => ({ entries: [...workspaceSnapshots.values()] }),
      },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      },
    };

    const resDirect = await inspectHandler(
      { workspaceId: "ws-home", candidateFiles: ["src/a.ts"] },
      { paseo: paseoWithWorkspaces },
    );
    const parsedDirect = matterContracts.boardInspectDiffOutputSchema.parse(resDirect);
    assert.equal(parsedDirect.mode, "subrepo_fallback");
    assert.equal(parsedDirect.repoPath, "work/sub-a");
    assert.equal(parsedDirect.resolvedFiles["src/a.ts"], "work/sub-a/src/a.ts");
    assert.equal(parsedDirect.files.length, 1);

    // 2. workspaces.ref 返回 archivingAt 时拒绝暴露并安全返回 unavailable
    const resArchiving = await inspectHandler(
      { workspaceId: "ws-archiving", candidateFiles: ["src/a.ts"] },
      { paseo: paseoWithWorkspaces },
    );
    const parsedArchiving = matterContracts.boardInspectDiffOutputSchema.parse(resArchiving);
    assert.equal(parsedArchiving.mode, "unavailable");
    assert.equal(parsedArchiving.reason, "workspace_not_found");
    assert.deepEqual(parsedArchiving.files, []);

    // 3. 工作区不存在时返回合法 unavailable（不抛错）
    const resMissing = await inspectHandler(
      { workspaceId: "ws-unknown" },
      { paseo: paseoWithWorkspaces },
    );
    const parsedMissing = matterContracts.boardInspectDiffOutputSchema.parse(resMissing);
    assert.equal(parsedMissing.mode, "unavailable");
    assert.equal(parsedMissing.workspaceCwd, null);
    assert.equal(parsedMissing.reason, "workspace_not_found");

    // 4. paseo.workspaces 缺失时回退到 agents.list / hostCache 的 agent.cwd
    const paseoAgentFallback = {
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag-cwd",
                workspaceId: "ws-fallback",
                cwd: ws.dir,
                status: "idle",
                createdAt: "2026-12-29T09:00:00.000Z",
                updatedAt: "2026-12-29T09:05:00.000Z",
              },
            },
          ],
          pageInfo: { hasMore: false },
        }),
      },
    };
    const resFallback = await inspectHandler(
      { workspaceId: "ws-fallback", candidateFiles: ["src/a.ts"] },
      { paseo: paseoAgentFallback },
    );
    const parsedFallback = matterContracts.boardInspectDiffOutputSchema.parse(resFallback);
    assert.equal(parsedFallback.mode, "subrepo_fallback");
    assert.equal(parsedFallback.repoPath, "work/sub-a");
  } finally {
    await dispose();
    store.dispose();
    ws.cleanup();
  }
});

test("9. index.client.tsx: 注册 subrepo-diff 工作区面板并校验 id / title / icon / locations / paramsSchema / Component / dispose", () => {
  clearTranspileCache();
  const workspacePanels = new Map();
  let subrepoCleanupCount = 0;
  const noopCleanup = () => () => {};
  const noopFactory = () => () => null;

  const client = {
    addSettingsScreen: noopCleanup,
    addChatFooterItem: noopCleanup,
    addTimelineTransformer: noopCleanup,
    addAttachmentSource: noopCleanup,
    addComposerPillItem: noopCleanup,
    addWorkspacePanel(entry) {
      workspacePanels.set(entry.id, entry);
      return () => {
        if (entry.id === SUBREPO_DIFF_PANEL_ID) subrepoCleanupCount += 1;
      };
    },
    addCommandCenterItem: noopCleanup,
    addSidebarView: noopCleanup,
    addWorkspaceRowBadgeItem: noopCleanup,
    addTimelineRenderer: noopCleanup,
    addSlashCommand: noopCleanup,
    addAction: noopCleanup,
    addKeybinding: noopCleanup,
  };

  const rn = createReactNativeStub({ os: "web" });
  const host = createHostContextStub({ locale: "zh-CN" });
  const realSubrepoPanelMod = transpileAndLoadModule(
    "client/matter/subrepo-diff-panel.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: React,
      "react/jsx-runtime": ReactJsxRuntime,
      "react-native": rn,
      "@getpaseo/plugin/client": {
        ...host.clientModule,
        defineTranslations: (def) => def,
        useRpc: realRpcContext.useRpc,
      },
      "@getpaseo/plugin/client/ui": host.uiModule,
      "../../shared/matter-contracts": matterContracts,
    },
    { useCache: false },
  );

  const indexMod = transpileAndLoadModule(
    "index.client.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: React,
      "react/jsx-runtime": ReactJsxRuntime,
      "./client/native-chat-renderer": {
        denseAssistantMessageKind: "prism-dense-assistant-message",
        denseAssistantMessageSchema: z.object({ text: z.string() }),
        denseAssistantMessageVersion: 1,
        getNativeChatTypographyResolvedEnabled: () => null,
        getRuntimePlatformOs: () => "web",
        NativeChatTypographySync: "NativeChatTypographySync",
        NativeDenseAssistantMessage: "NativeDenseAssistantMessage",
        shouldTransformNativeAssistantMessage: () => false,
        subscribeNativeChatTypographyEnabled: () => () => {},
      },
      "./client/chat-typography-bridge": { ChatTypographyBridge: "MockChatTypographyBridge" },
      "./client/settings": {
        CompanionSettingsScreen: "MockCompanionSettingsScreen",
        getLatestCompanionPreferences: () => ({ enableCompanion: true, enableMatterBoard: true }),
        getLatestVisualRepliesEnabled: () => true,
        preferenceMessageKey: (key) => key,
        useCompanionPreferences: () => ({ enableCompanion: true, enableMatterBoard: true }),
        useVisualRepliesEnabled: () => true,
        visualRepliesMessageKey: () => "visualDisabled",
      },
      "./client/host-compat": { installHostCompat: () => () => {} },
      "./client/icons": { companionIcons: { diff: "<svg/>", board: "<svg/>", sideChat: "<svg/>", status: "<svg/>" } },
      "./client/messages": { prismMessages },
      "./client/companion/messages": { citeAttachmentSource: {}, companionMessages: {} },
      "./client/companion/model": { canDispatchFromAgent: () => true },
      "./client/companion/pill": {
        canLaunchSideChat: () => true,
        createSideChatBringBackPill: noopFactory,
        createSideChatComposerPill: noopFactory,
        focusComposer: async () => {},
        openSideChatInExplorer() {},
        resolveOrCreateSideChat: async () => ({ id: "s1", reused: false }),
        showCompanionInfoToast() {},
      },
      "./client/companion/quote-format": { parseQuotedUserMessage: () => null },
      "./client/companion/quote-pill": { createPendingQuotesPill: noopFactory },
      "./client/companion/quick-quote": { createQuickQuotePill: noopFactory },
      "./client/companion/quoted-user-message": { QuotedUserMessageCard: "QuotedUserMessageCard" },
      "./client/companion/selection-bar": { createSelectionCiteFooter: noopFactory },
      "./client/matter/board-panel": { createMatterBoardPanel: noopFactory },
      "./client/matter/completion-card": { createSubagentResultCard: noopFactory },
      "./client/matter/open-agent": { healLegacyCompanionTabs() {} },
      "./client/matter/pill": { createMatterBoardComposerPill: noopFactory },
      "./client/matter/subagent-tree": { createMatterSubagentTreeFooter: noopFactory },
      "./client/matter/subrepo-diff-panel": realSubrepoPanelMod,
      "./client/status/sidebar-view": { createStatusFlowSidebarView: noopFactory },
      "./client/status/workspace-badge": { CompanionWorkspaceStatusBadge: "Badge" },
      "./client/visual/card": { createVisualDemo: () => ({}), VisualReplyCard: "VisualReplyCard" },
    },
    { useCache: false, autoResolveRelative: true },
  );

  const dispose = indexMod.default(client);
  const subrepoEntry = workspacePanels.get(SUBREPO_DIFF_PANEL_ID);
  assert.ok(subrepoEntry, "index.client.tsx 必须注册 subrepo-diff 工作区面板");
  assert.equal(subrepoEntry.id, "subrepo-diff");
  assert.deepEqual(subrepoEntry.title, prismMessages.message("subrepoDiff"));
  assert.equal(subrepoEntry.icon, "<svg/>");
  assert.deepEqual(subrepoEntry.locations, ["workspace"]);
  assert.equal(typeof subrepoEntry.Component, "function");

  const parsedParams = subrepoEntry.params.parse({
    repoPath: "work/paseo-prism",
    focusPath: "work/paseo-prism/server/matter/diff-inspector.ts",
    filesCsv: "server/matter/diff-inspector.ts",
  });
  assert.equal(parsedParams.repoPath, "work/paseo-prism");
  assert.equal(parsedParams.focusPath, "work/paseo-prism/server/matter/diff-inspector.ts");
  assert.equal(parsedParams.filesCsv, "server/matter/diff-inspector.ts");
  assert.throws(() => subrepoEntry.params.parse({ repoPath: 123 }));

  dispose();
  assert.equal(subrepoCleanupCount, 1, "dispose() 必须注销 subrepo-diff 工作区面板");
  clearTranspileCache();
});

// ============================================================================
// 11. resolveWorkspaceFilePath: 全部正/负/安全边界与 5s TTL 缓存
// ============================================================================

test("11. diff-inspector: resolveWorkspaceFilePath 覆盖直接命中、嵌套子仓解析、行/列后缀、安全边界与 5s 缓存", async () => {
  clearWorkspaceFileResolveCache();
  const singleWs = createTempWorkspace("prism-resolve-single-");
  const aggWs = createTempWorkspace("prism-resolve-agg-");
  const outsideWs = createTempWorkspace("prism-resolve-outside-");

  try {
    // 单仓探测与直接命中
    initGitRepo(singleWs.dir, "main");
    writeFileSync(path.join(singleWs.dir, "README.md"), "# single\n", "utf8");
    const singleProbe = matterContracts.boardResolveFileOutputSchema.parse(
      await resolveWorkspaceFilePath({ workspaceCwd: singleWs.dir }),
    );
    assert.equal(singleProbe.hasNestedSubrepos, false);
    assert.equal(singleProbe.found, false);
    assert.equal(singleProbe.workspacePath, null);

    const singleDirect = matterContracts.boardResolveFileOutputSchema.parse(
      await resolveWorkspaceFilePath({ workspaceCwd: singleWs.dir, filePath: "./README.md:12:4" }),
    );
    assert.equal(singleDirect.hasNestedSubrepos, false);
    assert.equal(singleDirect.found, true);
    assert.equal(singleDirect.directHit, true);
    assert.equal(singleDirect.workspacePath, "README.md");
    assert.equal(singleDirect.subrepoPrefix, null);
    assert.equal(singleDirect.lineStart, 12);
    assert.equal(singleDirect.column, 4);

    // 聚合工作区 + 嵌套子仓（work/paseo-prism 与 alpha/other）
    writeFileSync(path.join(aggWs.dir, "ROOT.md"), "# root\n", "utf8");
    const subPrismDir = path.join(aggWs.dir, "work", "paseo-prism");
    mkdirSync(path.join(subPrismDir, ".git"), { recursive: true });
    mkdirSync(path.join(subPrismDir, "client", "matter"), { recursive: true });
    writeFileSync(
      path.join(subPrismDir, "client", "matter", "execution-panel-model.ts"),
      "export const ok = true;\n",
      "utf8",
    );

    const subAlphaDir = path.join(aggWs.dir, "alpha");
    mkdirSync(path.join(subAlphaDir, ".git"), { recursive: true });
    mkdirSync(path.join(subAlphaDir, "client", "matter"), { recursive: true });
    writeFileSync(
      path.join(subAlphaDir, "client", "matter", "execution-panel-model.ts"),
      "export const alpha = true;\n",
      "utf8",
    );
    writeFileSync(path.join(subAlphaDir, "only-in-alpha.ts"), "export const only = 1;\n", "utf8");

    // 外部文件与符号链接越狱准备
    const outsideSecret = path.join(outsideWs.dir, "secret.txt");
    writeFileSync(outsideSecret, "top-secret\n", "utf8");
    symlinkSync(outsideSecret, path.join(aggWs.dir, "root-escape.ts"));
    symlinkSync(outsideSecret, path.join(subPrismDir, "sub-escape.ts"));

    // 探测模式
    const aggProbe = matterContracts.boardResolveFileOutputSchema.parse(
      await resolveWorkspaceFilePath({ workspaceCwd: aggWs.dir }),
    );
    assert.equal(aggProbe.hasNestedSubrepos, true);
    assert.equal(aggProbe.found, false);
    assert.equal(aggProbe.workspacePath, null);

    // 根目录直接命中 + b/ diff 前缀剥离
    const rootHit = await resolveWorkspaceFilePath({
      workspaceCwd: aggWs.dir,
      filePath: "b/ROOT.md#L5C2",
    });
    assert.equal(rootHit.found, true);
    assert.equal(rootHit.directHit, true);
    assert.equal(rootHit.workspacePath, "ROOT.md");
    assert.equal(rootHit.subrepoPrefix, null);
    assert.equal(rootHit.lineStart, 5);
    assert.equal(rootHit.column, 2);

    // 嵌套子仓命中带 :760，且确定性顺序优先 work/*
    const subHitColon = await resolveWorkspaceFilePath({
      workspaceCwd: aggWs.dir,
      filePath: "client/matter/execution-panel-model.ts:760",
    });
    assert.equal(subHitColon.hasNestedSubrepos, true);
    assert.equal(subHitColon.found, true);
    assert.equal(subHitColon.directHit, false);
    assert.equal(
      subHitColon.workspacePath,
      "work/paseo-prism/client/matter/execution-panel-model.ts",
    );
    assert.equal(subHitColon.subrepoPrefix, "work/paseo-prism");
    assert.equal(subHitColon.lineStart, 760);
    assert.equal(subHitColon.column, null);

    // 嵌套子仓命中带 #L10C2 及 a/ 前缀
    const subHitHash = await resolveWorkspaceFilePath({
      workspaceCwd: aggWs.dir,
      filePath: "a/client/matter/execution-panel-model.ts#L10C2",
    });
    assert.equal(subHitHash.found, true);
    assert.equal(subHitHash.directHit, false);
    assert.equal(
      subHitHash.workspacePath,
      "work/paseo-prism/client/matter/execution-panel-model.ts",
    );
    assert.equal(subHitHash.subrepoPrefix, "work/paseo-prism");
    assert.equal(subHitHash.lineStart, 10);
    assert.equal(subHitHash.column, 2);

    // 命中第二顺位子仓 alpha
    const alphaHit = await resolveWorkspaceFilePath({
      workspaceCwd: aggWs.dir,
      filePath: "./only-in-alpha.ts:3:8",
    });
    assert.equal(alphaHit.found, true);
    assert.equal(alphaHit.directHit, false);
    assert.equal(alphaHit.workspacePath, "alpha/only-in-alpha.ts");
    assert.equal(alphaHit.subrepoPrefix, "alpha");
    assert.equal(alphaHit.lineStart, 3);
    assert.equal(alphaHit.column, 8);

    // 仓内绝对路径 -> 自动转为工作区相对路径
    const insideAbsHit = await resolveWorkspaceFilePath({
      workspaceCwd: aggWs.dir,
      filePath: `${path.join(subPrismDir, "client", "matter", "execution-panel-model.ts")}:88`,
    });
    assert.equal(insideAbsHit.found, true);
    assert.equal(insideAbsHit.directHit, true);
    assert.equal(
      insideAbsHit.workspacePath,
      "work/paseo-prism/client/matter/execution-panel-model.ts",
    );
    assert.equal(insideAbsHit.lineStart, 88);

    // 仓外绝对路径 -> 严格拒绝
    const outsideAbsRes = await resolveWorkspaceFilePath({
      workspaceCwd: aggWs.dir,
      filePath: outsideSecret,
    });
    assert.equal(outsideAbsRes.found, false);
    assert.equal(outsideAbsRes.workspacePath, null);

    // 不存在 / 目录 / 空字节 / .. 越狱 / 符号链接越狱 / URL scheme -> 全部严格拒绝
    for (const badPath of [
      "does/not/exist.ts:10",
      "work/paseo-prism",
      "ROOT.md\0.txt",
      "../outside/secret.txt",
      "work/paseo-prism/../../../etc/passwd",
      `${aggWs.dir}/../secret.txt`,
      "root-escape.ts",
      "sub-escape.ts",
      "https://example.com/file.ts",
      "file:///etc/passwd",
    ]) {
      const res = matterContracts.boardResolveFileOutputSchema.parse(
        await resolveWorkspaceFilePath({ workspaceCwd: aggWs.dir, filePath: badPath }),
      );
      assert.equal(res.found, false, `非法或越界路径不应命中: ${badPath}`);
      assert.equal(res.workspacePath, null, `非法或越界路径不得返回 workspacePath: ${badPath}`);
    }

    // 5s TTL 缓存校验：新增子仓在清缓存前使用缓存，清缓存后立即可发现
    const lateSubDir = path.join(aggWs.dir, "work", "late-repo");
    mkdirSync(path.join(lateSubDir, ".git"), { recursive: true });
    writeFileSync(path.join(lateSubDir, "brand-new.ts"), "export const fresh = 1;\n", "utf8");

    const cachedMiss = await resolveWorkspaceFilePath({
      workspaceCwd: aggWs.dir,
      filePath: "brand-new.ts",
    });
    assert.equal(cachedMiss.found, false, "5s TTL 内应命中浅层扫描缓存");

    clearWorkspaceFileResolveCache();
    const refreshedHit = await resolveWorkspaceFilePath({
      workspaceCwd: aggWs.dir,
      filePath: "brand-new.ts:7",
    });
    assert.equal(refreshedHit.found, true);
    assert.equal(refreshedHit.workspacePath, "work/late-repo/brand-new.ts");
    assert.equal(refreshedHit.subrepoPrefix, "work/late-repo");
    assert.equal(refreshedHit.lineStart, 7);
  } finally {
    clearWorkspaceFileResolveCache();
    singleWs.cleanup();
    aggWs.cleanup();
    outsideWs.cleanup();
  }
});

// ============================================================================
// 12. register.ts boardResolveFileRpc handler 集成测试
// ============================================================================

test("12. register.ts boardResolveFileRpc handler: 复用 resolveWorkspaceCwd 解析子仓文件并在缺失/归档工作区安全返回", async () => {
  clearWorkspaceFileResolveCache();
  const ws = createTempWorkspace("prism-rpc-resolve-");
  try {
    const subDir = path.join(ws.dir, "work", "paseo-prism");
    mkdirSync(path.join(subDir, ".git"), { recursive: true });
    mkdirSync(path.join(subDir, "client", "matter"), { recursive: true });
    writeFileSync(
      path.join(subDir, "client", "matter", "execution-panel-model.ts"),
      "export const line760 = true;\n",
      "utf8",
    );

    const handlers = new Map();
    const server = {
      registerSettings() {
        return {
          read: async () => ({ status: "ready", values: { enableOrchestration: true } }),
          subscribe: () => () => {},
        };
      },
      handle(contract, fn) {
        handlers.set(contract.name, fn);
      },
      addHook() {
        return () => {};
      },
      notifications: {
        async send() {
          return { status: "sent", notificationId: "n-resolve" };
        },
      },
    };
    const store = new MatterBoardStore({ persist: false });
    const dispose = registerMatterBoardServer(server, store);

    try {
      const resolveHandler = handlers.get(matterContracts.boardResolveFileRpc.name);
      assert.equal(typeof resolveHandler, "function", "必须注册 matter.board.resolve-file handler");

      const paseoViaRef = {
        workspaces: {
          ref: (id) =>
            id === "ws-home"
              ? {
                  directory: ws.dir,
                  current: () => ({
                    id: "ws-home",
                    workspaceDirectory: ws.dir,
                    workspaceKind: "local",
                  }),
                }
              : id === "ws-archived"
                ? {
                    current: () => ({
                      id: "ws-archived",
                      workspaceDirectory: ws.dir,
                      workspaceKind: "local",
                      archivingAt: "2026-12-29T00:00:00.000Z",
                    }),
                  }
                : null,
          list: async () => ({ entries: [] }),
        },
        agents: {
          list: async () => ({ entries: [] }),
        },
      };

      // 探测模式
      const probeOut = matterContracts.boardResolveFileOutputSchema.parse(
        await resolveHandler({ workspaceId: "ws-home" }, { paseo: paseoViaRef }),
      );
      assert.equal(probeOut.hasNestedSubrepos, true);
      assert.equal(probeOut.found, false);

      // 子仓相对路径解析带 :760
      const resolvedOut = matterContracts.boardResolveFileOutputSchema.parse(
        await resolveHandler(
          { workspaceId: "ws-home", filePath: "client/matter/execution-panel-model.ts:760" },
          { paseo: paseoViaRef },
        ),
      );
      assert.equal(resolvedOut.hasNestedSubrepos, true);
      assert.equal(resolvedOut.found, true);
      assert.equal(resolvedOut.directHit, false);
      assert.equal(
        resolvedOut.workspacePath,
        "work/paseo-prism/client/matter/execution-panel-model.ts",
      );
      assert.equal(resolvedOut.subrepoPrefix, "work/paseo-prism");
      assert.equal(resolvedOut.lineStart, 760);

      // 归档与未知工作区安全返回
      for (const badWsId of ["ws-archived", "ws-missing"]) {
        const missOut = matterContracts.boardResolveFileOutputSchema.parse(
          await resolveHandler(
            { workspaceId: badWsId, filePath: "client/matter/execution-panel-model.ts:760" },
            { paseo: paseoViaRef },
          ),
        );
        assert.equal(missOut.hasNestedSubrepos, false);
        assert.equal(missOut.found, false);
        assert.equal(missOut.workspacePath, null);
      }

      // 无 workspaces.ref 时回退到 agents.list cwd
      const paseoViaAgents = {
        agents: {
          list: async () => ({
            entries: [
              {
                agent: {
                  id: "ag-1",
                  workspaceId: "ws-agent-fallback",
                  cwd: ws.dir,
                  status: "idle",
                  createdAt: "2026-12-29T09:55:00.000Z",
                  updatedAt: "2026-12-29T10:00:00.000Z",
                },
              },
            ],
            pageInfo: { hasMore: false },
          }),
        },
      };
      const fallbackOut = matterContracts.boardResolveFileOutputSchema.parse(
        await resolveHandler(
          {
            workspaceId: "ws-agent-fallback",
            filePath: "client/matter/execution-panel-model.ts#L10C2",
          },
          { paseo: paseoViaAgents },
        ),
      );
      assert.equal(fallbackOut.found, true);
      assert.equal(
        fallbackOut.workspacePath,
        "work/paseo-prism/client/matter/execution-panel-model.ts",
      );
      assert.equal(fallbackOut.lineStart, 10);
      assert.equal(fallbackOut.column, 2);
    } finally {
      dispose();
    }
  } finally {
    clearWorkspaceFileResolveCache();
    ws.cleanup();
  }
});

// ============================================================================
// 13. openSmartWorkspaceFileInMainPane 及看板/完成卡未点 Diff 直接点证据文件解析
// ============================================================================

test("13. openSmartWorkspaceFileInMainPane 与看板/完成卡（Real React 19）未点 Diff 直接点证据文件秒开子仓文件", async () => {
  clearSmartWorkspaceFileResolveCacheForTests();

  // Part A: openSmartWorkspaceFileInMainPane 单元测试（解析 + 10s 缓存 + 跳行 + 回退）
  {
    const opened = [];
    const errors = [];
    const client = {
      workspaceLayout: (wsId) => ({
        open: (target, options) => {
          opened.push({ wsId, target, options });
          return { paneId: "main", tabId: `tab-${opened.length}` };
        },
        explorer: { hide() {}, show() {} },
      }),
    };

    let rpcCalls = 0;
    const resolveFile = async ({ workspaceId, filePath }) => {
      rpcCalls += 1;
      if (filePath?.includes("execution-panel-model.ts")) {
        return {
          hasNestedSubrepos: true,
          found: true,
          directHit: false,
          workspacePath: "work/paseo-prism/client/matter/execution-panel-model.ts",
          subrepoPrefix: "work/paseo-prism",
          lineStart: 760,
          column: null,
        };
      }
      return {
        hasNestedSubrepos: true,
        found: false,
        directHit: false,
        workspacePath: null,
        subrepoPrefix: null,
        lineStart: null,
        column: null,
      };
    };

    const res1 = await openSmartWorkspaceFileInMainPane(client, {
      targetWorkspaceId: "ws-home",
      currentWorkspaceId: "ws-home",
      path: "client/matter/execution-panel-model.ts:760",
      resolveFile,
    });
    assert.equal(res1.ok, true);
    assert.equal(rpcCalls, 1);
    assert.deepEqual(opened.at(-1).target, {
      panelId: "paseo/file",
      params: {
        path: "work/paseo-prism/client/matter/execution-panel-model.ts",
        lineStart: 760,
      },
    });

    // 同文件不同行号应命中 10s 缓存，不再发二次 RPC 且使用最新行号
    const res2 = await openSmartWorkspaceFileInMainPane(client, {
      targetWorkspaceId: "ws-home",
      currentWorkspaceId: "ws-home",
      path: "client/matter/execution-panel-model.ts:42",
      resolveFile,
    });
    assert.equal(res2.ok, true);
    assert.equal(rpcCalls, 1, "同文件二次点击应命中 10s TTL 缓存");
    assert.deepEqual(opened.at(-1).target, {
      panelId: "paseo/file",
      params: {
        path: "work/paseo-prism/client/matter/execution-panel-model.ts",
        lineStart: 42,
      },
    });

    // 未命中时回退原生路径
    await openSmartWorkspaceFileInMainPane(client, {
      targetWorkspaceId: "ws-home",
      currentWorkspaceId: "ws-home",
      path: "missing/file.ts:9",
      resolveFile,
    });
    assert.deepEqual(opened.at(-1).target, {
      panelId: "paseo/file",
      params: { path: "missing/file.ts", lineStart: 9 },
    });

    // RPC 抛错时无感回退原生打开
    await openSmartWorkspaceFileInMainPane(client, {
      targetWorkspaceId: "ws-home",
      currentWorkspaceId: "ws-home",
      path: "src/fallback.ts:5",
      resolveFile: async () => {
        throw new Error("rpc_down");
      },
    });
    assert.deepEqual(opened.at(-1).target, {
      panelId: "paseo/file",
      params: { path: "src/fallback.ts", lineStart: 5 },
    });

    // 非法路径不发 RPC 并触发 onError
    const badRes = await openSmartWorkspaceFileInMainPane(client, {
      targetWorkspaceId: "ws-home",
      path: "../secret.txt",
      resolveFile,
      onError: () => errors.push("err"),
    });
    assert.equal(badRes.ok, false);
    assert.equal(errors.length, 1);
  }

  // Strict React 19 renderer helper
  function createStrictReact19Renderer() {
    const ReactInternals =
      React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const instances = new Map();
    const hookViolations = [];
    let rootElement = null;

    function renderNode(node, pathKey, strictMode) {
      if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
        return node;
      }
      if (Array.isArray(node)) {
        return node.map((child, idx) => renderNode(child, `${pathKey}[${idx}]`, strictMode));
      }
      if (typeof node !== "object" || !("type" in node)) return node;
      const { type, props } = node;
      if (type === React.Fragment) {
        return renderNode(props?.children, `${pathKey}:frag`, strictMode);
      }
      if (type === React.StrictMode) {
        return renderNode(props?.children, `${pathKey}:strict`, true);
      }
      if (type && typeof type === "object" && type.$$typeof === Symbol.for("react.provider")) {
        const prev = type._context._currentValue;
        type._context._currentValue = props.value;
        try {
          return renderNode(props.children, `${pathKey}:prov`, strictMode);
        } finally {
          type._context._currentValue = prev;
        }
      }
      if (type && typeof type === "object" && type.$$typeof === Symbol.for("react.context")) {
        const prev = type._currentValue;
        type._currentValue = props.value;
        try {
          return renderNode(props.children, `${pathKey}:ctx`, strictMode);
        } finally {
          type._currentValue = prev;
        }
      }
      if (type && typeof type === "object" && type.$$typeof === Symbol.for("react.memo")) {
        return renderNode(React.createElement(type.type, props), `${pathKey}:memo`, strictMode);
      }
      if (typeof type === "string") {
        return {
          type,
          props: {
            ...props,
            children: renderNode(props?.children, `${pathKey}/${type}`, strictMode),
          },
        };
      }
      if (typeof type === "function" && type.prototype?.isReactComponent) {
        let entry = instances.get(pathKey);
        if (!entry || entry.type !== type) {
          const inst = new type(props);
          entry = { kind: "class", type, inst };
          instances.set(pathKey, entry);
        } else {
          entry.inst.props = props;
        }
        try {
          return renderNode(entry.inst.render(), `${pathKey}:cls`, strictMode);
        } catch (err) {
          if (typeof type.getDerivedStateFromError === "function") {
            entry.inst.state = {
              ...(entry.inst.state ?? {}),
              ...type.getDerivedStateFromError(err),
            };
          }
          entry.inst.componentDidCatch?.(err, { componentStack: "" });
          return renderNode(entry.inst.render(), `${pathKey}:cls`, strictMode);
        }
      }
      if (typeof type === "function") {
        let entry = instances.get(pathKey);
        const isMount = !entry || entry.type !== type;
        if (isMount) {
          entry = {
            kind: "fn",
            type,
            hooks: [],
            hookTypes: [],
            pendingEffects: [],
            cleanups: new Map(),
          };
          instances.set(pathKey, entry);
        }
        let cursor = 0;
        const renderPass = (isFirstMount, isCommitPass) => {
          cursor = 0;
          if (isCommitPass) {
            entry.pendingEffects = [];
          }
          const recordHook = (kind) => {
            const idx = cursor++;
            if (isFirstMount) {
              entry.hookTypes[idx] = kind;
            } else if (entry.hookTypes[idx] !== kind) {
              hookViolations.push(`${type.name || "Anon"}#${idx}: expected ${entry.hookTypes[idx]}, got ${kind}`);
            }
            return idx;
          };
          const depsChanged = (prev, next) =>
            !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]));
          const dispatcher = {
            useState(initial) {
              const idx = recordHook("useState");
              if (!(idx in entry.hooks)) {
                entry.hooks[idx] = typeof initial === "function" ? initial() : initial;
              }
              const setState = (next) => {
                entry.hooks[idx] = typeof next === "function" ? next(entry.hooks[idx]) : next;
              };
              return [entry.hooks[idx], setState];
            },
            useRef(initial) {
              const idx = recordHook("useRef");
              if (!(idx in entry.hooks)) entry.hooks[idx] = { current: initial };
              return entry.hooks[idx];
            },
            useMemo(factory, deps) {
              const idx = recordHook("useMemo");
              const prev = entry.hooks[idx];
              if (!prev || depsChanged(prev.deps, deps)) {
                entry.hooks[idx] = { value: factory(), deps };
              }
              return entry.hooks[idx].value;
            },
            useCallback(fn, deps) {
              const idx = recordHook("useCallback");
              const prev = entry.hooks[idx];
              if (!prev || depsChanged(prev.deps, deps)) {
                entry.hooks[idx] = { fn, deps };
              }
              return entry.hooks[idx].fn;
            },
            useContext(ctx) {
              recordHook("useContext");
              return ctx._currentValue;
            },
            useEffect(create, deps) {
              const idx = recordHook("useEffect");
              const prev = entry.hooks[idx];
              if (isCommitPass && (!prev || depsChanged(prev.deps, deps))) {
                entry.hooks[idx] = { deps };
                entry.pendingEffects.push({ idx, create });
              }
            },
            useLayoutEffect(create, deps) {
              const idx = recordHook("useLayoutEffect");
              const prev = entry.hooks[idx];
              if (isCommitPass && (!prev || depsChanged(prev.deps, deps))) {
                entry.hooks[idx] = { deps };
                entry.pendingEffects.push({ idx, create });
              }
            },
            useSyncExternalStore(_sub, getSnap) {
              recordHook("useSyncExternalStore");
              return getSnap();
            },
            useId() {
              const idx = recordHook("useId");
              if (!(idx in entry.hooks)) entry.hooks[idx] = `:r${idx}:`;
              return entry.hooks[idx];
            },
          };
          const prevDispatcher = ReactInternals.H;
          ReactInternals.H = dispatcher;
          try {
            return type(props);
          } finally {
            ReactInternals.H = prevDispatcher;
          }
        };

        let output;
        if (strictMode && isMount) {
          renderPass(true, false);
          output = renderPass(false, true);
        } else {
          output = renderPass(isMount, true);
        }
        const tree = renderNode(output, `${pathKey}:${type.name || "fn"}`, strictMode);
        for (const eff of entry.pendingEffects) {
          const prevCleanup = entry.cleanups.get(eff.idx);
          if (typeof prevCleanup === "function") prevCleanup();
          const cleanup = eff.create();
          if (typeof cleanup === "function") entry.cleanups.set(eff.idx, cleanup);
          else entry.cleanups.delete(eff.idx);
        }
        if (strictMode && isMount) {
          for (const eff of entry.pendingEffects) {
            const prevCleanup = entry.cleanups.get(eff.idx);
            if (typeof prevCleanup === "function") prevCleanup();
            const cleanup = eff.create();
            if (typeof cleanup === "function") entry.cleanups.set(eff.idx, cleanup);
            else entry.cleanups.delete(eff.idx);
          }
        }
        return tree;
      }
      return node;
    }

    return {
      hookViolations,
      render(element) {
        rootElement = element;
        return renderNode(React.createElement(React.StrictMode, null, element), "root", false);
      },
      rerender(nextElement = rootElement) {
        rootElement = nextElement;
        return renderNode(React.createElement(React.StrictMode, null, nextElement), "root", false);
      },
      unmount() {
        for (const entry of instances.values()) {
          if (entry.kind === "fn") {
            for (const cleanup of entry.cleanups.values()) {
              if (typeof cleanup === "function") cleanup();
            }
            entry.cleanups.clear();
          }
        }
        instances.clear();
      },
    };
  }

  // Part B: 看板 board-panel.tsx 从未点 Diff，直接点证据文件即解析子仓路径并跳行
  {
    clearTranspileCache();
    const rn = createReactNativeStub({ os: "web" });
    const host = createHostContextStub({ mode: "light", locale: "zh-CN" });
    const openedPanels = [];
    const resolveCalls = [];
    const client = {
      workspaceLayout: (wsId) => ({
        open: (target, options) => {
          openedPanels.push({ wsId, target, options });
          return { paneId: "main", tabId: `tab-${openedPanels.length}` };
        },
        focus: () => {},
        explorer: { hide() {}, show() {} },
      }),
    };
    const snapshot = {
      workspaceId: "ws-home",
      revision: 1,
      viewMode: "all_top_level",
      selectedRootAgentId: null,
      effectiveRootAgentId: null,
      hideDone: false,
      sortMode: "default",
      manualOrder: [],
      rootCandidates: [],
      summary: {
        visibleCount: 1,
        waitingUserCount: 0,
        workingCount: 0,
        reviewCount: 1,
        unreadCount: 0,
        doneCount: 0,
        archivedCount: 0,
        hiddenDoneCount: 0,
        attentionCount: 0,
      },
      matters: [
        {
          agentId: "lead-file-1",
          workspaceId: "ws-home",
          parentAgentId: null,
          rootAgentId: "lead-file-1",
          title: "文件直达测试",
          status: "review",
          stage: "review",
          summary: "已完成改动",
          progress: null,
          needsUserReason: null,
          recommendation: null,
          lastActivityAt: "2026-12-29T10:00:00.000Z",
          lastTurnStartedAt: "2026-12-29T09:59:00.000Z",
          createdAt: "2026-12-29T09:55:00.000Z",
          completedAt: null,
          archivedAt: null,
          agentStatus: "idle",
          archived: false,
          paseoArchived: false,
          hidden: false,
          hasLiveError: false,
          hasUnread: false,
          hasRunningDescendant: false,
          attentions: [],
          subagents: [],
          batchMembers: [],
          executors: [],
          results: [
            {
              resultId: "res-file-1",
              agentId: "lead-file-1",
              workspaceId: "ws-home",
              outcome: "completed",
              headline: "完成",
              finishedAt: "2026-12-29T10:00:00.000Z",
              evidence: {
                changedFiles: ["client/matter/execution-panel-model.ts:760"],
                changedFileCount: 1,
                verificationStatus: "passed",
                testSummary: "npm test passed",
              },
            },
          ],
        },
      ],
    };

    const boardMod = transpileAndLoadModule(
      "client/matter/board-panel.tsx",
      {
        "@getpaseo/plugin": sdk,
        zod: { z },
        react: React,
        "react/jsx-runtime": ReactJsxRuntime,
        "react-native": rn,
        "@getpaseo/plugin/client": {
          ...host.clientModule,
          defineTranslations: (def) => def,
          useRpc: realRpcContext.useRpc,
          useWorkspaceLayout: () => null,
          useAgents: () => [],
        },
        "@getpaseo/plugin/client/ui": host.uiModule,
        "../../shared/matter-contracts": matterContracts,
        "../icons": { companionIcons: {} },
        "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
        "../status/display-prefs": { useSidebarDisplayPrefs: () => ({}) },
        "./board-store": {
          useSharedWorkspaceBoard: () => ({
            snapshot,
            connectionStatus: "live",
            status: "ready",
            error: null,
            retry: () => {},
            driver: null,
          }),
        },
        "./global-inbox-panel": { GlobalInboxPanel: () => null },
        "./global-inbox-store": {
          GlobalInboxDriver: null,
          recordSurfaceHostId: () => {},
          useMultiHostGlobalInbox: () => ({ entries: [], signalVersion: 0 }),
        },
        "./shared-clock": { useSharedSecondClock: () => Date.now() },
      },
      { useCache: false },
    );
    const BoardPanel = boardMod.createMatterBoardPanel(client);
    const rpcInvoke = async (method, input) => {
      if (method === matterContracts.boardResolveFileRpc.name) {
        resolveCalls.push(input);
        return {
          hasNestedSubrepos: true,
          found: true,
          directHit: false,
          workspacePath: "work/paseo-prism/client/matter/execution-panel-model.ts",
          subrepoPrefix: "work/paseo-prism",
          lineStart: 760,
          column: null,
        };
      }
      return { ok: true };
    };
    const renderer = createStrictReact19Renderer();
    try {
      const tree = renderer.render(
        React.createElement(
          realRpcContext.PluginRpcProvider,
          { invoke: rpcInvoke, subscribe: () => () => {} },
          React.createElement(BoardPanel, {
            workspaceId: "ws-home",
            host: { id: "host-1", label: "Local" },
            theme: LIGHT_THEME,
            layout: { compact: false, platform: "web" },
          }),
        ),
      );
      const toggleBtn = findByTestId(tree, "matter-evidence-files-toggle-lead-file-1");
      assert.ok(toggleBtn);
      toggleBtn.props.onPress();
      const expandedTree = renderer.rerender();
      const fileBtn = findByTestId(expandedTree, "matter-evidence-file-lead-file-1-0");
      assert.ok(fileBtn);
      fileBtn.props.onPress();
      await flushMicrotasks(8);

      assert.equal(resolveCalls.length, 1);
      assert.deepEqual(resolveCalls[0], {
        workspaceId: "ws-home",
        filePath: "client/matter/execution-panel-model.ts:760",
      });
      assert.deepEqual(openedPanels.at(-1).target, {
        panelId: "paseo/file",
        params: {
          path: "work/paseo-prism/client/matter/execution-panel-model.ts",
          lineStart: 760,
        },
      });
      assert.deepEqual(renderer.hookViolations, []);
    } finally {
      renderer.unmount();
    }
  }

  // Part C: 完成卡 completion-card.tsx 从未点 Diff，直接点证据文件秒开子仓文件，且无 RPC 时安全回退
  {
    clearTranspileCache();
    const rn = createReactNativeStub({ os: "web" });
    const host = createHostContextStub({ mode: "light", locale: "zh-CN" });
    const openedPanels = [];
    const resolveCalls = [];
    const client = {
      workspaceLayout: (wsId) => ({
        open: (target, options) => {
          openedPanels.push({ wsId, target, options });
          return { paneId: "main", tabId: `tab-${openedPanels.length}` };
        },
        focus: () => {},
        explorer: { hide() {}, show() {} },
      }),
    };
    const completionMod = transpileAndLoadModule(
      "client/matter/completion-card.tsx",
      {
        "@getpaseo/plugin": sdk,
        zod: { z },
        react: React,
        "react/jsx-runtime": ReactJsxRuntime,
        "react-native": rn,
        "@getpaseo/plugin/client": {
          ...host.clientModule,
          defineTranslations: (def) => def,
          useRpc: realRpcContext.useRpc,
          useAgents: () => [],
          useAgent: (_id, select) =>
            select({ id: "root-l0", workspaceId: "ws-home", labels: {} }),
        },
        "@getpaseo/plugin/client/ui": host.uiModule,
        "../../shared/matter-contracts": matterContracts,
        "../icons": { companionIcons: {} },
        "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
        "./board-store": { useCachedWorkspaceBoardSnapshot: () => null },
      },
      { useCache: false },
    );
    const SubagentResultCard = completionMod.createSubagentResultCard(client);
    const item = {
      type: "plugin",
      kind: "subagent-result",
      version: 1,
      data: {
        agentId: "worker-file-1",
        workspaceId: "ws-home",
        matterId: "m-file-1",
        title: "File Worker",
        provider: "codex",
        model: "gpt-5",
        outcome: "completed",
        headline: "Done",
        excerpt: "Updated execution panel model",
        finishedAt: "2026-12-29T10:00:00.000Z",
        evidence: {
          changedFiles: ["client/matter/execution-panel-model.ts:760"],
          changedFileCount: 1,
          verificationStatus: "passed",
          testSummary: "ok",
        },
      },
    };
    const rpcInvoke = async (method, input) => {
      if (method === matterContracts.boardResolveFileRpc.name) {
        resolveCalls.push(input);
        return {
          hasNestedSubrepos: true,
          found: true,
          directHit: false,
          workspacePath: "work/paseo-prism/client/matter/execution-panel-model.ts",
          subrepoPrefix: "work/paseo-prism",
          lineStart: 760,
          column: null,
        };
      }
      return { ok: true };
    };

    const rendererWithRpc = createStrictReact19Renderer();
    try {
      const tree = rendererWithRpc.render(
        React.createElement(
          realRpcContext.PluginRpcProvider,
          { invoke: rpcInvoke, subscribe: () => () => {} },
          React.createElement(SubagentResultCard, {
            agentId: "root-l0",
            item,
            host: { id: "host-1", label: "Local" },
            theme: LIGHT_THEME,
            layout: { compact: false, platform: "web" },
          }),
        ),
      );
      const filesToggle = findByTestId(tree, "matter-completion-evidence-files-toggle-worker-file-1");
      assert.ok(filesToggle);
      filesToggle.props.onPress();
      const expandedTree = rendererWithRpc.rerender();
      const fileBtn = findByTestId(expandedTree, "matter-completion-evidence-file-worker-file-1-0");
      assert.ok(fileBtn);
      fileBtn.props.onPress();
      await flushMicrotasks(8);

      assert.equal(resolveCalls.length, 1);
      assert.deepEqual(openedPanels.at(-1).target, {
        panelId: "paseo/file",
        params: {
          path: "work/paseo-prism/client/matter/execution-panel-model.ts",
          lineStart: 760,
        },
      });
      assert.deepEqual(rendererWithRpc.hookViolations, []);
    } finally {
      rendererWithRpc.unmount();
    }

    // 无 PluginRpcProvider 时 ErrorBoundary 隔离并直接回退原生路径打开
    const rendererNoRpc = createStrictReact19Renderer();
    try {
      const tree = rendererNoRpc.render(
        React.createElement(SubagentResultCard, {
          agentId: "root-l0",
          item,
          host: { id: "host-1", label: "Local" },
          theme: LIGHT_THEME,
          layout: { compact: false, platform: "web" },
        }),
      );
      const filesToggle = findByTestId(tree, "matter-completion-evidence-files-toggle-worker-file-1");
      filesToggle.props.onPress();
      const expandedTree = rendererNoRpc.rerender();
      const fileBtn = findByTestId(expandedTree, "matter-completion-evidence-file-worker-file-1-0");
      fileBtn.props.onPress();
      await flushMicrotasks(4);
      assert.deepEqual(openedPanels.at(-1).target, {
        panelId: "paseo/file",
        params: {
          path: "client/matter/execution-panel-model.ts",
          lineStart: 760,
        },
      });
      assert.deepEqual(rendererNoRpc.hookViolations, []);
    } finally {
      rendererNoRpc.unmount();
    }
  }

  clearTranspileCache();
});

// ============================================================================
// 14. subrepo-file-link.ts 桥接单测（单仓零介入、多仓拦截跳行、外链放行、未找到 bypass 重放）
// ============================================================================

test("14. host-compat/subrepo-file-link: 候选提取、单仓零侵入、多仓拦截跳行、外链放行与未找到 bypass 重放", async () => {
  function createMockDom() {
    const captureListeners = new Set();
    const nativeClicks = [];
    const elementsById = new Map();

    function makeEl(tagName, attrsObj = {}, textContent = "") {
      const attrs = new Map(Object.entries(attrsObj));
      const el = {
        nodeType: 1,
        tagName: tagName.toUpperCase(),
        textContent,
        parentElement: null,
        children: [],
        isConnected: true,
        get id() {
          return attrs.get("id") ?? "";
        },
        getAttribute(name) {
          return attrs.has(name) ? attrs.get(name) : null;
        },
        setAttribute(name, val) {
          const str = String(val);
          attrs.set(name, str);
          if (name === "id" && str) {
            elementsById.set(str, el);
          }
        },
        appendChild(child) {
          child.parentElement = el;
          el.children.push(child);
          return child;
        },
        matches(selector) {
          for (const part of selector.split(",").map((s) => s.trim())) {
            if (part === "a" && el.tagName === "A") return true;
            if (part.startsWith("[") && part.endsWith("]")) {
              const inner = part.slice(1, -1);
              const eq = inner.indexOf("=");
              if (eq === -1) {
                if (attrs.has(inner)) return true;
              } else {
                const key = inner.slice(0, eq);
                const expected = inner.slice(eq + 1).replace(/^['"]|['"]$/g, "");
                if (attrs.get(key) === expected) return true;
              }
            } else if (el.tagName.toLowerCase() === part.toLowerCase()) {
              return true;
            }
          }
          return false;
        },
        closest(selector) {
          let cur = el;
          while (cur) {
            if (cur.matches(selector)) return cur;
            cur = cur.parentElement;
          }
          return null;
        },
        click() {
          const replayEvent = createClickEvent(el);
          dispatchClick(replayEvent);
        },
      };
      if (attrs.get("id")) {
        elementsById.set(attrs.get("id"), el);
      }
      return el;
    }

    function createClickEvent(target, extra = {}) {
      const ev = {
        target,
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        defaultPrevented: false,
        stopped: false,
        stoppedImmediate: false,
        preventDefault() {
          ev.defaultPrevented = true;
        },
        stopPropagation() {
          ev.stopped = true;
        },
        stopImmediatePropagation() {
          ev.stoppedImmediate = true;
        },
        ...extra,
      };
      return ev;
    }

    function dispatchClick(event) {
      for (const listener of [...captureListeners]) {
        listener(event);
        if (event.stoppedImmediate) break;
      }
      if (!event.defaultPrevented && !event.stopped) {
        nativeClicks.push(event.target);
      }
      return event;
    }

    const doc = {
      getElementById(id) {
        return elementsById.get(id) ?? null;
      },
      addEventListener(type, fn, capture) {
        if (type === "click" && capture === true) captureListeners.add(fn);
      },
      removeEventListener(type, fn, capture) {
        if (type === "click" && capture === true) captureListeners.delete(fn);
      },
      listenerCount: () => captureListeners.size,
    };

    const chatScroll = makeEl("div", { "data-testid": "agent-chat-scroll" });
    const outsideArea = makeEl("div", { "data-testid": "sidebar-area" });
    return { doc, chatScroll, outsideArea, makeEl, createClickEvent, dispatchClick, nativeClicks };
  }

  // 14.1 extractChatFileLinkCandidate 纯函数测试
  {
    const { makeEl } = createMockDom();
    assert.equal(
      extractChatFileLinkCandidate(
        makeEl("a", {
          "data-paseo-markdown-recognized-link": "true",
          href: "client/matter/execution-panel-model.ts:760",
        }),
      ),
      "client/matter/execution-panel-model.ts:760",
    );
    assert.equal(
      extractChatFileLinkCandidate(
        makeEl(
          "a",
          { "data-paseo-markdown-recognized-link": "true" },
          "client/matter/open-agent.ts#L10C2",
        ),
      ),
      "client/matter/open-agent.ts#L10C2",
    );
    assert.equal(
      extractChatFileLinkCandidate(makeEl("a", { href: "./README.md#L12" })),
      "./README.md#L12",
    );
    for (const skippedHref of [
      "https://github.com/org/repo",
      "http://localhost:3000/file.ts",
      "mailto:test@example.com",
      "#heading-anchor",
      "javascript:void(0)",
      "data:text/plain,hello",
      "/workspaces/ws-1",
      "../../etc/passwd",
    ]) {
      assert.equal(
        extractChatFileLinkCandidate(makeEl("a", { href: skippedHref })),
        null,
        `必须跳过 ${skippedHref}`,
      );
    }
    assert.equal(
      extractChatFileLinkCandidate(
        makeEl("a", {
          "data-paseo-markdown-recognized-link": "true",
          href: "https://example.com/doc",
        }),
      ),
      null,
    );
  }

  // 14.2 单仓（hasNestedSubrepos: false）零侵入红线
  {
    const { doc, chatScroll, makeEl, createClickEvent, dispatchClick, nativeClicks } =
      createMockDom();
    const markerSingle = makeEl("div", { id: "marker-single-14" });
    chatScroll.appendChild(markerSingle);
    const link = makeEl("a", {
      "data-paseo-markdown-recognized-link": "true",
      href: "src/app.ts:10",
    });
    chatScroll.appendChild(link);
    const rpcCalls = [];
    const opened = [];
    const handle = acquireSubrepoChatFileLinkBridge({
      workspaceId: "ws-single",
      markerId: "marker-single-14",
      doc,
      resolveFile: async (input) => {
        rpcCalls.push(input);
        return {
          hasNestedSubrepos: false,
          found: false,
          directHit: false,
          workspacePath: null,
          subrepoPrefix: null,
          lineStart: null,
          column: null,
        };
      },
      openFile: (input) => {
        opened.push(input);
        return { ok: true };
      },
    });
    assert.equal(await handle.ready, false);
    assert.equal(rpcCalls.length, 1, "仅应探测一次 workspace");

    const ev = dispatchClick(createClickEvent(link));
    assert.equal(ev.defaultPrevented, false, "单仓不得 preventDefault");
    assert.equal(ev.stopped, false, "单仓不得 stopPropagation");
    assert.equal(rpcCalls.length, 1, "单仓点击不得发起解析 RPC");
    assert.equal(opened.length, 0);
    assert.deepEqual(nativeClicks, [link]);
    handle.release();
    assert.equal(doc.listenerCount(), 0);
    resetSubrepoChatFileLinkCacheForTests(doc);
  }

  // 14.3 多仓（hasNestedSubrepos: true）：拦截解析并跳行、外链/修饰键/流外放行、未找到 bypass 重放与 30s 探测缓存复用
  {
    const { doc, chatScroll, outsideArea, makeEl, createClickEvent, dispatchClick, nativeClicks } =
      createMockDom();
    const markerMulti1 = makeEl("div", { id: "marker-multi-14-a" });
    const markerMulti2 = makeEl("div", { id: "marker-multi-14-b" });
    chatScroll.appendChild(markerMulti1);
    chatScroll.appendChild(markerMulti2);
    const recognizedLink = makeEl("a", {
      "data-paseo-markdown-recognized-link": "true",
      href: "client/matter/execution-panel-model.ts:760",
    });
    const innerCode = makeEl("code", {}, "client/matter/execution-panel-model.ts:760");
    recognizedLink.appendChild(innerCode);
    const plainRelativeLink = makeEl("a", { href: "server/matter/diff-inspector.ts#L10C2" });
    const externalLink = makeEl("a", { href: "https://example.com/guide" });
    const missingLink = makeEl("a", {
      "data-paseo-markdown-recognized-link": "true",
      href: "does/not/exist.ts:99",
    });
    const outsideLink = makeEl("a", {
      "data-paseo-markdown-recognized-link": "true",
      href: "client/matter/execution-panel-model.ts:760",
    });
    chatScroll.appendChild(recognizedLink);
    chatScroll.appendChild(plainRelativeLink);
    chatScroll.appendChild(externalLink);
    chatScroll.appendChild(missingLink);
    outsideArea.appendChild(outsideLink);

    const probeCalls = [];
    const resolveCalls = [];
    const opened = [];
    const resolveFile = async ({ workspaceId, filePath }) => {
      if (!filePath) {
        probeCalls.push(workspaceId);
        return {
          hasNestedSubrepos: true,
          found: false,
          directHit: false,
          workspacePath: null,
          subrepoPrefix: null,
          lineStart: null,
          column: null,
        };
      }
      resolveCalls.push({ workspaceId, filePath });
      if (filePath.includes("execution-panel-model.ts")) {
        return {
          hasNestedSubrepos: true,
          found: true,
          directHit: false,
          workspacePath: "work/paseo-prism/client/matter/execution-panel-model.ts",
          subrepoPrefix: "work/paseo-prism",
          lineStart: 760,
          column: null,
        };
      }
      if (filePath.includes("diff-inspector.ts")) {
        return {
          hasNestedSubrepos: true,
          found: true,
          directHit: false,
          workspacePath: "work/paseo-prism/server/matter/diff-inspector.ts",
          subrepoPrefix: "work/paseo-prism",
          lineStart: 10,
          column: 2,
        };
      }
      return {
        hasNestedSubrepos: true,
        found: false,
        directHit: false,
        workspacePath: null,
        subrepoPrefix: null,
        lineStart: null,
        column: null,
      };
    };

    const handle1 = acquireSubrepoChatFileLinkBridge({
      workspaceId: "ws-home",
      markerId: "marker-multi-14-a",
      doc,
      resolveFile,
      openFile: (input) => {
        opened.push(input);
        return { ok: true };
      },
    });
    const release2 = installSubrepoChatFileLinkBridge({
      workspaceId: "ws-home",
      markerId: "marker-multi-14-b",
      doc,
      resolveFile,
      openFile: (input) => {
        opened.push(input);
        return { ok: true };
      },
    });
    assert.equal(await handle1.ready, true);
    assert.equal(probeCalls.length, 1, "同工作区多消费者应共享 30s 探测缓存且只挂 1 个监听器");
    assert.equal(doc.listenerCount(), 1);

    // 点击嵌套子节点 <code> 内的已识别文件芯片 -> 拦截并打开子仓路径跳行 760
    const evRecognized = dispatchClick(createClickEvent(innerCode));
    assert.equal(evRecognized.defaultPrevented, true);
    assert.equal(evRecognized.stopped, true);
    assert.equal(evRecognized.stoppedImmediate, true);
    await flushMicrotasks(6);
    assert.deepEqual(opened[0], {
      workspaceId: "ws-home",
      path: "work/paseo-prism/client/matter/execution-panel-model.ts",
      lineStart: 760,
    });

    // 点击局部相对路径 a[href] -> 拦截并打开跳行 10
    const evPlain = dispatchClick(createClickEvent(plainRelativeLink));
    assert.equal(evPlain.defaultPrevented, true);
    await flushMicrotasks(6);
    assert.deepEqual(opened[1], {
      workspaceId: "ws-home",
      path: "work/paseo-prism/server/matter/diff-inspector.ts",
      lineStart: 10,
    });

    // 外链 / 修饰键 / 非主按钮 / 聊天流外 -> 全部放行
    const evExt = dispatchClick(createClickEvent(externalLink));
    assert.equal(evExt.defaultPrevented, false);
    const evMeta = dispatchClick(createClickEvent(recognizedLink, { metaKey: true }));
    assert.equal(evMeta.defaultPrevented, false);
    const evMidBtn = dispatchClick(createClickEvent(recognizedLink, { button: 1 }));
    assert.equal(evMidBtn.defaultPrevented, false);
    const evOutside = dispatchClick(createClickEvent(outsideLink));
    assert.equal(evOutside.defaultPrevented, false);
    assert.equal(nativeClicks.length, 4);

    // 未找到 -> bypass 重放一次原生 click，完整保留 Paseo 原生未找到提示且不死循环
    const evMiss = dispatchClick(createClickEvent(missingLink));
    assert.equal(evMiss.defaultPrevented, true);
    await flushMicrotasks(6);
    assert.equal(nativeClicks.length, 5);
    assert.equal(nativeClicks[4], missingLink);
    assert.equal(opened.length, 2);

    // 依次释放 2 个消费者后完全卸载 capture 监听器
    handle1.release();
    assert.equal(doc.listenerCount(), 1, "还有活跃消费者时保持监听");
    release2();
    assert.equal(doc.listenerCount(), 0, "最后一个消费者释放后清理监听器");
    resetSubrepoChatFileLinkCacheForTests(doc);
  }
});

// ============================================================================
// 15. ChatTypographyBridge: Real React 19 下 Web 端挂载桥接、原生跳过与无 RPC 隔离
// ============================================================================

test("15. ChatTypographyBridge: Real React 19 下 Web 端绑定 boardResolveFileRpc 桥接，iOS 跳过且无 Provider 不崩溃", async () => {
  clearTranspileCache();
  const acquiredCalls = [];
  const releasedCalls = [];
  const openedFiles = [];
  const rpcCalls = [];

  const host = createHostContextStub({
    settingsState: {
      status: "ready",
      values: {
        enableCompanion: true,
        enableSelectionBar: true,
        enableMatterBoard: true,
        chatTypographyEnabled: true,
        chatTypographyDensity: "efficient",
      },
    },
  });
  const bridgeMod = transpileAndLoadModule(
    "client/chat-typography-bridge.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: React,
      "react-native": { View: "View" },
      "@getpaseo/plugin/client": {
        ...host.clientModule,
        useRpc: realRpcContext.useRpc,
        useAgent: (id, select) =>
          id === "ag-main" ? select({ id: "ag-main", workspaceId: "ws-home" }) : null,
      },
      "./host-compat": {
        acquireChatTypographyConsumer: () => ({ update: () => true, release: () => {} }),
        acquireSubrepoChatFileLinkBridge: (opts) => {
          acquiredCalls.push(opts);
          return {
            ready: Promise.resolve(true),
            isActive: () => true,
            release: () => releasedCalls.push(opts.workspaceId),
          };
        },
      },
    },
    { useCache: false },
  );

  const client = {
    workspaceLayout: (wsId) => ({
      open: (target, options) => {
        openedFiles.push({ wsId, target, options });
        return { paneId: "main", tabId: "tab-1" };
      },
      explorer: { hide() {}, show() {} },
    }),
  };

  const rpcInvoke = async (method, input) => {
    rpcCalls.push({ method, input });
    return {
      hasNestedSubrepos: true,
      found: true,
      directHit: false,
      workspacePath: "work/paseo-prism/client/matter/execution-panel-model.ts",
      subrepoPrefix: "work/paseo-prism",
      lineStart: 760,
      column: null,
    };
  };

  // Minimal real React 19 renderer for ChatTypographyBridge
  const ReactInternals =
    React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  function mountReactTree(element) {
    const cleanups = [];
    let nextReactId = 0;
    function render(node) {
      if (node == null || typeof node !== "object" || !("type" in node)) return node;
      const { type, props } = node;
      if (type && typeof type === "object" && type.$$typeof === Symbol.for("react.provider")) {
        const prev = type._context._currentValue;
        type._context._currentValue = props.value;
        try {
          return render(props.children);
        } finally {
          type._context._currentValue = prev;
        }
      }
      if (type && typeof type === "object" && type.$$typeof === Symbol.for("react.context")) {
        const prev = type._currentValue;
        type._currentValue = props.value;
        try {
          return render(props.children);
        } finally {
          type._currentValue = prev;
        }
      }
      if (typeof type === "function" && type.prototype?.isReactComponent) {
        const inst = new type(props);
        try {
          return render(inst.render());
        } catch (err) {
          if (typeof type.getDerivedStateFromError === "function") {
            inst.state = { ...(inst.state ?? {}), ...type.getDerivedStateFromError(err) };
          }
          inst.componentDidCatch?.(err, { componentStack: "" });
          return render(inst.render());
        }
      }
      if (typeof type === "function") {
        const pendingEffects = [];
        const dispatcher = {
          useState: (init) => [typeof init === "function" ? init() : init, () => {}],
          useRef: (init) => ({ current: init }),
          useMemo: (f) => f(),
          useCallback: (f) => f,
          useId: () => `:r${++nextReactId}:`,
          useContext: (ctx) => ctx._currentValue,
          useEffect: (create) => pendingEffects.push(create),
          useLayoutEffect: (create) => pendingEffects.push(create),
          useSyncExternalStore: (_sub, snap) => snap(),
        };
        const prev = ReactInternals.H;
        ReactInternals.H = dispatcher;
        let out;
        try {
          out = type(props);
        } finally {
          ReactInternals.H = prev;
        }
        const rendered = render(out);
        for (const create of pendingEffects) {
          const cleanup = create();
          if (typeof cleanup === "function") cleanups.push(cleanup);
        }
        return rendered;
      }
      return node;
    }
    const tree = render(element);
    return {
      tree,
      unmount() {
        for (const fn of cleanups.reverse()) fn();
      },
    };
  }

  // Web 端有 PluginRpcProvider -> 绑定桥接并能调用 resolveFile + openFile
  const mountedWeb = mountReactTree(
    React.createElement(
      realRpcContext.PluginRpcProvider,
      { invoke: rpcInvoke, subscribe: () => () => {} },
      React.createElement(bridgeMod.ChatTypographyBridge, {
        agentId: "ag-main",
        layout: { platform: "web", compact: false },
        client,
        resolveFileContract: matterContracts.boardResolveFileRpc,
        openWorkspaceFile: openWorkspaceFileInMainPane,
      }),
    ),
  );
  assert.equal(acquiredCalls.length, 1);
  assert.equal(acquiredCalls[0].workspaceId, "ws-home");
  assert.match(acquiredCalls[0].markerId, /^paseo-prism-subrepo-anchor-[a-zA-Z0-9_-]+$/);
  assert.equal(mountedWeb.tree?.type, "View");
  assert.equal(mountedWeb.tree?.props?.nativeID, acquiredCalls[0].markerId);
  assert.deepEqual(mountedWeb.tree?.props?.style, { width: 0, height: 0, overflow: "hidden" });
  const resolved = await acquiredCalls[0].resolveFile({
    workspaceId: "ws-home",
    filePath: "client/matter/execution-panel-model.ts:760",
  });
  assert.equal(resolved.found, true);
  assert.equal(rpcCalls[0].method, matterContracts.boardResolveFileRpc.name);
  const openRes = acquiredCalls[0].openFile({
    workspaceId: "ws-home",
    path: resolved.workspacePath,
    lineStart: resolved.lineStart,
  });
  assert.equal(openRes?.ok, true);
  assert.deepEqual(openedFiles[0].target, {
    panelId: "paseo/file",
    params: {
      path: "work/paseo-prism/client/matter/execution-panel-model.ts",
      lineStart: 760,
    },
  });
  mountedWeb.unmount();
  assert.deepEqual(releasedCalls, ["ws-home"]);

  // iOS 原生端返回 null 且不挂载桥接
  const mountedIos = mountReactTree(
    React.createElement(
      realRpcContext.PluginRpcProvider,
      { invoke: rpcInvoke, subscribe: () => () => {} },
      React.createElement(bridgeMod.ChatTypographyBridge, {
        agentId: "ag-main",
        layout: { platform: "ios", compact: true },
        client,
        resolveFileContract: matterContracts.boardResolveFileRpc,
        openWorkspaceFile: openWorkspaceFileInMainPane,
      }),
    ),
  );
  assert.equal(mountedIos.tree, null);
  assert.equal(acquiredCalls.length, 1);
  mountedIos.unmount();

  // 缺少 PluginRpcProvider 时 ErrorBoundary 安全隔离，不抛出异常
  const mountedNoProvider = mountReactTree(
    React.createElement(bridgeMod.ChatTypographyBridge, {
      agentId: "ag-main",
      layout: { platform: "web", compact: false },
      client,
      resolveFileContract: matterContracts.boardResolveFileRpc,
      openWorkspaceFile: openWorkspaceFileInMainPane,
    }),
  );
  assert.equal(mountedNoProvider.tree, null);
  assert.equal(acquiredCalls.length, 1);
  mountedNoProvider.unmount();

  clearTranspileCache();
});

const SHARED_REACT_INTERNALS = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

function createStrictReact19Renderer() {
  const REACT_INTERNALS = SHARED_REACT_INTERNALS;
    const fibers = new Map();
    const hookViolations = [];
    let activeFiber = null;
    let pendingLayout = [];
    let pendingPassive = [];
    let rootEl = null;
    const depsEq = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
    const nextSlot = (kind) => {
      const idx = activeFiber.hookIdx++;
      activeFiber.passHookKinds.push(kind);
      if (activeFiber.hookKinds !== null && activeFiber.hookKinds[idx] !== kind) {
        hookViolations.push(`${activeFiber.key} hook#${idx}: ${activeFiber.hookKinds[idx]} -> ${kind}`);
      }
      return idx;
    };
    const dispatcher = {
      readContext: (ctx) => ctx._currentValue,
      useContext: (ctx) => ctx._currentValue,
      useState(init) {
        const idx = nextSlot("useState");
        const fiber = activeFiber;
        if (!(idx in fiber.hooks)) {
          fiber.hooks[idx] = { value: typeof init === "function" ? init() : init };
        }
        const slot = fiber.hooks[idx];
        return [
          slot.value,
          (next) => {
            slot.value = typeof next === "function" ? next(slot.value) : next;
          },
        ];
      },
      useReducer(reducer, initialArg, init) {
        const idx = nextSlot("useReducer");
        const fiber = activeFiber;
        if (!(idx in fiber.hooks)) {
          fiber.hooks[idx] = { value: init ? init(initialArg) : initialArg };
        }
        const slot = fiber.hooks[idx];
        return [
          slot.value,
          (action) => {
            slot.value = reducer(slot.value, action);
          },
        ];
      },
      useRef(init) {
        const idx = nextSlot("useRef");
        const fiber = activeFiber;
        if (!(idx in fiber.hooks)) fiber.hooks[idx] = { current: init };
        return fiber.hooks[idx];
      },
      useMemo(factory, deps) {
        const idx = nextSlot("useMemo");
        const fiber = activeFiber;
        const prev = fiber.hooks[idx];
        if (!prev || !depsEq(prev.deps, deps)) {
          fiber.hooks[idx] = { value: factory(), deps };
        }
        return fiber.hooks[idx].value;
      },
      useCallback(fn, deps) {
        const idx = nextSlot("useCallback");
        const fiber = activeFiber;
        const prev = fiber.hooks[idx];
        if (!prev || !depsEq(prev.deps, deps)) {
          fiber.hooks[idx] = { value: fn, deps };
        }
        return fiber.hooks[idx].value;
      },
      useLayoutEffect(create, deps) {
        const idx = nextSlot("useLayoutEffect");
        const fiber = activeFiber;
        const prev = fiber.hooks[idx];
        if (!prev || deps === undefined || !depsEq(prev.deps, deps)) {
          const isMount = !prev;
          fiber.hooks[idx] = { deps, cleanup: prev?.cleanup };
          pendingLayout.push(() => {
            fiber.hooks[idx].cleanup?.();
            const c1 = create();
            if (isMount) {
              if (typeof c1 === "function") c1();
              const c2 = create();
              fiber.hooks[idx].cleanup = typeof c2 === "function" ? c2 : undefined;
            } else {
              fiber.hooks[idx].cleanup = typeof c1 === "function" ? c1 : undefined;
            }
          });
        }
      },
      useEffect(create, deps) {
        const idx = nextSlot("useEffect");
        const fiber = activeFiber;
        const prev = fiber.hooks[idx];
        if (!prev || deps === undefined || !depsEq(prev.deps, deps)) {
          const isMount = !prev;
          fiber.hooks[idx] = { deps, cleanup: prev?.cleanup };
          pendingPassive.push(() => {
            fiber.hooks[idx].cleanup?.();
            const c1 = create();
            if (isMount) {
              if (typeof c1 === "function") c1();
              const c2 = create();
              fiber.hooks[idx].cleanup = typeof c2 === "function" ? c2 : undefined;
            } else {
              fiber.hooks[idx].cleanup = typeof c1 === "function" ? c1 : undefined;
            }
          });
        }
      },
      useId() {
        const idx = nextSlot("useId");
        const fiber = activeFiber;
        if (!(idx in fiber.hooks)) fiber.hooks[idx] = `id-${fiber.key}-${idx}`;
        return fiber.hooks[idx];
      },
      useSyncExternalStore(subscribe, getSnapshot) {
        const idx = nextSlot("useSyncExternalStore");
        const fiber = activeFiber;
        if (!(idx in fiber.hooks)) {
          const unsub = subscribe(() => {});
          fiber.hooks[idx] = { cleanup: unsub };
        }
        return getSnapshot();
      },
    };

    function renderNode(node, pathKey, visited) {
      if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
        return node;
      }
      if (Array.isArray(node)) {
        return node.map((child, idx) => renderNode(child, `${pathKey}[${child?.key ?? idx}]`, visited));
      }
      if (typeof node !== "object" || !("type" in node)) return node;
      const { type, props } = node;
      if (type === React.Fragment) {
        return renderNode(props?.children, `${pathKey}.frag`, visited);
      }
      if (typeof type === "object" && type !== null && type.$$typeof === Symbol.for("react.memo")) {
        return renderNode({ ...node, type: type.type }, `${pathKey}.memo`, visited);
      }
      if (typeof type === "object" && type !== null && (type.$$typeof === Symbol.for("react.context") || type.$$typeof === Symbol.for("react.provider"))) {
        const ctx = type.$$typeof === Symbol.for("react.provider") ? type._context : type;
        const prev = ctx._currentValue;
        ctx._currentValue = props.value;
        try {
          return renderNode(props.children, `${pathKey}.ctx`, visited);
        } finally {
          ctx._currentValue = prev;
        }
      }
      if (typeof type === "function" && type.prototype?.isReactComponent) {
        const key = `${pathKey}:${type.name || "Class"}`;
        visited.add(key);
        let fiber = fibers.get(key);
        if (!fiber) {
          const inst = new type(props);
          fiber = { key, isClass: true, inst };
          fibers.set(key, fiber);
        } else {
          fiber.inst.props = props;
        }
        try {
          return renderNode(fiber.inst.render(), `${key}>`, visited);
        } catch (err) {
          if (typeof type.getDerivedStateFromError === "function") {
            fiber.inst.state = { ...fiber.inst.state, ...type.getDerivedStateFromError(err) };
          }
          fiber.inst.componentDidCatch?.(err, { componentStack: key });
          return renderNode(fiber.inst.render(), `${key}>err`, visited);
        }
      }
      if (typeof type === "function") {
        const key = `${pathKey}:${type.name || "Fn"}`;
        visited.add(key);
        let fiber = fibers.get(key);
        if (!fiber) {
          fiber = { key, isClass: false, hooks: [], hookKinds: null };
          fibers.set(key, fiber);
        }
        fiber.hookIdx = 0;
        fiber.passHookKinds = [];
        const prevFiber = activeFiber;
        const prevDisp = REACT_INTERNALS.H;
        activeFiber = fiber;
        REACT_INTERNALS.H = dispatcher;
        let out;
        try {
          out = type(props);
        } finally {
          activeFiber = prevFiber;
          REACT_INTERNALS.H = prevDisp;
        }
        if (fiber.hookKinds === null) fiber.hookKinds = fiber.passHookKinds;
        return renderNode(out, `${key}>`, visited);
      }
      const nextProps =
        props && "children" in props
          ? { ...props, children: renderNode(props.children, `${pathKey}:${String(type)}`, visited) }
          : props;
      return { ...node, props: nextProps };
    }

    function commit(el) {
      rootEl = el;
      pendingLayout = [];
      pendingPassive = [];
      const visited = new Set();
      const tree = renderNode(el, "root", visited);
      for (const [key, fiber] of [...fibers.entries()]) {
        if (!visited.has(key)) {
          if (!fiber.isClass) {
            for (const slot of fiber.hooks) slot?.cleanup?.();
          }
          fibers.delete(key);
        }
      }
      for (const run of pendingLayout) run();
      for (const run of pendingPassive) run();
      return tree;
    }

    return {
      render: commit,
      rerender: () => commit(rootEl),
      hookViolations,
      unmount() {
        for (const fiber of fibers.values()) {
          if (!fiber.isClass) {
            for (const slot of fiber.hooks) slot?.cleanup?.();
          }
        }
        fibers.clear();
      },
    };
  }

test("10. board-panel.tsx: Real React 19 StrictMode 下可选绑定 boardInspectDiffRpc、智能 Diff 路由与 resolvedFiles 路径归一化及无 RPC 原生回退", async () => {
  clearTranspileCache();

  const cardWithEvidence = {
    matterId: "mtr-diff-1",
    agentId: "lead-diff-1",
    workspaceId: "ws-home",
    title: "子仓 Diff 联调",
    status: "review",
    effectiveRootAgentId: "root-l0",
    parentAgentId: "root-l0",
    isPeerWorkerGroup: false,
    needsUser: false,
    needsUserReason: null,
    recommendation: null,
    summary: "已完成子仓 Diff 模块开发",
    summarySource: "explicit",
    reportedStatus: "review",
    agentStatus: "idle",
    archived: false,
    paseoArchived: false,
    hidden: false,
    hasRunningDescendant: false,
    hasLiveError: false,
    hasUnread: false,
    attentionKind: "review",
    updatedAt: "2026-12-29T09:10:00.000Z",
    createdAt: "2026-12-29T09:00:00.000Z",
    statusChangedAt: "2026-12-29T09:10:00.000Z",
    completedAt: null,
    archivedAt: null,
    resolutionToken: "tok-1",
    attentions: [],
    subagents: [],
    batchMembers: [],
    executors: [],
    results: [
      {
        resultId: "res-1",
        matterId: "mtr-diff-1",
        batchId: "b-1",
        agentId: "lead-diff-1",
        workspaceId: "ws-home",
        title: "子仓 Diff 联调",
        provider: "codex",
        model: null,
        outcome: "completed",
        headline: "完成",
        excerpt: "完成",
        durationMs: 1200,
        finishedAt: "2026-12-29T09:10:00.000Z",
        evidence: {
          changedFiles: ["server/matter/diff-inspector.ts", "server/matter/diff-inspector.ts:42"],
          commands: ["npm test"],
          testSummary: "All passed",
          verificationStatus: "passed",
        },
      },
    ],
    acceptance: {
      totalExecutorCount: 1,
      completedExecutorCount: 1,
      failedExecutorCount: 0,
      runningExecutorCount: 0,
      pendingPermissionCount: 0,
      returnedCount: 0,
      changedFileCount: 1,
      verificationStatus: "passed",
      readyForAcceptance: true,
    },
  };

  const boardSnapshot = {
    workspaceId: "ws-home",
    updatedAt: "2026-12-29T09:10:00.000Z",
    revision: 1,
    viewMode: "all",
    selectedRootAgentId: null,
    effectiveRootAgentId: "root-l0",
    effectiveRootTitle: "L0",
    sortMode: "status",
    manualOrder: [],
    rootFilter: "all",
    rootCandidates: [{ agentId: "root-l0", title: "L0", workspaceId: "ws-home", active: true }],
    summary: {
      visibleCount: 1,
      waitingUserCount: 0,
      workingCount: 0,
      reviewCount: 1,
      unreadCount: 0,
      doneCount: 0,
      archivedCount: 0,
      hiddenDoneCount: 0,
      attentionCount: 0,
    },
    matters: [cardWithEvidence],
  };

  function buildBoardPanelHarness({ throwOnInspectUseRpc }) {
    const rn = createReactNativeStub({ os: "ios" });
    const host = createHostContextStub({ locale: "zh-CN" });
    const openedPanels = [];
    const inspectCalls = [];
    const client = {
      workspaceLayout: (wsId) => ({
        open: (target, options) => {
          openedPanels.push({ wsId, target, options });
          return { paneId: "main", tabId: `tab-${openedPanels.length}` };
        },
        focus: () => {},
        explorer: { hide() {}, show() {} },
      }),
      composers: () => [],
    };
    const customUseRpc = (contract) => {
      if (throwOnInspectUseRpc && contract?.name === matterContracts.boardInspectDiffRpc.name) {
        throw new Error("RPC contract not registered on older host");
      }
      return realRpcContext.useRpc(contract);
    };
    const boardMod = transpileAndLoadModule(
      "client/matter/board-panel.tsx",
      {
        "@getpaseo/plugin": sdk,
        zod: { z },
        react: React,
        "react/jsx-runtime": ReactJsxRuntime,
        "react-native": rn,
        "@getpaseo/plugin/client": {
          ...host.clientModule,
          defineTranslations: (def) => def,
          useRpc: customUseRpc,
          useAgents: () => [],
          useAgent: () => null,
          useWorkspaces: () => [{ id: "ws-home", name: "Home Repo" }],
          useWorkspaceLayout: (_wsId, sel) => (typeof sel === "function" ? sel({ panes: [], focusedTabId: null }) : null),
          useSubscription: () => ({ data: undefined, status: "connected", error: null }),
        },
        "@getpaseo/plugin/client/ui": host.uiModule,
        "../../shared/matter-contracts": matterContracts,
        "../icons": { companionIcons: {} },
        "../settings": { useCompanionPreferences: () => ({ enableMatterBoard: true }) },
        "./board-store": {
          useSharedWorkspaceBoard: () => ({
            snapshot: boardSnapshot,
            connectionStatus: "live",
            status: "live",
            error: null,
            retry: () => {},
            driver: { refreshNow: () => {} },
          }),
        },
        "./global-inbox-store": {
          GlobalInboxDriver: () => null,
          recordSurfaceHostId: () => {},
          useMultiHostGlobalInbox: () => ({
            entries: [],
            signalVersion: 0,
          }),
        },
        "./global-inbox-panel": { GlobalInboxPanel: () => null },
      },
      { useCache: false },
    );
    const rpcInvoke = async (method, input) => {
      if (method === matterContracts.boardInspectDiffRpc.name) {
        inspectCalls.push(input);
        return {
          mode: "subrepo_fallback",
          workspaceCwd: "/tmp/home-repo",
          repoPath: "work/paseo-prism",
          branch: "fix/v1.3.1",
          hasCommits: true,
          reason: "subrepo_changes",
          totalAdditions: 12,
          totalDeletions: 3,
          truncated: false,
          resolvedFiles: {
            "server/matter/diff-inspector.ts": "work/paseo-prism/server/matter/diff-inspector.ts",
          },
          files: [
            {
              path: "server/matter/diff-inspector.ts",
              workspacePath: "work/paseo-prism/server/matter/diff-inspector.ts",
              status: "modified",
              additions: 12,
              deletions: 3,
              patch: "@@ -1 +1 @@\n-old\n+new",
            },
          ],
        };
      }
      return { ok: true };
    };
    return {
      BoardPanel: boardMod.createMatterBoardPanel(client),
      openedPanels,
      inspectCalls,
      rpcInvoke,
    };
  }

  // 场景 A：存在 boardInspectDiffRpc -> StrictMode 下正常绑定、路由至 paseo-prism/subrepo-diff 且缓存 resolvedFiles 归一化文件点击路径
  {
    const { BoardPanel, openedPanels, inspectCalls, rpcInvoke } = buildBoardPanelHarness({
      throwOnInspectUseRpc: false,
    });
    const renderer = createStrictReact19Renderer();
    try {
      const tree = renderer.render(
        React.createElement(
          realRpcContext.PluginRpcProvider,
          { invoke: rpcInvoke, subscribe: () => () => {} },
          React.createElement(BoardPanel, {
            workspaceId: "ws-home",
            host: { id: "host-1", label: "Local" },
            theme: LIGHT_THEME,
            layout: { compact: false, platform: "ios" },
          }),
        ),
      );
      const diffBtn = findByTestId(tree, "matter-evidence-diff-lead-diff-1");
      assert.ok(diffBtn, "看板卡片必须渲染查看 Diff 按钮");
      diffBtn.props.onPress();
      await flushMicrotasks(8);

      assert.equal(inspectCalls.length, 1);
      assert.deepEqual(inspectCalls[0], {
        workspaceId: "ws-home",
        candidateFiles: ["server/matter/diff-inspector.ts", "server/matter/diff-inspector.ts:42"],
      });
      assert.deepEqual(openedPanels.at(-1), {
        wsId: "ws-home",
        target: {
          panelId: SUBREPO_DIFF_PUBLIC_PANEL_ID,
          params: {
            repoPath: "work/paseo-prism",
            filesCsv:
              "work/paseo-prism/server/matter/diff-inspector.ts,server/matter/diff-inspector.ts:42",
          },
        },
        options: { placement: { type: "focused" } },
      });

      // 展开文件列表并点击原裸路径（带 :42 行号），应自动归一化为 work/paseo-prism/server/matter/diff-inspector.ts:42
      const filesToggle = findByTestId(tree, "matter-evidence-files-toggle-lead-diff-1");
      assert.ok(filesToggle);
      filesToggle.props.onPress();
      const expandedTree = renderer.rerender();
      const fileBtn = findByTestId(expandedTree, "matter-evidence-file-lead-diff-1-1");
      assert.ok(fileBtn);
      fileBtn.props.onPress();
      assert.deepEqual(openedPanels.at(-1), {
        wsId: "ws-home",
        target: {
          panelId: "paseo/file",
          params: {
            path: "work/paseo-prism/server/matter/diff-inspector.ts",
            lineStart: 42,
          },
        },
        options: { placement: { type: "focused" } },
      });
      assert.deepEqual(renderer.hookViolations, []);
    } finally {
      renderer.unmount();
    }
  }

  // 场景 B：boardInspectDiffRpc 不可用时，ErrorBoundary 隔离异常并自动回退原生 paseo/diff
  {
    const { BoardPanel, openedPanels, inspectCalls, rpcInvoke } = buildBoardPanelHarness({
      throwOnInspectUseRpc: true,
    });
    const renderer = createStrictReact19Renderer();
    try {
      const tree = renderer.render(
        React.createElement(
          realRpcContext.PluginRpcProvider,
          { invoke: rpcInvoke, subscribe: () => () => {} },
          React.createElement(BoardPanel, {
            workspaceId: "ws-home",
            host: { id: "host-1", label: "Local" },
            theme: LIGHT_THEME,
            layout: { compact: false, platform: "ios" },
          }),
        ),
      );
      const diffBtn = findByTestId(tree, "matter-evidence-diff-lead-diff-1");
      assert.ok(diffBtn);
      diffBtn.props.onPress();
      await flushMicrotasks(4);

      assert.equal(inspectCalls.length, 0);
      assert.deepEqual(openedPanels.at(-1), {
        wsId: "ws-home",
        target: { panelId: "paseo/diff" },
        options: { placement: { type: "focused" } },
      });
      assert.deepEqual(renderer.hookViolations, []);
    } finally {
      renderer.unmount();
    }
  }

  clearTranspileCache();
});

// ============================================================================
// 16. P1-1 & P2-1 回归: 分屏多仓/单仓容器锚点精确隔离、openFile 失败回放与 64 条 FIFO 探测缓存
// ============================================================================

test("16. P1-1 & P2-1: 分屏多仓/单仓容器锚点严格隔离、openFile 返回 ok:false 回放原生点击与 probeCache FIFO(64)", async () => {
  const captureListeners = new Set();
  const nativeClicks = [];
  const elementsById = new Map();

  function makeEl(tagName, attrsObj = {}, textContent = "") {
    const attrs = new Map(Object.entries(attrsObj));
    const el = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      textContent,
      parentElement: null,
      children: [],
      isConnected: true,
      get id() {
        return attrs.get("id") ?? "";
      },
      getAttribute(name) {
        return attrs.has(name) ? attrs.get(name) : null;
      },
      setAttribute(name, val) {
        const str = String(val);
        attrs.set(name, str);
        if (name === "id" && str) elementsById.set(str, el);
      },
      appendChild(child) {
        child.parentElement = el;
        el.children.push(child);
        return child;
      },
      matches(selector) {
        for (const part of selector.split(",").map((s) => s.trim())) {
          if (part === "a" && el.tagName === "A") return true;
          if (part.startsWith("[") && part.endsWith("]")) {
            const inner = part.slice(1, -1);
            const eq = inner.indexOf("=");
            if (eq === -1) {
              if (attrs.has(inner)) return true;
            } else {
              const key = inner.slice(0, eq);
              const expected = inner.slice(eq + 1).replace(/^['"]|['"]$/g, "");
              if (attrs.get(key) === expected) return true;
            }
          } else if (el.tagName.toLowerCase() === part.toLowerCase()) {
            return true;
          }
        }
        return false;
      },
      closest(selector) {
        let cur = el;
        while (cur) {
          if (cur.matches(selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      click() {
        dispatchClick(createClickEvent(el));
      },
    };
    if (attrs.get("id")) elementsById.set(attrs.get("id"), el);
    return el;
  }

  function createClickEvent(target) {
    const ev = {
      target,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      stopped: false,
      stoppedImmediate: false,
      preventDefault() {
        ev.defaultPrevented = true;
      },
      stopPropagation() {
        ev.stopped = true;
      },
      stopImmediatePropagation() {
        ev.stoppedImmediate = true;
      },
    };
    return ev;
  }

  function dispatchClick(event) {
    for (const listener of [...captureListeners]) {
      listener(event);
      if (event.stoppedImmediate) break;
    }
    if (!event.defaultPrevented && !event.stopped) {
      nativeClicks.push(event.target);
    }
    return event;
  }

  const doc = {
    getElementById(id) {
      return elementsById.get(id) ?? null;
    },
    addEventListener(type, fn, capture) {
      if (type === "click" && capture === true) captureListeners.add(fn);
    },
    removeEventListener(type, fn, capture) {
      if (type === "click" && capture === true) captureListeners.delete(fn);
    },
  };

  // 分屏场景：多仓 A + 单仓 B + 多仓 C + 未注册锚点的匿名聊天容器 D
  const chatScrollA = makeEl("div", { "data-testid": "agent-chat-scroll" });
  const chatScrollB = makeEl("div", { "data-testid": "agent-chat-scroll" });
  const chatScrollC = makeEl("div", { "data-testid": "agent-chat-scroll" });
  const chatScrollD = makeEl("div", { "data-testid": "agent-chat-scroll" });
  chatScrollA.appendChild(makeEl("div", { id: "anchor-multi-a" }));
  chatScrollB.appendChild(makeEl("div", { id: "anchor-single-b" }));
  chatScrollC.appendChild(makeEl("div", { id: "anchor-multi-c" }));

  const linkA = makeEl("a", { "data-paseo-markdown-recognized-link": "true", href: "README.md:12" });
  const linkAFailOpen = makeEl("a", {
    "data-paseo-markdown-recognized-link": "true",
    href: "fail-open.ts:5",
  });
  const linkAMiss = makeEl("a", {
    "data-paseo-markdown-recognized-link": "true",
    href: "only-in-c.ts:8",
  });
  const linkB = makeEl("a", { "data-paseo-markdown-recognized-link": "true", href: "README.md" });
  const linkC = makeEl("a", { "data-paseo-markdown-recognized-link": "true", href: "only-in-c.ts:8" });
  const linkD = makeEl("a", { "data-paseo-markdown-recognized-link": "true", href: "README.md" });
  chatScrollA.appendChild(linkA);
  chatScrollA.appendChild(linkAFailOpen);
  chatScrollA.appendChild(linkAMiss);
  chatScrollB.appendChild(linkB);
  chatScrollC.appendChild(linkC);
  chatScrollD.appendChild(linkD);

  const resolveLog = [];
  const openLog = [];
  const mkResolve =
    (wsId, hasNested, filesMap) =>
    async ({ workspaceId, filePath }) => {
      if (!filePath) {
        return {
          hasNestedSubrepos: hasNested,
          found: false,
          directHit: false,
          workspacePath: null,
          subrepoPrefix: null,
          lineStart: null,
          column: null,
        };
      }
      resolveLog.push({ consumer: wsId, workspaceId, filePath });
      const hit = filesMap[filePath];
      if (!hit) {
        return {
          hasNestedSubrepos: hasNested,
          found: false,
          directHit: false,
          workspacePath: null,
          subrepoPrefix: null,
          lineStart: null,
          column: null,
        };
      }
      return {
        hasNestedSubrepos: hasNested,
        found: true,
        directHit: false,
        workspacePath: hit.workspacePath,
        subrepoPrefix: hit.subrepoPrefix,
        lineStart: hit.lineStart,
        column: null,
      };
    };

  const handleA = acquireSubrepoChatFileLinkBridge({
    workspaceId: "ws-multi-a",
    markerId: "anchor-multi-a",
    doc,
    resolveFile: mkResolve("ws-multi-a", true, {
      "README.md:12": { workspacePath: "work/repo-a/README.md", subrepoPrefix: "work/repo-a", lineStart: 12 },
      "fail-open.ts:5": { workspacePath: "work/repo-a/fail-open.ts", subrepoPrefix: "work/repo-a", lineStart: 5 },
    }),
    openFile: async (input) => {
      openLog.push(input);
      if (input.path.endsWith("fail-open.ts")) {
        return { ok: false };
      }
      return { ok: true };
    },
  });
  const handleB = acquireSubrepoChatFileLinkBridge({
    workspaceId: "ws-single-b",
    markerId: "anchor-single-b",
    doc,
    resolveFile: mkResolve("ws-single-b", false, {}),
    openFile: (input) => {
      openLog.push(input);
      return true;
    },
  });
  const handleC = acquireSubrepoChatFileLinkBridge({
    workspaceId: "ws-multi-c",
    markerId: "anchor-multi-c",
    doc,
    resolveFile: mkResolve("ws-multi-c", true, {
      "only-in-c.ts:8": { workspacePath: "work/repo-c/only-in-c.ts", subrepoPrefix: "work/repo-c", lineStart: 8 },
    }),
    openFile: (input) => {
      openLog.push(input);
      return true;
    },
  });

  try {
    assert.deepEqual(await Promise.all([handleA.ready, handleB.ready, handleC.ready]), [
      true,
      false,
      true,
    ]);

    // 1. 单仓 B 点击 README.md：必须 0 拦截直接透传，不得触发任何 resolveFile
    const evB = dispatchClick(createClickEvent(linkB));
    assert.equal(evB.defaultPrevented, false, "单仓 B 绝对不能 preventDefault");
    assert.equal(evB.stopped, false, "单仓 B 绝对不能 stopPropagation");
    assert.equal(resolveLog.length, 0, "单仓 B 点击绝不能调用任何 resolveFile");
    assert.equal(nativeClicks.at(-1), linkB);

    // 2. 匿名容器 D（无匹配锚点）：同步 0 拦截透传
    const evD = dispatchClick(createClickEvent(linkD));
    assert.equal(evD.defaultPrevented, false);
    assert.equal(resolveLog.length, 0);
    assert.equal(nativeClicks.at(-1), linkD);

    // 3. 多仓 A 点击 README.md:12 -> 只命中 ws-multi-a
    const evA = dispatchClick(createClickEvent(linkA));
    assert.equal(evA.defaultPrevented, true);
    await flushMicrotasks(6);
    assert.deepEqual(resolveLog, [
      { consumer: "ws-multi-a", workspaceId: "ws-multi-a", filePath: "README.md:12" },
    ]);
    assert.deepEqual(openLog, [
      { workspaceId: "ws-multi-a", path: "work/repo-a/README.md", lineStart: 12 },
    ]);

    // 4. 多仓 A 点击只在 C 存在的文件 -> 只查询 ws-multi-a 且绝不跨消费者遍历到 ws-multi-c，直接回放原生点击
    const nativeBeforeMiss = nativeClicks.length;
    const evAMiss = dispatchClick(createClickEvent(linkAMiss));
    assert.equal(evAMiss.defaultPrevented, true);
    await flushMicrotasks(6);
    assert.deepEqual(resolveLog.at(-1), {
      consumer: "ws-multi-a",
      workspaceId: "ws-multi-a",
      filePath: "only-in-c.ts:8",
    });
    assert.equal(
      resolveLog.some((entry) => entry.consumer === "ws-multi-c"),
      false,
      "容器 A 未命中时绝不允许跨消费者遍历容器 C",
    );
    assert.equal(nativeClicks.length, nativeBeforeMiss + 1);
    assert.equal(nativeClicks.at(-1), linkAMiss);

    // 5. 多仓 C 点击 only-in-c.ts:8 -> 只命中 ws-multi-c
    const evC = dispatchClick(createClickEvent(linkC));
    assert.equal(evC.defaultPrevented, true);
    await flushMicrotasks(6);
    assert.deepEqual(resolveLog.at(-1), {
      consumer: "ws-multi-c",
      workspaceId: "ws-multi-c",
      filePath: "only-in-c.ts:8",
    });
    assert.deepEqual(openLog.at(-1), {
      workspaceId: "ws-multi-c",
      path: "work/repo-c/only-in-c.ts",
      lineStart: 8,
    });

    // 6. P2-1: openFile 返回 { ok: false } 时必须回放原生点击，不得吞点击
    const nativeBeforeFail = nativeClicks.length;
    const evAFail = dispatchClick(createClickEvent(linkAFailOpen));
    assert.equal(evAFail.defaultPrevented, true);
    await flushMicrotasks(6);
    assert.equal(openLog.at(-1)?.path, "work/repo-a/fail-open.ts");
    assert.equal(nativeClicks.length, nativeBeforeFail + 1, "openFile 返回 ok:false 必须回放原生点击");
    assert.equal(nativeClicks.at(-1), linkAFailOpen);

    // 7. P2-1: probeCacheByDoc 64 条 FIFO 淘汰验证
    const cacheDoc = {
      getElementById: () => null,
      addEventListener() {},
      removeEventListener() {},
    };
    const probedIds = [];
    const probeOnly = async ({ workspaceId }) => {
      probedIds.push(workspaceId);
      return {
        hasNestedSubrepos: false,
        found: false,
        directHit: false,
        workspacePath: null,
        subrepoPrefix: null,
        lineStart: null,
        column: null,
      };
    };
    for (let idx = 0; idx < 65; idx += 1) {
      const h = acquireSubrepoChatFileLinkBridge({
        workspaceId: `ws-fifo-${idx}`,
        markerId: `marker-fifo-${idx}`,
        doc: cacheDoc,
        resolveFile: probeOnly,
        openFile: () => true,
      });
      await h.ready;
      h.release();
    }
    assert.equal(probedIds.length, 65);
    // ws-fifo-1 仍在 64 容量缓存内 -> 不应再次探测
    const hCached = acquireSubrepoChatFileLinkBridge({
      workspaceId: "ws-fifo-1",
      markerId: "marker-fifo-check-1",
      doc: cacheDoc,
      resolveFile: probeOnly,
      openFile: () => true,
    });
    await hCached.ready;
    hCached.release();
    assert.equal(probedIds.length, 65, "未淘汰的 ws-fifo-1 应命中缓存");
    // ws-fifo-0 已被 FIFO 淘汰 -> 必须重新探测一次
    const hEvicted = acquireSubrepoChatFileLinkBridge({
      workspaceId: "ws-fifo-0",
      markerId: "marker-fifo-check-0",
      doc: cacheDoc,
      resolveFile: probeOnly,
      openFile: () => true,
    });
    await hEvicted.ready;
    hEvicted.release();
    assert.equal(probedIds.length, 66, "超过 64 上限后最早插入的 ws-fifo-0 应被 FIFO 淘汰");
    assert.equal(probedIds.at(-1), "ws-fifo-0");
    resetSubrepoChatFileLinkCacheForTests(cacheDoc);
  } finally {
    handleA.release();
    handleB.release();
    handleC.release();
    resetSubrepoChatFileLinkCacheForTests(doc);
  }
});

// ============================================================================
// 17. P2-3 回归: SubrepoDiffPanel 切换文件后点刷新保留当前选中文件，不弹回 focusPath
// ============================================================================

test("17. P2-3: SubrepoDiffPanel 切文件后刷新保持当前选中文件不跳回 focusPath", async () => {
  clearTranspileCache();
  const harness = createMiniReactHarness();
  const rn = createReactNativeStub({ os: "web" });
  const host = createHostContextStub();
  const rpcCalls = [];

  const diffOutput = {
    mode: "subrepo_fallback",
    workspaceCwd: "/tmp/home-repo",
    repoPath: "work/paseo-prism",
    branch: "fix/v1.3.1",
    hasCommits: true,
    reason: "subrepo_changes",
    totalAdditions: 4,
    totalDeletions: 1,
    truncated: false,
    resolvedFiles: {},
    files: [
      {
        path: "src/a.ts",
        workspacePath: "work/paseo-prism/src/a.ts",
        status: "modified",
        additions: 2,
        deletions: 1,
        patch: "@@ -1 +1 @@\n-old\n+new\n",
        truncated: false,
      },
      {
        path: "src/b.ts",
        workspacePath: "work/paseo-prism/src/b.ts",
        status: "added",
        additions: 2,
        deletions: 0,
        patch: "@@ -0,0 +1,2 @@\n+export const b = 1;\n",
        truncated: false,
      },
    ],
  };

  const panelMod = transpileAndLoadModule(
    "client/matter/subrepo-diff-panel.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: harness.react,
      "react/jsx-runtime": harness.jsxRuntime,
      "react-native": rn,
      "@getpaseo/plugin/client": {
        ...host.clientModule,
        defineTranslations: (def) => def,
        useRpc: () => async (input) => {
          rpcCalls.push(input);
          return diffOutput;
        },
      },
      "@getpaseo/plugin/client/ui": host.uiModule,
      "../../shared/matter-contracts": matterContracts,
    },
    { useCache: false },
  );

  const client = {
    workspaceLayout: () => ({
      open: () => ({ paneId: "main", tabId: "t-1" }),
      explorer: { hide() {}, show() {} },
    }),
  };

  try {
    const Panel = panelMod.createSubrepoDiffPanel(client);
    const props = {
      workspaceId: "ws-home",
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h-1", label: "Local" },
      params: {
        repoPath: "work/paseo-prism",
        focusPath: "work/paseo-prism/src/a.ts",
      },
      revision: 1,
    };
    const outer = harness.render(Panel, props, "p23-outer");
    harness.render(outer.type, outer.props, "p23-live");
    await flushMicrotasks();

    const getSelectedPath = (tree, key) => {
      const patchEl = findAll(
        tree,
        (node) => typeof node?.type === "function" && node.type.name === "SubrepoDiffPatchView",
      )[0];
      assert.ok(patchEl);
      const patchTree = harness.render(patchEl.type, patchEl.props, key);
      return collectText(findByTestId(patchTree, "subrepo-diff-selected-path"));
    };

    // 初始加载按 focusPath 选中 src/a.ts
    const tree1 = harness.rerender(outer.type, outer.props, "p23-live");
    assert.equal(getSelectedPath(tree1, "p23-patch-1"), "work/paseo-prism/src/a.ts");

    // 用户手动切换到第二个文件 src/b.ts
    findByTestId(tree1, "subrepo-diff-file-1").props.onPress();
    const tree2 = harness.rerender(outer.type, outer.props, "p23-live");
    assert.equal(getSelectedPath(tree2, "p23-patch-2"), "work/paseo-prism/src/b.ts");

    // 用户点击「刷新」-> 重新拉取完成后仍应停留在 src/b.ts，不得弹回 focusPath (src/a.ts)
    const callsBeforeRefresh = rpcCalls.length;
    findByTestId(tree2, "subrepo-diff-refresh").props.onPress();
    harness.rerender(outer.type, outer.props, "p23-live");
    await flushMicrotasks();
    assert.equal(rpcCalls.length, callsBeforeRefresh + 1);
    const tree3 = harness.rerender(outer.type, outer.props, "p23-live");
    assert.equal(
      getSelectedPath(tree3, "p23-patch-3"),
      "work/paseo-prism/src/b.ts",
      "刷新后必须保留当前选中的 src/b.ts，不得跳回 focusPath",
    );
  } finally {
    harness.unmount();
    clearTranspileCache();
  }
});

// ============================================================================
// 18. P2-4 回归: buildResolvedFilesMap 拦截指向工作区外符号链接的候选文件
// ============================================================================

test("18. P2-4: buildResolvedFilesMap 使用 verifyFileInsideWorkspace 严格拦截指向工作区外符号链接的候选文件", async () => {
  const ws = createTempWorkspace("prism-p24-ws-");
  const outside = createTempWorkspace("prism-p24-outside-");
  try {
    initGitRepo(ws.dir, "main");
    writeFileSync(path.join(ws.dir, ".gitignore"), "/work/\n", "utf8");
    writeFileSync(path.join(outside.dir, "secret.txt"), "top-secret\n", "utf8");

    const subrepo = path.join(ws.dir, "work", "subproj");
    initGitRepo(subrepo, "main");
    mkdirSync(path.join(subrepo, "src"), { recursive: true });
    writeFileSync(path.join(subrepo, "src/legit.ts"), "export const ok = 1;\n", "utf8");
    runGit(subrepo, ["add", "."]);
    runGit(subrepo, ["commit", "-m", "init"]);

    // 制造合法改动 + 指向工作区外 secret.txt 的符号链接（即使被 git status 列为 untracked）
    writeFileSync(path.join(subrepo, "src/legit.ts"), "export const ok = 2;\n", "utf8");
    symlinkSync(path.join(outside.dir, "secret.txt"), path.join(subrepo, "src/escape-link.ts"));

    const res = await inspectWorkspaceDiff({
      workspaceCwd: ws.dir,
      candidateFiles: [
        "src/legit.ts",
        "src/escape-link.ts",
        "work/subproj/src/escape-link.ts",
      ],
    });
    assert.equal(res.mode, "subrepo_fallback");
    assert.equal(res.repoPath, "work/subproj");
    assert.equal(res.resolvedFiles["src/legit.ts"], "work/subproj/src/legit.ts");
    assert.equal(
      res.resolvedFiles["src/escape-link.ts"],
      undefined,
      "指向工作区外的裸路径符号链接必须被 buildResolvedFilesMap 拦截",
    );
    assert.equal(
      res.resolvedFiles["work/subproj/src/escape-link.ts"],
      undefined,
      "指向工作区外的带前缀符号链接必须被 buildResolvedFilesMap 拦截",
    );
  } finally {
    ws.cleanup();
    outside.cleanup();
  }
});

test("19. 移动端 NativeDenseAssistantMessage: 点击文件芯片经 boardResolveFileRpc 解析子仓路径直达 paseo/file，长按保留复制，未找到与无 Provider 安全回退", async () => {
  clearTranspileCache();
  const openedPanels = [];
  const copiedPaths = [];
  const toasts = [];
  const rpcInputs = [];

  const host = createHostContextStub({
    settingsState: {
      status: "ready",
      values: {
        enableCompanion: true,
        enableSelectionBar: true,
        enableMatterBoard: true,
        chatTypographyEnabled: true,
        chatTypographyDensity: "efficient",
      },
    },
  });
  const rnStub = {
    Linking: { openURL: async () => {} },
    Platform: { OS: "ios", select: (m) => m.ios ?? m.default },
    Pressable: "Pressable",
    StyleSheet: { create: (v) => v, hairlineWidth: 1 },
    Text: "Text",
    View: "View",
  };
  const clientModule = {
    ...host.clientModule,
    defineTranslations: (def) => def,
    useRpc: realRpcContext.useRpc,
    useAgent: (id, select) =>
      id === "ag-mobile" ? select({ id: "ag-mobile", workspaceId: "ws-home" }) : null,
  };
  const uiModule = {
    ...host.uiModule,
    Markdown: "HostMarkdown",
    ScrollView: "ScrollView",
    copyText: async (text) => copiedPaths.push(text),
    useToast: () => ({
      show: (msg) => toasts.push(msg),
      error: (msg) => toasts.push(`err:${msg}`),
    }),
  };
  const nativeMod = transpileAndLoadModule(
    "client/native-chat-renderer.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: React,
      "react/jsx-runtime": ReactJsxRuntime,
      "react-native": rnStub,
      "@getpaseo/plugin/client": clientModule,
      "@getpaseo/plugin/client/ui": uiModule,
    },
    { useCache: false },
  );
  const bridgeMod = transpileAndLoadModule(
    "client/chat-typography-bridge.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: React,
      "react-native": rnStub,
      "@getpaseo/plugin/client": clientModule,
      "./host-compat": {
        acquireChatTypographyConsumer: () => ({ update: () => true, release: () => {} }),
        acquireSubrepoChatFileLinkBridge: () => ({
          ready: Promise.resolve(false),
          isActive: () => false,
          release: () => {},
        }),
      },
    },
    { useCache: false },
  );

  const fakeClient = {
    workspaceLayout: (wsId) => ({
      workspaceId: wsId,
      open: (target, opts) => {
        openedPanels.push({ wsId, target, opts });
        return { paneId: "main", tabId: "tab-file-1" };
      },
    }),
  };

  const WrappedNativeMessage = bridgeMod.createNativeDenseAssistantMessageWithFileOpener(
    nativeMod.NativeDenseAssistantMessage,
    {
      client: fakeClient,
      resolveFileContract: matterContracts.boardResolveFileRpc,
      openWorkspaceFile: openWorkspaceFileInMainPane,
    },
  );

  const messageProps = {
    agentId: "ag-mobile",
    item: {
      type: "plugin",
      kind: nativeMod.denseAssistantMessageKind,
      version: nativeMod.denseAssistantMessageVersion,
      data: {
        text: "请查看 `client/matter/execution-panel-model.ts:760` 或 `missing/no-such-file.ts`。",
      },
    },
    timestamp: new Date("2026-12-29T11:20:00.000Z"),
    theme: LIGHT_THEME,
    layout: { platform: "ios", compact: true, width: 390 },
  };

  const findTextBySnippet = (tree, snippet) =>
    findAll(
      tree,
      (node) =>
        node?.type === "Text" &&
        typeof node?.props?.children === "string" &&
        node.props.children.includes(snippet),
    )[0];

  // 1) 有 PluginRpcProvider：点击命中子仓文件直接打开 paseo/file + lineStart=760；长按保留复制；未找到回退复制
  const rpcHarness = createStrictReact19Renderer();
  const rpcTree = rpcHarness.render(
    React.createElement(
      realRpcContext.PluginRpcProvider,
      {
        invoke: async (name, input) => {
          rpcInputs.push({ name, input });
          if (input.filePath === "client/matter/execution-panel-model.ts:760") {
            return {
              hasNestedSubrepos: true,
              found: true,
              directHit: false,
              workspacePath: "work/paseo-prism/client/matter/execution-panel-model.ts",
              subrepoPrefix: "work/paseo-prism",
              lineStart: 760,
              column: null,
            };
          }
          return {
            hasNestedSubrepos: true,
            found: false,
            directHit: false,
            workspacePath: null,
            subrepoPrefix: null,
            lineStart: null,
            column: null,
          };
        },
        subscribe: () => () => {},
      },
      React.createElement(WrappedNativeMessage, messageProps),
    ),
  );

  const existingChip = findTextBySnippet(rpcTree, "execution-panel-model.ts:760");
  const missingChip = findTextBySnippet(rpcTree, "missing/no-such-file.ts");
  assert.ok(existingChip, "移动端原生消息应渲染子仓文件芯片");
  assert.ok(missingChip, "移动端原生消息应渲染未命中文件芯片");

  existingChip.props.onPress();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(rpcInputs.length, 1);
  assert.equal(rpcInputs[0].name, matterContracts.boardResolveFileRpc.name);
  assert.deepEqual(rpcInputs[0].input, {
    workspaceId: "ws-home",
    filePath: "client/matter/execution-panel-model.ts:760",
  });
  assert.equal(openedPanels.length, 1, "命中子仓文件应直接打开 paseo/file");
  assert.equal(openedPanels[0].wsId, "ws-home");
  assert.equal(openedPanels[0].target.panelId, "paseo/file");
  assert.deepEqual(openedPanels[0].target.params, {
    path: "work/paseo-prism/client/matter/execution-panel-model.ts",
    lineStart: 760,
  });
  assert.equal(copiedPaths.length, 0, "成功打开文件时不应触发已复制提示");

  // 长按仍保留复制路径
  existingChip.props.onLongPress();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(copiedPaths, ["client/matter/execution-panel-model.ts:760"]);

  // 点击不存在文件（found: false）回退复制路径不打开空白错误页
  missingChip.props.onPress();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(openedPanels.length, 1, "未找到文件不应打开空白 paseo/file");
  assert.deepEqual(copiedPaths, [
    "client/matter/execution-panel-model.ts:760",
    "missing/no-such-file.ts",
  ]);
  assert.deepEqual(rpcHarness.hookViolations, [], "StrictMode 下零 Hook 违规");
  rpcHarness.unmount();

  // 2) 无 PluginRpcProvider：ErrorBoundary 静默隔离，点击降级直调 openWorkspaceFileInMainPane 不崩溃
  const noRpcHarness = createStrictReact19Renderer();
  const noRpcTree = noRpcHarness.render(React.createElement(WrappedNativeMessage, messageProps));
  const fallbackChip = findTextBySnippet(noRpcTree, "execution-panel-model.ts:760");
  assert.ok(fallbackChip);
  fallbackChip.props.onPress();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(openedPanels.length, 2, "无 RPC Provider 时降级直接打开 paseo/file");
  assert.deepEqual(openedPanels[1].target.params, {
    path: "client/matter/execution-panel-model.ts",
    lineStart: 760,
  });
  assert.deepEqual(noRpcHarness.hookViolations, [], "无 Provider 下零 Hook 违规");
  noRpcHarness.unmount();
});

test("20. 移动端卸载守卫与无 PluginClientStateProvider 隔离: 卸载后未决 resolver resolve/reject 不得打开文件、覆写剪贴板或弹 toast，缺 state provider 不崩溃", async () => {
  clearTranspileCache();
  const openedPanels = [];
  const copiedPaths = [];
  const toasts = [];
  const externalOpens = [];

  const host = createHostContextStub({
    settingsState: {
      status: "ready",
      values: {
        enableCompanion: true,
        enableSelectionBar: true,
        enableMatterBoard: true,
        chatTypographyEnabled: true,
        chatTypographyDensity: "efficient",
      },
    },
  });
  const rnStub = {
    Linking: { openURL: async () => {} },
    Platform: { OS: "ios", select: (m) => m.ios ?? m.default },
    Pressable: "Pressable",
    StyleSheet: { create: (v) => v, hairlineWidth: 1 },
    Text: "Text",
    View: "View",
  };

  let pendingCopyResolvers = [];
  let pendingExternalRejectors = [];
  let throwOnUseAgent = false;

  const clientModule = {
    ...host.clientModule,
    defineTranslations: (def) => def,
    useRpc: realRpcContext.useRpc,
    openExternalUrl: (href) => {
      externalOpens.push(href);
      return new Promise((_resolve, reject) => {
        pendingExternalRejectors.push(() => reject(new Error("external failed")));
      });
    },
    useAgent: (id, select) => {
      if (throwOnUseAgent) {
        throw new Error("useAgent must be used within PluginClientStateProvider");
      }
      return id === "ag-mobile" ? select({ id: "ag-mobile", workspaceId: "ws-home" }) : null;
    },
  };
  const uiModule = {
    ...host.uiModule,
    Markdown: "HostMarkdown",
    ScrollView: "ScrollView",
    copyText: (text) => {
      copiedPaths.push(text);
      return new Promise((resolve) => {
        pendingCopyResolvers.push(resolve);
      });
    },
    useToast: () => ({
      show: (msg) => toasts.push(msg),
      error: (msg) => toasts.push(`err:${msg}`),
    }),
  };

  const nativeMod = transpileAndLoadModule(
    "client/native-chat-renderer.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: React,
      "react/jsx-runtime": ReactJsxRuntime,
      "react-native": rnStub,
      "@getpaseo/plugin/client": clientModule,
      "@getpaseo/plugin/client/ui": uiModule,
    },
    { useCache: false },
  );
  const bridgeMod = transpileAndLoadModule(
    "client/chat-typography-bridge.tsx",
    {
      "@getpaseo/plugin": sdk,
      zod: { z },
      react: React,
      "react-native": rnStub,
      "@getpaseo/plugin/client": clientModule,
      "./host-compat": {
        acquireChatTypographyConsumer: () => ({ update: () => true, release: () => {} }),
        acquireSubrepoChatFileLinkBridge: () => ({
          ready: Promise.resolve(false),
          isActive: () => false,
          release: () => {},
        }),
      },
    },
    { useCache: false },
  );

  const fakeClient = {
    workspaceLayout: (wsId) => ({
      workspaceId: wsId,
      open: (target, opts) => {
        openedPanels.push({ wsId, target, opts });
        return { paneId: "main", tabId: "tab-file-1" };
      },
    }),
  };

  const WrappedNativeMessage = bridgeMod.createNativeDenseAssistantMessageWithFileOpener(
    nativeMod.NativeDenseAssistantMessage,
    {
      client: fakeClient,
      resolveFileContract: matterContracts.boardResolveFileRpc,
      openWorkspaceFile: openWorkspaceFileInMainPane,
    },
  );

  const messageProps = {
    agentId: "ag-mobile",
    item: {
      type: "plugin",
      kind: nativeMod.denseAssistantMessageKind,
      version: nativeMod.denseAssistantMessageVersion,
      data: {
        text: "查看 `src/a.ts:10`、`src/missing.ts` 或 [文档](https://example.com/doc)。",
      },
    },
    timestamp: new Date("2026-12-29T11:30:00.000Z"),
    theme: LIGHT_THEME,
    layout: { platform: "ios", compact: true, width: 390 },
  };

  const findTextBySnippet = (tree, snippet) =>
    findAll(
      tree,
      (node) =>
        node?.type === "Text" &&
        typeof node?.props?.children === "string" &&
        node.props.children.includes(snippet),
    )[0];

  // (a) resolver 挂起期间卸载，随后分别 resolve(found:true)、resolve(found:false)、reject -> 0 打开文件、0 写剪贴板、0 toast
  for (const mode of ["resolve-found", "resolve-missing", "reject"]) {
    const deferred = Promise.withResolvers();
    const harness = createStrictReact19Renderer();
    const tree = harness.render(
      React.createElement(
        realRpcContext.PluginRpcProvider,
        {
          invoke: () => deferred.promise,
          subscribe: () => () => {},
        },
        React.createElement(WrappedNativeMessage, messageProps),
      ),
    );
    const chip = findTextBySnippet(tree, "src/a.ts:10");
    assert.ok(chip);
    chip.props.onPress();
    harness.unmount();

    if (mode === "resolve-found") {
      deferred.resolve({
        hasNestedSubrepos: true,
        found: true,
        directHit: false,
        workspacePath: "work/paseo-prism/src/a.ts",
        subrepoPrefix: "work/paseo-prism",
        lineStart: 10,
        column: null,
      });
    } else if (mode === "resolve-missing") {
      deferred.resolve({
        hasNestedSubrepos: true,
        found: false,
        directHit: false,
        workspacePath: null,
        subrepoPrefix: null,
        lineStart: null,
        column: null,
      });
    } else {
      deferred.reject(new Error("rpc timeout"));
    }
    await flushMicrotasks(10);
    assert.equal(openedPanels.length, 0, `卸载后 ${mode} 不得调用 openWorkspaceFile`);
    assert.equal(copiedPaths.length, 0, `卸载后 ${mode} 不得调用 copyText 覆写剪贴板`);
    assert.equal(toasts.length, 0, `卸载后 ${mode} 不得触发 toast`);
    assert.deepEqual(harness.hookViolations, [], `${mode} 零 Hook 违规`);
  }

  // (b) openExternal 与 copyFilePath 异步回调在卸载后完成 -> 0 toast
  {
    const harness = createStrictReact19Renderer();
    const tree = harness.render(React.createElement(WrappedNativeMessage, messageProps));
    const chip = findTextBySnippet(tree, "src/a.ts:10");
    const linkNode = findAll(
      tree,
      (node) => node?.type === "Text" && typeof node?.props?.onPress === "function" && node?.props?.children?.includes?.("↗"),
    )[0];
    assert.ok(chip && linkNode);
    chip.props.onLongPress();
    linkNode.props.onPress();
    assert.equal(copiedPaths.length, 1);
    assert.equal(externalOpens.length, 1);
    harness.unmount();
    for (const resolveCopy of pendingCopyResolvers.splice(0)) resolveCopy();
    for (const rejectExt of pendingExternalRejectors.splice(0)) rejectExt();
    await flushMicrotasks(10);
    assert.equal(toasts.length, 0, "卸载后 copyText/openExternal 回调不得触发 toast");
    assert.deepEqual(harness.hookViolations, []);
  }

  // (c) 缺少 PluginClientStateProvider（useAgent 抛错）时由零 UI ErrorBoundary Slot 吞掉不崩溃
  {
    copiedPaths.length = 0;
    toasts.length = 0;
    throwOnUseAgent = true;
    const harness = createStrictReact19Renderer();
    try {
      const tree = harness.render(React.createElement(WrappedNativeMessage, messageProps));
      const chip = findTextBySnippet(tree, "src/a.ts:10");
      assert.ok(chip, "缺少 PluginClientStateProvider 时仍应正常渲染消息内容");
      chip.props.onPress();
      await flushMicrotasks(10);
      assert.equal(openedPanels.length, 0, "无 workspaceId 时不应打开空白文件面板");
      assert.deepEqual(copiedPaths, ["src/a.ts:10"], "无 workspaceId 时应安全降级为复制路径");
      for (const resolveCopy of pendingCopyResolvers.splice(0)) resolveCopy();
      await flushMicrotasks(6);
      assert.equal(toasts.length, 1, "组件仍在挂载态时复制成功应提示 toast");
      assert.deepEqual(harness.hookViolations, [], "缺少 PluginClientStateProvider 下零 Hook 违规");
    } finally {
      throwOnUseAgent = false;
      harness.unmount();
    }
  }
});

test("21. SubrepoDiffPanel: compact 窄屏文件列表 ScrollView 不含 flex:1 且具备 maxHeight:180/flexGrow:0，wide 保留 flex:1", async () => {
  clearTranspileCache();
  const harness = createMiniReactHarness();
  const rn = createReactNativeStub({ os: "android" });
  const host = createHostContextStub();
  try {
    const inspectOutput = {
      mode: "subrepo_fallback",
      workspaceRoot: "/tmp/ws",
      repoPath: "work/paseo-prism",
      branch: "fix/v1.3.1",
      hasCommits: true,
      reason: "nested_subrepos",
      scope: "all",
      availableRepos: [{ repoPath: "work/paseo-prism", branch: "fix/v1.3.1", hasCommits: true, dirtyCount: 1 }],
      files: [
        {
          path: "src/app.ts",
          workspacePath: "work/paseo-prism/src/app.ts",
          status: "modified",
          additions: 2,
          deletions: 1,
          truncated: false,
          patch: "@@ -1 +1 @@\n-old\n+new\n",
        },
      ],
      resolvedFiles: {},
      totalChangedCount: 1,
      truncatedFileList: false,
      truncatedTotalBytes: false,
    };
    const panelMod = transpileAndLoadModule(
      "client/matter/subrepo-diff-panel.tsx",
      {
        zod: { z },
        react: harness.react,
        "react/jsx-runtime": harness.jsxRuntime,
        "react-native": rn,
        "@getpaseo/plugin/client": {
          ...host.clientModule,
          defineTranslations: (def) => def,
          useRpc: () => async () => inspectOutput,
        },
        "@getpaseo/plugin/client/ui": host.uiModule,
        "../../shared/matter-contracts": matterContracts,
      },
      { useCache: false },
    );
    const client = {
      workspaceLayout: () => ({ open: () => ({ paneId: "main", tabId: "t1" }), explorer: { hide() {}, show() {} } }),
    };
    const Panel = panelMod.createSubrepoDiffPanel(client);
    const baseProps = {
      workspaceId: "ws-home",
      host: { id: "h1", label: "Local" },
      theme: LIGHT_THEME,
      params: { repoPath: "work/paseo-prism" },
    };

    const compactOuter = harness.render(
      Panel,
      { ...baseProps, layout: { compact: true, platform: "android" } },
      "compact-outer",
    );
    harness.render(compactOuter.type, compactOuter.props, "compact-live");
    await flushMicrotasks();
    const compactTree = harness.rerender(compactOuter.type, compactOuter.props, "compact-live");
    const compactScroll = findByTestId(compactTree, "subrepo-diff-file-list-scroll");
    assert.ok(compactScroll, "compact 模式应渲染文件列表 ScrollView");
    const compactStyle = flattenStyle(compactScroll.props.style);
    assert.notEqual(compactStyle.flex, 1, "compact 模式文件列表 ScrollView 严禁设置 flex:1 以免高度塌陷为 0px");
    assert.equal(compactStyle.maxHeight, 180, "compact 模式文件列表 ScrollView 应带 maxHeight:180");
    assert.equal(compactStyle.flexGrow, 0, "compact 模式文件列表 ScrollView 应带 flexGrow:0");

    const wideOuter = harness.render(
      Panel,
      { ...baseProps, layout: { compact: false, platform: "ios" } },
      "wide-outer",
    );
    harness.render(wideOuter.type, wideOuter.props, "wide-live");
    await flushMicrotasks();
    const wideTree = harness.rerender(wideOuter.type, wideOuter.props, "wide-live");
    const wideScroll = findByTestId(wideTree, "subrepo-diff-file-list-scroll");
    assert.ok(wideScroll, "wide 模式应渲染文件列表 ScrollView");
    const wideStyle = flattenStyle(wideScroll.props.style);
    assert.equal(wideStyle.flex, 1, "wide 模式文件列表 ScrollView 应保留 flex:1");
    assert.equal(wideStyle.maxHeight, undefined, "wide 模式文件列表 ScrollView 不应受 compact maxHeight 限制");
  } finally {
    harness.unmount();
    clearTranspileCache();
  }
});
