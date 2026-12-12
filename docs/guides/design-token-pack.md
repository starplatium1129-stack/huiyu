# Semantic theme tokens

Components consume tokens from `src/assets/css/design/tokens.css`. Preserve the
intent of each layer rather than assigning a new palette-specific value in a component:

| Layer | Examples | Owner |
| --- | --- | --- |
| Surface | `--bg-surface`, `--surface-polaroid`, `--surface-popover-image` | Default/day/pixel palette tables |
| Frame | `--frame-ornament-display`, `--frame-brand-mark`, `--r-stage` | Shape and ornament policy |
| Border | `--border-soft`, `--border-frame-lining`, `--border-popover` | Edges and outlines |
| Elevation | `--shadow-md`, `--elevation-media-dialog` | Layer depth |
| Text | `--text-primary`, `--text-disabled` | Legibility; checked on each palette |
| Accent | `--accent`, `--accent-contextual` | Focus and intent; use `data-token-accent` for local character ink |
| Motion | `--motion-press`, `--motion-atmosphere` | Timing and accessibility |
| Glass | `--glass-action-filter`, `--glass-atmosphere-display` | Material; pixel mode disables filtering |

`light-theme.css` and `terraria-theme.css` own palette values. Keep the
structural pixel rail, wood frames, opaque material fallback and pixel-art
background geometry in `terraria-surfaces.css`; contextual daylight ink and
material compositing stay in `light-surfaces.css`. Do not duplicate these style
selectors inside components. `npm run lint:ui-contracts` rejects theme/style/
palette/material selectors in component and route CSS, including nested rules.
A structural exception requires an exact file, selector and rationale in the lint
allowlist.

## Optional pack preview API

`useDesktopPreferences().setThemeTokenPack(input)` accepts an object or JSON string
with `version: 1` and a `tokens` map. Pass `null` to restore built-in values.
A rejected pack does not change the active pack. There is no startup import or
persistence, and no change to saved preferences.

```json
{
  "version": 1,
  "tokens": {
    "--accent-glow": "#ba82df33",
    "--glass-atmosphere-aura": "28%",
    "--motion-atmosphere": "450ms"
  }
}
```

V1 allows decorative values only, with a per-token grammar and size limit.
It cannot supply CSS declarations, selectors, variables, asset URLs, text
colors, contrast-critical backgrounds, or backdrop filters. Packs are inactive
in Terraria and low-glass/accessibility modes; motion overrides are inactive
when reduced motion is enabled. The validated grammar lives alongside the
interface in `src/composables/themeTokenPack.ts`.
