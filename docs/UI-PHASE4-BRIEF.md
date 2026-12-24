# UI brief for Phase 4 (xterm.js, tabs, control-mode attach)

**Status:** guidance for the Phase 4 agent · added 2026-12-22 · read alongside `DESIGN.md` §4–5 and §8.

## Verdict: keep the current design, don't reframework it

The existing design system (`src/renderer/styles/tokens.css`, `global.css`, and the per-component
CSS) is good and should be preserved: six-surface scale, four text weights, audited light/dark
themes, status hues that are desaturated and always paired with a glyph, `:focus-visible` rings,
skip link, `prefers-reduced-motion`. That is already at the quality bar of Linear/Warp/Tailscale.

**Do NOT add a UI framework (no Tailwind, no shadcn, no component library).** The hand-rolled,
token-based CSS is the correct architecture for a sandboxed, auditable security tool and matches
`CLAUDE.md`'s "dependencies are a liability / no remote code" rules. Enrich the tokens; don't
replace the approach. Any color values borrowed from Radix Colors or GitHub Primer are references
copied as literals into our token file — never runtime dependencies.

## The one thing Phase 4 must get right: terminal theming

xterm.js ships cheap-looking defaults. Since the terminal is about to be most of the pixels on
screen, this is the highest-leverage UI work in the whole project.

1. **Derive xterm's theme from our tokens.** Build a small layer that maps our design tokens to
   xterm's `ITheme` (background, foreground, cursor, cursorAccent, selectionBackground, and the
   16 ANSI colors). The terminal background/foreground must track `--bt-terminal-bg`/`--bt-text`
   and flip with light/dark so the terminal never clashes with the chrome around it.
2. **Ship 3–4 curated, open-source schemes** and let the user pick one in Settings next to the
   existing Dark/Light/System control:
   - Dark: **Tokyo Night** and **Catppuccin Mocha** (both match our cool slate/blue chrome).
   - Light: **Catppuccin Latte** or **GitHub Light**.
   - Default to the scheme closest to our current palette so it looks right out of the box.
3. **Bundle fonts locally (no CDN — CSP/no-remote rule).** Self-host a mono for the terminal
   (JetBrains Mono, Commit Mono, or Geist Mono) and Inter for UI; point the existing
   `--bt-font-mono` / `--bt-font-ui` tokens at the bundled `woff2` faces. This is the single
   biggest perceived-quality jump and it costs no new runtime dependency.

## Optional polish (nice-to-have, not required for Phase 4)

Do these only if they don't slow the phase down; each is independently shippable:

- **Spacing scale:** add `--bt-space-1..8` on a 4px base and migrate the ad-hoc rem values
  (`0.22rem`, `0.4rem`, `0.625rem`, …) onto it.
- **Elevation tokens:** `--bt-elevation-1..3` plus a faint inner top-edge highlight on raised
  surfaces in dark mode (dialogs, context menus, the sidebar/terminal seam).
- **Unified titlebar:** frameless window with the tab strip integrated; hidden-inset traffic
  lights on macOS, correct Windows/Linux controls. Must keep keyboard-first behaviour and the
  focus rings intact.
- **Density toggle** (comfortable/compact) in Settings, driven by the spacing scale.

## Non-negotiables (carry forward from CLAUDE.md / DESIGN.md)

- Keep every accessibility guarantee: `:focus-visible` rings, colour is never the only signal,
  reduced-motion, audited contrast. Re-audit contrast for any new colour you introduce.
- No remote assets; bundle everything. Renderer stays sandboxed.
- Update `DESIGN.md` in the same commit as any token or behaviour change, per `CLAUDE.md`.

## Suggested first step

Wire **one** dark scheme (Tokyo Night) end-to-end — tokens → xterm `ITheme` → a visible terminal
pane — and bundle the mono font, then stop and show it before building the remaining schemes and
the Settings picker.
