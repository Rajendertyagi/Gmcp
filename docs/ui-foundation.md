# GMcp UI Foundation Rulebook

Single source of truth for the GMcp Admin UI (`web/`).

## 1. Tokens (`web/src/index.css`)

- **Colors:** Use semantic theme tokens only (`background`, `foreground`, `sidebar`, `card`, `popover`, `primary`, `secondary`, `muted`, `accent`, `destructive`, `success`, `warning`, `border`, `input`, `ring`, `scrim`). Never use raw hex/rgb/oklch literals or Tailwind palette names (`amber-*`, `black`, etc.) in components or pages.
- **Radius:** Derived from `--radius` (`0.75rem`): `rounded-sm`, `rounded-md`, `rounded-lg`, `rounded-xl`, `rounded-2xl`. Keep `Card` and `Dialog` at `rounded-2xl`.
- **Elevation / Shadows:** Named elevation tokens mapped in `@theme inline`:
  - `shadow-elev-xs` (`--elev-xs`)
  - `shadow-elev-sm` (`--elev-sm`)
  - `shadow-elev-xl` (`--elev-xl`)
  - `shadow-elev-2xl` (`--elev-2xl`)
- **Overlay & Blur:** Use `bg-scrim` (`--scrim`) with `backdrop-blur-overlay` (`--overlay-blur: 2px`) on modal overlays.
- **Layers (`z-index`):** Use `z-popover`, `z-overlay`, or `z-modal` instead of raw numeric `z-*` classes.

## 2. Accessibility & Interaction

- **Focus rings:** All interactive primitives use `focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`.
- **Minimum click target:** Every interactive control must provide at least a **24×24 px** hit area. For compact controls like `Switch` (`h-5 w-9` visual pill), extend the hit area invisibly with a `::before` pseudo-element so the visual size stays unchanged.
- **Reduced motion:** Global `@media (prefers-reduced-motion: reduce)` rule in `web/src/index.css` plus `motion-reduce:transition-none` / `motion-reduce:animate-none` on animated primitives.

## 3. Protected Areas

- `web/src/lib/theme-override.ts`: runtime `tweakcn` JSON/CSS override contract (`:root` / `.dark` CSS variables).
- `web/src/lib/theme.tsx`: `light` / `dark` / `system` switching.
- CodeMirror 6 editor syntax theming (`@codemirror/theme-one-dark`).
- `src/**` backend server code and `web/vite.config.ts` single-file bundling (`vite-plugin-singlefile`).

## 4. Automated Guard

`tests/ui-token-guard.test.ts` runs with `bun test` and fails if any file in `web/src/` (excluding `index.css` and `theme-override.ts`) contains raw color literals, hardcoded Tailwind palette color classes, arbitrary bracketed radius/shadow/z-index/blur/spacing/font-size classes, or if `web/src/index.css` removes `prefers-reduced-motion`.
