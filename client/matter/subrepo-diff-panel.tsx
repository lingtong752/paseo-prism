import {
  Component,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  useRpc,
  useTranslation,
  type PluginClientContext,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { z } from "zod";
import {
  boardInspectDiffRpc,
  type BoardInspectDiffOutput,
  type SubrepoDiffFile,
  type SubrepoDiffFileStatus,
} from "../../shared/matter-contracts";
import { MONOSPACE_FONT_FAMILY } from "../monospace-font";
import { isDarkTheme } from "../status/comet-border";
import { panelColors } from "./execution-panel-elements";
import { matterMessages, type MatterTranslate } from "./messages";
import {
  SUBREPO_DIFF_PANEL_ID,
  openWorkspaceDiffInMainPane,
  openWorkspaceFileInMainPane,
} from "./open-agent";

export { SUBREPO_DIFF_PANEL_ID };

export const subrepoDiffPanelParamsSchema = z.object({
  repoPath: z.string().optional(),
  focusPath: z.string().optional(),
  filesCsv: z.string().optional(),
});
export type SubrepoDiffPanelParams = z.infer<typeof subrepoDiffPanelParamsSchema>;

type DiffScope = "all" | "evidence";

interface SubrepoDiffRpcBoundaryProps {
  readonly renderFallback: () => ReactNode;
  readonly children: ReactNode;
}

const SubrepoDiffRpcErrorBoundary: ComponentType<SubrepoDiffRpcBoundaryProps> | null =
  typeof Component === "function"
    ? class SubrepoDiffRpcErrorBoundaryImpl extends Component<
        SubrepoDiffRpcBoundaryProps,
        { hasError: boolean }
      > {
        override state = { hasError: false };

        static getDerivedStateFromError(): { hasError: boolean } {
          return { hasError: true };
        }

        override componentDidCatch(): void {
        }

        override render(): ReactNode {
          return this.state.hasError ? this.props.renderFallback() : this.props.children;
        }
      }
    : null;

const useOptionalToast: () => ReturnType<typeof useToast> | undefined =
  typeof useToast === "function" ? useToast : () => undefined;

function parseFilesCsv(filesCsv?: string): string[] {
  if (typeof filesCsv !== "string" || !filesCsv.trim()) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const part of filesCsv.split(",")) {
    const clean = part.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    result.push(clean);
  }
  return result;
}

function renderStatusLabel(status: SubrepoDiffFileStatus, t: MatterTranslate): string {
  switch (status) {
    case "added":
      return t("subrepoDiffStatusAdded");
    case "deleted":
      return t("subrepoDiffStatusDeleted");
    case "renamed":
      return t("subrepoDiffStatusRenamed");
    case "untracked":
      return t("subrepoDiffStatusUntracked");
    default:
      return t("subrepoDiffStatusModified");
  }
}

function statusToneColors(
  status: SubrepoDiffFileStatus,
  colors: ReturnType<typeof panelColors>,
  dark: boolean,
): { readonly fg: string; readonly bg: string } {
  if (status === "added" || status === "untracked") {
    return {
      fg: colors.done,
      bg: dark ? "rgba(34, 197, 94, 0.16)" : "rgba(22, 163, 74, 0.12)",
    };
  }
  if (status === "deleted") {
    return {
      fg: colors.error,
      bg: dark ? "rgba(248, 113, 113, 0.16)" : "rgba(220, 38, 38, 0.12)",
    };
  }
  if (status === "renamed") {
    return {
      fg: colors.running,
      bg: dark ? "rgba(129, 140, 248, 0.16)" : "rgba(67, 56, 202, 0.11)",
    };
  }
  return {
    fg: colors.permission,
    bg: dark ? "rgba(251, 191, 36, 0.16)" : "rgba(217, 119, 6, 0.12)",
  };
}

type DiffLineKind = "add" | "del" | "hunk" | "meta" | "context";

function classifyDiffLine(line: string): DiffLineKind {
  if (
    line.startsWith("diff --git") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    line.startsWith("new file mode") ||
    line.startsWith("deleted file mode") ||
    line.startsWith("rename from ") ||
    line.startsWith("rename to ")
  ) {
    return "meta";
  }
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "context";
}

function pickInitialFilePath(
  files: readonly SubrepoDiffFile[],
  previousPath: string | null,
  focusPath?: string,
): string | null {
  if (files.length === 0) return null;
  if (previousPath) {
    const stillPresent = files.find((file) => file.workspacePath === previousPath);
    if (stillPresent) return stillPresent.workspacePath;
  }
  const cleanFocus = typeof focusPath === "string" ? focusPath.trim() : "";
  if (cleanFocus) {
    const byFocus = files.find(
      (file) => file.workspacePath === cleanFocus || file.path === cleanFocus,
    );
    if (byFocus) return byFocus.workspacePath;
  }
  return files[0].workspacePath;
}

interface SubrepoDiffInternalProps extends PluginWorkspacePanelProps<SubrepoDiffPanelParams> {
  readonly client: PluginClientContext;
}

function SubrepoDiffFallbackView({
  client,
  workspaceId,
  theme,
  layout,
  host,
  navigation,
}: SubrepoDiffInternalProps) {
  const { t } = useTranslation(matterMessages);
  const toast = useOptionalToast();
  const compact = Boolean(layout?.compact);
  const colors = panelColors(theme);
  const borderColor = theme.colors.border ?? colors.sep;
  const surfaceBg = theme.colors.surface0 ?? theme.colors.surface1 ?? "#ffffff";
  const fgColor = theme.colors.foreground ?? colors.text;
  const mutedColor = theme.colors.foregroundMuted ?? colors.muted;

  const handleOpenHostDiff = () => {
    openWorkspaceDiffInMainPane(client, {
      targetWorkspaceId: workspaceId,
      currentWorkspaceId: workspaceId,
      ...(host?.id ? { hostId: host.id } : {}),
      ...(navigation ? { navigation } : {}),
      hideExplorer: compact,
      onError: () => toast?.error?.(t("openEvidenceDiffError")),
    });
  };

  return (
    <View
      style={[styles.container, { backgroundColor: surfaceBg }]}
      testID="paseo-subrepo-diff-fallback"
    >
      <View style={styles.centerState}>
        <Text style={[styles.stateTitle, { color: fgColor }]}>{t("subrepoDiffTitle")}</Text>
        <Text style={[styles.stateText, { color: mutedColor }]}>
          {t("subrepoDiffUnavailable")}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("subrepoDiffOpenHost")}
          onPress={handleOpenHostDiff}
          style={({ pressed }) => [
            styles.actionBtn,
            { borderColor, backgroundColor: theme.colors.surface2 ?? colors.hoverBg },
            pressed && styles.pressed,
          ]}
          testID="subrepo-diff-open-host-fallback"
        >
          <Text style={[styles.actionBtnText, { color: fgColor }]}>
            {t("subrepoDiffOpenHost")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

function SubrepoDiffPatchView({
  file,
  theme,
  dark,
  colors,
  t,
  onOpenFile,
}: {
  readonly file: SubrepoDiffFile;
  readonly theme: PluginWorkspacePanelProps<SubrepoDiffPanelParams>["theme"];
  readonly dark: boolean;
  readonly colors: ReturnType<typeof panelColors>;
  readonly t: MatterTranslate;
  readonly onOpenFile: (workspacePath: string) => void;
}) {
  const borderColor = theme.colors.border ?? colors.sep;
  const headerBg = theme.colors.surface1 ?? theme.colors.surface0 ?? "transparent";
  const fgColor = theme.colors.foreground ?? colors.text;
  const mutedColor = theme.colors.foregroundMuted ?? colors.muted;
  const accentColor = theme.colors.accent ?? colors.running;
  const addBg = dark ? "rgba(34, 197, 94, 0.14)" : "rgba(22, 163, 74, 0.10)";
  const delBg = dark ? "rgba(248, 113, 113, 0.14)" : "rgba(220, 38, 38, 0.10)";
  const hunkBg = dark ? "rgba(129, 140, 248, 0.14)" : "rgba(67, 56, 202, 0.08)";

  const lines = useMemo(() => {
    if (!file.patch) return [];
    return file.patch.split("\n");
  }, [file.patch]);

  return (
    <View style={styles.diffPane} testID="subrepo-diff-preview">
      <View
        style={[
          styles.diffPaneHeader,
          { backgroundColor: headerBg, borderBottomColor: borderColor },
        ]}
      >
        <View style={styles.diffPaneTitleWrap}>
          <Text
            numberOfLines={1}
            style={[styles.diffPanePath, { color: fgColor }]}
            testID="subrepo-diff-selected-path"
          >
            {file.workspacePath}
          </Text>
          <View style={styles.fileStatRow}>
            <Text style={[styles.statAdd, { color: colors.done }]}>
              {`+${file.additions}`}
            </Text>
            <Text style={[styles.statDel, { color: colors.error }]}>
              {`-${file.deletions}`}
            </Text>
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("subrepoDiffOpenFile")}
          hitSlop={4}
          onPress={() => onOpenFile(file.workspacePath)}
          style={({ pressed }) => [
            styles.actionBtn,
            { borderColor, backgroundColor: theme.colors.surface2 ?? colors.hoverBg },
            pressed && styles.pressed,
          ]}
          testID="subrepo-diff-open-file"
        >
          <Text numberOfLines={1} style={[styles.actionBtnText, { color: accentColor }]}>
            {t("subrepoDiffOpenFile")}
          </Text>
        </Pressable>
      </View>
      <ScrollView style={styles.diffScrollVertical} nestedScrollEnabled>
        <ScrollView horizontal nestedScrollEnabled>
          <View style={styles.diffLinesWrap}>
            {lines.length === 0 ? (
              <Text style={[styles.diffEmptyText, { color: mutedColor }]}>
                {t("subrepoDiffEmpty")}
              </Text>
            ) : (
              lines.map((line, index) => {
                const kind = classifyDiffLine(line);
                const lineBg =
                  kind === "add"
                    ? addBg
                    : kind === "del"
                      ? delBg
                      : kind === "hunk"
                        ? hunkBg
                        : "transparent";
                const lineColor =
                  kind === "add"
                    ? colors.done
                    : kind === "del"
                      ? colors.error
                      : kind === "hunk"
                        ? accentColor
                        : kind === "meta"
                          ? mutedColor
                          : fgColor;
                return (
                  <View
                    key={`${file.workspacePath}:${index}`}
                    style={[styles.diffLineRow, { backgroundColor: lineBg }]}
                  >
                    <Text selectable style={[styles.diffLineText, { color: lineColor }]}>
                      {line.length > 0 ? line : " "}
                    </Text>
                  </View>
                );
              })
            )}
          </View>
        </ScrollView>
      </ScrollView>
    </View>
  );
}

function SubrepoDiffPanelLive({
  client,
  workspaceId,
  params,
  revision,
  theme,
  layout,
  host,
  navigation,
}: SubrepoDiffInternalProps) {
  const { t } = useTranslation(matterMessages);
  const toast = useOptionalToast();
  const inspectDiffRpc = useRpc(boardInspectDiffRpc);
  const inspectDiffRpcRef = useRef(inspectDiffRpc);
  useLayoutEffect(() => {
    inspectDiffRpcRef.current = inspectDiffRpc;
  }, [inspectDiffRpc]);
  const compact = Boolean(layout?.compact);
  const dark = isDarkTheme(theme);
  const colors = panelColors(theme);

  const repoPathParam = typeof params?.repoPath === "string" && params.repoPath.trim()
    ? params.repoPath.trim()
    : undefined;
  const focusPathParam = typeof params?.focusPath === "string" && params.focusPath.trim()
    ? params.focusPath.trim()
    : undefined;
  const filesCsvParam = typeof params?.filesCsv === "string" && params.filesCsv.trim()
    ? params.filesCsv.trim()
    : undefined;
  const candidateFiles = useMemo(() => parseFilesCsv(filesCsvParam), [filesCsvParam]);
  const hasEvidenceScope = candidateFiles.length > 0;

  const [scope, setScope] = useState<DiffScope>(hasEvidenceScope ? "evidence" : "all");
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [result, setResult] = useState<BoardInspectDiffOutput | null>(null);
  const [selectedWorkspacePath, setSelectedWorkspacePath] = useState<string | null>(null);

  const lastFilesCsvRef = useRef<string | undefined>(filesCsvParam);
  useEffect(() => {
    if (lastFilesCsvRef.current !== filesCsvParam) {
      lastFilesCsvRef.current = filesCsvParam;
      setScope(candidateFiles.length > 0 ? "evidence" : "all");
    }
  }, [filesCsvParam, candidateFiles.length]);

  const lastFocusPathRef = useRef<string | undefined>(focusPathParam);
  useEffect(() => {
    if (lastFocusPathRef.current !== focusPathParam) {
      lastFocusPathRef.current = focusPathParam;
      const cleanFocus = typeof focusPathParam === "string" ? focusPathParam.trim() : "";
      if (cleanFocus) {
        setSelectedWorkspacePath(() => {
          const files = result?.files ?? [];
          const match = files.find(
            (file) => file.workspacePath === cleanFocus || file.path === cleanFocus,
          );
          return match ? match.workspacePath : null;
        });
      }
    }
  }, [focusPathParam, result]);

  const effectiveScope: DiffScope = hasEvidenceScope ? scope : "all";

  useEffect(() => {
    const invokeInspectDiff = inspectDiffRpcRef.current;
    if (!workspaceId || typeof invokeInspectDiff !== "function") {
      setLoading(false);
      setLoadError(true);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(false);
    void invokeInspectDiff({
      workspaceId,
      ...(repoPathParam ? { repoPath: repoPathParam } : {}),
      ...(candidateFiles.length > 0 ? { candidateFiles } : {}),
      scope: effectiveScope,
    }).then(
      (output) => {
        if (cancelled) return;
        setResult(output);
        setSelectedWorkspacePath((prev) =>
          pickInitialFilePath(output.files, prev, focusPathParam),
        );
        setLoading(false);
      },
      () => {
        if (cancelled) return;
        setLoadError(true);
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [
    workspaceId,
    repoPathParam,
    candidateFiles,
    effectiveScope,
    focusPathParam,
    revision,
    refreshNonce,
  ]);

  const handleRefresh = useCallback(() => {
    setRefreshNonce((prev) => prev + 1);
  }, []);

  const handleOpenHostDiff = useCallback(() => {
    openWorkspaceDiffInMainPane(client, {
      targetWorkspaceId: workspaceId,
      currentWorkspaceId: workspaceId,
      ...(host?.id ? { hostId: host.id } : {}),
      ...(navigation ? { navigation } : {}),
      hideExplorer: compact,
      onError: () => toast?.error?.(t("openEvidenceDiffError")),
    });
  }, [client, workspaceId, host?.id, navigation, compact, toast, t]);

  const handleOpenFile = useCallback(
    (workspacePath: string) => {
      openWorkspaceFileInMainPane(client, {
        path: workspacePath,
        targetWorkspaceId: workspaceId,
        currentWorkspaceId: workspaceId,
        ...(host?.id ? { hostId: host.id } : {}),
        ...(navigation ? { navigation } : {}),
        hideExplorer: compact,
        onError: () => toast?.error?.(t("openEvidenceFileError")),
      });
    },
    [client, workspaceId, host?.id, navigation, compact, toast, t],
  );

  const surface0 = theme.colors.surface0 ?? "#ffffff";
  const surface1 = theme.colors.surface1 ?? surface0;
  const surface2 = theme.colors.surface2 ?? colors.hoverBg;
  const borderColor = theme.colors.border ?? colors.sep;
  const fgColor = theme.colors.foreground ?? colors.text;
  const mutedColor = theme.colors.foregroundMuted ?? colors.muted;
  const accentColor = theme.colors.accent ?? colors.running;
  const accentFgColor = theme.colors.accentForeground ?? "#ffffff";

  const files = result?.files ?? [];
  const selectedFile = useMemo(() => {
    if (files.length === 0) return null;
    return (
      files.find((file) => file.workspacePath === selectedWorkspacePath) ??
      files[0]
    );
  }, [files, selectedWorkspacePath]);

  const displayedRepoPath = result?.repoPath ?? repoPathParam ?? ".";
  const displayedBranch = result?.branch ?? null;
  const hintText = useMemo(() => {
    if (!result) return null;
    if (result.reason === "unborn_head") return t("subrepoDiffUnbornHint");
    if (result.reason === "subrepo_changes" && result.repoPath && result.repoPath !== ".") {
      return t("subrepoDiffSubrepoHint", { repoPath: result.repoPath });
    }
    return null;
  }, [result, t]);

  return (
    <View
      style={[styles.container, { backgroundColor: surface0 }]}
      testID="paseo-subrepo-diff-panel"
    >
      <View
        style={[
          styles.toolbar,
          compact && styles.toolbarCompact,
          { backgroundColor: surface1, borderBottomColor: borderColor },
        ]}
      >
        <View style={styles.toolbarIdentity}>
          <Text numberOfLines={1} style={[styles.toolbarTitle, { color: fgColor }]}>
            {t("subrepoDiffTitle")}
          </Text>
          <View style={[styles.badge, { backgroundColor: surface2, borderColor }]}>
            <Text
              numberOfLines={1}
              style={[styles.badgeMonoText, { color: fgColor }]}
              testID="subrepo-diff-repo-path"
            >
              {displayedRepoPath}
            </Text>
          </View>
          {displayedBranch ? (
            <View style={[styles.badge, { backgroundColor: surface2, borderColor }]}>
              <Text
                numberOfLines={1}
                style={[styles.badgeMonoText, { color: mutedColor }]}
                testID="subrepo-diff-branch"
              >
                {displayedBranch}
              </Text>
            </View>
          ) : null}
          {result && result.mode !== "unavailable" ? (
            <View style={styles.summaryStats} testID="subrepo-diff-summary-stats">
              <Text style={[styles.statAdd, { color: colors.done }]}>
                {`+${result.totalAdditions}`}
              </Text>
              <Text style={[styles.statDel, { color: colors.error }]}>
                {`-${result.totalDeletions}`}
              </Text>
              <Text style={[styles.statMuted, { color: mutedColor }]}>
                {`· ${t("subrepoDiffFileCount", { count: files.length })}`}
              </Text>
            </View>
          ) : null}
        </View>

        <View style={styles.toolbarActions}>
          {hasEvidenceScope ? (
            <View
              style={[styles.scopeToggleGroup, { borderColor, backgroundColor: surface0 }]}
              testID="subrepo-diff-scope-toggle"
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: effectiveScope === "evidence" }}
                onPress={() => setScope("evidence")}
                style={[
                  styles.scopeBtn,
                  effectiveScope === "evidence" && { backgroundColor: accentColor },
                ]}
                testID="subrepo-diff-scope-evidence"
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.scopeBtnText,
                    { color: effectiveScope === "evidence" ? accentFgColor : mutedColor },
                  ]}
                >
                  {t("subrepoDiffScopeEvidence")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: effectiveScope === "all" }}
                onPress={() => setScope("all")}
                style={[
                  styles.scopeBtn,
                  effectiveScope === "all" && { backgroundColor: accentColor },
                ]}
                testID="subrepo-diff-scope-all"
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.scopeBtnText,
                    { color: effectiveScope === "all" ? accentFgColor : mutedColor },
                  ]}
                >
                  {t("subrepoDiffScopeAll")}
                </Text>
              </Pressable>
            </View>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("subrepoDiffRefresh")}
            hitSlop={4}
            onPress={handleRefresh}
            style={({ pressed }) => [
              styles.actionBtn,
              { borderColor, backgroundColor: surface2 },
              pressed && styles.pressed,
            ]}
            testID="subrepo-diff-refresh"
          >
            <Text numberOfLines={1} style={[styles.actionBtnText, { color: fgColor }]}>
              {t("subrepoDiffRefresh")}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("subrepoDiffOpenHost")}
            hitSlop={4}
            onPress={handleOpenHostDiff}
            style={({ pressed }) => [
              styles.actionBtn,
              { borderColor, backgroundColor: surface2 },
              pressed && styles.pressed,
            ]}
            testID="subrepo-diff-open-host"
          >
            <Text numberOfLines={1} style={[styles.actionBtnText, { color: accentColor }]}>
              {t("subrepoDiffOpenHost")}
            </Text>
          </Pressable>
        </View>
      </View>

      {hintText || result?.truncated ? (
        <View
          style={[
            styles.banner,
            { backgroundColor: surface1, borderBottomColor: borderColor },
          ]}
          testID="subrepo-diff-banner"
        >
          {hintText ? (
            <Text numberOfLines={2} style={[styles.bannerText, { color: mutedColor }]}>
              {hintText}
            </Text>
          ) : null}
          {result?.truncated ? (
            <Text
              numberOfLines={1}
              style={[styles.bannerWarnText, { color: colors.permission }]}
              testID="subrepo-diff-truncated-hint"
            >
              {t("subrepoDiffTruncated")}
            </Text>
          ) : null}
        </View>
      ) : null}

      {loading ? (
        <View style={styles.centerState} testID="subrepo-diff-loading">
          <ActivityIndicator size="small" color={accentColor} />
          <Text style={[styles.stateText, { color: mutedColor }]}>
            {t("subrepoDiffLoading")}
          </Text>
        </View>
      ) : loadError ? (
        <View style={styles.centerState} testID="subrepo-diff-error">
          <Text style={[styles.stateText, { color: colors.error }]}>
            {t("subrepoDiffLoadError")}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={handleRefresh}
            style={({ pressed }) => [
              styles.actionBtn,
              { borderColor, backgroundColor: surface2 },
              pressed && styles.pressed,
            ]}
          >
            <Text style={[styles.actionBtnText, { color: fgColor }]}>
              {t("subrepoDiffRefresh")}
            </Text>
          </Pressable>
        </View>
      ) : !result || result.mode === "unavailable" ? (
        <View style={styles.centerState} testID="subrepo-diff-unavailable">
          <Text style={[styles.stateText, { color: mutedColor }]}>
            {t("subrepoDiffUnavailable")}
          </Text>
        </View>
      ) : files.length === 0 ? (
        <View style={styles.centerState} testID="subrepo-diff-empty">
          <Text style={[styles.stateText, { color: mutedColor }]}>
            {t("subrepoDiffEmpty")}
          </Text>
        </View>
      ) : (
        <View
          style={[styles.body, compact ? styles.bodyCompact : styles.bodyWide]}
          testID="subrepo-diff-body"
        >
          <View
            style={[
              styles.fileListPane,
              compact
                ? [styles.fileListPaneCompact, { borderBottomColor: borderColor }]
                : [styles.fileListPaneWide, { borderRightColor: borderColor }],
              { backgroundColor: surface1 },
            ]}
          >
            <ScrollView
              style={compact ? styles.fileListScrollCompact : styles.fileListScroll}
              nestedScrollEnabled
              testID="subrepo-diff-file-list-scroll"
            >
              {files.map((file, index) => {
                const isSelected = selectedFile?.workspacePath === file.workspacePath;
                const tone = statusToneColors(file.status, colors, dark);
                return (
                  <Pressable
                    key={file.workspacePath}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSelected }}
                    onPress={() => setSelectedWorkspacePath(file.workspacePath)}
                    style={({ pressed }) => [
                      styles.fileRow,
                      {
                        borderBottomColor: borderColor,
                        backgroundColor: isSelected ? surface2 : "transparent",
                      },
                      pressed && styles.pressed,
                    ]}
                    testID={`subrepo-diff-file-${index}`}
                  >
                    <View style={[styles.statusBadge, { backgroundColor: tone.bg }]}>
                      <Text style={[styles.statusBadgeText, { color: tone.fg }]}>
                        {renderStatusLabel(file.status, t)}
                      </Text>
                    </View>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.fileRowPath,
                        { color: isSelected ? fgColor : mutedColor },
                        isSelected && styles.fileRowPathSelected,
                      ]}
                    >
                      {file.path}
                    </Text>
                    <View style={styles.fileStatRow}>
                      <Text style={[styles.statAddSmall, { color: colors.done }]}>
                        {`+${file.additions}`}
                      </Text>
                      <Text style={[styles.statDelSmall, { color: colors.error }]}>
                        {`-${file.deletions}`}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
          {selectedFile ? (
            <SubrepoDiffPatchView
              file={selectedFile}
              theme={theme}
              dark={dark}
              colors={colors}
              t={t}
              onOpenFile={handleOpenFile}
            />
          ) : null}
        </View>
      )}
    </View>
  );
}

export function createSubrepoDiffPanel(client: PluginClientContext) {
  return function SubrepoDiffPanel(
    props: PluginWorkspacePanelProps<SubrepoDiffPanelParams>,
  ) {
    if (SubrepoDiffRpcErrorBoundary) {
      return (
        <SubrepoDiffRpcErrorBoundary
          renderFallback={() => <SubrepoDiffFallbackView client={client} {...props} />}
        >
          <SubrepoDiffPanelLive client={client} {...props} />
        </SubrepoDiffRpcErrorBoundary>
      );
    }
    return <SubrepoDiffPanelLive client={client} {...props} />;
  };
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    minHeight: 0,
  },
  toolbar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  toolbarCompact: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 6,
  },
  toolbarIdentity: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    minWidth: 0,
  },
  toolbarTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  badge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 220,
  },
  badgeMonoText: {
    fontSize: 11,
    fontWeight: "500",
    fontFamily: MONOSPACE_FONT_FAMILY,
  },
  summaryStats: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  statAdd: {
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  statDel: {
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  statMuted: {
    fontSize: 11,
    fontWeight: "500",
  },
  toolbarActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  scopeToggleGroup: {
    flexDirection: "row",
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  scopeBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    justifyContent: "center",
    alignItems: "center",
  },
  scopeBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  actionBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
    alignItems: "center",
  },
  actionBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  pressed: {
    opacity: 0.7,
  },
  banner: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  bannerText: {
    fontSize: 11,
    lineHeight: 15,
  },
  bannerWarnText: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: "500",
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    padding: 20,
  },
  stateTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  stateText: {
    fontSize: 12,
    lineHeight: 17,
    textAlign: "center",
  },
  body: {
    flex: 1,
    minHeight: 0,
  },
  bodyWide: {
    flexDirection: "row",
  },
  bodyCompact: {
    flexDirection: "column",
  },
  fileListPane: {
    minHeight: 0,
  },
  fileListPaneWide: {
    width: 248,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  fileListPaneCompact: {
    maxHeight: 180,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  fileListScroll: {
    flex: 1,
  },
  fileListScrollCompact: {
    maxHeight: 180,
    flexGrow: 0,
  },
  fileRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  statusBadge: {
    minWidth: 18,
    paddingHorizontal: 4,
    paddingVertical: 1,
    borderRadius: 4,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  statusBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  fileRowPath: {
    flex: 1,
    minWidth: 0,
    fontSize: 11.5,
    fontFamily: MONOSPACE_FONT_FAMILY,
  },
  fileRowPathSelected: {
    fontWeight: "600",
  },
  fileStatRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  statAddSmall: {
    fontSize: 10.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  statDelSmall: {
    fontSize: 10.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  diffPane: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  diffPaneHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  diffPaneTitleWrap: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  diffPanePath: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: 11.5,
    fontWeight: "600",
    fontFamily: MONOSPACE_FONT_FAMILY,
  },
  diffScrollVertical: {
    flex: 1,
  },
  diffLinesWrap: {
    minWidth: "100%",
    paddingVertical: 4,
  },
  diffEmptyText: {
    fontSize: 11.5,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  diffLineRow: {
    paddingHorizontal: 12,
    paddingVertical: 1,
  },
  diffLineText: {
    fontSize: 11.5,
    lineHeight: 17,
    fontFamily: MONOSPACE_FONT_FAMILY,
  },
});
