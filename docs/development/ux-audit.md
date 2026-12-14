# Ambra UX audit, 13 December 2026

## Coverage

I ran the desktop React client in an isolated Chromium profile with no connected server. I ran the phone web remote against a temporary loopback fixture. All playlist and preset mutations used disposable data.

| Surface | Paths and states exercised |
| --- | --- |
| Desktop library | Home and recommendation menu, Artists, Albums, Tracks, Downloaded, Listening Stats, empty history, disconnected Discover, disabled transport, Queue and volume controls |
| Playlists | Create, blank input validation, Enter to save, playlist page, options, edit, rename, disabled download, cancel and confirm deletion, return navigation |
| Settings | General, Appearance, Lyrics, Outputs, DSP, Server and Connection, Local, Keyboard, About. Tried both sidebars, both compact bars, Dark, Light, Ambra, default and reduced motion, preset creation, band editing, save, duplicate guard and deletion |
| Phone web remote | Unpaired, loading, offline, retry, pending code, denied, approved, long metadata, no output, empty track, command failure and recovery, play, pause and keyboard seeking |
| Input and layout | Pointer activation, Tab cycling, arrows, Home, End, Enter, Escape and focus restoration. Desktop widths 320, 390, 768, 850 and 1280. Remote portrait and landscape checks from 320×568 through 1600×1500, including 640×280 |

The desktop app switches views internally. The web remote uses `/remote/`. Desktop production windows have an 850×600 minimum. The library sidebar deliberately disappears below 800px. I did not add alternate navigation for unsupported desktop sizes.

## Reproduced and fixed

High means a blocked action or risk of lost edits. Medium means incorrect feedback or an interaction requiring recovery. Low means a presentation or development-only issue. Measurements use CSS pixels.

| Severity and location | Reproduction and observed result | Expected and verified result |
| --- | --- | --- |
| High · DSP editor | Add a band, then Delete. The preset and unsaved edits disappear even though Duplicate blocks the same dirty state. | Save or discard first. Delete now preserves the draft, shows the existing warning and works after saving. |
| Medium · DSP feedback | Add a band, Duplicate, then Save preset. The warning remains after saving. Both counts say “1 bands”. | Warning clears on success. Both counts use “1 band” and “2 bands”. |
| Medium · playlist forms | Open Create Playlist or Edit Playlist and type immediately. Cancel has focus. | The name receives focus with all 12 characters of “New Playlist” selected. Blank names disable Save. Delete still focuses Cancel. |
| Medium · playlist dismissal | Cancel Edit and sample the dialog after 35 ms. The still-visible dialog says “Delete playlist?” at opacity 0.604. | The same sample shows “Edit playlist” at opacity 0.603. The options trigger regains focus after close. |
| Medium · browser settings | Choose Local, Open folder, then Scan now. The first fails and the second claims a successful zero-track scan. Server offers an unexplained disabled Add button. | Both native import controls are disabled in browser mode. Local and Server explain the desktop requirement. |
| High · compact bar | Choose Simple and resize to 390px. Next spans x274–318, Volume starts at x290 and the time button starts at x504. | Both styles use two rows below 800px. Transport ends at x144, the slider spans x194–336 and the time button ends at x378. Queue opens and closes. |
| High · remote progress | Start a simulated drag and remove the output before release. The preview remains at 02:08 and release sends a seek even while disabled. Empty playback retains the old duration. | Changing track or losing output resets the drag. The disabled slider returned from 02:58 to the reported 00:05. Empty playback shows 00:00 and zero remaining. |
| Medium · remote feedback | Keep track metadata but remove output. Artist text obscures the reason controls are disabled. Restore output and fail Play with HTTP 503. Playback silently reverts. | Missing output shows a selection hint. A failed command announces an error. A successful retry clears it and changes Play to Pause. |
| Medium · remote layout | Measure the bottom of the control row at 640×280 and 1600×1500. It extends to y307 and y1503 respectively. The viewport also disallows zoom. | Row ends at y243 and y1473. Overflow can scroll. The viewport permits zoom. Physical pinch gestures remain untested. |
| Low · pairing lifecycle | Count pairing POSTs on a fresh Strict Mode mount. Two requests create competing codes. | One POST per mount. Retry starts one new attempt. Unmount aborts it. The production impact of Strict Mode replay is limited to development. |
| Medium · combined song menus | Right-click a playlist selection, then a queued song. Both menus remain mounted. | The queue menu replaces the selection menu. The sidebar regression checks that exactly one backdrop remains. |
| Medium · playback menu | Hover Add to Queue and press Arrow Up. Both Add to Queue and Play Next retain the highlight in Chromium. | Only Play Next stays highlighted. Switching back to pointer input also leaves just one highlight. |

## Verification and open items

The final desktop run passed 284 tests with both optional Chromium checks enabled. Windows skipped only the Linux launcher check. The mobile run passed 42 tests. Neither suite reported failures.

- Desktop TypeScript and Vite production build passed. The remote production build passed. Vite flagged large desktop chunks, including the main bundle at 1,011 kB and Dash at 859 kB before gzip. This does not establish a user-visible slowdown.
- Four focused suites passed 24 tests. New coverage checks repeated dialog focus, DSP draft protection, unavailable scans and pairing cancellation. Supplying happy-dom's ResizeObserver restored five download and sign-in checks without changing assertions.
- The follow-up resolved all 17 original failures. The desktop runner now includes album actions and mobile startup. Tests supply native dependencies, realistic storage keys and row geometry, and browser keyboard codes. Assertions reflect the 32px queue icon from commit 25648005, current player layout, lyric timing and connection grace period.
- Mobile lint and TypeScript passed. Replacing the POSIX loop with Bun's isolated test runner let all 42 mobile tests run on Windows. No desktop lint or formatting script was configured. Git whitespace checks passed.
- No Android SDK or macOS Simulator host was available. Native mobile and Tauri packaging, live audio hardware, native filesystem imports, real service accounts, connected search, authenticated server management and account roles remain unverified. Automated fixtures cover portions of playback, lyrics, downloads and sign-in. No full screen-reader, contrast or frame-rate certification was performed.

## Menu and popover follow-up

| Severity and surface | Reproduction and actual result | Expected result and verification |
| --- | --- | --- |
| High · Playback and collection menus | Focus the last action, then shrink the window. At 800×215 the playlist menu ended at y=111 while the focused row ended at y=155. | Keep the action visible above the player. The same row now ends at y=104. Chromium also verified 1280×720, 820×540 and 390×580. The playback regression resizes to 240×110. |
| Medium · Album, playlist and track actions | Open actions and use End or the arrow keys. The collection panel lacked equivalent playback menu navigation. Opening the playlist picker replaced the focused button. | Skip disabled rows, enter the picker with Right and return with Left. Album component tests cover focus return, an already-added playlist and saving. Chromium verified wrapping, disabled download skipping and Escape on a playlist. |
| Medium · Settings and secondary menus | Compare arrow and Home/End behavior across dropdowns, columns, lyrics and device lists. Some controls had no key handling or only handled arrows. | Use shared navigation while leaving text editing and slider keys alone. Chromium verified Home, End and Escape in Appearance. Live audio endpoints and lyric services were unavailable. |
| Medium · Mobile playlist sheet | The service save path announced success before the request resolved. A rejected request could produce conflicting feedback. A collection already present still offered Add. | Show saving feedback until the request resolves and keep failures retryable. Mark complete collections as already added. Verified by code inspection, type checking and the mobile suite. Device and live service checks remain open. |

Design choices include a 36px minimum desktop menu row, inset highlights, shared headings, neutral removal labels below a divider and separate check icons. Long mobile menu labels can use two lines. The downloads panel remains nonmodal so browsing can continue.

The follow-up desktop run includes 286 passing tests. The separate mobile run includes 42. The Linux launcher check remains platform-specific.

## Product decisions

Decide whether the desktop browser shell should support navigation below 800px. The phone remote and the native mobile app are separate interfaces.

## Song menu and track icons

The playlist song menu previously led with Remove from Playlist and ended with Add to Playlist. The revised order puts playlist and download actions first, followed by details and then removals. Neutral removal labels and separators are design choices. The six-action ordering test passed separately after the full desktop run.

Low severity · Display a saved song with the Qobuz logo in a playlist. The saved badge sat above the logo because only the title used baseline alignment. Chromium measured a 2px difference between icon centers at 14px text. Centering both reduced that difference to 0px.

## Playlist drag performance

The supplied 11.4-second replay shows repeated pickup, direction changes and drops, especially from 5–8 seconds. The figures below come from a separate headless Chromium fixture using the desktop drag code. They do not measure the native webview or the user's hardware.

| Severity and location | Reproduction and expected result | Evidence and change |
| --- | --- | --- |
| High · Dragged card | Hold until the card settles, then advance the pointer 12px each frame. Its center should follow the current pointer. | The position spring left the card 26px behind during steady movement. Direct tracking reduced the rounded error to 0px. Shape and tilt still animate. |
| Medium · Pickup | Lift a 1670×72 row with nested title, artwork and metadata. Pickup should leave most of the frame available to paint. | Median of 13 synchronous lifts fell from 5.7ms to 0.8ms. The clone now copies a limited set of visual properties. The measurement excludes painting. |
| Medium · Release and reversal | Move across a row boundary, immediately reverse or release. Rows should finish sliding from their current position. | The reorder removed unfinished offsets and restarted the landing scale. The handoff now retains the remaining distance and current scale. A Chromium regression exercises direction changes, immediate drops, Escape and final order. |

The reorder hook also batches pointer work to display frames and reuses destination maps. Native Tauri frame pacing, high-refresh displays and large real libraries still need direct measurement.
