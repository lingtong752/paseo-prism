import type { PluginSvgIcon } from "@getpaseo/plugin";

const S = 'stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"';

function svgIcon(body: string): PluginSvgIcon {
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none">${body}</svg>`,
  };
}

/**
 * Unified 16x16 / 1.35px geometric line icon set for paseo-companion.
 * Every glyph fills the 1.75..14.25 optical frame with identical stroke weight and rounded caps/joins
 * so composer pills (subagent / side chat / AI review / quote), selection bar, cards, and badges stay cohesive.
 */
export const companionIcons = {
  /** Subagent branch / delegated nodes */
  subagent: svgIcon(
    `<circle ${S} cx="4.25" cy="3.5" r="1.65"/>` +
      `<circle ${S} cx="4.25" cy="12.5" r="1.65"/>` +
      `<circle ${S} cx="11.75" cy="8" r="1.65"/>` +
      `<path ${S} d="M4.25 5.15v5.7"/>` +
      `<path ${S} d="M4.25 5.5c0 1.6 1.25 2.5 3.1 2.5h2.75"/>`,
  ),

  /** Forked side chat bubble */
  sideChat: svgIcon(
    `<path ${S} d="M2.25 3.65A1.9 1.9 0 0 1 4.15 1.75h7.7a1.9 1.9 0 0 1 1.9 1.9v5.9a1.9 1.9 0 0 1-1.9 1.9H6.45L3.1 14c-.34.26-.85.02-.85-.41V3.65Z"/>` +
      `<path ${S} d="M5.25 5.45h5.5"/>` +
      `<path ${S} d="M5.25 8.15h3.5"/>`,
  ),

  /** Independent AI code review shield + check */
  aiReview: svgIcon(
    `<path ${S} d="M8 1.65 13.5 3.7v4.05c0 3.3-2.25 5.8-5.5 6.95-3.25-1.15-5.5-3.65-5.5-6.95V3.7L8 1.65Z"/>` +
      `<path ${S} d="M5.5 8.1 7.2 9.8 10.65 6.35"/>`,
  ),

  /** Left-border quote block (matches rendered quoted user message) */
  quote: svgIcon(
    `<path ${S} d="M2.5 2.75v10.5"/>` +
      `<path ${S} d="M6 4.5h7.5"/>` +
      `<path ${S} d="M6 8h6"/>` +
      `<path ${S} d="M6 11.5h4.25"/>`,
  ),

  /** Inline annotation pen */
  note: svgIcon(
    `<path ${S} d="M11 2.25a1.45 1.45 0 0 1 2.05 0l.7.7a1.45 1.45 0 0 1 0 2.05L6.25 12.5 2.5 13.4l.9-3.75 7.6-7.4Z"/>`,
  ),

  /** Bring conclusion back to main session */
  bringBack: svgIcon(
    `<path ${S} d="M5.6 3.75 2.25 7.1l3.35 3.35"/>` +
      `<path ${S} d="M2.25 7.1h7.25a4 4 0 0 1 4 4V13"/>`,
  ),

  /** Insert into composer draft (return arrow) */
  insertDraft: svgIcon(
    `<path ${S} d="M13.25 3.5v4a2.25 2.25 0 0 1-2.25 2.25H3"/>` +
      `<path ${S} d="M6 6.75 3 9.75l3 3"/>`,
  ),

  /** Visual reply chart bars */
  visual: svgIcon(
    `<path ${S} d="M2 13.5h12"/>` +
      `<path ${S} d="M4.25 13.5V8.75"/>` +
      `<path ${S} d="M8 13.5V3.5"/>` +
      `<path ${S} d="M11.75 13.5V6.25"/>`,
  ),

  /** One-click fix wrench */
  fix: svgIcon(
    `<path ${S} d="M10.5 2.75a2.9 2.9 0 0 0-3.65 3.75l-4 4a1.4 1.4 0 0 0 1.98 1.98l4-4a2.9 2.9 0 0 0 3.75-3.65l-1.65 1.65-1.68-.43-.43-1.68L10.5 2.75Z"/>`,
  ),

  /** Model picker chip */
  model: svgIcon(
    `<rect ${S} x="4.25" y="4.25" width="7.5" height="7.5" rx="1.5"/>` +
      `<path ${S} d="M6.25 2v2.25M9.75 2v2.25M6.25 11.75V14M9.75 11.75V14M2 6.25h2.25M2 9.75h2.25M11.75 6.25H14M11.75 9.75H14"/>`,
  ),

  /** Settings sliders */
  settings: svgIcon(
    `<path ${S} d="M2 5h2.5M7.5 5H14"/>` +
      `<circle ${S} cx="6" cy="5" r="1.5"/>` +
      `<path ${S} d="M2 11h6.5M11.5 11H14"/>` +
      `<circle ${S} cx="10" cy="11" r="1.5"/>`,
  ),

  /** Plus / create */
  plus: svgIcon(`<path ${S} d="M8 2.75v10.5M2.75 8h10.5"/>`),

  /** Archive box */
  archive: svgIcon(
    `<rect ${S} x="2" y="2.75" width="12" height="3" rx="1"/>` +
      `<path ${S} d="M3.25 5.75v6.5A1.25 1.25 0 0 0 4.5 13.5h7a1.25 1.25 0 0 0 1.25-1.25v-6.5"/>` +
      `<path ${S} d="M6.25 9h3.5"/>`,
  ),

  /** Close / remove */
  close: svgIcon(`<path ${S} d="M3.75 3.75 12.25 12.25M12.25 3.75 3.75 12.25"/>`),

  /** Trash / clear */
  trash: svgIcon(
    `<path ${S} d="M2.75 4.25h10.5"/>` +
      `<path ${S} d="M5.75 4.25V3a.85.85 0 0 1 .85-.85h2.8a.85.85 0 0 1 .85.85v1.25"/>` +
      `<path ${S} d="M4 4.25l.7 8.4a1.2 1.2 0 0 0 1.2 1.1h4.2a1.2 1.2 0 0 0 1.2-1.1l.7-8.4"/>`,
  ),

  /** Send paper plane */
  send: svgIcon(
    `<path ${S} d="M13.75 2.25 7.35 8.65"/>` +
      `<path ${S} d="M13.75 2.25 9.75 13.75 7.35 8.65 2.25 6.25 13.75 2.25Z"/>`,
  ),

  /** Expand / maximize */
  expand: svgIcon(
    `<path ${S} d="M9.75 2.25h4v4"/>` +
      `<path ${S} d="M13.75 2.25 9.25 6.75"/>` +
      `<path ${S} d="M6.25 13.75h-4v-4"/>` +
      `<path ${S} d="M2.25 13.75 6.75 9.25"/>`,
  ),

  /** Chevron down */
  chevronDown: svgIcon(`<path ${S} d="M3.75 6 8 10.25 12.25 6"/>`),

  /** Chevron up */
  chevronUp: svgIcon(`<path ${S} d="M3.75 10 8 5.75 12.25 10"/>`),

  /** Warning triangle */
  alert: svgIcon(
    `<path ${S} d="M8 2.1 14 12.8a.8.8 0 0 1-.7 1.2H2.7a.8.8 0 0 1-.7-1.2L8 2.1Z"/>` +
      `<path ${S} d="M8 6.25v3.25"/>` +
      `<path ${S} d="M8 11.6h.01"/>`,
  ),

  /** Unchecked box */
  checkbox: svgIcon(`<rect ${S} x="2.25" y="2.25" width="11.5" height="11.5" rx="2.5"/>`),

  /** Checked box */
  checkboxChecked: svgIcon(
    `<rect ${S} x="2.25" y="2.25" width="11.5" height="11.5" rx="2.5"/>` +
      `<path ${S} d="M5.25 8.15 7.1 10l3.7-3.85"/>`,
  ),

  /** Horizontal ellipsis menu */
  more: svgIcon(
    `<circle ${S} cx="3.75" cy="8" r="0.75"/>` +
      `<circle ${S} cx="8" cy="8" r="0.75"/>` +
      `<circle ${S} cx="12.25" cy="8" r="0.75"/>`,
  ),

  /** Chevron right */
  chevronRight: svgIcon(`<path ${S} d="M6 3.75 10.25 8 6 12.25"/>`),

  /** Git branch */
  branch: svgIcon(
    `<circle ${S} cx="4.5" cy="3.5" r="1.5"/>` +
      `<circle ${S} cx="4.5" cy="12.5" r="1.5"/>` +
      `<circle ${S} cx="11.5" cy="5.5" r="1.5"/>` +
      `<path ${S} d="M4.5 5v6"/>` +
      `<path ${S} d="M11.5 7c0 2.5-2 3.5-7 3.5"/>`,
  ),

  /** Project folder */
  folder: svgIcon(
    `<path ${S} d="M2 4.25A1.25 1.25 0 0 1 3.25 3h3l1.4 1.6h5.1A1.25 1.25 0 0 1 14 5.85v6.4a1.25 1.25 0 0 1-1.25 1.25h-9.5A1.25 1.25 0 0 1 2 12.25v-8Z"/>`,
  ),

  /** Host server */
  host: svgIcon(
    `<rect ${S} x="2.25" y="2.5" width="11.5" height="4.25" rx="1"/>` +
      `<rect ${S} x="2.25" y="9.25" width="11.5" height="4.25" rx="1"/>` +
      `<path ${S} d="M4.75 4.62h.01M4.75 11.38h.01"/>`,
  ),

  /** Pull request */
  pr: svgIcon(
    `<circle ${S} cx="4.25" cy="3.75" r="1.5"/>` +
      `<circle ${S} cx="4.25" cy="12.5" r="1.5"/>` +
      `<circle ${S} cx="11.75" cy="12.5" r="1.5"/>` +
      `<path ${S} d="M4.25 5.25v5.75M9 3.75h1.5a1.25 1.25 0 0 1 1.25 1.25v6M10.25 2.5 8.75 3.75 10.25 5"/>`,
  ),

  /** Web service globe */
  service: svgIcon(
    `<circle ${S} cx="8" cy="8" r="5.75"/>` +
      `<path ${S} d="M2.25 8h11.5"/>` +
      `<path ${S} d="M8 2.25c1.8 1.65 2.5 3.6 2.5 5.75S9.8 12.1 8 13.75C6.2 12.1 5.5 10.15 5.5 8S6.2 3.9 8 2.25Z"/>`,
  ),

  /** Workspace label tag */
  tag: svgIcon(
    `<path ${S} d="M2.25 8.2V3.5A1.25 1.25 0 0 1 3.5 2.25h4.7l5.55 5.55a1.25 1.25 0 0 1 0 1.77l-4.18 4.18a1.25 1.25 0 0 1-1.77 0L2.25 8.2Z"/>` +
      `<circle cx="5.25" cy="5.25" r="0.85" fill="currentColor"/>`,
  ),

  /** Waiting hourglass */
  waiting: svgIcon(
    `<path ${S} d="M4.25 2.25h7.5M4.25 13.75h7.5"/>` +
      `<path ${S} d="M5 2.25v2.2a2.5 2.5 0 0 0 1.1 2.08L8 8l-1.9 1.47A2.5 2.5 0 0 0 5 11.55v2.2"/>` +
      `<path ${S} d="M11 2.25v2.2a2.5 2.5 0 0 1-1.1 2.08L8 8l1.9 1.47A2.5 2.5 0 0 1 11 11.55v2.2"/>`,
  ),

  /** Heartbeat */
  heartbeat: svgIcon(
    `<path ${S} d="M8 13.5S2.25 10 2.25 5.85A3.1 3.1 0 0 1 8 4.2a3.1 3.1 0 0 1 5.75 1.65C13.75 10 8 13.5 8 13.5Z"/>`,
  ),

  /** Check circle */
  checkCircle: svgIcon(
    `<circle ${S} cx="8" cy="8" r="5.75"/>` +
      `<path ${S} d="m5.6 8.1 1.65 1.65 3.3-3.5"/>`,
  ),

  /** Error X circle */
  xCircle: svgIcon(
    `<circle ${S} cx="8" cy="8" r="5.75"/>` +
      `<path ${S} d="m5.75 5.75 4.5 4.5m0-4.5-4.5 4.5"/>`,
  ),

  /** Diff stat plus-minus */
  diff: svgIcon(`<path ${S} d="M8 3.25v5.5M5.25 6h5.5M5.25 12h5.5"/>`),

  /** Clock / last activity */
  clock: svgIcon(
    `<circle ${S} cx="8" cy="8" r="5.75"/>` +
      `<path ${S} d="M8 4.75V8l2.25 1.35"/>`,
  ),

  /** Pin */
  pin: svgIcon(
    `<path ${S} d="M9.75 2.5 13.5 6.25l-1.5 1.5-1.25-.4-2.1 2.1.4 1.8-1.3 1.3-2.25-2.25-3 3 3-3-2.25-2.25 1.3-1.3 1.8.4 2.1-2.1-.4-1.25 1.7-1.3Z"/>`,
  ),

  /** Copy */
  copy: svgIcon(
    `<rect ${S} x="5.5" y="5.5" width="8" height="8" rx="1.25"/>` +
      `<path ${S} d="M3.75 10.5H3.5A1.25 1.25 0 0 1 2.25 9.25v-5.75A1.25 1.25 0 0 1 3.5 2.25h5.75A1.25 1.25 0 0 1 10.5 3.5v.25"/>`,
  ),

  /** Switch view arrows */
  switchView: svgIcon(
    `<path ${S} d="M3 5.25h10M10.5 2.75 13 5.25l-2.5 2.5"/>` +
      `<path ${S} d="M13 10.75H3M5.5 8.25 3 10.75l2.5 2.5"/>`,
  ),

  /** Kanban / task board columns */
  kanban: svgIcon(
    `<rect ${S} x="2.25" y="2.5" width="11.5" height="11" rx="1.75"/>` +
      `<path ${S} d="M6 2.5v11M10 2.5v7"/>`,
  ),

  /** Stop / square action */
  stop: svgIcon(`<rect ${S} x="3.5" y="3.5" width="9" height="9" rx="1.5"/>`),

  /** Search magnifier */
  search: svgIcon(
    `<circle ${S} cx="7.25" cy="7.25" r="4.5"/>` +
      `<path ${S} d="m10.75 10.75 3 3"/>`,
  ),
} as const satisfies Record<string, PluginSvgIcon>;

export type CompanionIconKey = keyof typeof companionIcons;

/** Return inline SVG markup sized for Web DOM overlays (such as the selection bar or pill harmony). */
export function inlineSvgMarkup(icon: PluginSvgIcon, size = 13): string {
  return icon.svg.replace(
    "<svg ",
    `<svg width="${size}" height="${size}" aria-hidden="true" style="display:block;flex-shrink:0" `,
  );
}
