---
name: Ambra Desktop
description: An artwork-led music workspace with serif page titles, compact playback controls, and Dark and Light themes.
colors:
  surface-black: "#0a0a0a"
  surface-raised: "#121212"
  surface-field: "#151515"
  surface-selected: "#303030"
  ink: "#ebebeb"
  ink-inverse: "#000000"
  ink-secondary: "#bdbdbd"
  ink-muted: "#a3a2a3"
  ink-subtle: "#8a8a8a"
  border-subtle: "#2f2f2f"
  border-input: "#666666"
  focus-ring: "#f1f1f1"
  error-text: "#ffb4b4"
  error-surface: "#281c1c"
  warning-indicator: "#e8b068"
  light-canvas: "#f9f9f9"
  light-raised: "#f0f0f0"
  light-field: "#fdfdfd"
  light-selected: "#dedede"
  light-ink: "#202020"
typography:
  page-title:
    fontFamily: "Source Serif 4"
    fontSize: "clamp(2.625rem, 4.5vw, 3.5rem)"
    fontWeight: 500
    lineHeight: 1.1
    letterSpacing: "-0.025em"
  section-title:
    fontFamily: "Stack Sans Text"
    fontSize: "1.375rem"
    fontWeight: 600
    lineHeight: 1.25
  section-label:
    fontFamily: "Stack Sans Text"
    fontSize: "0.75rem"
    fontWeight: 600
    letterSpacing: "0.06em"
  body:
    fontFamily: "Stack Sans Text"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.5
  small:
    fontFamily: "Stack Sans Text"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
  control:
    fontFamily: "Stack Sans Text"
    fontSize: "0.85rem"
    fontWeight: 600
    lineHeight: 1.25
rounded:
  inset: "4px"
  small: "8px"
  field: "10px"
  menu: "12px"
  dialog: "16px"
  pill: "999px"
spacing:
  step-1: "4px"
  step-2: "8px"
  step-3: "12px"
  step-4: "16px"
  step-5: "20px"
  step-6: "24px"
  step-8: "32px"
components:
  button-primary:
    backgroundColor: "rgb(255 255 255 / 0.2)"
    textColor: "{colors.ink}"
    typography: "{typography.control}"
    rounded: "{rounded.pill}"
    height: "34px"
  button-quiet:
    backgroundColor: "rgb(255 255 255 / 0.09)"
    textColor: "{colors.ink}"
    typography: "{typography.control}"
    rounded: "{rounded.pill}"
    height: "34px"
  field:
    backgroundColor: "{colors.surface-field}"
    textColor: "{colors.ink}"
    rounded: "{rounded.field}"
    height: "34px"
  navigation-selection:
    backgroundColor: "{colors.surface-selected}"
    textColor: "{colors.ink}"
    rounded: "{rounded.small}"
  menu:
    backgroundColor: "rgb(29 29 29 / 0.85)"
    textColor: "{colors.ink}"
    rounded: "{rounded.menu}"
  dialog:
    backgroundColor: "rgb(22 22 22 / 0.88)"
    textColor: "{colors.ink}"
    rounded: "{rounded.dialog}"
    padding: "24px"
---

## Overview

Ambra is a music workspace. Artwork gives each record its color and the player gives it room. The rest of the interface is quiet and dense enough to browse a large collection, queue tracks, or tune an output while listening. The browsing workspace pairs neutral surfaces with serif titles. The full-window player carries the artwork and lyrics into an album-derived atmosphere.

These conventions apply to the Tauri desktop client. The implemented values live in [tokens.css](desktop/src/design-system/tokens.css). Shared controls and type styles live beside it in [base-controls.css](desktop/src/design-system/base-controls.css), [controls.css](desktop/src/design-system/controls.css), and [typography.css](desktop/src/design-system/typography.css).

## Colors

- Settings → Appearance → Theme offers Dark and Light in a dropdown. Dark is the default for new installations and existing preferences without a theme. The choice applies immediately and is saved with desktop preferences.
- Dark uses a near-black workspace, raised charcoal panels, and neutral selection fills.
- Light uses an off-white workspace, light gray panels, and dark ink in the same layout and hierarchy. Menus, fields, and the compact playback bar follow the chosen theme. The full-window player keeps dark chrome over its album-derived lighting.
- Editable values sit in a soft well: a tint of the ink (`--field`) with no border, brighter under the pointer and with a quiet focus ring while typing. Use the selected surface and an explicit state such as `aria-current`, `aria-pressed`, or `aria-selected` to mark the current choice.
- Use primary ink for titles, values, and active controls, secondary ink for supporting copy, and muted ink for metadata and guidance. Check the rendered contrast wherever text sits on artwork, translucent surfaces, or interaction fills.
- Reserve warm status color for connection notices and the error palette for failures with appropriate recovery actions. Provider marks and the signal-path indicator retain their own colors.
- Draw a two-pixel outline when Tab or Shift+Tab focuses a desktop control. Use light ink on dark surfaces and dark ink on light ones. Search puts the outline around the pill so it stays clear of the caret. Arrow navigation highlights the active list item with a surface tint.

## Typography

- Use Source Serif 4 for page titles and keep short titles on a single line when space allows. Entity views may wrap a title, while collapsing collection headers fit it using their existing measured geometry.
- Use Stack Sans Text for navigation, body, controls, captions, and sans-serif section titles. Use the compact uppercase label style over dividers in settings, stats panels, and both queue presentations.
- Put descriptive copy and recovery messages at the small text size with a comfortable line height. Keep long technical messages able to wrap. Use tabular numerals for timestamps, duration, count readouts, and aligned statistics.
- The dedicated lyric type sizes and weights are part of the player. Keep lyric visibility, line fitting, and motion with the lyric component.

## Layout

- Align workspace titles and content to the shared gutter, which scales from 30 to 44 pixels. Use 8–12 pixels between related controls and 24–32 pixels between sections.
- Check the minimum supported window (850 × 600), the default window (1200 × 800), and a wider desktop. The workspace uses the remaining content width after resizable sidebars. Track and search columns reduce to fit when the playback sidebar is open.
- Keep artwork square in cover grids and round in artist portraits. Card titles and metadata sit below the artwork. Track lists put the song first and progressively give up secondary columns as space tightens.
- Preserve room for the bottom player in scrollable views. Dialogs are bounded by the window, and floating selectors use a top-layer popover or portal where clipping would otherwise occur.

## Elevation & Depth

Use a hairline or a tonal change for structural division between workspace regions. Glass belongs on floating controls, overlay menus, dialogs, and playback chrome. Use the theme's inactive-window and low-graphics glass values so the surface still reads when blur is unavailable. Shadows on dialogs and floating feedback lift them above the content they interrupt.

## Shapes

Use small corners for artwork, rows, and navigation highlights. Fields, menus, and dialogs step up in radius with the size of the container. Use pills for transport controls, segmented choices, search, and primary and secondary actions. Keep a stable hit area around any icon that scales on press.

## Motion

Songs have weight. A song set down among others sinks, rebounds, and sends a small ripple through its neighbours, and everything else follows from that.

- Lists move the same way whether a change came from a drag, a menu, a shortcut, or another device. Rows glide to make room or close up, a removed row lifts away, and a single new row is set down with the drop's ripple. Use `useListMotion` for this. Sorting, filtering, and opening another list redraw without it.
- Anything pressed gives at once and springs back. Labeled buttons and artwork cards scale as a whole, and icon buttons scale only their glyph.
- Hover arrives quickly and leaves slowly. Add new hoverable rows and controls to the shared lists in [interaction.css](desktop/src/interaction.css) and [expressiveMotion.css](desktop/src/expressiveMotion.css).
- Menus pour out of the point they were asked for: the glass stretches open on a spring, while the items fan out of the same place one behind another. Only the glass is ever distorted, so a menu reads as a list and not as a card growing. A closing menu draws back toward that point. A submenu slides out from beside its item without the spring, and moving to another item carries the same glass over while the contents crossfade. It gives way at once unless the pointer is heading for it. A menu too tall for the window, reduced motion and low graphics keep a short fade.
- Exactly one item is lit in each menu, and at once: no fade, no glide, nothing trailing the pointer. Plain `:hover` also matches anything expanded (`keyboardHover.ts`), so never use it to say which item is lit in a menu with submenus.
- Switches spring across and their knob stretches while held.
- Dialogs grow slightly into place and fade out.
- Take durations and curves from [motion.ts](desktop/src/utils/motion.ts) rather than writing new ones. The Simplified and Reduced animation settings and the low-graphics tier must still apply.

## Components

| Desktop surface | Screens, parts, and states |
| --- | --- |
| Startup and window chrome | Local-library hydration, title bar and drag regions, Back and Forward, window and full-screen modes, connection and sync disclosure, navigation swipe. |
| Workspace navigation and search controls | Home, My Library sections, local and service playlist groups, sort and reorder behavior, sidebar filter, creation and naming, Settings, sidebar resize, global search and service picker, in-page filter and count. |
| Home and recommendations | Recently Played, playlists, forgotten tracks, Ambra and service mixes, source picker, horizontal rows, artwork, skeletons, empty and retry states. |
| Library | Artists and Albums grids, Tracks and Downloads collections, Listening Stats with timeframes, activity, genres and rankings, artwork placeholders, empty library and local import. |
| Search | Tracks, artists and albums, featured and expanded results, provider identity, loading, no matches, service errors and retry. |
| Artist, album, playlist and mix | Portraits and covers, collapsing collection header, saved and full tracklists, popular songs and releases, biographies, release groups, playback actions, cover preview, playlist naming, cover editing, export, packages, improvement and replacement, pending and unavailable states. |
| Track rows and navigation | Playback and artwork targets, artist and album links, duration and metadata, quality and provider indicators, column sorting, picker and resize, keyboard cursor, unavailable rows, range selection, virtual spacers, drag previews and indicators. |
| Playback | Persistent Now Playing bar, song details and actions, transport, seek and timestamps, volume and stage or device controls, quality indicator (a light, or full text under the progress bar) and signal path, playback errors. Full-window artwork, lyrics and their view picker, artwork lighting and placeholder, lyrics availability, source, offsets and resume. |
| Queue and playback sidebar | Full-window queue and compact Queue and Lyrics tabs. Current song, history and recently played, upcoming rows, empty states, clearing, selection, reorder and resizing. |
| Settings | General, Appearance, Lyrics, Outputs, DSP, Local, Services, Connection, Devices, Configuration, Keyboard and About. Theme dropdown, switches and segmented controls, audio devices and stages, EQ bands and presets, convolution, service sign-in and devices, network discovery, saved servers, pairing and sessions, server updates, rescan, shortcut recording and reset, updates. |
| Overlays and feedback | Playback, collection, column, artwork, album and playlist menus and pickers, track and album credits and versions, about information and provider sign-in, download destination and quality, download progress and errors, removal confirmations, file drop, updates, shortcut feedback, scrollbars and tooltips. |

- Use `uiButton` for text actions and add `uiButtonPrimary` for the primary action in a group. Both are filled with a soft tint of the ink under a lit top edge (`--pill`, `--pill-strong`, `--pill-edge`), with no outline and no solid white, and labels are in title case rather than capitals. Pills floating over content use `--glass-pill`. Use `IconButton` for quiet icon-only actions and supply an accessible label. The track transport targets and full-window controls keep their own sizes because they serve different hit areas.
- Group cards and panels use `--panel` with the same lit edge, never an outline. A run of settings rows is one such card under its label.
- Rows in lists and the sidebar are flat at rest. The one pointed at, playing, current or selected becomes a rounded tile (`--row-hover`, `--row-edge`).
- On Windows the window has its native title bar, dark or light with the theme. In the full-window player it has no title bar or border: the page runs to its edges, with only the three caption buttons (WindowControls) at the top right, transparent until hovered.
- Never put a circle, fill or ring around a playback control, in any state; show "on" by icon strength. Not everything is a button. Transport and volume icons, and the sidebar's Create Playlist and Settings, stay plain, with no fill at rest.
- Use `TextField` (`uiField`) for text and numeric fields. Its `title` style is for naming things: the name is typed as the title it will be, with no box, under a small label. Right-click opens `FieldMenu`, the app's own Cut, Copy, Paste and Select All, on Windows and Linux. Say why a value is refused in the app's own notice, never a browser bubble. Use `uiSearch` for the search and filter bar, and `Dropdown` for longer single-choice lists: a pill as wide as its value, with a quiet pair of arrows. Bounded short choices use the settings segmented control with one tab stop and arrow-key movement.
- Download starts at once, to this computer at the quality picked last. Download To… asks for places and quality in one dialog. Menus gather all of it in one Manage Downloads submenu, with a download and a removal for each place. Albums and playlists have the download beside Play: an arrow, then a ring that stops it, then the mark its songs carry. The Downloads page lists one row a job above the songs, laid out as they are, with the ring over the cover. A job there can be stopped, tried again or dismissed. Another device’s own downloads are left to it. Say why songs failed in plain words, with the error itself in the tooltip. Only a start, an end or a failure is announced.
- Use `uiMenu` for floating surfaces, `uiMenuOption` for checked options, and `Dialog` for modal tasks. Escape dismisses a dialog or popup. Restore focus to the trigger when it still exists. Keep modal Tab navigation within the controls of the open dialog.
- Use `uiPageTitle`, `uiSectionTitle`, and `uiSectionLabel` for their respective hierarchy levels. Use `uiMessage` for empty, loading, and error copy, with a status or alert role when it should be announced. Give empty collections a way to understand how they get populated.

## Do's and Don'ts

- Keep the artwork, title, primary action, and current selection easy to find. Use each surface's existing compact and expanded layouts.
- Use visible text for important state, accessible names for icon controls, and keyboard focus that stays visible against the control and its surroundings.
- Keep the existing motion helper, reduced-motion and low-graphics behavior, virtual windows, artwork lazy loading, and compositor-friendly playback updates. Check dense lists while the player is active before changing their geometry or adding effects.
- Avoid new component dependencies for patterns already covered by the desktop primitives.
