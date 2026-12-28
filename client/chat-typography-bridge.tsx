import { useEffect, useRef } from "react";
import { useSettings, type PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import {
  chatTypographySettings,
  defaultChatTypographyPrefs,
  type ChatTypographyPrefs,
} from "../shared/chat-typography-settings";
import { acquireChatTypographyConsumer } from "./host-compat";

export function useChatTypographyPrefs(): ChatTypographyPrefs {
  const state = useSettings(chatTypographySettings);
  return state.status === "ready" ? state.values : defaultChatTypographyPrefs;
}

export function useSyncChatTypography(prefs: ChatTypographyPrefs, platform?: string): void {
  const consumerRef = useRef<ReturnType<typeof acquireChatTypographyConsumer> | null>(null);
  const enabledOnPlatform = !platform || platform === "web";

  useEffect(() => {
    if (!enabledOnPlatform) {
      consumerRef.current?.release();
      consumerRef.current = null;
      return;
    }
    if (!consumerRef.current) {
      consumerRef.current = acquireChatTypographyConsumer(prefs);
    } else {
      consumerRef.current.update(prefs);
    }
  }, [
    enabledOnPlatform,
    prefs.enabled,
    prefs.density,
    prefs.quietProcessRails,
    prefs.distinctLinks,
    prefs.compactUserBubble,
    prefs.compactTablesAndCode,
  ]);

  useEffect(() => {
    return () => {
      consumerRef.current?.release();
      consumerRef.current = null;
    };
  }, []);
}

export function ChatTypographyBridge({ layout }: PluginChatFooterItemProps) {
  const prefs = useChatTypographyPrefs();
  useSyncChatTypography(prefs, layout.platform);
  return null;
}
