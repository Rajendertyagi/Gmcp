# GMcp Unified Admin UI Layout System Plan (Single Rule Book)

**Status:** Finalized Single Rule Book — Ready for coding-agent execution  
**Repository:** `Rajendertyagi/Gmcp`  
**Branch baseline:** `feat/ai-memory-v2` at `60493c80ae7b9186243133c11fe047474632f064` (plan introduced in `c661c92`)  
**Baseline CI:** Windows CI run [#53147024729](https://github.com/Rajendertyagi/Gmcp/actions/runs/53147024729) passed  
**Installed Frontend Stack (verified in `web/package.json`):** React `19.3.1`, Tailwind CSS `4.3.5` (`@tailwindcss/vite`), `radix-ui` `1.10.1` (unified package), `wouter` `3.13.0`, `react-resizable-panels` `4.28.1`, `lucide-react` `1.96.0`.  
**Dependencies Policy:** Zero new packages. Do NOT modify `package.json` or `bun.lock`.

---

## 1. Goal & Non-Negotiable Principle

Give GMcp **one single source of truth** and **one rule book** for all admin UI layout decisions: page width, gutters, section spacing, page headers, settings rows, sidebar geometry, collapsed navigation tooltips, and responsive container-query scaling.

Migrate all 9 admin pages in one coordinated change so no page ever drifts into ad-hoc wrappers (`p-6 max-w-6xl mx-auto space-y-5`) or viewport-only guesses.

### Three Semantic Page Variants
Every route in `web/src/App.tsx` uses exactly one of three variants declared on `<PageContainer variant="...">`:

| Variant | Exact Root Classes (`layout-contract.ts`) | Alignment & Width Rule | When Used |
| --- | --- | --- | --- |
| `fluid` | `@container/page w-full min-w-0 p-6 space-y-5` | Fills 100% of `<main>` client width; `24px` gutter; `20px` vertical rhythm | Dashboards, tables, card grids, activity feeds, mixed table+form pages, editor+preview pages |
| `form` | `@container/page w-full max-w-5xl min-w-0 p-6 space-y-5` | **Left-aligned** (starts at exact same left gutter as `fluid`, never `mx-auto`); capped at `64rem` (`1024px`) for readable scanning | Dedicated configuration & settings pages |
| `full` | `flex h-full min-h-0 min-w-0 flex-col overflow-hidden` | Fills 100% of `<main>` height & width; `0px` outer padding; independent pane scroll | Split-pane IDE workspaces (`RepoWorkspacePage`) |

---

## 2. Verified Baseline State (`60493c8`)

- **Already fixed and must be preserved:**
  - `web/src/index.css`: `html, body, #root` locked to `position: relative; height: 100%; width: 100%; overflow: hidden; overscroll-behavior: none;`, standard `scrollbar-width: thin` + `scrollbar-color` alongside subtle `::-webkit-scrollbar`, and `.scrollbar-gutter-stable`.
  - `web/src/components/app-shell.tsx`: `h-full w-full overflow-hidden` root (zero `w-screen`/`h-screen`/`100vw`), `min-h-0`/`min-w-0`/`shrink-0` flex containment, `<main>` with `relative flex-1 min-h-0 min-w-0 overflow-y-auto overscroll-y-contain scrollbar-gutter-stable` (zero `overflow-x-hidden` band-aid).
  - `web/src/components/ui/switch.tsx`: `relative` wrappers containing Radix `SwitchPrimitive`'s hidden `position: absolute` `BubbleInput`.
- **Remaining structural defects solved by this plan:**
  - All 8 non-workspace pages repeat `p-6 max-w-6xl mx-auto space-y-5` (`1152px` centered box) and hand-roll their own header markup.
  - `AppShell` sidebar collapse state resets to expanded on every reload and hides nav text labels when collapsed with no tooltip or `aria-label`.
  - Several page grids use viewport breakpoints (`md:`, `lg:`, `xl:`) instead of container queries (`@container/page`), ignoring actual available pane width when the sidebar is expanded vs. collapsed.
  - Specific element-level containment/truncation issues remain in `OverviewPage`, `ReposPage`, `ToolsPage`, `ActivityPage`, `TunnelPage`, `ClientsAuthPage`, and `SettingsPage` (itemized in Section 5).
  - `tests/app-shell-layout-browser.test.ts` checks 3 viewports (`1440×900`, `1280×720`, `1024×600`) and only the default + `Memory` tab inside `RepoWorkspacePage`; it does not check `1920×1080`, all 8 workspace tabs, width-contract geometry, or collapsed tooltip accessibility.

---

## 3. Single Source of Truth (3 New Files)

### 3.1 `web/src/components/layout/layout-contract.ts`
Export static, literal Tailwind class maps (so Tailwind v4's scanner always emits every utility — **never** build class names dynamically) and exact constants:

| Export | Exact Value | Notes |
| --- | --- | --- |
| `SIDEBAR_STORAGE_KEY` | `"gmcp.ui.sidebarCollapsed.v1"` | Local browser display preference only (never server config / SQLite) |
| `SIDEBAR_WIDTH_CLASS.expanded` | `"w-60"` (`240px`) | Default on first visit or storage failure |
| `SIDEBAR_WIDTH_CLASS.collapsed` | `"w-14"` (`56px`) | Icon-only rail with `aria-label` + Radix Tooltip |
| `TOPBAR_HEIGHT_CLASS` | `"h-14"` (`56px`) | Fixed top status bar |
| `PAGE_VARIANT_CLASS.fluid` | `"@container/page w-full min-w-0 p-6 space-y-5"` | Data/table/dashboard pages |
| `PAGE_VARIANT_CLASS.form` | `"@container/page w-full max-w-5xl min-w-0 p-6 space-y-5"` | Left-aligned form/settings pages (`<= 1024px`) |
| `PAGE_VARIANT_CLASS.full` | `"flex h-full min-h-0 min-w-0 flex-col overflow-hidden"` | Split-pane workspaces |
| `PAGE_GRID_CLASS.kpiStrip` | `"grid grid-cols-2 @4xl/page:grid-cols-4 gap-3"` | 4-up KPI cards when container `>= 896px` |
| `PAGE_GRID_CLASS.toolCards` | `"grid grid-cols-1 @3xl/page:grid-cols-2 @7xl/page:grid-cols-3 gap-3"` | 2-up at `>= 768px`, 3-up only at `>= 1280px` (`>= ~415px` per card) |
| `PAGE_GRID_CLASS.overviewSplit` | `"grid grid-cols-1 @4xl/page:grid-cols-5 gap-4"` | `2 + 3` split at `>= 896px` (each child `min-w-0`) |
| `PAGE_GRID_CLASS.themeSplit` | `"grid grid-cols-1 @5xl/page:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4"` | Side-by-side editor + preview at `>= 1024px`; stacked below |
| `PAGE_GRID_CLASS.settingsRow` | `"grid grid-cols-1 @4xl/page:grid-cols-[minmax(14rem,18rem)_minmax(0,1fr)] gap-3 @4xl/page:gap-6 items-start"` | Label/description left, control right at `>= 896px`; stacked below |
| `FORM_SECTION_MAX_CLASS` | `"w-full max-w-3xl min-w-0"` | Optional constraint for individual form blocks inside `fluid` pages (e.g., `ClientsAuthPage`) |

Do **not** create a duplicate route-to-variant lookup registry. Each page owns its semantic `<PageContainer variant="...">` prop directly.

### 3.2 `web/src/components/layout/page-layout.tsx`
Exports four pure layout primitives (no data fetching, no business logic, no duplicate design tokens):

1. **`PageContainer`**
   - Props: `variant: "fluid" | "form" | "full"`, `className?: string`, `children: ReactNode`.
   - Renders `<div data-page-variant={variant} className={cn(PAGE_VARIANT_CLASS[variant], className)}>`.
2. **`PageHeader`**
   - Props: `title: ReactNode`, `description?: ReactNode`, `badge?: ReactNode`, `actions?: ReactNode`, `className?: string`.
   - Structure: `flex items-start justify-between gap-4 flex-wrap min-w-0`.
   - Left column (`min-w-0 flex-1`): `<h1 className="text-xl font-semibold tracking-tight">` (with inline `badge` in a `flex items-center gap-2 flex-wrap`), optional description (`text-xs text-muted-foreground mt-0.5`).
   - Right column (`flex items-center gap-2 flex-wrap shrink-0`): `actions`.
3. **`SettingsSection`**
   - Props: `title: ReactNode`, `description?: ReactNode`, `actions?: ReactNode`, `children: ReactNode`, `className?: string`.
   - Wraps existing `<Card>` / `<CardHeader>` / `<CardContent>` with consistent spacing and `min-w-0` so cards stay visually aligned with the existing theme tokens.
4. **`SettingsRow`**
   - Props: `title: ReactNode`, `description?: ReactNode`, `htmlFor?: string`, `children: ReactNode`, `className?: string`.
   - Uses `PAGE_GRID_CLASS.settingsRow` so label/description sits on the left and the control sits on the right at `@4xl/page+` (`>= 896px`), stacking cleanly into 1 column below `896px`.

### 3.3 `web/src/components/ui/tooltip.tsx`
- Import from the already-installed unified package (matching `switch.tsx`, `dialog.tsx`, `select.tsx`):
  ```ts
  import { Tooltip as TooltipPrimitive } from "radix-ui";
  ```
- Export `TooltipProvider`, `Tooltip`, `TooltipTrigger`, `TooltipContent` (portal-rendered, styled with existing theme tokens: `bg-popover text-popover-foreground border border-border shadow-elev-sm z-popover`, `sideOffset={8}`).
- Mount `<TooltipProvider delayDuration={250}>` **once** inside `AppShell`.
- **Composition safety:** Before using `<TooltipTrigger asChild>` around Wouter `<Link>`, verify that Wouter `3.13.0` `<Link>` forwards `ref` and event/ARIA props cleanly. If it does not, wrap with a proper focusable anchor/element or verify via the headless keyboard/focus test in G4.

---

## 4. Exact Sidebar Behavior (`web/src/components/app-shell.tsx`)

1. **Width from contract:** Use `SIDEBAR_WIDTH_CLASS.collapsed` (`w-14`) / `SIDEBAR_WIDTH_CLASS.expanded` (`w-60`) and `TOPBAR_HEIGHT_CLASS` (`h-14`).
2. **Persistence:** Read `SIDEBAR_STORAGE_KEY` (`"gmcp.ui.sidebarCollapsed.v1"`) once inside `useState(() => ...)` wrapped in `try/catch`; persist on toggle in `try/catch`. Default to `false` (expanded) on missing, malformed, or blocked storage.
3. **Collapsed navigation accessibility:**
   - Every nav link renders `aria-current={active ? "page" : undefined}` and, when `collapsed`, explicit `aria-label={item.label}` (so accessible names never depend on the tooltip rendering).
   - Wrap nav items in `<Tooltip>` **only when `collapsed` is true** (`side="right"`). Tooltips open on hover and keyboard focus and dismiss on `Escape`.
   - Collapse/expand toggle button carries `aria-expanded={!collapsed}` and explicit `aria-label` / `title` (`"Collapse sidebar"` / `"Expand sidebar"`).
4. **Native scrolling preserved:** Do **not** migrate panes to Radix `ScrollArea`. Keep native CSS scrolling (`overflow-y-auto overscroll-y-contain`) as recommended by Radix's own documentation.

---

## 5. Exact 9-Page Migration & Verified Element Fixes

Migrate all 9 pages in one pass. Delete all 8 occurrences of `p-6 max-w-6xl mx-auto space-y-5` and all duplicated hand-rolled page headers.

| Page | Variant | Header | Exact Required Changes |
| --- | --- | --- | --- |
| `web/src/pages/OverviewPage.tsx` | `fluid` | `PageHeader` | Replace `:204` root with `<PageContainer variant="fluid">`; use `PAGE_GRID_CLASS.overviewSplit` (`@4xl/page:grid-cols-5`, children `lg:col-span-*` → `@4xl/page:col-span-*` with `min-w-0`); add `flex-wrap min-w-0` on tunnel warning banners (`:233`, `:247`). |
| `web/src/pages/ReposPage.tsx` | `fluid` | `PageHeader` | Replace `:195` root with `<PageContainer variant="fluid">`; widen Path cell (`:244`) from tight `max-w-xs` to `min-w-[14rem] max-w-xl truncate` with `title={r.path}` so wide monitors show real paths while long paths never blow out the table. |
| `web/src/pages/ToolsPage.tsx` | `fluid` | `PageHeader` | Replace `:151` root with `<PageContainer variant="fluid">`; use `PAGE_GRID_CLASS.kpiStrip` (`:166`) and `PAGE_GRID_CLASS.toolCards` (`:233` — 1/2/3 columns at `@3xl`/`@7xl`). Keep `min-w-0` + badge truncation from `60493c8`. |
| `web/src/pages/ActivityPage.tsx` | `fluid` | `PageHeader` | Replace `:529` root with `<PageContainer variant="fluid">`; use `PAGE_GRID_CLASS.kpiStrip` (`:578`); widen summary cell (`:780`) from `max-w-md` to `min-w-[16rem] max-w-2xl truncate` with `title` inside its local `overflow-x-auto` table wrapper. |
| `web/src/pages/ThemePage.tsx` | `fluid` | `PageHeader` | Replace `:143` root with `<PageContainer variant="fluid">`; arrange editor + preview using `PAGE_GRID_CLASS.themeSplit` (side-by-side at `@5xl/page+`, stacked below). |
| `web/src/pages/ClientsAuthPage.tsx` | `fluid` | `PageHeader` | Replace `:210` root with `<PageContainer variant="fluid">`; constrain individual form cards with `FORM_SECTION_MAX_CLASS` where needed while keeping tables fluid; add `min-w-0 break-all` on Public URL `<code>` (`:230`). |
| `web/src/pages/TunnelPage.tsx` | `form` | `PageHeader` | Replace `:211` root with `<PageContainer variant="form">`; add `min-w-0` on Active Public URL grid cell and flex row (`:243`, `:245`); keep `break-words overflow-x-auto` on error `<pre>`. |
| `web/src/pages/SettingsPage.tsx` | `form` | `PageHeader` | Replace `:569` root with `<PageContainer variant="form">`; migrate repeated settings cards/rows to `SettingsSection` / `SettingsRow` (keeping complex diagnostics, storage/backups, and `MemorySettingsCard` intact in their own sections); add `min-w-0` on Doctor diagnostic rows (`:612`). |
| `web/src/pages/RepoWorkspacePage.tsx` | `full` | `WorkspaceHeader` (kept) | Replace `:208` root div with `<PageContainer variant="full">`; preserve `react-resizable-panels`, all 8 tabs, query params, and internal pane scrolling untouched. |

### 5.1 CSS & Token Hygiene Cleanup (Same Pass)
- **Dynamic viewport heights on modals:** Replace legacy `vh` with `dvh` in `web/src/components/ui/dialog.tsx:34` (`max-h-[90vh]` → `max-h-[90dvh]`) and `web/src/features/memory/GlobalMemoryDialog.tsx:346` (`h-[70vh]` → `h-[70dvh]`).
- **Built-in 1px separator utility:** Replace arbitrary `w-[1px]` with Tailwind's built-in `w-px` in `web/src/components/event-feeds.tsx:234`, `web/src/pages/RepoWorkspacePage.tsx:237`, `web/src/features/memory/GlobalMemoryDialog.tsx:398`, and `web/src/features/repo-workspace/WorkspaceMemory.tsx:284`.
- **Self-enforcing static guard (`tests/ui-token-guard.test.ts`):** Add static assertions banning `w-screen`, `h-screen`, `100vw`, `w-[1px]`, `max-h-[90vh]`/`h-[70vh]` (legacy `vh]` viewport height classes), `overflow-x-hidden` on `<main>`, and duplicated `p-6 max-w-6xl` in `web/src/pages/` so future commits cannot re-introduce regressions.

---

## 6. Forbidden Patterns (Hard Rules)

- **Never** use `w-screen`, `100vw`, `h-screen`, or legacy `vh]` modal heights (`max-h-[90vh]`, `h-[70vh]`) anywhere in `web/src/`.
- **Never** add `overflow-x-hidden` to `<main>` to hide page-level overflow bugs.
- **Never** use `mx-auto` on any page root container or repeat `p-6 max-w-6xl` in `web/src/pages/`.
- **Never** use arbitrary `w-[1px]` when built-in `w-px` exists.
- **Never** construct Tailwind class names dynamically (e.g., `` `max-w-${size}` ``).
- **Never** migrate native scroll areas to Radix `ScrollArea`.
- **Never** add new npm packages or modify `package.json` / `bun.lock`.
- **Never** change backend routes, SQLite schema, MCP tool behavior, or unrelated uncommitted files.

---

## 7. Exact File Manifest

### New (3 files)
- `web/src/components/layout/layout-contract.ts`
- `web/src/components/layout/page-layout.tsx`
- `web/src/components/ui/tooltip.tsx`

### Modified (16–17 files)
- `web/src/components/app-shell.tsx`
- `web/src/index.css` *(only if shared CSS tokens are needed; preserve existing root lock & scrollbar rules)*
- `web/src/components/ui/dialog.tsx` *(legacy `max-h-[90vh]` → `max-h-[90dvh]`)*
- `web/src/components/event-feeds.tsx` *(`before:w-[1px]` → `before:w-px`)*
- `web/src/features/memory/GlobalMemoryDialog.tsx` *(`h-[70vh]` → `h-[70dvh]`, `w-[1px]` → `w-px`)*
- `web/src/features/repo-workspace/WorkspaceMemory.tsx` *(`w-[1px]` → `w-px`)*
- `web/src/pages/OverviewPage.tsx`
- `web/src/pages/ReposPage.tsx`
- `web/src/pages/ToolsPage.tsx`
- `web/src/pages/ActivityPage.tsx`
- `web/src/pages/ThemePage.tsx`
- `web/src/pages/TunnelPage.tsx`
- `web/src/pages/ClientsAuthPage.tsx`
- `web/src/pages/SettingsPage.tsx`
- `web/src/pages/RepoWorkspacePage.tsx` *(also `w-[1px]` → `w-px`)*
- `tests/ui-token-guard.test.ts` *(static rule-book enforcement)*
- `tests/app-shell-layout-browser.test.ts`

---

## 8. Acceptance Gates (All Mandatory)

### G0 — Pre-Coding Verification
Before editing any file, verify:
1. `radix-ui` `1.10.1` exports `Tooltip` from `"radix-ui"`.
2. Wouter `3.13.0` `<Link>` prop/ref forwarding with `TooltipTrigger asChild`.
3. Tailwind CSS `4.3.5` emits `@container/page` and `@3xl/page` / `@4xl/page` / `@5xl/page` / `@7xl/page` utilities cleanly in `web/dist/index.html`.
Report any mismatch before changing files.

### G1 — Single-Source Contract Audit
- All 9 pages use `<PageContainer variant="...">` matching Section 5.
- `tests/ui-token-guard.test.ts` enforces 0 occurrences of `p-6 max-w-6xl` in `web/src/pages/`, 0 occurrences of `w-screen`/`h-screen`/`100vw`/`w-[1px]`/legacy `vh]`, and no `overflow-x-hidden` on `<main>`.
- `app-shell.tsx` imports sidebar widths and storage key from `layout-contract.ts`.

### G2 — Expanded Browser Matrix (`tests/app-shell-layout-browser.test.ts`)
- **4 viewports:** `1024×600`, `1280×720`, `1440×900`, `1920×1080`.
- **All 9 routes:** `/admin`, `/admin/repos`, `/admin/repos/:repoId`, `/admin/tools`, `/admin/activity`, `/admin/tunnel`, `/admin/auth`, `/admin/theme`, `/admin/settings`.
- **All 8 workspace tabs:** `File`, `Tools`, `Active`, `Outputs`, `Diffs`, `Goals`, `Preview`, `Memory`.
- **Sidebar states:** Expanded, collapsed, and full-page reload persistence (`gmcp.ui.sidebarCollapsed.v1`).

### G3 — Strict Layout Geometry Assertions (`<= 2px` rounding tolerance)
- `document.documentElement.scrollWidth <= document.documentElement.clientWidth`
- `document.documentElement.scrollHeight <= document.documentElement.clientHeight`
- `main.scrollWidth <= main.clientWidth` (zero horizontal scrollbar on `<main>`)
- `fluid` root (`[data-page-variant="fluid"]`): `rect.width >= main.clientWidth - 2`
- `form` root (`[data-page-variant="form"]`): `Math.abs(rect.left - mainRect.left) <= 2` and `rect.width <= 1024 + 2`
- `full` root (`[data-page-variant="full"]`): fills `<main>` height & width (`±2px`) with no outer page scroll
- `SettingsRow`: 1-column stack when container `< 896px`; 2-column grid when container `>= 896px`
- Sidebar width `~240px` expanded / `~56px` collapsed; Collapse button `bottom <= window.innerHeight` and `>= window.innerHeight - 64`

### G4 — Collapsed Sidebar Accessibility Assertions
- Keyboard `Tab` reaches every collapsed navigation link.
- Each collapsed link exposes its exact accessible name (`aria-label`) even without tooltip open.
- Hover and keyboard focus open the Radix tooltip; pressing `Escape` dismisses it.
- Reloading the page preserves the collapsed state from `localStorage` (`gmcp.ui.sidebarCollapsed.v1`), and a fresh profile defaults to expanded.

### G5 — Visual Screenshot Review
Capture screenshots at all 4 viewports covering representative `fluid` pages (`Overview`, `Repos`, `Tools`, `Activity`, `Theme`, `ClientsAuth`), `form` pages (`Settings`, `Tunnel`), and `full` (`RepoWorkspacePage`). Inspect for alignment, clipping, awkward empty space, or stretched text. Numeric checks alone are not sufficient for acceptance.

### G6 — Full Regression & Build Verification (Exact Order)
1. `bun run check`
2. `bun run lint` *(0 errors, no new warnings)*
3. `bun --cwd web run typecheck`
4. `bun run build:ui` *(must run before browser tests so `web/dist/index.html` is fresh)*
5. `bun test tests/app-shell-layout-browser.test.ts`
6. `bun test`
7. `bun run build:exe` *(only when ready to update live binary; verify Windows CI green on push)*

---

## 9. Official API References
- **Tailwind CSS v4 Responsive Design & Container Queries:** <https://tailwindcss.com/docs/responsive-design>
- **Tailwind CSS v4 Max-Width Scale (`max-w-5xl` = 64rem / 1024px):** <https://tailwindcss.com/docs/max-width>
- **Unified `radix-ui` Package (shadcn/ui Feb 2026 standard):** <https://ui.shadcn.com/docs/changelog/2026-02-radix-ui>
- **Radix Tooltip Primitive:** <https://www.radix-ui.com/primitives/docs/components/tooltip>
- **Radix Composition (`asChild` & ref forwarding):** <https://www.radix-ui.com/primitives/docs/guides/composition>
- **Radix Accessibility & ScrollArea Native Guidance:** <https://www.radix-ui.com/primitives/docs/components/scroll-area>
- **WCAG 2.2 Reflow (1.4.10):** <https://www.w3.org/WAI/WCAG21/Understanding/reflow.html>

---

## 10. Coding-Agent Execution Directive
Implement this entire rule book as one coherent package. Do not deviate from the constants in Section 3, the 9-page mapping in Section 5, or the forbidden patterns in Section 6. Stop after completing G0–G6, committing, pushing, and verifying Windows CI so the implementation can be independently audited line by line.
