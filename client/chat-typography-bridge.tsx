import {
  Component,
  Fragment,
  createElement,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type MutableRefObject,
  type ReactNode,
} from "react";
import {
  useAgent,
  useRpc,
  useSettings,
  type PluginChatFooterItemProps,
  type PluginClientContext,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { View } from "react-native";
import {
  defaultChatTypographyPrefs,
  resolveEffectiveChatTypographyPrefs,
  type ChatTypographyPrefs,
} from "../shared/chat-typography-settings";
import type { boardResolveFileRpc } from "../shared/matter-contracts";
import {
  extractChatTypographyPrefs,
  preferencesSettings,
} from "../shared/preferences-settings";
import {
  acquireChatTypographyConsumer,
  acquireSubrepoChatFileLinkBridge,
} from "./host-compat";
import type {
  OpenWorkspaceFileInMainPaneInput,
  OpenWorkspacePanelResult,
  ResolveWorkspaceFileFn,
} from "./matter/open-agent";

export type ChatTypographyBridgeProps = PluginChatFooterItemProps & {
  readonly client?: PluginClientContext;
  readonly resolveFileContract?: typeof boardResolveFileRpc;
  readonly openWorkspaceFile?: (
    client: PluginClientContext,
    input: OpenWorkspaceFileInMainPaneInput,
  ) => OpenWorkspacePanelResult;
  readonly workspaceId?: string;
};

interface SubrepoFileLinkBridgeSlotProps {
  readonly agentId?: string;
  readonly workspaceId?: string;
  readonly client: PluginClientContext;
  readonly resolveFileContract: typeof boardResolveFileRpc;
  readonly openWorkspaceFile: (
    client: PluginClientContext,
    input: OpenWorkspaceFileInMainPaneInput,
  ) => OpenWorkspacePanelResult;
}

const SUBREPO_BRIDGE_MARKER_PREFIX = "paseo-prism-subrepo-anchor-";
const HIDDEN_ANCHOR_STYLE = { width: 0, height: 0, overflow: "hidden" } as const;
let nextSubrepoBridgeMarkerSeq = 0;

const canBindSubrepoFileLinkBridge =
  typeof useRpc === "function" &&
  typeof useLayoutEffect === "function" &&
  typeof createElement === "function" &&
  typeof acquireSubrepoChatFileLinkBridge === "function";

const OptionalChatBridgeRpcErrorBoundary: ComponentType<{
  readonly onError?: () => void;
  readonly children?: ReactNode;
}> | null =
  typeof Component === "function"
    ? class OptionalChatBridgeRpcBoundaryImpl extends Component<
        { readonly onError?: () => void; readonly children?: ReactNode },
        { hasError: boolean }
      > {
        override state = { hasError: false };

        static getDerivedStateFromError(): { hasError: boolean } {
          return { hasError: true };
        }

        override componentDidCatch(): void {
          // Swallow unavailable RPC context so ChatTypographyBridge never breaks the chat footer.
          this.props.onError?.();
        }

        override render(): ReactNode {
          return this.state.hasError ? null : this.props.children;
        }
      }
    : null;

const useChatBridgeAgentWorkspaceId: (agentId?: string) => string | null =
  typeof useAgent === "function"
    ? function useRealChatBridgeAgentWorkspaceId(agentId?: string): string | null {
        const cleanId = typeof agentId === "string" ? agentId.trim() : "";
        const resolvedWorkspaceId = useAgent(cleanId, (agent) =>
          typeof agent?.workspaceId === "string" && agent.workspaceId.trim()
            ? agent.workspaceId.trim()
            : null,
        );
        return typeof resolvedWorkspaceId === "string" && resolvedWorkspaceId.trim()
          ? resolvedWorkspaceId.trim()
          : null;
      }
    : function useNoopChatBridgeAgentWorkspaceId(): string | null {
        return null;
      };

function sanitizeMarkerToken(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "0";
}

const useSubrepoBridgeMarkerId: () => string =
  typeof useId === "function"
    ? function useReactSubrepoBridgeMarkerId(): string {
        return `${SUBREPO_BRIDGE_MARKER_PREFIX}${sanitizeMarkerToken(useId())}`;
      }
    : typeof useState === "function"
      ? function useStateSubrepoBridgeMarkerId(): string {
          const [markerId] = useState(() => {
            nextSubrepoBridgeMarkerSeq += 1;
            return `${SUBREPO_BRIDGE_MARKER_PREFIX}${nextSubrepoBridgeMarkerSeq}`;
          });
          return markerId;
        }
      : function useFallbackSubrepoBridgeMarkerId(): string {
          nextSubrepoBridgeMarkerSeq += 1;
          return `${SUBREPO_BRIDGE_MARKER_PREFIX}${nextSubrepoBridgeMarkerSeq}`;
        };

const useChatBridgeMountedRef: () => MutableRefObject<boolean> =
  typeof useLayoutEffect === "function"
    ? function useLayoutChatBridgeMountedRef(): MutableRefObject<boolean> {
        const mountedRef = useRef(true);
        useLayoutEffect(() => {
          mountedRef.current = true;
          return () => {
            mountedRef.current = false;
          };
        }, []);
        return mountedRef;
      }
    : typeof useEffect === "function"
      ? function usePassiveChatBridgeMountedRef(): MutableRefObject<boolean> {
          const mountedRef = useRef(true);
          useEffect(() => {
            mountedRef.current = true;
            return () => {
              mountedRef.current = false;
            };
          }, []);
          return mountedRef;
        }
      : function useStaticChatBridgeMountedRef(): MutableRefObject<boolean> {
          return useRef(true);
        };

function SubrepoFileLinkBridgeConnector({
  agentId,
  workspaceId: explicitWorkspaceId,
  client,
  resolveFileContract,
  openWorkspaceFile,
}: SubrepoFileLinkBridgeSlotProps) {
  const agentWorkspaceId = useChatBridgeAgentWorkspaceId(agentId);
  const workspaceId = explicitWorkspaceId?.trim() || agentWorkspaceId || "";
  const invoker = useRpc(resolveFileContract);
  const fn = typeof invoker === "function" ? (invoker as ResolveWorkspaceFileFn) : null;
  const resolveFileRef = useRef<ResolveWorkspaceFileFn | null>(null);
  const markerId = useSubrepoBridgeMarkerId();

  useLayoutEffect(() => {
    resolveFileRef.current = fn;
    return () => {
      if (resolveFileRef.current === fn) resolveFileRef.current = null;
    };
  }, [fn]);

  useEffect(() => {
    if (!workspaceId || !fn || typeof acquireSubrepoChatFileLinkBridge !== "function") {
      return;
    }
    const handle = acquireSubrepoChatFileLinkBridge({
      workspaceId,
      markerId,
      resolveFile: (input) => {
        const active = resolveFileRef.current;
        if (!active) {
          return Promise.resolve({
            hasNestedSubrepos: false,
            found: false,
            directHit: false,
            workspacePath: null,
            subrepoPrefix: null,
            lineStart: null,
            column: null,
          });
        }
        return active(input);
      },
      openFile: ({ path, lineStart }) =>
        openWorkspaceFile(client, {
          targetWorkspaceId: workspaceId,
          currentWorkspaceId: workspaceId,
          path,
          ...(lineStart !== undefined ? { lineStart } : {}),
        }),
    });
    return () => {
      handle.release();
    };
  }, [client, fn, markerId, openWorkspaceFile, workspaceId]);

  if (!workspaceId || !fn) {
    return null;
  }

  return createElement(View, {
    nativeID: markerId,
    style: HIDDEN_ANCHOR_STYLE,
  });
}

function SubrepoFileLinkBridgeSlot(props: SubrepoFileLinkBridgeSlotProps) {
  if (!OptionalChatBridgeRpcErrorBoundary || !canBindSubrepoFileLinkBridge) return null;
  return createElement(
    OptionalChatBridgeRpcErrorBoundary,
    null,
    createElement(SubrepoFileLinkBridgeConnector, props),
  );
}

interface NativeResolveFileRpcConnectorProps {
  readonly contract: typeof boardResolveFileRpc;
  readonly targetRef: MutableRefObject<ResolveWorkspaceFileFn | null>;
}

function NativeResolveFileRpcConnector({
  contract,
  targetRef,
}: NativeResolveFileRpcConnectorProps) {
  const invoker = useRpc(contract);
  const fn = typeof invoker === "function" ? (invoker as ResolveWorkspaceFileFn) : null;

  useLayoutEffect(() => {
    targetRef.current = fn;
    return () => {
      if (targetRef.current === fn) {
        targetRef.current = null;
      }
    };
  }, [fn, targetRef]);

  return null;
}

function NativeResolveFileRpcSlot(props: NativeResolveFileRpcConnectorProps) {
  if (
    !OptionalChatBridgeRpcErrorBoundary ||
    typeof useRpc !== "function" ||
    typeof useLayoutEffect !== "function" ||
    typeof createElement !== "function"
  ) {
    return null;
  }
  return createElement(
    OptionalChatBridgeRpcErrorBoundary,
    {
      onError: () => {
        props.targetRef.current = null;
      },
    },
    createElement(NativeResolveFileRpcConnector, props),
  );
}

interface NativeAgentWorkspaceConnectorProps {
  readonly agentId?: string;
  readonly targetRef: MutableRefObject<string | null>;
}

function NativeAgentWorkspaceConnector({
  agentId,
  targetRef,
}: NativeAgentWorkspaceConnectorProps) {
  const workspaceId = useChatBridgeAgentWorkspaceId(agentId);

  useLayoutEffect(() => {
    targetRef.current = workspaceId;
    return () => {
      if (targetRef.current === workspaceId) {
        targetRef.current = null;
      }
    };
  }, [targetRef, workspaceId]);

  return null;
}

function NativeAgentWorkspaceSlot(props: NativeAgentWorkspaceConnectorProps) {
  if (
    !OptionalChatBridgeRpcErrorBoundary ||
    typeof useLayoutEffect !== "function" ||
    typeof createElement !== "function"
  ) {
    return null;
  }
  return createElement(
    OptionalChatBridgeRpcErrorBoundary,
    {
      onError: () => {
        props.targetRef.current = null;
      },
    },
    createElement(NativeAgentWorkspaceConnector, props),
  );
}

export function createNativeDenseAssistantMessageWithFileOpener<
  TData,
  TProps extends PluginTimelineItemProps<TData> = PluginTimelineItemProps<TData>,
>(
  BaseComponent: ComponentType<
    TProps & {
      readonly onOpenFilePath?: (filePath: string) => boolean | void | Promise<boolean | void>;
    }
  >,
  options: {
    readonly client: PluginClientContext;
    readonly resolveFileContract: typeof boardResolveFileRpc;
    readonly openWorkspaceFile: (
      client: PluginClientContext,
      input: OpenWorkspaceFileInMainPaneInput,
    ) => OpenWorkspacePanelResult;
  },
): ComponentType<TProps> {
  return function NativeDenseAssistantMessageWithFileOpener(props: TProps) {
    const workspaceIdRef = useRef<string | null>(null);
    const resolveFileRpcRef = useRef<ResolveWorkspaceFileFn | null>(null);
    const mountedRef = useChatBridgeMountedRef();

    const handleOpenFilePath = async (rawPath: string): Promise<boolean> => {
      if (!mountedRef.current) return false;
      const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
      const workspaceId = workspaceIdRef.current;
      if (!trimmed || !workspaceId) return false;
      const resolver = resolveFileRpcRef.current;
      if (typeof resolver === "function") {
        try {
          const resolved = await resolver({
            workspaceId,
            filePath: trimmed,
          });
          if (!mountedRef.current) return false;
          if (resolved?.found && typeof resolved.workspacePath === "string" && resolved.workspacePath.trim()) {
            const openResult = options.openWorkspaceFile(options.client, {
              targetWorkspaceId: workspaceId,
              currentWorkspaceId: workspaceId,
              path: resolved.workspacePath.trim(),
              ...(typeof resolved.lineStart === "number" ? { lineStart: resolved.lineStart } : {}),
            });
            return openResult?.ok === true;
          }
          if (resolved && resolved.found === false) {
            return false;
          }
        } catch {
          if (!mountedRef.current) return false;
          // Fall back to direct host file open when RPC fails transiently.
        }
      }
      if (!mountedRef.current) return false;
      const fallbackResult = options.openWorkspaceFile(options.client, {
        targetWorkspaceId: workspaceId,
        currentWorkspaceId: workspaceId,
        path: trimmed,
      });
      return fallbackResult?.ok === true;
    };

    return createElement(
      Fragment,
      null,
      createElement(NativeAgentWorkspaceSlot, {
        agentId: props.agentId,
        targetRef: workspaceIdRef,
      }),
      createElement(NativeResolveFileRpcSlot, {
        contract: options.resolveFileContract,
        targetRef: resolveFileRpcRef,
      }),
      createElement(BaseComponent, {
        ...props,
        onOpenFilePath: handleOpenFilePath,
      }),
    );
  };
}

export function useChatTypographyPrefs(): ChatTypographyPrefs {
  const state = useSettings(preferencesSettings);
  return state.status === "ready"
    ? extractChatTypographyPrefs(state.values)
    : defaultChatTypographyPrefs;
}

export function useSyncChatTypography(
  prefs: ChatTypographyPrefs,
  platform?: string,
  ready = true,
): void {
  const consumerRef = useRef<ReturnType<typeof acquireChatTypographyConsumer> | null>(null);
  const shouldSync = ready && (!platform || platform === "web");
  const effectivePrefs = resolveEffectiveChatTypographyPrefs(prefs);

  useEffect(() => {
    if (!shouldSync) {
      consumerRef.current?.release();
      consumerRef.current = null;
      return;
    }
    if (!consumerRef.current) {
      consumerRef.current = acquireChatTypographyConsumer(effectivePrefs);
    } else {
      consumerRef.current.update(effectivePrefs);
    }
  }, [
    shouldSync,
    effectivePrefs.enabled,
    effectivePrefs.density,
  ]);

  useEffect(() => {
    return () => {
      consumerRef.current?.release();
      consumerRef.current = null;
    };
  }, []);
}

export function ChatTypographyBridge({
  agentId,
  layout,
  client,
  resolveFileContract,
  openWorkspaceFile,
  workspaceId,
}: ChatTypographyBridgeProps) {
  const state = useSettings(preferencesSettings);
  const ready = state.status === "ready";
  const prefs = ready ? extractChatTypographyPrefs(state.values) : defaultChatTypographyPrefs;
  useSyncChatTypography(prefs, layout.platform, ready);
  if (
    layout?.platform !== "web" ||
    !OptionalChatBridgeRpcErrorBoundary ||
    !canBindSubrepoFileLinkBridge ||
    !client ||
    !resolveFileContract ||
    typeof openWorkspaceFile !== "function" ||
    (!workspaceId && !agentId)
  ) {
    return null;
  }
  return createElement(SubrepoFileLinkBridgeSlot, {
    agentId,
    workspaceId,
    client,
    resolveFileContract,
    openWorkspaceFile,
  });
}
