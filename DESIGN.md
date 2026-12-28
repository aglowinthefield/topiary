---
version: alpha
name: Topiary
description: A dense, quiet board for running coding agents across repos, used all day on desktop, web and iOS.
colors:
  primary: "#232822"
  light-paper: "#F5F9F4"
  light-raised: "#FEFFFD"
  light-ink: "#232822"
  light-ink-muted: "#555F52"
  light-ink-faint: "#869084"
  light-hairline: "#BFC5BD"
  light-pen: "#3049B8"
  light-pen-wash: "#EBEDF6"
  light-status-neutral: "#626B72"
  light-status-attention: "#554B36"
  light-status-info: "#45627C"
  light-status-success: "#38684A"
  light-status-danger: "#9D3038"
  light-status-warning: "#926621"
  light-status-other: "#5E5675"
  light-code: "#eef1ed"
  light-selection: "#c8d6e0"
  light-diff-add: "#e1f2e6"
  light-diff-add-text: "#184a30"
  light-diff-remove: "#fae6e7"
  light-diff-remove-text: "#882b34"
  light-grow-dark: "#2C5139"
  light-grow-mid: "#3F7350"
  light-grow-light: "#568C66"
  dark-paper: "#22282C"
  dark-raised: "#2E383C"
  dark-ink: "#D3C6AA"
  dark-ink-muted: "#9DA9A0"
  dark-ink-faint: "#859289"
  dark-hairline: "#495156"
  dark-pen: "#7FBBB3"
  dark-pen-wash: "#384B55"
  dark-status-neutral: "#8B919A"
  dark-status-attention: "#D4CCB4"
  dark-status-info: "#B4BCC4"
  dark-status-success: "#B8C4B8"
  dark-status-danger: "#CDACAC"
  dark-status-warning: "#C6AD89"
  dark-status-other: "#ABA5BD"
  dark-code: "#2e383c"
  dark-selection: "#676d77"
  dark-diff-add: "#193529"
  dark-diff-add-text: "#b6e5c5"
  dark-diff-remove: "#3b2528"
  dark-diff-remove-text: "#f0b5b5"
  dark-grow-dark: "#5A7148"
  dark-grow-mid: "#7F9B62"
  dark-grow-light: "#A7C080"
typography:
  display:
    fontFamily: Fraunces Variable, Georgia, serif
    fontSize: 48px
    fontWeight: 500
    lineHeight: 1
    letterSpacing: -0.02em
  body:
    fontFamily: Inter, ui-sans-serif, system-ui, sans-serif
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.45
  body-small:
    fontFamily: Inter, ui-sans-serif, system-ui, sans-serif
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.4
  sidebar:
    fontFamily: Inter, ui-sans-serif, system-ui, sans-serif
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.35
  small-print:
    fontFamily: ui-monospace, SFMono-Regular, Menlo, monospace
    fontSize: 11px
    fontWeight: 400
    lineHeight: 1.3
    letterSpacing: 0.1em
  pen:
    fontFamily: Inter, ui-sans-serif, system-ui, sans-serif
    fontSize: 15px
    fontWeight: 400
    lineHeight: 1.5
  code:
    fontFamily: ui-monospace, SFMono-Regular, Menlo, monospace
    fontSize: 0.88em
    fontWeight: 400
    lineHeight: 1.45
rounded:
  house: 3px
  sm: 0.165rem
  md: 0.225rem
  lg: 0.3rem
  xl: 0.405rem
  full: 9999px
spacing:
  unit: 4px
  compact-unit: 3.2px
  cozy-unit: 4.48px
components:
  card:
    backgroundColor: "{colors.light-raised}"
    textColor: "{colors.light-ink}"
    rounded: "{rounded.house}"
  sidebar-item:
    backgroundColor: "{colors.light-paper}"
    textColor: "{colors.light-ink-muted}"
    typography: "{typography.sidebar}"
  button-main:
    backgroundColor: "{colors.light-ink}"
    textColor: "{colors.light-paper}"
    rounded: "{rounded.house}"
  pen-line:
    textColor: "{colors.light-pen}"
    typography: "{typography.pen}"
---

# Topiary design

Topiary follows the `house-style` skill and takes its parts from the [@house registry](https://aglowinthefield.github.io/house/). This file records Topiary's values and the places it goes beyond or departs from that skill. Its default look is house-topiary, the house style made quieter and greener, in `src/styles/house-topiary.css` on top of the vendored `src/styles/house.css`. Other values live in `src/theme-palettes.css` and `src/style.css`; update this file with them.

## Overview

A tool its operator keeps open all day to dispatch, watch and review agent work across repos. It reads like Linear's issue board crossed with a macOS sidebar app, printed in ink on paper: compact rows, quiet neutrals, colour only for card status and diffs, and a pen colour for Topiary's own voice. House draws Topiary as a girl with a speech bubble and a handwriting face; house-topiary keeps none of that, and its drawings are the grow mark, the Nursery windowsill and its time-lapse garden.

## The registry

`components.json` registers `@house`, and `npx shadcn add @house/<item> --overwrite` copies the parts into `src/components/ui` and `src/styles/house.css`. Never edit a copied file: change it in [aglowinthefield/house](https://github.com/aglowinthefield/house) and add it again, or wrap it in Topiary. `src/dialog.tsx` is such a wrapper; it gives the house dialog Topiary's form width, a scroll past 90vh and a close button. `chart.tsx` is the one shadcn part left.

## Colors

Default is the house-topiary palette. Light keeps house's lightness with the neutrals turned from a faint violet to a faint sage, and ink lifted off black. Dark follows Everforest's dark hard: its warm beige ink on blue-grey paper set between Everforest's `bg_dim` and `bg0`, and its blue-green as the pen, since house's blue fell under 5.5:1 there. Status tones stay house. The primary colour is ink. Pen marks focus rings and Topiary's own marks; status tones mark lane icons, card stripes and badges, with the label beside them in ink. Code, diff and syntax colours have no house role, so Topiary keeps its own (syntax after GitHub's).

Card statuses map onto the house tones: Triage and Done neutral, Ready attention, Running info, Review success, Failed danger, Interrupted warning, Archived other. `statusTone` in `src/model.ts` and the `--status-*` variables in `src/style.css` hold the same map.

Users can switch palettes in Settings: Default, Compline, Hearth, Gruvbox and Nord, each with a light pair where one exists. Every other palette overrides the house colour roles in `src/theme-palettes.css`, registered in `src/themes.ts`. Its pen is its old focus-ring colour, or a stronger hue of its own where that read under 5.5:1, since pen also sets text. Dark palettes put `.dark` on `<html>`.

## Typography

Inter for the interface, system monospace for code, IDs and paths. Each page has at most one display title in Fraunces at 48px, weight 500, fully soft (`SOFT` 100). Only its soft subset loads. Dates, tallies and section heads under it are small print: 11px tracked monospace capitals in the muted ink. Topiary speaks in the pen colour, set in Inter like everything else. Sidebar sizes are fixed (13px items, 11px metadata) and ignore the density setting; everything else scales with it.

## Layout

Spacing scales on a 4px unit. The density setting multiplies the unit (compact 0.8, cozy 1.12) and the text scale (compact 0.93, cozy 1.05) through `--density-space` and `--density-text`.

## Elevation & Depth

Everything sits flat on the paper; the sidebar shares the page's paper, split by a rule. Floating layers (dialogs, menus, tooltips, notices) get a hard ink offset shadow instead of a blur.

## Shapes

House parts use `--radius-house`, 3px, and so do the board, the card dialog, Statistics, Logs and Settings. Topiary's older surfaces elsewhere keep `--radius: 0.3rem`, with Tailwind's `rounded-sm` to `rounded-xl` derived from it at 0.55, 0.75, 1 and 1.35 times.

## Components

Built on the house parts (Radix underneath) with Lucide icons. Buttons come in four weights: main (solid ink, one per view), row (outlined with a 2px hard shadow, repeated on every row), secondary (outlined) and text (underlined). Dialogs fade in over 160 ms and pop over 180 ms, and close without an exit animation; view transitions are off.

Today opens with the date in small print over the display title, the tallies, one pen line naming the stale card that has waited longest, and the capture field. Below, two columns under ruled small-print heads: what needs you on the left (stale reviews with Approve and Close at the right of each row, then the rest of Needs you, then Agent approved) and what is live on the right (In progress, then Loops when the server lists them, then Finished since your last visit). A loop's row says its state in words; only one that needs fixing or waits for you wears a Badge, so a healthy list stays quiet. Its name opens the loop's page: the instructions on the left, as a page to read until you edit them, with the changes shown as a diff before a save; its settings, past runs and the script behind its limits on the right. Below 64rem of content width the right column drops under the left. The pen circles the oldest card's age and stars cards twice past their board's stale threshold. A running card in progress carries the grow mark (`src/grow.tsx`): a 16px pixel hedge that grows a few leaves a frame, is clipped row by row into a ball, cube, cone or stacked balls while clippings fall, then drops its leaves. It steps at 12.5 frames a second in the four hedge greens, and holds still under reduced motion.

Nursery is the exception to keeping the illustration outside the data. Its chart is a sill of twelve hand-pixelled plants, two rows of six on a phone. One pot per finished attempt; stem height follows the log of recorded tool calls, capped at 40 grid units. A flower matches the agent key; the four flower stamps cycle if there are more agents. A ladybird means a tool returned an error, not that the run failed. Each mark has a text equivalent. `src/nursery-plant.tsx` keeps the sprite inks (clay pots, four flower colours and a ladybird) inside the illustration; the UI and tape use theme colours. Plants stay still. The tape lets you inspect calls and jump to errors. Error bars stand taller than the rest. The inspector opens the one replay for that pot.

Setup, shown while there are no boards, is built the same way: "First run" in small print over the display title, then ruled sections for the checks, the repository and a first card. Each check is a dense row with its status badge; a problem's fix sits under it with commands set as code, selected whole in one click. A pen line under the title names the next step.

The board, Statistics, Logs and Settings open the same way through `PageHeader` (`src/page-header.tsx`), in two lines: small print above, then the display title with the page's controls at its right. The board's small print names how Approve integrates, links the remote, and gives auto pickup and the last 24 hours' spend; lane counts stay on the lanes. Only Today has stars and a circled age. Elsewhere the pen marks only the current sidebar entry, the current settings category and the current card tab.

Each lane heads with a status Badge ruled across to its count, as Today heads its sections. A card is a button holding a house Card, edged in hairline instead of ink. Only failures (danger) get the status stripe, since the lane and the card's badges already name every other status, your review included. A card shows one line of state above its title and one line of small print below it, and no body text. The state line says who has the card or what it is doing: Badges, with a hollow dot while something still moves, except a working card, which carries the grow mark beside its current tool and how long that call has run, with the call's command or path in muted mono under the title. A blocked card names the first card it waits on ("After" in small print, the title in muted sans, "+N" for the rest), so cards that can start carry no state line. On a pull request board a Review tile leaves out a wait its lane already names, and a queued agent review shows only its place ("Queued 1 of 2"). The failure summary is one line in the danger tone. The small print holds the PR, the attempt count (warning when rework passed half the cost), the send-back count, priority and age; the board is one repository, so tiles don't name it. A new card is outlined in pen. Notices above the lanes are Cards toned warning or danger.

The card dialog stays on the house dialog through `src/dialog.tsx`, which renders DialogPanel's surface inside a portal with focus handling. Its status is a Badge; where the card can move, the badge sits in a hairline box with a chevron and opens a menu of the moves (`src/card-status-menu.tsx`), each with a line saying what it does or why it can't be made now. Its sections are house Tabs, and it keeps one height (90vh) on every tab so the header and tabs never move. The sections scroll; the footer under them stays put, ruled off in ink. In Review the footer holds the one message box. Empty, it shows one main button named after its result; with text it swaps that for Request changes (main) and Ask (secondary). A line in muted small text beside the buttons says what they do, and takes its own row on a phone. Questions, answers and requested changes read as ruled rows under the report, headed Conversation. Its report, live status, reviews and errors are Cards. A review Card heads with its attempt and a Badge saying what the review came to and why it is with you; only the newest attempt is open. Below the reviewer's short reason sit what it checked (criteria not met as rows, met ones folded behind their count) and its requested changes, each a severity Badge over the title, the path in mono and the fix after a small-print label.

Markdown (descriptions, reports, chat) is grouped by kind of section, the way the terminal labels a reply. `#` and `##` heads are small print ruled across, with a Lucide icon when the words name a known kind (Goal, Steps or Changes, Acceptance criteria, Context, Out of scope, Follow-ups, Risks). A paragraph that opens with a short label ("Goal:", "**Why:**") shows that label in small print on its own line. Steps are numbered even when written as bullets, and acceptance criteria are rows split by hairlines, each with a hollow marker. Inline code is mono in full ink with no box, so a sentence full of paths still reads as one line.

Sandbox, the agents' lab journal, opens through `PageHeader` under the name the agents gave it. Two ruled lists follow: the lab branches, then the entries at 16px, latest first. Branch names and ages keep their own case. An open entry's title is the display title, over its branch, time and path. Its text is a page to read rather than a card in parts (`.markdown-page`): one 42rem column at 17px with a 1.7 line height, and plain Inter heads instead of small print. On a phone it opens past the sidebar.

Time-lapse opens from Nursery and leads back to the same pot. A card title can be a sentence, so it drops to 30px on phones to leave room for the garden. It shows one attempt as a pixel garden on a canvas, drawn at three CSS pixels to one, where every plant is a file and a ginger cat in a straw hat stands for the agent. Its hedges are the grow mark's greens, and the `--lapse-*` colours (soil, straw, fur, pots, flowers, weather) appear nowhere else. Everything in it stands for something recorded. Movement belongs to playing or to a live run, so a page at rest is still, and with reduced motion the cat steps from place to place. A guess wears a dashed ring and says so in words.

Settings lists its categories as sidebar items and groups settings under ruled small-print heads, one hairline row per setting: the label and what it does on the left, the control on the right. On/off settings are Switches, fields are house Inputs and Selects. The house has no radio part, so theme mode, density and card layout stay native radios in ink.

The sidebar opens with Topiary's face, zoomed so her expression reads at 40px, beside "Topiary" over the server's host name and version. There is no footer. Its entries are links; the current one carries the house pen circle instead of a fill. A repository's pages (Kanban, Pull requests, Visualizer, Chat, and Sandbox when it has a lab) sit 16px in, on a 1px rail in the hairline colour, and the list slides open and shut over 180 ms.

The Cmd+K (Ctrl+K) command palette is a dialog with the same motion, placed high on the screen like Spotlight. Its rows are 32px, show the command's own shortcut at the right, and cards appear only once something is typed. A command that needs a card acts on the focused or open card, or asks which card.

The Windows desktop app has no native frame. A 32px title bar row in the sidebar colour holds the caption buttons, drawn with Segoe Fluent Icons glyphs at Windows' own 46 by 32px size. Close turns Windows' red, `#c42b1c`, on hover, the one colour outside the palette.

## Do's and Don'ts

- Do keep live progress motion: the orbit on a card whose agent is working, the slow breathe on one waiting, the pulse on cards that move along during a drag, the grow mark on a working card and in Today. These are Topiary's spinner equivalents and stop under reduced motion.
- Don't add new looping motion beyond progress indicators.
- Do keep the sidebar at its fixed sizes when changing density.
- Don't use type below 11px. Small print and sidebar metadata sit at that floor.
- Don't add buttons. A new action goes through something that already exists: a card in Triage, a lane move, the command palette, or the CLI. When a feature needs a decision from Tom, file a card for it, not a notice with its own controls.
