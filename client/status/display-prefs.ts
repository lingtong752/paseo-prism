import { useSettings } from "@getpaseo/plugin/client";
import {
  defaultSidebarDisplayPrefs,
  sidebarDisplaySettings,
  type SidebarDisplayPrefs,
} from "../../shared/sidebar-display-settings";

export {
  defaultSidebarDisplayPrefs,
  migrateSidebarDisplayPrefs,
  runningEffectSchema,
  sidebarDisplaySchema,
  sidebarDisplaySettings,
  type RunningEffectMode,
  type SidebarDisplayPrefs,
} from "../../shared/sidebar-display-settings";

export function useSidebarDisplayPrefs(): SidebarDisplayPrefs {
  const state = useSettings(sidebarDisplaySettings);
  return state.status === "ready" ? state.values : defaultSidebarDisplayPrefs;
}
