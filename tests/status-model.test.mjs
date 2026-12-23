import assert from "node:assert/strict";
import { test } from "node:test";
import {
  migrateSidebarDisplayPrefs,
  sidebarDisplaySettings,
} from "../shared/sidebar-display-settings.ts";
import {
  blendOverSurface,
  buildShiftedTrack,
  sampleRoundedRectPerimeter,
} from "../client/status/comet-math.ts";
import { buildOpaqueActivePillTokens, isNeutralGrayColor } from "../client/pill-harmony.ts";
import {
  classifyAgentLiveStatus,
  formatReviewPillPresentation,
  formatSideChatPillPresentation,
  formatWorkspaceStatusBadge,
} from "../client/status/model.ts";
import { extractWorkspaceRuntime } from "../client/status/runtime-parser.ts";

const idleAgent = {
  id: "a1",
  status: "idle",
  attentionReason: null,
  requiresAttention: false,
  backgroundWork: { count: 0 },
};

test("classifyAgentLiveStatus 准确反映运行中、待审批、出错与本地未读完成态", () => {
  assert.equal(classifyAgentLiveStatus(idleAgent, false), "idle");
  assert.equal(classifyAgentLiveStatus(idleAgent, true), "unread");
  assert.equal(classifyAgentLiveStatus({ ...idleAgent, status: "running" }, false), "running");
  assert.equal(classifyAgentLiveStatus({ ...idleAgent, status: "error" }, false), "error");
  assert.equal(
    classifyAgentLiveStatus({ ...idleAgent, status: "running", attentionReason: "permission" }, false),
    "permission",
  );
});

test("formatSideChatPillPresentation 与 formatReviewPillPresentation 按优先级输出胶囊状态", () => {
  assert.deepEqual(
    formatSideChatPillPresentation({ total: 4, permission: 0, error: 0, running: 0, unread: 0 }),
    { label: "旁聊 · 4", dotColor: null, tone: "idle" },
  );
  assert.equal(
    formatSideChatPillPresentation({ total: 4, permission: 0, error: 0, running: 1, unread: 0 }).label,
    "旁聊 · 1/4 运行中",
  );
  assert.equal(
    formatSideChatPillPresentation({ total: 4, permission: 1, error: 0, running: 1, unread: 0 }).dotColor,
    "statusWarning",
  );
  assert.equal(
    formatSideChatPillPresentation({ total: 2, permission: 0, error: 0, running: 0, unread: 1 }).label,
    "旁聊 2 · 1 新回复",
  );

  assert.equal(formatReviewPillPresentation({ running: 1, error: 0 }).label, "审阅中…");
  assert.equal(formatReviewPillPresentation({ running: 0, error: 1 }).dotColor, "statusDanger");
  assert.equal(formatReviewPillPresentation({ running: 0, error: 0 }).dotColor, null);
});

test("formatWorkspaceStatusBadge 仅在有活跃/异常/新回复时展示，空闲返回 null", () => {
  assert.equal(
    formatWorkspaceStatusBadge({
      asidePermission: 0,
      asideError: 0,
      asideRunning: 0,
      asideUnread: 0,
      reviewRunning: 0,
      reviewError: 0,
    }),
    null,
  );
  assert.equal(
    formatWorkspaceStatusBadge({
      asidePermission: 0,
      asideError: 0,
      asideRunning: 1,
      asideUnread: 0,
      reviewRunning: 0,
      reviewError: 0,
    })?.label,
    "旁聊运行中",
  );
  assert.equal(
    formatWorkspaceStatusBadge({
      asidePermission: 1,
      asideError: 1,
      asideRunning: 1,
      asideUnread: 1,
      reviewRunning: 1,
      reviewError: 0,
    })?.tone,
    "warning",
  );
});

test("extractWorkspaceRuntime 准确解析守护进程下发的 PR、CI 检查、服务、等待数与心跳", () => {
  const parsed = extractWorkspaceRuntime({
    id: "wks_1",
    waitingOn: 2,
    heartbeatCount: 1,
    scripts: [
      { scriptName: "dev", type: "service", port: 5173, lifecycle: "running" },
      { scriptName: "setup", type: "script", port: null, lifecycle: "exited" },
    ],
    githubRuntime: {
      pullRequest: {
        number: 142,
        url: "https://github.com/org/repo/pull/142",
        state: "OPEN",
        isMerged: false,
        isDraft: false,
        checksStatus: "failure",
        checks: [
          { status: "success" },
          { status: "failure" },
        ],
      },
    },
  });

  assert.equal(parsed.waitingOn, 2);
  assert.equal(parsed.heartbeatCount, 1);
  assert.equal(parsed.pr?.label, "#142");
  assert.equal(parsed.checks?.status, "failure");
  assert.equal(parsed.checks?.label, "1 失败");
  assert.equal(parsed.services?.label, ":5173");
  assert.equal(parsed.services?.runningCount, 1);
});

test("sampleRoundedRectPerimeter 与 buildShiftedTrack 保持等速闭合轨迹与单调切线角", () => {
  const pts = sampleRoundedRectPerimeter(360, 72, 10, 120);
  assert.equal(pts.length, 121);
  // Seamless loop closure
  assert.ok(Math.hypot(pts[0].x - pts[120].x, pts[0].y - pts[120].y) < 0.01);
  // Constant linear pixel speed across straights and corners
  const dists = [];
  for (let i = 0; i < 120; i += 1) {
    dists.push(Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y));
  }
  const minD = Math.min(...dists);
  const maxD = Math.max(...dists);
  assert.ok(maxD - minD < 0.4, `expected uniform step spacing, got ${minD}..${maxD}`);
  // Strictly non-decreasing unwrapped tangent angles (never spins backwards across wrap)
  const track = buildShiftedTrack(pts, 18, 5.5, 1.0);
  assert.equal(track.angles.length, 121);
  for (let i = 1; i < track.angles.length; i += 1) {
    const prev = Number.parseFloat(track.angles[i - 1]);
    const curr = Number.parseFloat(track.angles[i]);
    assert.ok(curr >= prev - 0.01, `angle jumped backwards at ${i}: ${prev} -> ${curr}`);
  }
});

test("isNeutralGrayColor 准确区分空闲灰点与彩色状态点", () => {
  // Neutral / cool / warm grays & transparent should be treated as idle dots
  assert.equal(isNeutralGrayColor("rgb(156, 163, 175)"), true);
  assert.equal(isNeutralGrayColor("rgb(148, 163, 184)"), true);
  assert.equal(isNeutralGrayColor("rgba(0, 0, 0, 0.25)"), true);
  assert.equal(isNeutralGrayColor("#71717a"), true);
  assert.equal(isNeutralGrayColor("transparent"), true);
  assert.equal(isNeutralGrayColor("rgba(0, 0, 0, 0)"), true);

  // Semantic status hues (blue / green / amber / red) must remain active
  assert.equal(isNeutralGrayColor("rgb(37, 99, 235)"), false);
  assert.equal(isNeutralGrayColor("rgb(34, 197, 94)"), false);
  assert.equal(isNeutralGrayColor("rgb(245, 158, 11)"), false);
  assert.equal(isNeutralGrayColor("rgb(239, 68, 68)"), false);
  assert.equal(isNeutralGrayColor("#22c55e"), false);
});

test("blendOverSurface 生成 100% 不透明预混实色，避免悬浮胶囊透出底层文字", () => {
  const lightRunning = blendOverSurface("#ffffff", 37, 99, 235, 0.08);
  assert.match(lightRunning, /^#[0-9a-f]{6}$/);
  assert.equal(lightRunning, "#eef3fd");

  const darkRunning = blendOverSurface("rgb(20, 20, 23)", 56, 189, 248, 0.13);
  assert.match(darkRunning, /^#[0-9a-f]{6}$/);
  assert.equal(darkRunning, "#192a34");
});

test("buildOpaqueActivePillTokens 为原生悬浮胶囊输出 100% 不透明实底（浅/深色自适应）", () => {
  const light = buildOpaqueActivePillTokens("rgb(37, 99, 235)", "rgb(255, 255, 255)");
  assert.match(light.bg, /^#[0-9a-f]{6}$/);
  assert.match(light.hoverBg, /^#[0-9a-f]{6}$/);
  assert.match(light.border, /^#[0-9a-f]{6}$/);
  assert.match(light.hoverBorder, /^#[0-9a-f]{6}$/);
  assert.notEqual(light.bg, "#ffffff");

  const dark = buildOpaqueActivePillTokens("#60a5fa", "rgb(20, 20, 23)");
  assert.match(dark.bg, /^#[0-9a-f]{6}$/);
  assert.match(dark.border, /^#[0-9a-f]{6}$/);
  assert.notEqual(dark.bg, light.bg);
});

test("sidebarDisplaySettings 提供 v1→v2 迁移，老设备不会卡在 invalid 导致无法点击", () => {
  assert.equal(typeof sidebarDisplaySettings.migrate, "function");
  const migrated = migrateSidebarDisplayPrefs({
    groupMode: "status",
    sortMode: "activity",
    runningEffect: "invalid_legacy_mode",
    branch: true,
    unknownOldKey: 123,
  });
  assert.equal(migrated.groupMode, "status");
  assert.equal(migrated.sortMode, "activity");
  assert.equal(migrated.runningEffect, "comet");
  assert.equal(migrated.branch, true);
  assert.equal(migrated.lastActivity, true);
});
