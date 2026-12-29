import { useSettings } from "@getpaseo/plugin/client";
import {
  defaultSidebarDisplayPrefs,
  sidebarDisplaySettings,
  type SidebarDisplayPrefs,
} from "../../shared/sidebar-display-settings";

export {
  SIDEBAR_DISPLAY_PRESETS,
  applySidebarDisplayPreset,
  defaultSidebarDisplayPrefs,
  detectSidebarDisplayPreset,
  migrateSidebarDisplayPrefs,
  runningEffectSchema,
  sidebarDisplaySchema,
  sidebarDisplaySettings,
  type RunningEffectMode,
  type SidebarDisplayPrefs,
  type SidebarDisplayPreset,
} from "../../shared/sidebar-display-settings";

export function useSidebarDisplayPrefs(): SidebarDisplayPrefs {
  const state = useSettings(sidebarDisplaySettings);
  return state.status === "ready" ? state.values : defaultSidebarDisplayPrefs;
}
