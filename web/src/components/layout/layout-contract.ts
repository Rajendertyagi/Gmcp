/**
 * Single source of truth for GMcp Admin UI layout constants and static Tailwind classes.
 * All Tailwind classes MUST remain static literals so Tailwind v4's scanner emits every utility.
 */

export const SIDEBAR_STORAGE_KEY = "gmcp.ui.sidebarCollapsed.v1";

export const SIDEBAR_WIDTH_CLASS = {
  expanded: "w-60",
  collapsed: "w-14",
} as const;

export const TOPBAR_HEIGHT_CLASS = "h-14";

export const PAGE_VARIANT_CLASS = {
  fluid: "@container/page w-full min-w-0 p-6 space-y-5",
  form: "@container/page w-full max-w-5xl min-w-0 p-6 space-y-5",
  full: "flex h-full min-h-0 min-w-0 flex-col overflow-hidden",
} as const;

export type PageVariant = keyof typeof PAGE_VARIANT_CLASS;

export const PAGE_GRID_CLASS = {
  kpiStrip: "grid grid-cols-2 @4xl/page:grid-cols-4 gap-3",
  toolCards: "grid grid-cols-1 @3xl/page:grid-cols-2 @7xl/page:grid-cols-3 gap-3",
  overviewSplit: "grid grid-cols-1 @4xl/page:grid-cols-5 gap-4",
  themeSplit: "grid grid-cols-1 @5xl/page:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4",
  settingsRow: "grid grid-cols-1 @4xl/page:grid-cols-[minmax(14rem,18rem)_minmax(0,1fr)] gap-3 @4xl/page:gap-6 items-start",
} as const;

export const FORM_SECTION_MAX_CLASS = "w-full max-w-3xl min-w-0";
