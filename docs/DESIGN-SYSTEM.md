# Gatekeeper: UI/UX Design System and Style Guide

This guide describes the visual and interaction design of the public Gatekeeper website (the `site/` folder). All of the look is stored in one stylesheet, `site/assets/style.css`, as named tokens (CSS custom properties), so changing a colour or a size in one place changes it everywhere.

## 1. Design intent

**Mood.** Calm, technical and trustworthy: a security tool for engineers and recruiters. Cool blue-violet accent, generous white space, neutral charcoal surfaces in dark mode, and a green / red / amber status language that always means the same thing.

**Principles**

- One accent colour pair (blue to violet) for actions and brand; status colours only for allow, block and warning.
- Every page opens with one plain-language question or claim as its title (for example "Will this new limit break my good customers?").
- Light and dark are both first-class and share the same token names; only the values change.
- Motion is small and optional: it is switched off for visitors who ask for reduced motion.
- No framework and no build step for the look: plain HTML, one CSS file, small JS files per page, so the site loads fast on GitHub Pages.

**Pages (the product surface)**

| Page         | File                | Job                                                                      |
| ------------ | ------------------- | ------------------------------------------------------------------------ |
| Home         | `index.html`        | Explain the product, show the live status, link to the design decisions  |
| Live demo    | `live.html`         | Call the real API from the browser                                       |
| Simulator    | `simulator.html`    | Try a rule before shipping it                                            |
| Replay       | `replay.html`       | Replay traffic against a new limit; can load recent live decisions       |
| Attack lab   | `attack-lab.html`   | Pick an attack and see what stops it                                     |
| Architecture | `architecture.html` | Show the three paths of the system                                       |

## Lo-fi to hi-fi: how the design was made

The design was built in two passes, and the stylesheet keeps them separate on purpose.

| Stage | Question it answers                                                    | Output                                                                                         | Where it is documented   |
| ----- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------ |
| Lo-fi | What goes on each page, in what order, and what does a visitor do?     | Page structure: title, one-line promise, the interactive tool, then the explanation            | Section 5 (wireframe)    |
| Hi-fi | What does it look and feel like?                                       | Tokens for colour, type, spacing, radius, shadow and motion, then components built from tokens | Sections 2 to 4          |

The rule that connects them: a component never uses a raw colour or size when a token exists. That is what makes the hi-fi layer easy to change without redoing the structure.

## 2. Colour tokens

Each colour has a name (the token), and every component refers to the name, never to the raw value. They are declared at the top of `style.css` under `:root`.

### Core palette

| Token           | Light   | Dark    | Used for                                 |
| --------------- | ------- | ------- | ---------------------------------------- |
| `--bg`          | #f6f7fb | #121418 | Page background                          |
| `--bg2`         | #eceff7 | #1a1d23 | Hover fills, subtle bands                |
| `--surface`     | #ffffff | #1e2128 | Cards, buttons, pills, theme button      |
| `--text`        | #0f1626 | #e6e8ec | Body and heading text                    |
| `--muted`       | #566074 | #9ba1ad | Secondary text, nav links, hints         |
| `--line`        | #dfe3ee | #2e323b | Borders and dividers                     |
| `--accent`      | #2563ff | #8ab4ff | Links, primary actions, "legit traffic" |
| `--accent2`     | #7c3aed | #b69cf7 | Second half of the brand gradient        |
| `--accent-text` | #ffffff | #0e1320 | Text placed on the accent colour         |

### Status colours (always the same meaning)

| Token        | Light   | Dark    | Meaning                                      |
| ------------ | ------- | ------- | -------------------------------------------- |
| `--ok`       | #148a54 | #5fcf93 | Allowed, or an attack was stopped            |
| `--block`    | #d23a30 | #f28b82 | Blocked, or an attack got through            |
| `--warn`     | #a86400 | #e6b450 | Warning, server waking up, collateral damage |
| `--ok-bg`    | #d9f3e6 | #163024 | Soft background behind an ok message         |
| `--block-bg` | #fbe0dd | #38201f | Soft background behind a block message       |
| `--warn-bg`  | #fbeccb | #352c16 | Soft background behind a warning             |

### Effects and terminal

| Token          | Light                              | Dark                              | Used for                                  |
| -------------- | ---------------------------------- | --------------------------------- | ----------------------------------------- |
| `--glow`       | rgba(37, 99, 255, 0.18)            | rgba(138, 180, 255, 0.08)         | Soft glow behind the hero                 |
| `--glow2` | rgba(124, 58, 237, 0.16) | rgba(182, 156, 247, 0.06) | Violet glow behind the hero |
| `--grad` | accent to accent2, 135 degrees | #3f6ee8 to #6a4bd0 | Fill for primary buttons, selected tabs, logo and the call-to-action block |
| `--shadow`     | 0 10px 30px rgba(15, 22, 38, 0.08) | 0 8px 24px rgba(0, 0, 0, 0.4)   | Card and button hover shadow              |
| `--term-bg`    | #0d1424                            | #0c0e12                           | Terminal panel background                 |
| `--term-text`  | #dbe4ff                            | #dbe4ff                           | Terminal text (same in both themes)       |
| `--term-muted` | #7f8cab                            | #7f8cab                           | Terminal dim text (same in both themes)   |

The simulator and attack lab legends reuse these tokens: stopped = `--ok`, got through = `--block`, legitimate = `--accent`, collateral = `--warn`.

### Dark mode rules

- Surfaces are neutral charcoal, not near-black: the page, panels and cards are three close steps of grey so depth comes from lightness, not from heavy shadows.
- Text is soft off-white (`--text`) and secondary text is mid-grey, never pure white, to avoid glare.
- Status and accent colours are lighter and less saturated than in light mode so they do not vibrate against dark surfaces.
- Filled gradients (`--grad`) use deeper blues and violets in dark mode so white button text stays readable.
- `color-scheme: dark` is set, so scrollbars and form controls match.

### How light and dark switching works

1. The stylesheet defines the light values on `:root`.
2. The same names are redefined for dark in two places: inside `@media (prefers-color-scheme: dark)` for visitors who have not chosen (guarded by `:root:not([data-theme="light"])`), and under `:root[data-theme="dark"]` for an explicit choice.
3. A tiny script, `site/assets/theme-init.js`, runs before the page paints. It reads the saved choice (`localStorage` key `gk-theme`), falls back to the operating-system setting, sets `data-theme` on the `<html>` element, and adds a `js` class. If storage is blocked it carries on without it, so there is no flash of the wrong theme and no error.
4. The sun/moon button in the nav changes the choice and saves it.

## 3. Typography, layout, radius, shadow and motion

### Typography

No web fonts are downloaded. The site uses the visitor's system font, which keeps the page fast and avoids layout shift.

| Role                      | Value                                                                  |
| ------------------------- | ---------------------------------------------------------------------- |
| Body font                 | system-ui, -apple-system, "Segoe UI", Roboto, sans-serif               |
| Body size and line height | 16px / 1.6, anti-aliased                                               |
| Code and terminal font    | ui-monospace stack at 13.5px / 1.7                                     |
| Home hero title           | clamp(36px, 6.4vw, 62px): scales with the screen between 36 and 62 px  |
| Page titles               | clamp(32px, 5vw, 48px)                                                 |
| Section titles            | clamp(28px, 4.2vw, 40px)                                               |
| Brand name                | 18px, weight 800, letter-spacing -0.02em                               |
| Nav links                 | 14.5px, weight 500                                                     |
| Status pill text          | 13px                                                                   |

The `clamp()` sizes are the reason there are no separate phone and desktop headings: one rule scales smoothly.

### Layout and spacing

| Rule                     | Value                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------- |
| Content column (`.wrap`) | max 1040px, centred, 20px side padding                                                                |
| Nav                      | sticky, 64px tall, blurred translucent background (`color-mix` of `--bg` at 78%)                      |
| Anchor offset            | `scroll-padding-top: 76px`, so jumping to a heading is not hidden under the nav                       |
| Card padding             | 22px                                                                                                  |
| Button padding           | 12px 20px (small: 9px 14px)                                                                           |
| Breakpoints used         | 700, 720, 800, 860 and 900 px (max-width): grids collapse to one column, secondary nav links hide     |

### Corner radius

| Element                        | Radius                      |
| ------------------------------ | --------------------------- |
| Cards                          | 18px                        |
| Terminal panel                 | 16px                        |
| Placeholder slot (`.gifslot`)  | 14px                        |
| Buttons                        | 12px (small buttons 10px)   |
| Theme button                   | 10px                        |
| Logo tile                      | 9px                         |
| Nav links                      | 8px                         |
| Status pill                    | 99px (fully round)          |

### Shadow

One shadow token, `--shadow`, is used on cards and on button hover, so depth looks consistent. It is soft in light mode and heavier in dark mode. The terminal panel has its own larger shadow because it is meant to stand out.

### Motion

| Effect                            | Behaviour                                                                                                                                      |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Page-to-page navigation           | Cross-document view transitions: the old page fades out in 0.14s, the new one fades in and rises 8px over 0.26s; the nav stays fixed           |
| Button hover                      | Lifts 1px and gains `--shadow`                                                                                                                 |
| Nav border                        | Fades in after you scroll (0.2s)                                                                                                               |
| Sections                          | Fade in as they scroll into view (`.reveal`, driven by IntersectionObserver)                                                                   |
| Status dot while the server wakes | Pulses (`gk-pulse`, 1.2s)                                                                                                                      |
| Smooth scrolling                  | On for anchor links                                                                                                                            |
| Reduced motion                    | If the visitor asks for it, scrolling is instant and all animation and transitions are switched off                                            |

## 4. Components

Every component is a CSS class in `style.css` built only from the tokens above. If you restyle a token, all of these follow.

| Component           | Class                                              | Look and behaviour                                                                                                                                                                                     |
| ------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Brand and logo      | `.brand`, `.logo`                                  | 30px rounded tile (9px radius) with a blue-to-violet gradient (`--accent` to `--accent2`, 135 degrees) next to the bold name                                                                           |
| Navigation          | `.nav`, `.links`                                   | Sticky 64px bar that spans the full window width (brand at the far left, theme button at the far right, page links between), blurred background, border appears after scrolling; links go from `--muted` to `--text` with a `--bg2` fill on hover; collapses behind `.menu-btn` on small screens                    |
| Theme button        | `.theme-btn`                                       | 40px square, sun icon in dark mode and moon icon in light mode                                                                                                                                         |
| Buttons             | `.btn`, `.btn.primary`, `.btn.small`               | Neutral: surface fill, line border. Primary: gradient fill, white text. Small: tighter padding. Hover lifts 1px; disabled is 60% opacity with a wait cursor                                            |
| Status pill         | `.pill` with `.dot` and `data-state`               | Fully round chip with a dot. Default is live (green); `waking` makes the dot amber and pulsing; `down` makes it red. Text is set by `site.js`                                                          |
| Wake notice         | `.wake`                                            | Amber soft box (`--warn-bg`) shown while the free server starts                                                                                                                                        |
| Eyebrow label       | `.eyebrow`                                         | 13px, uppercase, wide letter-spacing, accent colour, above a title                                                                                                                                     |
| Hero headline       | `.hero`, `.grad`                                   | Large scaling title; the highlighted words use the brand gradient as text colour                                                                                                                       |
| Card                | `.card`, `.stat`, `.step`, `.tile`                 | Surface fill, 1px line border; radius 18 (card, step), 16 (stat), 12 (tile). `.tile` uses `--bg` so it sits inside a card                                                                              |
| Terminal            | `.term`                                            | Dark panel (`--term-bg`) with monospace text, used to show a request and response                                                                                                                      |
| Decision tag        | `.tag` with `.allow` and block variants            | Small round chip, 12.5px bold, coloured with the status tokens                                                                                                                                         |
| Notes and hints     | `.note`, `.hint`, `.source`, `.perfnote`           | `.note`: green soft box. `.hint`: muted helper text. `.source`: the line under Replay saying where the data came from. `.perfnote`: the speed note on the home page                                    |
| Legend              | `.legend`, `.k-stop`, `.k-thru`, `.k-legit`, `.k-coll` | Coloured keys for the simulator and attack lab                                                                                                                                                     |
| Tabs                | `.tabs`, `.tab`                                    | 10px-radius buttons on `--bg`, muted until selected                                                                                                                                                    |
| Simulator layout    | `.sim`                                             | Two columns (290px controls, flexible chart); one column below 800px                                                                                                                                   |
| Replay rule card    | `.rp-rule`, `.rp-grid`, `.rp-cols`                 | Bordered 14px-radius boxes on `--bg` holding each rule and its sliders                                                                                                                                 |
| Attack-lab controls | `.al-controls`                                     | Auto-fitting grid with a minimum column width of 210px                                                                                                                                                 |
| Hero visual slot    | `.hero-side`, `.gifslot`                           | Dashed-border placeholder (14px radius) reserved for the 10-second Attack lab GIF                                                                                                                      |
| Demo video | `.vid`, `.vid-play` | Full-width 16:9 video with a large round play button over it; clicking anywhere on it plays, and the native controls appear once playing |
| Next-page link      | `.nextlink`                                        | Full-width bordered card at the end of a page that points to the next step                                                                                                                             |
| Back to top         | `.totop`                                           | Fixed 48px button, bottom right                                                                                                                                                                        |
| Footer              | `.foot-links`                                      | Wrapping row of links, including Portfolio and LinkedIn                                                                                                                                                |

### Status language in practice

- Green (`--ok`): request allowed, or attack stopped.
- Red (`--block`): request blocked, or attack not stopped; also the server is not answering.
- Amber (`--warn`): needs attention: waking server, or good customers affected by a limit.
- Blue (`--accent`): legitimate traffic and primary actions.

Colour is never the only signal: tags and labels carry words as well.

## 5. Lo-fi wireframe, responsive behaviour and changing the design

### Lo-fi wireframe

This is the structure stage with no colour or type decisions: where things go and what the visitor does. The tool is the point of each page, so it comes before the explanation.

```text
+--------------------------------------------------------------+
| Nav: brand, page links, theme button                         |
+--------------------------------------------------------------+
| Page title: one question or claim                            |
+--------------------------------------------------------------+
| One-line promise and a hint on how to use the tool           |
+----------------------+---------------------------------------+
| CONTROLS             | RESULT                                |
| sliders, buttons,    | chart, log or terminal that reacts    |
| pick a case          | at once                               |
+----------------------+---------------------------------------+
| Plain-language explanation in cards                          |
+--------------------------------------------------------------+
| Link to the next page                                        |
+--------------------------------------------------------------+
| Footer: links, Portfolio, LinkedIn                           |
+--------------------------------------------------------------+
```

The home page differs only at the top: the hero has the headline and the status pill on the left and a visual slot on the right, followed by a speed note, a feature section and a "Read the design decisions" block that links to the ADRs, the threat model and the performance notes on GitHub.

### Responsive behaviour

- Two-column tool layouts (controls plus result) become one column below about 800px.
- Heading sizes scale with `clamp()` rather than switching at a breakpoint.
- On narrow screens secondary nav links hide and a menu button appears.
- Content never exceeds 1040px, which keeps line lengths readable on large monitors.

### Accessibility and robustness

- Light and dark follow the operating system until the visitor chooses; the choice is remembered.
- Reduced-motion preference turns off animation, transitions and smooth scrolling.
- Status is shown with words and shapes as well as colour (tags, labels, the "Live" text).
- Storage being blocked never breaks the page: the theme script and the wake check both fall back quietly.

### How to change the design

1. Open `site/assets/style.css`.
2. To change a colour, edit its token in all three places: the light block on `:root`, the dark block inside `@media (prefers-color-scheme: dark)`, and the `:root[data-theme="dark"]` block. The dark values are listed twice because one serves visitors who never touched the toggle and the other serves visitors who did.
3. To change type size or radius, edit the rule for the component (section 4), keeping the value consistent with the tables above.
4. Format and check: `pnpm exec prettier --write site/assets/style.css` then `pnpm lint`.
5. Update the matching row in this guide.

### Open design items

- The hero shows `site/assets/attack-lab.gif` (a 10-second recording of the Attack lab, credential stuffing) in `.gifshot`. `.gifslot` is the dashed placeholder style kept for any future slot.
- The dashboard (`apps/dashboard`) is not built yet; when it is, it should reuse these tokens so the product and the website look like one system.
