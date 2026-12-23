import type { PluginHostProps, PluginIcon } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";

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
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [
        styles.button,
        compact ? styles.buttonCompact : styles.buttonDesktop,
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

export function StatusPill({
  label,
  color,
  theme,
}: {
  label: string;
  color: "accent" | "statusWarning" | "statusDanger" | "statusSuccess" | "foregroundMuted";
  theme: Theme;
}) {
  return (
    <View style={[styles.pill, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
      <View style={[styles.dot, { backgroundColor: theme.colors[color] }]} />
      <Text numberOfLines={1} style={[styles.pillText, { color: theme.colors[color] }]}>
        {label}
      </Text>
    </View>
  );
}

export function SegmentedTabs<Key extends string>({
  items,
  activeKey,
  onChange,
  theme,
  compact = false,
}: {
  items: readonly { key: Key; label: string; count?: number; urgent?: boolean }[];
  activeKey: Key;
  onChange(key: Key): void;
  theme: Theme;
  compact?: boolean;
}) {
  return (
    <View style={[styles.tabsWrap, { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border }]}>
      {items.map((item) => {
        const selected = item.key === activeKey;
        return (
          <Pressable
            key={item.key}
            accessibilityRole="tab"
            accessibilityLabel={item.label}
            accessibilityState={{ selected }}
            onPress={() => onChange(item.key)}
            style={[
              styles.tabItem,
              compact ? styles.tabCompact : styles.tabDesktop,
              selected && [
                styles.tabSelected,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ],
            ]}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: compact ? 12.5 : 12,
                fontWeight: selected ? "600" : "500",
                color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
              }}
            >
              {item.label}
              {typeof item.count === "number" ? ` ${item.count}` : ""}
            </Text>
            {item.urgent && !selected ? <View style={[styles.urgentDot, { backgroundColor: theme.colors.statusWarning }]} /> : null}
          </Pressable>
        );
      })}
    </View>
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
  buttonCompact: { minHeight: 36, paddingVertical: 6 },
  iconOnly: { paddingHorizontal: 7 },
  buttonText: { fontSize: 12, fontWeight: "500" },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dot: { width: 6, height: 6, borderRadius: 3 },
  pillText: { fontSize: 11, fontWeight: "500" },
  tabsWrap: {
    flexDirection: "row",
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 3,
    gap: 3,
  },
  tabItem: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingHorizontal: 9,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "transparent",
  },
  tabSelected: {
    shadowColor: "#000000",
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.08,
    shadowRadius: 2,
    elevation: 1,
  },
  tabDesktop: { minHeight: 30 },
  tabCompact: { minHeight: 36 },
  urgentDot: { width: 6, height: 6, borderRadius: 3 },
});
