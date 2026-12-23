# OfferPath Mini

A small floating status bar for the OfferPath desktop app, so the full window can stay out of the way.
Desktop app only (Windows is the tested platform). Turn it on from **OfferPath menu → Turn on OfferPath Mini**
(press Alt to show the menu). It is off by default so existing close/minimize/quit behaviour is unchanged.

## Design

Mini uses the design of Pebble, the edge-docked task capsule (`D:\WorkSpace\Pebble`, `src/ui/Theme.h`,
`Views.cpp`, `Motion.h`): dark navy-graphite glass, cyan for time and progress, lavender for focus and attention,
Segoe UI Variable, and every metric at Pebble's 0.8 UI scale. It is dark only, like Pebble.

| Pebble | OfferPath Mini |
| --- | --- |
| Ring disc with today's progress | Applications today in the centre; the arc fills toward the next automatic mail check (cyan → blue → lavender sweep, bright tip), and spins while a check runs |
| Title and cyan "3:00 PM · in 15 min" | The next interview and when it is ("9:12 AM · in 12 min", "Tomorrow · 4:00 AM", "Live now · ends in 40 min") |
| Lavender number beside it | Application screenshots waiting for review; opens the Screenshots view, hidden at zero |
| Outlined round button | Priority inbox, with Triage's red "new" count as a badge (lavender while an offer, interview or assessment is unacknowledged) |
| Filled cyan round button | Opens Overview; while any view is open it folds the card away |
| "Today ⌄" view menu on the list card | Switches the card between Overview, Applications, Priority inbox, Interviews and Screenshots; *Options…* opens the full menu |
| Grouped rows with coloured dots, the current row lifted with a cyan bar | Interviews grouped by day (company on one line; review state, stage and role under it), priority mail by what it asks, overview by area; the row that matters now is lifted |
| Add-task field with the voice button | *Open …* into OfferPath, the health line, and the cyan refresh button |
| Clicking the ring tucks into an edge orb | The same: the orb shows OfferPath's mark and breathes cyan (warm once live) while an interview is close |

## What it shows

| Element | Value | Source of truth |
| --- | --- | --- |
| Ring | Checked applications today (Chicago day), total and per bidder in the Applications view | `payments.checked_today` / `completed_account_counts`, the same count as the header and Weekly Work Progress |
| Priority badge | The sidebar's red Triage badge: actionable queue mail stored after the newest message last on screen in Triage. Mini reads that mark from the main window (`offerpath:triage-seen:<workspace>:<user>` in localStorage) and sends it as `seen`; with no mark there is nothing new | `db.triage_counts(after_pk=seen)`, the same count as `/api/queue-counts`. The queue total is context ("N in queue"), never the number |
| Screenshots to review | Latest screenshot per job link still pending an admin decision | `application_confirmation.pending_review_counts`, the count behind Job Sourcing's "Screenshots to review" |
| Two lines | Live interview, else the soonest upcoming (next 7 days) | `interviews.list_events`, cancelled and finished events excluded |
| Ring arc | Progress toward the next automatic mail check | the server's own schedule (`sync.next_in`, `interval_minutes`). No arc when auto-check is off |
| Badge on the ring | Mail sync health (hidden while healthy) | the `/api/status` job state and last collection time |

## Reviewing screenshots

The Screenshots view lists each bidder with how many are waiting, the oldest one's age, and what was reviewed today
(`GET /api/browser-confirmation/reviews`, the queue behind Job Sourcing's *Review screenshots* window). A bidder's row,
or *Review all*, shows one picture at a time: click to zoom, drag to move around, then *Approve* (A) or *Reject* (R), and
the next one appears at once. J/K move without deciding; Esc steps back. Approve works only once the picture has loaded.
A decision that could not be saved returns to the queue with the reason. In privacy mode names are left out and each
picture stays blurred until *Show screenshot*.

Bars in the Applications view are each bidder's **share of the top bidder**. The app defines no per-bidder target,
so none is implied.

## States

* **Normal** is quiet. Changing text fades through and rises into place (260 ms); the ring springs to new values.
* **Attention**: unacknowledged new offer, interview invite or assessment emails turn the priority badge lavender.
  Opening the Priority view acknowledges them *in Mini only*; no mail is marked read or handled.
* **Time-sensitive**: the subline turns bold within 15 min and warm within 5 min and while live; its words change too
  ("in 12 min" → "starting now" → "Live now"), so colour is never the only signal. A *Join* button appears on the row within 60 min.
* **Degraded**: failed or stale polls keep the last data and say so; the health badge changes shape
  (filled = syncing, ring = stale/offline, diamond = needs attention) and the arc turns gold or warm.
* **No data**: the two lines say why and the filled button becomes the one action that helps (open, or retry), never a
  row of dashes or a `0`: *Sign in to OfferPath*, *Mini needs an admin account*, *OfferPath server error*,
  *Can't reach OfferPath*, *Connecting to OfferPath…*. The ring shows OfferPath's mark instead of a number.
  Raw causes (HTTP codes, timeouts) go to the tooltip and the diagnostic log, not the strip.
* **Long titles** fade out at their end (no "…") and glide into view while pointed at.

## Window behaviour

A 56 px strip inside a 12 px transparent margin that holds the soft shadow (356×80; the orb is 68×80 of it). The window
is always 356 wide, so **the strip never moves or changes width when the card opens, switches view or folds**. Opening
adds transparent room (up to 440 px) once, on the side the card unfolds to; the card's height is then animated by the
page, not by resizing the window. Near the bottom edge that room is kept while folded, because Windows shows a window
whose top edge moves with its old picture for a frame. Sizes are multiples of 4 so they stay exact at 125/150/175 %
scaling. Everything transparent lets clicks through to the window behind. Frameless, always on top (optional), out of the taskbar and Alt+Tab,
never takes focus on updates.

Like Pebble it docks flush against the left or right screen edge, its body running into the edge, and mirrors itself
on the left. Drag from anywhere on the strip (a 4 px threshold separates click from drag): it lifts off the edge with
both ends rounded, and when dropped glides (320 ms) to the nearer side and docks there. *Dock to the screen edge* off
leaves it floating where it is dropped. It remembers its position and is brought back onto a visible monitor when
displays change. The card unfolds from under the strip (240 ms), down, or up near the bottom edge (the same way for
every view); clicking again mid-way reverses it smoothly, and only the list scrolls when space is short. Escape or clicking away folds it away (unless
*Keep panel open* is on). Right-click, `⋯` on the card, or *Options…* opens the menu.

## Lifecycle

* Mini off: nothing changes.
* Turning Mini on (or showing it again) displays it for 8 s even over a focused main window, so it can be found.
* Mini on: a tray icon exists; closing the main window **hides** it to the tray. Quit from the tray or Mini menu.
  Minimize still minimizes. A second launch restores the existing main window.
* By default Mini shows only while the main window is hidden, minimized or unfocused (*Show only when OfferPath is
  hidden*). `--hidden` (used by *Start with Windows*) starts straight to the tray.
* The server does mail checks, calendar sync and counting whether or not any window is open, so hiding the main window
  does not stop background work. Mini adds two small read-only requests (who is signed in, then the summary) every 20 s (40 s → 80 s → 120 s backoff on failure), only while it is
  visible, from the main process. It does not poll mail, calendars or the browser extension itself.
* Sleep/resume and display changes trigger a refresh and re-clamp.

## Privacy and security

* Mini changes one thing on the server: a screenshot's approval or rejection, on your click, through the same endpoints as
  the web app. The page can name only screenshots the main process has just listed. Pictures reach the page as image data
  and are dropped when the card folds.
* Mini reads `GET /api/auth/session` to learn the signed-in workspace, then `GET /api/mini/summary` with the
  `X-OfferPath-Workspace` header the gateway requires (admin only; bidder sessions get 403), using the app's existing
  session cookie, from the main process. A workspace switch between the two calls (409) is retried once. The Mini page has no network, no cookies and no Node access, and a strict CSP (`data:` images are allowed for the pictures).
* By default message subjects/senders are **not** requested. *Show message subjects* and *Privacy mode* (hides bidder,
  company and mailbox names) are separate options. The bar itself only ever shows counts and times.
* Windows logoff/shutdown and update restarts bypass hide-to-tray, so they are never blocked.
* Sign-in, sign-out and workspace changes replace the session cookie (a refresh of the same cookie is ignored): Mini clears everything and ignores any in-flight
  response from the previous session.
* Joining a meeting uses the server's vetted `https` address, once per click burst. Navigation targets are an allow-list
  with integer ids only.

## Support

*Mini menu → Help → Copy diagnostics* copies app and Electron versions, the server address, Mini's mode, the last
success and the last failure (cause and time) and display scales: no names, mail or cookies. *Open diagnostic log*
opens `mini.log` in the app's data folder (last ~60 failures, failure causes only).

## Known limits

* Preferences are per computer (menu), not in the web Settings page.
* No desktop notifications from Mini; it adds no new notification path to deduplicate.
* Dark only, like Pebble. Pebble also retunes its glass to what is behind it; Mini does not sample the screen.
* Interview times use this computer's time zone (the calendar's default). A different zone chosen inside the web Calendar is stored in the web page and is not visible to Mini.
* Moving the bar between monitors of different scale can change its size on some Windows versions; it is re-fitted on the next move or display change.
* Fullscreen-aware hiding is not implemented.
* While Mini is on the app stays in the tray, so a downloaded update installs on the next Quit or via *Restart now*.
* Cancelled interviews drop off the list rather than appearing struck through.
