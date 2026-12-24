import { useEffect, useState, type ReactNode } from "react";
import { useTranslation, type PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { AccessibilityInfo, Animated, PixelRatio, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { isDarkTheme } from "../status/comet-border";
import { matterMessages } from "./messages";
import { formatCompactElapsed, taskElapsedMs, type AgentTone, type Subtask, type TreeRow } from "./execution-panel-model";
import { shortenModelLabel } from "./model";

export type Theme = PluginChatFooterItemProps["theme"];
type Tone = AgentTone | "pending";

export function panelColors(theme: Theme) {
  const dark = isDarkTheme(theme);
  return {
    running: dark ? "#c7d2fe" : "#3730a3",
    done: dark ? "#6ee7b7" : "#065f46",
    permission: dark ? "#fcd34d" : "#854009",
    permissionInk: dark ? "#291b04" : "#ffffff",
    error: dark ? "#fca5a5" : "#991b1b",
    stopped: dark ? "#c3c8d5" : "#535c6c",
    pending: dark ? "#a1a7b3" : "#666e7d",
    marks: {
      running: dark ? "#a5b4fc" : "#4338ca",
      done: dark ? "#34d399" : "#08785b",
      permission: dark ? "#fbbf24" : "#a54a08",
      error: dark ? "#f87171" : "#bd2525",
      stopped: dark ? "#a1a7b3" : "#666e7d",
    },
    line: dark ? "#878d9b" : "#787f8e",
    text: theme.colors.foreground,
    muted: dark ? "#c3c8d5" : "#535c6c",
  };
}
export type Palette = ReturnType<typeof panelColors>;

export function Action({ label, color, onPress, disabled, testID, expanded, accessibilityLabel, dense, fill }: {
  accessibilityLabel?: string; label: string; color: string; onPress(): void; disabled?: boolean; testID?: string; expanded?: boolean;
  dense?: boolean; fill?: string;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel}
      hitSlop={4} accessibilityState={{ disabled, expanded }}
      disabled={disabled} onPress={onPress} testID={testID}
      style={({ pressed }) => [styles.action, dense && { minHeight: agentRowHeight }, { opacity: disabled || pressed ? 0.55 : 1 }]}>
      <Text numberOfLines={1} style={[styles.actionText, { color }, !!fill && styles.filledAction,
        !!fill && { backgroundColor: fill }]}>{label}</Text>
    </Pressable>
  );
}

export function SectionHeader({ colors, tone, badge, title, suffix, expanded, toggle, children, testID, compact }: {
  colors: Palette; tone: AgentTone; badge: string; title: string; suffix?: string;
  expanded: boolean; toggle(): void; children?: ReactNode; testID?: string; compact?: boolean;
}) {
  const { t } = useTranslation(matterMessages);
  const color = colors[tone];
  return (
    <View style={[styles.header, compact && { gap: 5 }]}>
      <Pressable style={[styles.headerBody, compact && { minHeight: 44 }]}
        accessibilityRole="button" accessibilityState={{ expanded }} onPress={toggle}>
        <View style={[styles.badge, { backgroundColor: colors.marks[tone] + "1a" }]}>
          <Text numberOfLines={1} style={[styles.badgeText, { color }]}>{badge}</Text>
        </View>
        <Text numberOfLines={1} style={[styles.purpose, { color: colors.text }]}>{title}</Text>
        {suffix ? <Text numberOfLines={1} style={[styles.suffix, {
          color: tone === "permission" ? color : colors.muted,
        }]}>{suffix}</Text> : null}
      </Pressable>
      {children}
      <Action label={t(expanded ? "panelCollapse" : "panelExpand")} color={colors.muted}
        expanded={expanded} onPress={toggle} testID={testID} dense={compact === false} />
    </View>
  );
}

export function Segments({ colors, tones }: { colors: Palette; tones: readonly Tone[] }) {
  return (
    <View style={[styles.track, { gap: tones.length > 40 ? 0 : 2 }]}>
      {tones.map((tone, index) =>
        <View key={index} style={{ flex: 1, backgroundColor: tone === "pending" ? colors.pending : colors.marks[tone] }} />)}
    </View>
  );
}

function useMotion(active: boolean, blink: boolean) {
  const [value] = useState(() => new Animated.Value(1));
  const [reduce, setReduce] = useState(true);
  useEffect(() => {
    if (!active) return;
    if (Platform.OS === "web") {
      const query = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
      if (!query) return;
      const sync = () => setReduce(query.matches);
      sync();
      query.addEventListener?.("change", sync);
      return () => query.removeEventListener?.("change", sync);
    }
    let waiting = true;
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", enabled => {
      waiting = false;
      setReduce(enabled);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then(enabled => {
      if (waiting) setReduce(enabled);
    }, () => {});
    return () => { waiting = false; subscription.remove(); };
  }, [active]);
  useEffect(() => {
    if (!active || reduce) return;
    const timing = (toValue: number, duration: number) => Animated.timing(value, {
      toValue, duration, useNativeDriver: Platform.OS !== "web", isInteraction: false,
    });
    const animation = Animated.loop(Animated.sequence(blink
      ? [Animated.delay(4200), timing(0.18, 90), timing(1, 130)]
      : [timing(0.84, 1150), timing(1, 1150)]));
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
export function AgentRow({ row, colors, compact, elapsed, progress, status, strip, open, action, children }: {
  row: TreeRow; colors: Palette; compact?: boolean; elapsed: string; progress?: string;
  status?: boolean; strip?: boolean; open(): void; action?: ReactNode; children?: ReactNode;
}) {
  const { t } = useTranslation(matterMessages);
  const [narrow, setNarrow] = useState(false);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const small = compact || narrow;
  const { tone } = row;
  const muted = tone === "done" || tone === "stopped";
  const label = t(tone === "permission" ? "awaitingApproval" : tone === "done" ? "completed" :
    tone === "stopped" ? "panelStopped" : tone);
  const indent = strip ? 23 : botLeft(row.depth) + 19;
  const model = shortenModelLabel(row.provider ?? "", row.model ?? null);
  const mode = row.modeId?.trim();
  const metadata = !strip && (model || mode) ? <AgentMetadata model={model} mode={mode} colors={colors} wrap={small} /> : null;
  // On phones the title and metadata share one row's height. Allow a longer
  // second line or an approval button to grow without moving the branch join.
  const stacked = small && !strip && !!(metadata || action);
  const height = stacked ? compactTitleHeight : small ? 44 : agentRowHeight;
  return (
    <View onLayout={event => setNarrow(event.nativeEvent.layout.width < 470)}
      style={tone === "permission" && { backgroundColor: colors.marks.permission + "10", borderRadius: 5 }}>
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
        {(status || tone === "stopped") && <Text style={[styles.small, { color: colors[tone] }]}>{label}</Text>}
        <Timer text={elapsed} color={tone === "running" || tone === "permission" ? colors[tone] : colors.muted} />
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
  return (
    <View style={styles.task}>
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
  headerBody: { flex: 1, minWidth: 0, flexDirection: "row", gap: 6, alignItems: "center", minHeight: agentRowHeight },
  badge: { minWidth: 72, alignItems: "center", paddingHorizontal: 5, paddingVertical: 2, borderRadius: 6, flexShrink: 0 },
  badgeText: { fontSize: 10.5, lineHeight: 15, fontWeight: "600", fontVariant: ["tabular-nums"] },
  purpose: { fontSize: 11.5, fontWeight: "600", flexShrink: 1, minWidth: 0 },
  suffix: { fontSize: 10.5, flexShrink: 0, minWidth: 0 },
  action: { justifyContent: "center", minHeight: 44, minWidth: 44, alignItems: "center", flexShrink: 0 },
  actionText: { fontSize: 11, fontWeight: "500" },
  filledAction: { borderRadius: 5, overflow: "hidden", paddingHorizontal: 8, paddingVertical: 4, fontWeight: "600" },
  task: { height: 24, flexDirection: "row", alignItems: "center", gap: 5.5 },
  square: { width: 12.5, height: 12.5, borderRadius: 3, flexShrink: 0 },
  taskText: { flex: 1, minWidth: 0, fontSize: 11.5 },
  timer: { fontSize: 11, textAlign: "right", flexShrink: 0, fontVariant: ["tabular-nums"], fontFamily: Platform.select({ web: "ui-monospace, SFMono-Regular, Menlo, Monaco, monospace", ios: "Menlo", default: "monospace" }) },
  total: { flexDirection: "row", alignItems: "center", gap: 4 },
  row: { flexDirection: "row", alignItems: "center", gap: 6 },
  titleArea: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 5 },
  titleLink: { minWidth: 0, flexShrink: 1, justifyContent: "center" },
  name: { fontSize: 11.5, lineHeight: 16 },
  progress: { fontSize: 10.5, fontVariant: ["tabular-nums"] },
  metadata: { flexDirection: "row", columnGap: 11, alignItems: "center", marginRight: 5, maxWidth: "52%" },
  wrapped: { flex: 1, minWidth: 0, maxWidth: "100%", flexWrap: "wrap", columnGap: 7, rowGap: 2 },
  secondLine: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end",
    paddingBottom: compactAgentRowHeight - compactTitleHeight - metadataLineHeight },
  meta: { flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 1, minWidth: 0, maxWidth: 150 },
  small: { fontSize: 10.5, lineHeight: metadataLineHeight, includeFontPadding: false, flexShrink: 1, minWidth: 0 },
  track: { height: 2, marginVertical: 5, flexDirection: "row", borderRadius: 1, overflow: "hidden" },
  stem: { position: "absolute", width: 1, bottom: 0 },
  elbow: { position: "absolute", top: 0, width: indent - 7.5,
    borderLeftWidth: 1, borderBottomWidth: 1, borderBottomLeftRadius: 3 },
  bot: { width: 14, height: 14, justifyContent: "center", alignItems: "center" },
  ears: { position: "absolute", width: 14, height: 4.5, borderRadius: 1.5 },
  head: { width: 11, height: 10, borderRadius: 3.7, alignItems: "center", justifyContent: "center" },
  eyes: { flexDirection: "row", gap: 2.5 },
  eye: { width: 2, height: 2, borderRadius: 1, backgroundColor: "#fff" },
});
