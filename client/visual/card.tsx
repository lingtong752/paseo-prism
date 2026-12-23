import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { HtmlFrame, Icon, Modal, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { buildThemeVars, wrapThemedVisualHtml } from "./theme-doc";
import { companionIcons } from "../icons";
import { CompactButton, captionStyle, headingStyle } from "../ui-kit";
import type { VisualReplyPayload } from "../../shared/contracts";

export const sampleVisualHtml = `
<div style="display:flex;flex-direction:column;gap:12px;">
  <div style="display:flex;justify-content:space-between;align-items:center;">
    <span style="font-size:12px;color:var(--paseo-muted);">结账链路压测 P99 延迟对比（点击按钮可切换指标）</span>
    <div style="display:flex;gap:6px;">
      <button id="btn-p99" style="padding:4px 10px;border-radius:6px;border:1px solid var(--paseo-accent);background:var(--paseo-accent);color:var(--paseo-accent-fg);font-size:12px;cursor:pointer;">P99 延迟</button>
      <button id="btn-err" style="padding:4px 10px;border-radius:6px;border:1px solid var(--paseo-border);background:var(--paseo-surface);color:var(--paseo-text);font-size:12px;cursor:pointer;">报错率</button>
    </div>
  </div>
  <div id="bars" style="display:flex;flex-direction:column;gap:8px;"></div>
  <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;">
    <div style="padding:8px 10px;border:1px solid var(--paseo-border);border-radius:8px;background:var(--paseo-surface);">
      <div style="font-size:16px;font-weight:700;color:var(--paseo-success);">-60.4%</div>
      <div style="font-size:11px;color:var(--paseo-muted);">核心接口延迟降幅</div>
    </div>
    <div style="padding:8px 10px;border:1px solid var(--paseo-border);border-radius:8px;background:var(--paseo-surface);">
      <div style="font-size:16px;font-weight:700;color:var(--paseo-accent);">0.01%</div>
      <div style="font-size:11px;color:var(--paseo-muted);">并发冲突报错率</div>
    </div>
    <div style="padding:8px 10px;border:1px solid var(--paseo-border);border-radius:8px;background:var(--paseo-surface);">
      <div style="font-size:16px;font-weight:700;color:var(--paseo-text);">3.2×</div>
      <div style="font-size:11px;color:var(--paseo-muted);">吞吐量提升</div>
    </div>
  </div>
</div>
<script>
var datasets = {
  p99: [
    { label: "Checkout 旧版", value: "240 ms", pct: 80, color: "var(--paseo-danger)" },
    { label: "Checkout 新版", value: "95 ms", pct: 32, color: "var(--paseo-success)" },
    { label: "Payment 回调", value: "68 ms", pct: 23, color: "var(--paseo-accent)" }
  ],
  err: [
    { label: "Checkout 旧版", value: "1.42%", pct: 72, color: "var(--paseo-danger)" },
    { label: "Checkout 新版", value: "0.01%", pct: 4, color: "var(--paseo-success)" },
    { label: "Payment 回调", value: "0.02%", pct: 6, color: "var(--paseo-accent)" }
  ]
};
function render(mode) {
  var host = document.getElementById("bars");
  host.innerHTML = datasets[mode].map(function (row) {
    return '<div style="display:flex;align-items:center;gap:10px;font-size:12px;">'
      + '<span style="width:94px;color:var(--paseo-text);">' + row.label + '</span>'
      + '<div style="flex:1;height:18px;border-radius:5px;background:var(--paseo-surface-2);overflow:hidden;">'
      + '<div style="height:100%;width:' + row.pct + '%;background:' + row.color + ';border-radius:5px;"></div></div>'
      + '<span style="width:58px;text-align:right;font-weight:600;color:var(--paseo-text);">' + row.value + '</span></div>';
  }).join("");
}
render("p99");
document.getElementById("btn-p99").onclick = function () { render("p99"); };
document.getElementById("btn-err").onclick = function () { render("err"); };
</script>
`;

export function VisualReplyCard({ item, theme, layout }: PluginTimelineItemProps<VisualReplyPayload>) {
  const frameRef = useRef<HtmlFrameHandle>(null);
  const modalFrameRef = useRef<HtmlFrameHandle>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [expandedOpen, setExpandedOpen] = useState(false);
  const [frameError, setFrameError] = useState<string | null>(null);

  const themeVars = useMemo(() => buildThemeVars(theme), [theme]);
  // Wrap initial HTML once per payload; live theme switches sync via postMessage without reloading the iframe.
  const initialHtml = useMemo(
    () => wrapThemedVisualHtml(item.data.html, theme),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [item.data.html],
  );

  useEffect(() => {
    setFrameError(null);
  }, [item.data.html]);

  useEffect(() => {
    frameRef.current?.postMessage({ type: "paseo-theme", vars: themeVars });
    modalFrameRef.current?.postMessage({ type: "paseo-theme", vars: themeVars });
  }, [themeVars]);

  function handleFrameMessage(targetRef: RefObject<HtmlFrameHandle | null>, message: unknown) {
    if (
      message &&
      typeof message === "object" &&
      (message as { type?: unknown }).type === "paseo-visual-ready"
    ) {
      targetRef.current?.postMessage({ type: "paseo-theme", vars: themeVars });
    }
  }

  // HtmlFrame is exported via React.forwardRef (typeof === "object"), so check truthiness.
  const canRenderFrame = Boolean(HtmlFrame);

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
      ]}
      testID="paseo-visual-reply-card"
    >
      <View style={[styles.header, { borderBottomColor: collapsed ? "transparent" : theme.colors.border }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${item.data.title}，${collapsed ? "展开" : "折叠"}`}
          onPress={() => setCollapsed((prev) => !prev)}
          style={styles.headerMain}
        >
          <Icon icon={companionIcons.visual} size={15} color={theme.colors.accent} />
          <View style={styles.titleBox}>
            <Text numberOfLines={1} style={headingStyle(theme)}>
              {item.data.title}
            </Text>
            {item.data.subtitle ? (
              <Text numberOfLines={1} style={captionStyle(theme)}>
                {item.data.subtitle}
              </Text>
            ) : null}
          </View>
        </Pressable>
        {canRenderFrame ? (
          <CompactButton
            icon={companionIcons.expand}
            accessibilityLabel="放大查看可视化卡片"
            theme={theme}
            compact={layout.compact}
            onPress={() => setExpandedOpen(true)}
            testID="paseo-visual-expand-btn"
          />
        ) : null}
        <Pressable
          accessibilityRole="button"
          onPress={() => setCollapsed((prev) => !prev)}
          style={styles.collapseBtn}
        >
          <Text style={captionStyle(theme)}>{collapsed ? "展开" : "收起"}</Text>
          <Icon
            icon={collapsed ? companionIcons.chevronDown : companionIcons.chevronUp}
            size={14}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>
      </View>

      {!collapsed ? (
        canRenderFrame ? (
          <View style={[styles.frameWrap, { backgroundColor: theme.colors.surface0 }]}>
            <HtmlFrame
              ref={frameRef}
              html={initialHtml}
              height={item.data.height ?? 240}
              autoHeight={{ min: 110, max: layout.compact ? 420 : 760 }}
              onLoad={() => {
                setFrameError(null);
                frameRef.current?.postMessage({ type: "paseo-theme", vars: themeVars });
              }}
              onMessage={(msg) => handleFrameMessage(frameRef, msg)}
              onError={(event) => {
                if (event.type === "load" || event.type === "script" || event.type === "csp") {
                  setFrameError(event.message);
                }
              }}
              testID="paseo-visual-html-frame"
            />
            {frameError ? (
              <Text style={[styles.errorText, { color: theme.colors.statusWarning }]}>
                可视化脚本提示：{frameError}
              </Text>
            ) : null}
          </View>
        ) : (
          <View style={styles.fallback}>
            <Text style={captionStyle(theme)}>当前客户端版本暂不支持 HtmlFrame 内联可视化渲染。</Text>
          </View>
        )
      ) : null}

      {canRenderFrame ? (
        <Modal title={item.data.title} open={expandedOpen} onOpenChange={setExpandedOpen}>
          <Modal.Content scrollable={false} style={styles.modalContent}>
            {expandedOpen ? (
              <HtmlFrame
                ref={modalFrameRef}
                html={initialHtml}
                fill
                scrollEnabled
                onLoad={() => modalFrameRef.current?.postMessage({ type: "paseo-theme", vars: themeVars })}
                onMessage={(msg) => handleFrameMessage(modalFrameRef, msg)}
                testID="paseo-visual-modal-frame"
              />
            ) : null}
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    overflow: "hidden",
    marginVertical: 4,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  collapseBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 4,
  },
  titleBox: { flex: 1, minWidth: 0, gap: 1 },
  frameWrap: { width: "100%", overflow: "hidden" },
  modalContent: { flex: 1, minHeight: 360, padding: 12 },
  fallback: { padding: 12 },
  errorText: { fontSize: 11, paddingHorizontal: 10, paddingVertical: 6 },
});
