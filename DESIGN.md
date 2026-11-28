# Loom design

Written 2026-11-28 from `src/public/styles.css`, which holds every token. This file records the
decisions so new screens match the old ones. The CSS wins if the two ever disagree; fix this file.

## Character

A personal control room: cream paper, a black sidebar, pastel cards with big shapes. Calm and
tactile, not corporate. One light theme (`color-scheme: light`), with a high-contrast pass under
`prefers-contrast: more` and no motion under `prefers-reduced-motion`.

## Type

| Token | Face | Use |
|---|---|---|
| `--font-display` | Audiowide | page titles, group titles, tile names |
| `--font` | Open Sans 300–800 | all reading text, buttons, forms (16px base, 1.55 line height) |
| `--font-num` | Iceberg | times and counts |
| `--font-label` | Geo | small labels |
| `--font-mono` | system monospace | ids and code |

All faces are bundled in `src/public/fonts`; the app makes no third-party requests.

## Colour

- Ground `--cream`, panels `--paper`, quiet fills `--sand` / `--sand-2`, hairlines `--line`.
- Ink `--ink` (primary text and primary buttons), `--ink-2` secondary text, `--ink-3` notes.
- Pastels `--yellow`, `--pink`, `--green`, `--blue`, `--lilac` (each with a `-deep` shade) identify automations only, one tone per automation (`TONES` in `app.js`).
- Status always pairs a word with a colour: `--ok-dot`, `--busy-dot`, `--warn`/`--warn-soft`, `--bad`/`--bad-soft`. Status colours mean status and nothing else.

## Shape and space

- Radii: `--radius-s` 14, `--radius-m` 20 (rows, inner panels), `--radius-l` 28 (groups, sidebar), `--radius-xl` 32.
- Groups: a display-font title, then a `.group-body` paper panel with a 1px inset line.
- Rows: `.list-row` on sand with `--radius-m`, 14px gaps; empty states use `.list-empty`.
- Motion: `--ease-out`, `--fast` 140ms; new rows slide in; nothing loops.

## Components to reuse

| Need | Use |
|---|---|
| Primary action | `.button.button-primary` (ink) |
| Secondary action inside a panel | `.button.button-secondary` (sand inside `.account-actions`) |
| Destructive action | `.button.button-destructive` (outlined, `--bad`) |
| A decision bar over content | `.draft-review` + `.draft-review-text` |
| Long text shown as written | `.draft-text` |
| A list of records | `.list` of `.list-row` with `.list-copy`, `.list-top`, `.list-summary` |
| Page heading | `.page-head` with `h1` and `.page-sub` |
| Counts beside a title | `.count` |

## Rules

- No raw colours in new CSS: use the tokens above.
- Nothing posts, sends or deletes without a visible confirming click; the Inbox is where those clicks live.
- Touch targets reach 44px under `pointer: coarse`.
- Layout steps at 1320, 1100, 860 and 620px; check a new screen at 1440, 768 and 390.
