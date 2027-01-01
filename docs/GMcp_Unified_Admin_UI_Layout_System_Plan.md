# GMcp Unified Admin UI Layout System Plan

**Status:** Ready for independent coding-agent verification  
**Repository:** `Rajendertyagi/Gmcp`  
**Branch baseline:** `feat/ai-memory-v2` at `60493c80ae7b9186243133c11fe047474632f064`  
**Baseline CI:** Windows CI run [#53147024729](https://github.com/Rajendertyagi/Gmcp/actions/runs/53147024729) passed.  
**Scope:** Complete shared layout-system implementation for the admin UI. Plan only; no implementation is approved by this document.

---

## 1. Goal

Give GMcp one consistent, durable layout contract for all admin pages. Centralize page width, gutters, header structure, settings rows, sidebar width, and collapsed navigation behavior. Migrate all admin pages to that contract in one coordinated change.

The system has three page variants:

- **fluid** — fills the available main area for dashboards, tables, activity feeds, and mixed content.
- **form** — left-aligned, readable maximum width for settings and forms.
- **full** — fills the available height and width with internal panes, used by repository workspaces.

These variants are GMcp's own semantic layout contract. They are not presented as an industry-wide standard or fixed dimensions copied from other products.

## 2. What the repository currently does

At the baseline:

- The eight non-workspace pages each repeat a centered `p-6 max-w-6xl mx-auto space-y-5` wrapper. Tailwind 4's default `max-w-6xl` is 72rem / 1152px, which leaves unused main-area width on wide displays.
- `RepoWorkspacePage` already uses a full-height split layout with its own file and detail panes.
- `AppShell` uses 240px expanded and 56px collapsed sidebar widths. Collapse state starts expanded on every mount, and collapsed navigation hides the text labels without tooltips or explicit accessible names.
- `index.css` and `AppShell` already lock the outer viewport and contain scrolling. Keep that behavior.
- `tests/app-shell-layout-browser.test.ts` tests 9 routes at 1440×900, 1280×720, and 1024×600. It checks the Memory workspace tab, but does not exercise every workspace tab or 1920×1080.

## 3. Single source of truth

Create one layout contract module and make every affected page consume it.

### New: `web/src/components/layout/layout-contract.ts`

Export static Tailwind class maps and storage key constants:

- Sidebar expanded width: `w-60` (240px).
- Sidebar collapsed width: `w-14` (56px).
- Standard page gutter and section spacing: the existing 24px / 20px rhythm.
- Fluid page root: full available width, `min-w-0`, standard gutter and section spacing.
- Form page root: full available width up to `max-w-5xl` (64rem / 1024px), left-aligned, with the same gutter and spacing.
- Full workspace root: full width and height, `min-w-0 min-h-0`, no page-level outer padding, and contained overflow.
- Stable sidebar preference key: `gmcp.ui.sidebarCollapsed.v1`.

Do not repeat these page-root class strings in page components. Do not create a route registry that duplicates routing; each page supplies its semantic variant to the shared component.

### New: `web/src/components/layout/page-layout.tsx`

Implement the shared primitives using the class map above:

- `PageContainer`: required `variant="fluid" | "form" | "full"`; applies the canonical root classes and a stable data attribute for browser tests.
- `PageHeader`: shared title, optional description, optional status/badge, and optional right-side actions. It must wrap cleanly, use `min-w-0`, and preserve heading semantics.
- `SettingsSection`: consistent settings section title, description, and body structure.
- `SettingsRow`: label/title and explanation on the left, existing control on the right; stacks when the actual available container width is too small.

Set a container-query context at the form/settings content boundary and use Tailwind 4 container-query variants for row stacking. Do not make the two-column decision from viewport width alone: the sidebar and nested panels change the content width.

Keep existing cards, controls, colors, and page behavior. These primitives own layout structure and spacing, not data fetching or business logic.

### New: `web/src/components/ui/tooltip.tsx`

Add a small wrapper around the already-installed `radix-ui` Tooltip primitive. Use its Provider, Root, Trigger, Portal, and Content parts. Do not add a dependency.

Use `Tooltip.Trigger asChild` only with children that correctly forward Radix props and refs. Verify this against the installed Wouter Link and through browser tests. Each collapsed navigation link must have an accessible name even if its tooltip fails to render; the tooltip is supplemental.

## 4. Route layout contract

| Page | Root variant | Page-specific rules |
|---|---|---|
| `OverviewPage.tsx` | fluid | Use available width for dashboard cards; grids must use `minmax(0, 1fr)` / `min-w-0` and adapt based on actual space. |
| `ReposPage.tsx` | fluid | Give the repository table more useful width. Keep long paths bounded and readable with truncation plus full-path title/copy access; do not let an unusually long path force the entire page wider. |
| `ToolsPage.tsx` | fluid | Use a responsive card grid based on available width. Avoid a fixed third column when cards would become too narrow. |
| `ActivityPage.tsx` | fluid | Use available width for feeds and tables. Keep horizontal scrolling local to genuinely wide tables or code/diff blocks. |
| `ThemePage.tsx` | fluid | Use available width for editor and preview; show side-by-side only when both panes fit comfortably, otherwise stack. |
| `TunnelPage.tsx` | form | Keep controls readable and aligned with the shared form edge; long public URLs must wrap or scroll locally. |
| `ClientsAuthPage.tsx` | fluid | This page mixes tables and forms. Keep the outer page fluid and constrain only individual form sections when needed. |
| `SettingsPage.tsx` | form | Migrate repeated setting sections to `SettingsSection` / `SettingsRow`; keep complex controls and diagnostics in their own sections. |
| `RepoWorkspacePage.tsx` | full | Keep its existing full-height split-pane behavior and internal scrolling; do not apply standard page padding or the generic non-workspace header. |

All normal pages use `PageHeader`. The repository workspace keeps its own `WorkspaceHeader`, which has different navigation and actions.

Do not remove table/path constraints blindly. Long content needs an intentional local behavior: wrap, clamp with a way to inspect the full value, or scroll within its own region.

## 5. Sidebar behavior

Update `web/src/components/app-shell.tsx`:

- Read the collapse preference once from `localStorage` and persist changes. Handle unavailable or malformed storage safely; default to expanded.
- Keep the existing 56px and 240px widths, using the central class map.
- Add a Radix tooltip to each navigation/workspace link only while collapsed. Tooltips open on hover and keyboard focus and dismiss with Escape, matching the primitive's behavior.
- Add `aria-label` to icon-only links when collapsed and keep `aria-current="page"` on the current link.
- Keep the collapse/expand button accessible with a descriptive label and state.
- Do not put this preference in server config or SQLite; it is a local browser display preference.

Do not introduce Radix ScrollArea for every pane. The current layout uses native scrolling and CSS. Radix's own guidance recommends native scrolling in most cases; keep local scroll areas native unless a real requirement demonstrates that a custom scrollbar is needed.

## 6. Exact implementation files

### New

- `web/src/components/layout/layout-contract.ts`
- `web/src/components/layout/page-layout.tsx`
- `web/src/components/ui/tooltip.tsx`

### Update

- `web/src/components/app-shell.tsx`
- `web/src/index.css` only if the central layout tokens or container-query root need a shared CSS definition; preserve viewport lock and scrollbar behavior.
- `web/src/pages/OverviewPage.tsx`
- `web/src/pages/ReposPage.tsx`
- `web/src/pages/ToolsPage.tsx`
- `web/src/pages/ActivityPage.tsx`
- `web/src/pages/ThemePage.tsx`
- `web/src/pages/TunnelPage.tsx`
- `web/src/pages/ClientsAuthPage.tsx`
- `web/src/pages/SettingsPage.tsx`
- `web/src/pages/RepoWorkspacePage.tsx` (use the full variant without changing workspace behavior)
- `tests/app-shell-layout-browser.test.ts`

Do not change backend routes, SQLite, MCP behavior, repository semantics, or unrelated screens. Do not modify `package.json` or either Bun lockfile.

## 7. Required test and visual acceptance gates

### G0 — Baseline and scope

Record the baseline commit above, inspect all existing page roots and the current browser test, and preserve existing UI behaviors. Keep the change limited to the layout system.

### G1 — Single-source contract

- All nine page roots use `PageContainer` with the route mapping in Section 4.
- No route page repeats the old root wrapper or independently defines page width/gutter/section spacing.
- Sidebar width classes come from the shared contract.
- Existing workspace interactions, query parameters, tabs, and data loading remain unchanged.

### G2 — Responsive browser matrix

Extend `tests/app-shell-layout-browser.test.ts` to test:

- 1024×600, 1280×720, 1440×900, and 1920×1080.
- All nine routes.
- All eight repository workspace tabs: File, Tools, Active, Outputs, Diffs, Goals, Preview, and Memory.
- Expanded and collapsed sidebar states, including reload persistence.

Use tolerance of at most 2 CSS pixels for geometry comparisons to avoid brittle sub-pixel rounding assertions.

### G3 — Layout assertions

- No document-level horizontal overflow on any tested route.
- No main-area horizontal overflow except inside a deliberate local table/code/diff scroll region.
- Fluid page container fills the available main area within the 2px tolerance.
- Form page container begins at the main area's left edge and never exceeds 1024px.
- Full workspace container fills the main area's available height and width and does not introduce page-level scrolling.
- At narrow sizes, settings rows stack; at sufficient container width they use two columns.
- Sidebar widths remain approximately 56px collapsed and 240px expanded; collapsing does not clip navigation or header controls.

### G4 — Accessible sidebar

- Keyboard Tab reaches every collapsed navigation link.
- Each icon-only link exposes its correct accessible name.
- Tooltip appears on focus and hover, and Escape dismisses it.
- Collapse state remains after a full page reload and is separate for each browser profile.

### G5 — Screenshot review

Capture and inspect the pages at all four viewports, including representative wide data pages, Settings, Theme, and the full repository workspace. Review the remaining route screenshots for broken alignment, clipped controls, excessive empty width, and text that is too stretched to scan.

The test report must include viewport, route/tab, overflow measurements, and screenshot paths/artifact. Numeric assertions alone are not visual acceptance.

### G6 — Full regression gates

Run the existing Windows CI workflow unchanged. Local commands, in the same order:

1. `bun run check`
2. `bun run lint`
3. `bun --cwd web run typecheck`
4. `bun run build:ui`
5. `bun test tests/app-shell-layout-browser.test.ts`
6. `bun test`
7. `bun run build:exe`

The browser test depends on `web/dist/index.html`, so build the UI before running tests.

Acceptance requires all checks green, no new lint warnings, no new packages, and the compiled Windows SQLite smoke test green in CI.

## 8. Official API guidance used

- **Tailwind CSS v4 responsive design and container queries:** <https://tailwindcss.com/docs/responsive-design> — mobile-first responsive variants and container queries adapt components to their actual parent width. Use container queries for settings rows and nested page grids.
- **Tailwind CSS max-width:** <https://tailwindcss.com/docs/max-width> — in this version, `max-w-5xl` is 64rem / 1024px and `max-w-6xl` is 72rem / 1152px. Tailwind's `container` utility does not automatically center or pad content. Keep alignment and padding explicit in the shared contract.
- **Radix Tooltip:** <https://www.radix-ui.com/primitives/docs/components/tooltip> — Provider controls tooltip timing; tooltip opens on focus or hover and closes with Escape.
- **Radix composition:** <https://www.radix-ui.com/primitives/docs/guides/composition> — `asChild` requires a focusable child that accepts and forwards the primitive's props/ref. Confirm Wouter Link works before relying on it.
- **Radix accessibility:** <https://www.radix-ui.com/primitives/docs/overview/accessibility> — custom controls still need their accessible names and expected keyboard behavior.
- **Radix Scroll Area:** <https://www.radix-ui.com/primitives/docs/components/scroll-area> — native scroll is recommended in most cases and supports keyboard scrolling; no global scroll-area migration is needed.

The vendor reference products are inspiration only. Their published pages do not establish one universal three-mode layout or universal sidebar dimensions.

## 9. Coding-agent instructions

Before coding, independently verify the listed files, installed package versions, Radix import/export path, Wouter Link ref behavior, Tailwind 4 container-query output, and current CI workflow. Report any mismatch before changing files.

Then implement this whole layout contract as one coherent package, with the browser matrix and screenshot review included. Preserve user-visible behavior and current styles unless a required layout change calls for a specific adjustment. Do not add dependencies, create a second design system, or make unrelated refactors. Stop after the implementation, full Windows CI, and evidence report for independent audit.
