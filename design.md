# Design: Sideglass

The locked system for the desktop app and the Sideglass Cloud dashboard, so the product looks like one thing. Every Hallmark run reads this first and both surfaces share it. Change it on purpose; the file is the rule.

## System
- Genre: modern-minimal
- Shape of the first page: app screen (the requests table beside the live phone)
- Theme: Coral (by request), app scope: palette, faces, radius and surfaces only, never its layout or ornament
- Axes: light/grotesk-sans/warm · posture: restrained · modes: light and dark, following the OS, with a System / Light / Dark switch in Settings

## Tokens
`src/renderer/src/tokens.css` is the source of truth. The roles:
```css
:root {
  --color-paper: oklch(97% 0.006 55);  --color-paper-2: oklch(94.5% 0.007 55);  --color-paper-3: oklch(91.5% 0.009 55);
  --color-ink: oklch(21% 0.012 38);  --color-ink-2: oklch(29% 0.013 40);  --color-muted: oklch(47% 0.013 45);  --color-rule: oklch(87% 0.009 55);
  --color-accent: oklch(74% 0.125 30);  --color-accent-2: oklch(54% 0.165 29);  --color-focus: oklch(54% 0.17 30);  --color-paid: oklch(55.5% 0.15 33);
  --color-cotton: oklch(98.8% 0.0045 80);  --color-board: oklch(22% 0.011 40);  --color-board-type: oklch(96.5% 0.006 70);
  --font-body: "Geist Variable", "Geist", ui-sans-serif, system-ui, sans-serif;  --font-mono: "Geist Mono Variable", "Geist Mono", ui-monospace, monospace;
  --radius-card: 8px;  --radius-input: 6px;  --radius-stock: 8px;  --radius-groove: 10px;  --radius-word: 4px;  --rule-hair: 1px;
}
```
Dark re-derives every token from the light value (same hues; paper L 16%, ink L 93.5%, elevation is lightness, shadows become hairline rings, body weight 350); see the `[data-mode="dark"]` block. Spacing (4px scale), the app type scale (14px body, ratio 1.125), easings and durations live in `tokens.css`.

Fonts are bundled (`@fontsource-variable/geist`, `@fontsource-variable/geist-mono`): the app is offline-first and never fetches a font.

## Colour
- Coral is spent on three things only: the focus ring, link hover, and the pressed "Changed" state (`--color-paid`). Never a fill behind text, a band or a heading.
- Selection and state are ink and paper steps (`--color-paper-3` for a selected row), not colour. Errors use `--color-error`, success `--color-success`, warnings `--color-warn`.

## Controls
- Primary: ink board (`--color-board` / `--color-board-type`), 8px radius, 32px tall (40px at most), a 44px hit target. One per screen or dialog.
- Secondary: cotton card (`--color-cotton`, `--edge-stock`, `--cast-stock`), same radius and height. Hover lifts 1px; active presses into the groove.
- A choice of two to four: the groove (`--press-groove`, 10px radius) with a cotton card riding to the chosen stop.
- Status: an ink-outline word (1px currentColor ring, 4px radius, 12px text). Never a coloured dot.
- Inputs: 32px, 6px radius, 1px `--color-muted` edge, an inset focus outline.
- Tabs: text in one weight, the current tab underlined in ink. Tables before cards; heads in the body face, sentence case.

## Motion
- Character: still. `--dur-micro` and `--dur-short` for state only; nothing on load. Under reduced motion everything ends at once.

## Exports
`src/renderer/src/tokens.css` in this repo. The dashboard maps the same role names onto its own stylesheet.
