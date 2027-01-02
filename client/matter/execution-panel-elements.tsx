import { useEffect, useState, type ReactNode } from "react";
import { useTranslation, type PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { AccessibilityInfo, Animated, PixelRatio, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { usePrefersReducedMotion } from "../host-compat/env";
import { companionIcons } from "../icons";
import { isDarkTheme } from "../status/comet-border";
import { matterMessages } from "./messages";
import { formatCompactElapsed, taskElapsedMs, type AgentTone, type Subtask, type TreeRow } from "./execution-panel-model";
import { shortenModelLabel } from "./model";

export type Theme = PluginChatFooterItemProps["theme"];
type Tone = AgentTone | "pending";
export type ActionVariant = "neutral" | "accent" | "danger" | "confirm" | "done" | "permission";

export const RUNNING_ROW_TINT_ALPHA = "0f";
export const PERMISSION_ROW_TINT_ALPHA = "10";

export const EXECUTION_MOTION_TOKENS = {
  taskPulseMinOpacity: 0.45,
  taskPulseHalfCycleMs: 850,
  botBlinkDelayMs: 3200,
  botBlinkCloseMs: 90,
  botBlinkOpenMs: 130,
} as const;

function hasRenderableNode(node: ReactNode): boolean {
  if (node == null || typeof node === "boolean") return false;
  if (Array.isArray(node)) return node.some(hasRenderableNode);
  return true;
}

export function panelColors(theme: Theme) {
  const dark = isDarkTheme(theme);
  const runningMark = dark ? "#a5b4fc" : "#4338ca";
  const permissionMark = dark ? "#fbbf24" : "#a54a08";
  return {
    dark,
    running: dark ? "#c7d2fe" : "#3730a3",
    done: dark ? "#6ee7b7" : "#065f46",
    permission: dark ? "#fcd34d" : "#854009",
    permissionInk: dark ? "#291b04" : "#ffffff",
    error: dark ? "#fca5a5" : "#991b1b",
    stopped: dark ? "#c3c8d5" : "#535c6c",
    pending: dark ? "#a1a7b3" : "#666e7d",
    marks: {
      running: runningMark,
      done: dark ? "#34d399" : "#08785b",
      permission: permissionMark,
      error: dark ? "#f87171" : "#bd2525",
      stopped: dark ? "#a1a7b3" : "#666e7d",
    },
    runningRowBg: runningMark + RUNNING_ROW_TINT_ALPHA,
    permissionRowBg: permissionMark + PERMISSION_ROW_TINT_ALPHA,
    line: dark ? "#878d9b" : "#787f8e",
    text: theme.colors.foreground,
    muted: dark ? "#c3c8d5" : "#535c6c",
    sep: theme.colors.border ?? (dark ? "rgba(255, 255, 255, 0.12)" : "rgba(15, 23, 42, 0.10)"),
    hoverBg: dark ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 23, 42, 0.06)",
    accentHoverBg: dark ? "rgba(129, 140, 248, 0.16)" : "rgba(67, 56, 202, 0.09)",
    dangerHoverBg: dark ? "rgba(248, 113, 113, 0.16)" : "rgba(189, 37, 37, 0.09)",
    confirmBg: dark ? "rgba(248, 113, 113, 0.20)" : "rgba(189, 37, 37, 0.12)",
    doneHoverBg: dark ? "rgba(52, 211, 153, 0.16)" : "rgba(8, 120, 91, 0.09)",
    permissionHoverBg: dark ? "rgba(251, 191, 36, 0.16)" : "rgba(165, 74, 8, 0.09)",
  };
}
export type Palette = ReturnType<typeof panelColors>;

function actionSurfaceBg(variant: ActionVariant | undefined, hovered: boolean, colors?: Palette): string | undefined {
  if (variant === "confirm") return colors?.confirmBg ?? "rgba(189, 37, 37, 0.12)";
  if (!hovered) return undefined;
  switch (variant) {
    case "accent": return colors?.accentHoverBg ?? "rgba(67, 56, 202, 0.09)";
    case "danger": return colors?.dangerHoverBg ?? "rgba(189, 37, 37, 0.09)";
    case "done": return colors?.doneHoverBg ?? "rgba(8, 120, 91, 0.09)";
    case "permission": return colors?.permissionHoverBg ?? "rgba(165, 74, 8, 0.09)";
    default: return colors?.hoverBg ?? "rgba(15, 23, 42, 0.06)";
  }
}

export function Action({ label, color, onPress, disabled, testID, expanded, accessibilityLabel, dense, touchCompact, fill, variant, chevron, colors }: {
  accessibilityLabel?: string; label: string; color: string; onPress(): void; disabled?: boolean; testID?: string; expanded?: boolean;
  dense?: boolean; touchCompact?: boolean; fill?: string; variant?: ActionVariant; chevron?: "up" | "down"; colors?: Palette;
}) {
  const [hovered, setHovered] = useState(false);
  const surfaceBg = !fill && !disabled ? actionSurfaceBg(variant, hovered, colors) : undefined;
  const foreground = !fill && !disabled && hovered && (variant === "neutral" || (!variant && !!chevron)) && colors?.text
    ? colors.text
    : color;
  const chevronIcon = chevron ? companionIcons?.[chevron === "up" ? "chevronUp" : "chevronDown"] : undefined;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel}
      hitSlop={touchCompact ? 6 : 4} accessibilityState={{ disabled, expanded }}
      disabled={disabled} onPress={onPress} onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)} testID={testID}
      style={({ pressed }) => [
        styles.action,
        dense && (fill ? { minHeight: agentRowHeight } : styles.denseAction),
        !dense && touchCompact && styles.touchCompactAction,
        !fill && (chevron ? styles.collapseAction : styles.textAction),
        !!surfaceBg && { backgroundColor: surfaceBg },
        { opacity: disabled ? 0.55 : pressed ? 0.65 : 1 },
      ]}>
      <Text numberOfLines={1} style={[styles.actionText, { color: foreground },
        variant === "confirm" && styles.confirmActionText,
        !!fill && styles.filledAction,
        !!fill && { backgroundColor: fill }]}>{label}</Text>
      {chevronIcon ? <Icon icon={chevronIcon} size={12} color={foreground} /> : null}
    </Pressable>
  );
}

export function SectionHeader({ colors, tone, badge, title, suffix, expanded, toggle, onOpenTitle, titleAccessibilityLabel, children, testID, compact, boardCompact }: {
  colors: Palette; tone: AgentTone; badge: string; title: string; suffix?: string;
  expanded: boolean; toggle(): void; onOpenTitle?: () => void; titleAccessibilityLabel?: string;
  children?: ReactNode; testID?: string; compact?: boolean; boardCompact?: boolean;
}) {
  const { t } = useTranslation(matterMessages);
  const color = colors[tone];
  const hasExtra = hasRenderableNode(children);
  const headerBodyStyle = [
    styles.headerBody,
    boardCompact ? (compact ? styles.boardHeaderBodyCompact : styles.boardHeaderBody) : (compact && { minHeight: 34 }),
  ];
  return (
    <View style={[styles.header, boardCompact && styles.boardHeader, (compact || boardCompact) && { gap: 5 }]}>
      {onOpenTitle ? (
        <View style={headerBodyStyle}>
          <Pressable
            hitSlop={boardCompact || compact ? 4 : undefined}
            style={[styles.badge, boardCompact && styles.boardBadge, { backgroundColor: colors.marks[tone] + "1a" }]}
            accessibilityRole="button" accessibilityState={{ expanded }} onPress={toggle}>
            <Text numberOfLines={1} style={[styles.badgeText, { color }]}>{badge}</Text>
          </Pressable>
          <Pressable
            hitSlop={boardCompact || compact ? 4 : undefined}
            style={styles.headerTitleLink}
            accessibilityRole="button"
            accessibilityLabel={titleAccessibilityLabel ?? title}
            onPress={onOpenTitle}>
            {({ pressed, hovered, focused }: { pressed: boolean; hovered?: boolean; focused?: boolean }) => (
              <Text
                numberOfLines={1}
                style={[
                  styles.purpose,
                  { color: colors.text },
                  (pressed || hovered || focused) && { color: colors.running, textDecorationLine: "underline" },
                ]}>
                {title}
              </Text>
            )}
          </Pressable>
          {suffix ? (
            <Pressable
              hitSlop={boardCompact || compact ? 4 : undefined}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={toggle}>
              <Text numberOfLines={1} style={[styles.suffix, {
                color: tone === "permission" ? color : colors.muted,
              }]}>{suffix}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : (
        <Pressable
          hitSlop={boardCompact || compact ? 5 : undefined}
          style={headerBodyStyle}
          accessibilityRole="button" accessibilityState={{ expanded }} onPress={toggle}>
          <View style={[styles.badge, boardCompact && styles.boardBadge, { backgroundColor: colors.marks[tone] + "1a" }]}>
            <Text numberOfLines={1} style={[styles.badgeText, { color }]}>{badge}</Text>
          </View>
          <Text numberOfLines={1} style={[styles.purpose, { color: colors.text }]}>{title}</Text>
          {suffix ? <Text numberOfLines={1} style={[styles.suffix, {
            color: tone === "permission" ? color : colors.muted,
          }]}>{suffix}</Text> : null}
        </Pressable>
      )}
      <View style={styles.headerRight}>
        {children}
        {hasExtra ? (
          <View pointerEvents="none" style={[styles.headerSep, { backgroundColor: colors.sep ?? colors.line }]} />
        ) : null}
        <Action label={t(expanded ? "panelCollapse" : "panelExpand")} color={colors.muted} colors={colors}
          variant="neutral" chevron={expanded ? "up" : "down"}
          expanded={expanded} onPress={toggle} testID={testID} dense={compact === false} touchCompact={Boolean(boardCompact && compact)} />
      </View>
    </View>
  );
}

export function Segments({ colors, tones, compact }: { colors: Palette; tones: readonly Tone[]; compact?: boolean }) {
  return (
    <View style={[styles.track, compact && styles.trackCompact, { gap: tones.length > 40 ? 0 : 2 }]}>
      {tones.map((tone, index) =>
        <View key={index} style={{ flex: 1, backgroundColor: tone === "pending" ? colors.pending : colors.marks[tone] }} />)}
    </View>
  );
}

function useMotion(active: boolean, blink: boolean) {
  const [value] = useState(() => new Animated.Value(1));
  const reduce = usePrefersReducedMotion(active, {
    platform: Platform.OS,
    accessibilityInfo: AccessibilityInfo,
  });
  useEffect(() => {
    if (!active || reduce) return;
    const timing = (toValue: number, duration: number) => Animated.timing(value, {
      toValue, duration, useNativeDriver: Platform.OS !== "web", isInteraction: false,
    });
    const animation = Animated.loop(Animated.sequence(blink
      ? [
          Animated.delay(EXECUTION_MOTION_TOKENS.botBlinkDelayMs),
          timing(0.18, EXECUTION_MOTION_TOKENS.botBlinkCloseMs),
          timing(1, EXECUTION_MOTION_TOKENS.botBlinkOpenMs),
        ]
      : [
          timing(EXECUTION_MOTION_TOKENS.taskPulseMinOpacity, EXECUTION_MOTION_TOKENS.taskPulseHalfCycleMs),
          timing(1, EXECUTION_MOTION_TOKENS.taskPulseHalfCycleMs),
        ]));
    animation.start();
    return () => { animation.stop(); value.setValue(1); };
  }, [active, blink, value, reduce]);
  return value;
}

export function Timer({ text, color, inline }: { text: string; color: string; inline?: boolean }) {
  if (!text) return null;
  // Tabular digits alone cannot keep the preceding labels still at 9s → 10s
  // or 59s → 1m0s. Reserve seven monospace glyphs, including native type scaling.
  const column = !inline && { minWidth: 48 * (Platform.OS === "web" ? 1 : PixelRatio.getFontScale()) };
  return <Text numberOfLines={1} style={[styles.timer, column, { color }]}>{text}</Text>;
}

export function ElapsedTotal({ ms, whole, colors }: { ms: number | null; whole: boolean; colors: Palette }) {
  const { t } = useTranslation(matterMessages);
  const duration = formatCompactElapsed(ms);
  if (!duration) return null;
  return (
    <View style={styles.total}>
      <Text style={[styles.small, { color: colors.muted }]}>{t(whole ? "panelTotalElapsed" : "panelElapsed")}</Text>
      <Timer text={duration} color={colors.text} inline />
    </View>
  );
}

export function AgentMetadata({ model, mode, colors, wrap }: {
  model: string; mode?: string; colors: Palette; wrap?: boolean;
}) {
  const { t } = useTranslation(matterMessages);
  return (
    <View style={[styles.metadata, wrap && styles.wrapped]} pointerEvents="none">
      {!!model && <View accessible accessibilityLabel={t("panelModel", { name: model })}
        style={[styles.meta, wrap && { maxWidth: "100%" }]}>
        <Icon name="Box" size={12} color={colors.marks.running} />
        <Text numberOfLines={1} style={[styles.small, { color: colors.muted, fontWeight: "500" }]}>{model}</Text>
      </View>}
      {!!mode && <View accessible accessibilityLabel={t("panelMode", { name: mode })}
        style={[styles.meta, wrap && { maxWidth: "100%" }]}>
        <Icon name="Shield" size={12} color={colors.muted} />
        <Text numberOfLines={1} style={[styles.small, { color: colors.muted }]}>{mode}</Text>
      </View>}
    </View>
  );
}

// The flexible area belongs to the layout. Only the title itself is a link.
export function AgentRow({ row, colors, compact, elapsed, progress, status, strip, rowTap, open, action, children }: {
  row: TreeRow; colors: Palette; compact?: boolean; elapsed: string; progress?: string;
  status?: boolean; strip?: boolean; rowTap?: boolean; open(): void; action?: ReactNode; children?: ReactNode;
}) {
  const { t } = useTranslation(matterMessages);
  const [narrow, setNarrow] = useState(false);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const small = compact || narrow;
  const { tone } = row;
  const muted = tone === "done" || tone === "stopped";
  const backgroundOnly = tone === "running" && row.backgroundOnly;
  const label = t(backgroundOnly ? "panelBackground" : tone === "permission" ? "awaitingApproval" : tone === "done" ? "completed" :
    tone === "stopped" ? "panelStopped" : tone);
  const indent = strip ? 23 : botLeft(row.depth) + 19;
  const model = shortenModelLabel(row.provider ?? "", row.model ?? null);
  const mode = row.modeId?.trim();
  const metadata = !strip && (model || mode) ? <AgentMetadata model={model} mode={mode} colors={colors} wrap={small} /> : null;
  // On phones the title and metadata share one row's height. Allow a longer
  // second line or an approval button to grow without moving the branch join.
  const stacked = small && !strip && !!(metadata || action);
  const height = stacked ? compactTitleHeight : small ? 44 : agentRowHeight;
  const rowHighlight = tone === "permission"
    ? { backgroundColor: colors.permissionRowBg ?? (colors.marks.permission + PERMISSION_ROW_TINT_ALPHA), borderRadius: 5 }
    : tone === "running"
      ? { backgroundColor: colors.runningRowBg ?? (colors.marks.running + RUNNING_ROW_TINT_ALPHA), borderRadius: 5 }
      : undefined;
  if (rowTap && !action) {
    return (
      <View onLayout={event => setNarrow(event.nativeEvent.layout.width < 470)}
        style={rowHighlight}>
        {strip ? <View pointerEvents="none" style={{ position: "absolute", left: 4, top: height / 2 - 7 }}>
          <Bot color={colors.marks[tone]} running={false} />
        </View> : <Branch row={row} colors={colors} height={height} />}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("viewSubagent", { title: row.title })}
          accessibilityValue={{ text: label }}
          testID={"matter-subagent-tree-title-" + row.id}
          onPress={open}
          onHoverIn={() => setHover(true)}
          onHoverOut={() => setHover(false)}
          onFocus={() => setFocus(true)}
          onBlur={() => setFocus(false)}
          style={({ pressed }) => [
            styles.rowTapTarget,
            (hover || focus || pressed) && { backgroundColor: colors.hoverBg ?? "rgba(15, 23, 42, 0.06)" },
          ]}>
          {({ pressed }) => (
            <View>
              <View style={[styles.row, { minHeight: height, paddingLeft: indent }]}>
                <View style={styles.titleArea}>
                  <Text numberOfLines={1} style={[styles.name, {
                    fontWeight: muted ? "400" : "600", color: muted ? colors.muted : colors.text,
                  }, (hover || focus || pressed) && { color: colors.running, textDecorationLine: "underline" }]}>
                    {row.title}
                  </Text>
                  {!!progress && <Text style={[styles.progress, { color: colors.muted }]}>· {progress}</Text>}
                </View>
                {!small && metadata}
                {(status || tone === "stopped") && <Text numberOfLines={1} style={[
                  styles.small,
                  styles.statusText,
                  (tone === "running" || tone === "permission" || tone === "error") && styles.statusTextActive,
                  { color: colors[tone] },
                ]}>{label}</Text>}
                {!backgroundOnly && <Timer text={elapsed} color={tone === "running" || tone === "permission" ? colors[tone] : colors.muted} />}
              </View>
              {stacked && <View style={[styles.secondLine, { marginLeft: indent }]}>
                {metadata}
              </View>}
            </View>
          )}
        </Pressable>
        {children && <View style={{ marginLeft: indent, paddingBottom: 5 }}>{children}</View>}
      </View>
    );
  }
  return (
    <View onLayout={event => setNarrow(event.nativeEvent.layout.width < 470)}
      style={rowHighlight}>
      {strip ? <View pointerEvents="none" style={{ position: "absolute", left: 4, top: height / 2 - 7 }}>
        <Bot color={colors.marks[tone]} running={false} />
      </View> : <Branch row={row} colors={colors} height={height} />}
      <View style={[styles.row, { minHeight: height, paddingLeft: indent }]}>
        <View style={styles.titleArea}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("viewSubagent", { title: row.title })}
            accessibilityValue={{ text: label }} testID={"matter-subagent-tree-title-" + row.id}
            onPress={open} onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
            onFocus={() => setFocus(true)} onBlur={() => setFocus(false)}
            style={[styles.titleLink, small && { minHeight: height }]}>
            {({ pressed }) => <Text numberOfLines={1} style={[styles.name, {
              fontWeight: muted ? "400" : "600", color: muted ? colors.muted : colors.text,
            }, (hover || focus || pressed) && { color: colors.running, textDecorationLine: "underline" }]}>
              {row.title}
            </Text>}
          </Pressable>
          {!!progress && <Text style={[styles.progress, { color: colors.muted }]}>· {progress}</Text>}
        </View>
        {!small && metadata}
        {(status || tone === "stopped") && <Text numberOfLines={1} style={[
          styles.small,
          styles.statusText,
          (tone === "running" || tone === "permission" || tone === "error") && styles.statusTextActive,
          { color: colors[tone] },
        ]}>{label}</Text>}
        {!backgroundOnly && <Timer text={elapsed} color={tone === "running" || tone === "permission" ? colors[tone] : colors.muted} />}
        {(!small || strip) && action}
      </View>
      {stacked && <View style={[styles.secondLine, { marginLeft: indent }]}>
        {metadata}
        {action}
      </View>}
      {children && <View style={{ marginLeft: indent, paddingBottom: 5 }}>{children}</View>}
    </View>
  );
}

function TaskLine({ task, now, colors }: { task: Subtask; now: number; colors: Palette }) {
  const active = task.status === "in_progress";
  const opacity = useMotion(active, false);
  const runningBg = colors.runningRowBg ?? (colors.marks.running + RUNNING_ROW_TINT_ALPHA);
  return (
    <View style={[styles.task, active && [styles.taskRunning, { backgroundColor: runningBg }]]}>
      <Animated.View style={[styles.square, task.status === "pending"
        ? { borderWidth: 1.4, borderColor: colors.pending }
        : { backgroundColor: active ? colors.marks.running : colors.marks.done, opacity }]} />
      <Text numberOfLines={1} style={[styles.taskText, {
        fontWeight: active ? "600" : "400",
        color: active ? colors.text : colors.muted,
      }]}>{task.text}</Text>
      <Timer text={formatCompactElapsed(taskElapsedMs(task, now))} color={active ? colors.running : colors.muted} />
    </View>
  );
}

export function TaskList({ tasks, now, colors, expanded }: {
  tasks: readonly Subtask[]; now: number; colors: Palette; expanded: boolean;
}) {
  if (!expanded) {
    return <Segments colors={colors} tones={tasks.map(task =>
      task.status === "completed" ? "done" : task.status === "in_progress" ? "running" : "pending")} />;
  }
  const lines = tasks.map(task => <TaskLine key={task.key} task={task} now={now} colors={colors} />);
  return tasks.length > 8
    ? <ScrollView style={{ maxHeight: 8 * 24 }} nestedScrollEnabled showsVerticalScrollIndicator={false}>{lines}</ScrollView>
    : <View>{lines}</View>;
}

function Bot({ color, running }: { color: string; running: boolean }) {
  const scaleY = useMotion(running, true);
  return (
    <View style={styles.bot}>
      <View style={[styles.ears, { backgroundColor: color }]} />
      <View style={[styles.head, { backgroundColor: color }]}>
        <Animated.View style={[styles.eyes, { transform: [{ scaleY }] }]}>
          <View style={styles.eye} /><View style={styles.eye} />
        </Animated.View>
      </View>
    </View>
  );
}

// All positions are relative to the 10px content inset. Center the 1px stroke
// on the task glyph axis and reuse each bot's center for the next branch.
export const agentRowHeight = Platform.OS === "web" ? 32 : 44;
export const compactAgentRowHeight = 44;
const compactTitleHeight = 24;
const metadataLineHeight = 14;
const axis = 12.5 / 2;
const indent = 19;
export const botLeft = (depth: 1 | 2) => axis + depth * indent - 7;
function Branch({ row, colors, height }: { row: TreeRow; colors: Palette; height: number }) {
  const center = height / 2;
  const x = botLeft(row.depth);
  const line = (tone: AgentTone) => tone === "done" ? colors.line : colors.marks[tone];
  const branch = line(row.branchTone);
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      {row.hasContinuingL1Trunk && <View style={[styles.stem, {
        left: axis - 0.5, top: row.depth === 1 ? center - 4 : 0, backgroundColor: line(row.trunkTone),
      }]} />}
      {row.childTone && <View style={[styles.stem, {
        left: axis + indent - 0.5, top: row.depth === 1 ? center + 4 : center - 4, backgroundColor: line(row.childTone),
      }]} />}
      <View style={[styles.elbow, { height: center, left: x + 7 - indent - 0.5, borderLeftColor: branch, borderBottomColor: branch }]} />
      <View style={{ position: "absolute", left: x, top: center - 7 }}>
        <Bot color={colors.marks[row.tone]} running={row.tone === "running"} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", gap: 9, minHeight: 30 },
  boardHeader: { minHeight: 22 },
  headerBody: { flex: 1, minWidth: 0, flexDirection: "row", gap: 6, alignItems: "center", minHeight: agentRowHeight },
  boardHeaderBody: { minHeight: 22, gap: 5 },
  boardHeaderBodyCompact: { minHeight: 24, gap: 5 },
  headerTitleLink: { flex: 1, minWidth: 0, justifyContent: "center" },
  headerRight: { flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 },
  headerSep: { width: 1, height: 12, opacity: 0.85, flexShrink: 0 },
  badge: { minWidth: 72, alignItems: "center", paddingHorizontal: 5, paddingVertical: 2, borderRadius: 6, flexShrink: 0 },
  boardBadge: { minWidth: 0, paddingHorizontal: 5, paddingVertical: 1, borderRadius: 5 },
  badgeText: { fontSize: 10.5, lineHeight: 15, fontWeight: "600", fontVariant: ["tabular-nums"] },
  purpose: { fontSize: 11.5, fontWeight: "600", flexShrink: 1, minWidth: 0 },
  suffix: { fontSize: 10.5, flexShrink: 0, minWidth: 0 },
  action: { flexDirection: "row", justifyContent: "center", minHeight: 44, minWidth: 44, alignItems: "center", gap: 3, borderRadius: 6, flexShrink: 0 },
  denseAction: { minHeight: 22, height: 22, minWidth: 0 },
  touchCompactAction: { minHeight: 26, minWidth: 0 },
  textAction: { paddingHorizontal: 5 },
  collapseAction: { paddingLeft: 6, paddingRight: 5 },
  actionText: { fontSize: 11, fontWeight: "500" },
  confirmActionText: { fontWeight: "600" },
  filledAction: { borderRadius: 5, overflow: "hidden", paddingHorizontal: 8, paddingVertical: 4, fontWeight: "600" },
  task: { height: 24, flexDirection: "row", alignItems: "center", gap: 5.5 },
  taskRunning: { borderRadius: 5, paddingHorizontal: 4, marginHorizontal: -4 },
  square: { width: 12.5, height: 12.5, borderRadius: 3, flexShrink: 0 },
  taskText: { flex: 1, minWidth: 0, fontSize: 11.5 },
  timer: { fontSize: 11, textAlign: "right", flexShrink: 0, fontVariant: ["tabular-nums"], fontFamily: Platform.select({ web: "ui-monospace, SFMono-Regular, Menlo, Monaco, monospace", ios: "Menlo", default: "monospace" }) },
  total: { flexDirection: "row", alignItems: "center", gap: 4 },
  row: { flexDirection: "row", alignItems: "center", gap: 6 },
  rowTapTarget: { borderRadius: 5 },
  titleArea: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 5 },
  titleLink: { minWidth: 0, flexShrink: 1, justifyContent: "center" },
  name: { fontSize: 11.5, lineHeight: 16 },
  progress: { fontSize: 10.5, fontVariant: ["tabular-nums"] },
  metadata: { flexDirection: "row", columnGap: 11, alignItems: "center", marginRight: 5, maxWidth: "52%" },
  wrapped: { flex: 1, minWidth: 0, maxWidth: "100%", flexWrap: "wrap", columnGap: 7, rowGap: 2 },
  secondLine: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", columnGap: 6, rowGap: 2,
    paddingBottom: compactAgentRowHeight - compactTitleHeight - metadataLineHeight },
  meta: { flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 1, minWidth: 0, maxWidth: 150 },
  small: { fontSize: 10.5, lineHeight: metadataLineHeight, includeFontPadding: false, flexShrink: 1, minWidth: 0 },
  statusText: { flexShrink: 0 },
  statusTextActive: { fontWeight: "500" },
  track: { height: 2, marginVertical: 5, flexDirection: "row", borderRadius: 1, overflow: "hidden" },
  trackCompact: { marginVertical: 1.5 },
  stem: { position: "absolute", width: 1, bottom: 0 },
  elbow: { position: "absolute", top: 0, width: indent - 7.5,
    borderLeftWidth: 1, borderBottomWidth: 1, borderBottomLeftRadius: 3 },
  bot: { width: 14, height: 14, justifyContent: "center", alignItems: "center" },
  ears: { position: "absolute", width: 14, height: 4.5, borderRadius: 1.5 },
  head: { width: 11, height: 10, borderRadius: 3.7, alignItems: "center", justifyContent: "center" },
  eyes: { flexDirection: "row", gap: 2.5 },
  eye: { width: 2, height: 2, borderRadius: 1, backgroundColor: "#fff" },
});
