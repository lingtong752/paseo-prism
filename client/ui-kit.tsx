import type { PluginHostProps, PluginIcon } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, StyleSheet, Text } from "react-native";

export type Theme = PluginHostProps["theme"];

export function captionStyle(theme: Theme) {
  return { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
}

export function headingStyle(theme: Theme) {
  return { color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" as const };
}

export function CompactButton({
  label,
  icon,
  theme,
  onPress,
  disabled = false,
  primary = false,
  danger = false,
  active = false,
  compact = false,
  accessibilityLabel,
  testID,
}: {
  label?: string;
  icon?: PluginIcon;
  theme: Theme;
  onPress(): void;
  disabled?: boolean;
  primary?: boolean;
  danger?: boolean;
  active?: boolean;
  compact?: boolean;
  accessibilityLabel?: string;
  testID?: string;
}) {
  const foregroundColor = disabled
    ? theme.colors.foregroundMuted
    : primary
      ? theme.colors.accentForeground
      : danger
        ? theme.colors.statusDanger
        : active
          ? theme.colors.accent
          : theme.colors.foreground;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label ?? (typeof icon === "string" ? icon : undefined)}
      accessibilityState={{ disabled, selected: active }}
      hitSlop={compact || Platform.OS !== "web" ? 5 : 2}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [
        styles.button,
        compact || Platform.OS !== "web" ? styles.buttonCompact : styles.buttonDesktop,
        !label && styles.iconOnly,
        {
          borderColor: primary && !disabled ? theme.colors.accent : active ? theme.colors.accent : theme.colors.border,
          backgroundColor:
            primary && !disabled
              ? theme.colors.accent
              : pressed || active
                ? theme.colors.surface2
                : theme.colors.surface1,
          opacity: disabled ? 0.55 : 1,
        },
      ]}
    >
      {icon && <Icon icon={icon} size={14} color={foregroundColor} />}
      {label ? (
        <Text numberOfLines={1} style={[styles.buttonText, { color: foregroundColor }]}>
          {label}
        </Text>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 6,
    paddingHorizontal: 9,
  },
  buttonDesktop: { minHeight: 30, paddingVertical: 4 },
  buttonCompact: { minHeight: 32, minWidth: 34, paddingVertical: 4, paddingHorizontal: 8 },
  iconOnly: { paddingHorizontal: 7 },
  buttonText: { fontSize: 12, fontWeight: "500" },
});
