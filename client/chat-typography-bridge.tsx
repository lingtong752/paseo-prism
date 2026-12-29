import { useEffect, useRef } from "react";
import { useSettings, type PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import {
  defaultChatTypographyPrefs,
  resolveEffectiveChatTypographyPrefs,
  type ChatTypographyPrefs,
} from "../shared/chat-typography-settings";
import {
  extractChatTypographyPrefs,
  preferencesSettings,
} from "../shared/preferences-settings";
import { acquireChatTypographyConsumer } from "./host-compat";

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

export function ChatTypographyBridge({ layout }: PluginChatFooterItemProps) {
  const state = useSettings(preferencesSettings);
  const ready = state.status === "ready";
  const prefs = ready ? extractChatTypographyPrefs(state.values) : defaultChatTypographyPrefs;
  useSyncChatTypography(prefs, layout.platform, ready);
  return null;
}
