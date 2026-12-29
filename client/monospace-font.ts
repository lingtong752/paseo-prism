import { Platform } from "react-native";

export const WEB_MONOSPACE_FONT_FAMILY =
  "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";

export interface MonospacePlatformLike {
  readonly OS?: string;
  readonly select?: <T>(specifics: {
    web?: T;
    ios?: T;
    android?: T;
    default: T;
  }) => T;
}

export function getMonospaceFontFamily(
  platform: MonospacePlatformLike | undefined = Platform,
): string {
  const selected = platform?.select?.({
    web: WEB_MONOSPACE_FONT_FAMILY,
    ios: "Menlo",
    android: "monospace",
    default: "monospace",
  });
  if (typeof selected === "string" && selected.length > 0) {
    return selected;
  }
  if (platform?.OS === "web") return WEB_MONOSPACE_FONT_FAMILY;
  if (platform?.OS === "ios") return "Menlo";
  return "monospace";
}

export const MONOSPACE_FONT_FAMILY = getMonospaceFontFamily(Platform);
