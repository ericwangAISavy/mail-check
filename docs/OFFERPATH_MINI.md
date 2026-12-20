# OfferPath Mini

A small floating status bar for the OfferPath desktop app, so the full window can stay out of the way.
Desktop app only (Windows is the tested platform). Turn it on from **OfferPath menu → Turn on OfferPath Mini**
(press Alt to show the menu). It is off by default so existing close/minimize/quit behaviour is unchanged.

## What it shows

| Cell | Value | Source of truth |
| --- | --- | --- |
| Today | Checked applications today (Chicago day), total and per bidder | `payments.checked_today` / `completed_account_counts`, the same count as the header and Weekly Work Progress |
| Priority | Actionable mail that arrived in the last 24 h and is not yet handled | `db.triage_counts` / `db.query_triaged`, Triage's own queue. The older backlog is shown as context ("N older"), never as the number |
| Next call | Live interview, else the soonest upcoming (next 7 days) | `interviews.list_events`, cancelled and finished events excluded |
| Dot on the logo | Mail sync health | the `/api/status` job state and last collection time |

Bars in the Today panel are each bidder's **share of the top bidder**. The app defines no per-bidder target,
so none is implied. Bidder colours use the existing `--activity-color-N` mapping (position in the bidder roster).

## States

* **Normal** is quiet: no animation, stable widths (tabular numerals).
* **Attention**: unacknowledged new offer, interview invite or assessment emails tint the Priority cell. Opening the
  Priority panel acknowledges them *in Mini only*; no mail is marked read or handled.
* **Time-sensitive**: interview within 60 min (accent), 15 min (amber), 5 min (red), now, live. The text changes too
  (`23m` → `Now` → `Live`), so colour is never the only signal. A *Join* button appears in the panel within 60 min.
* **Degraded**: failed or stale polls keep the last data, dim it and say so; the health dot changes shape
  (filled = ok, ring = stale/offline, diamond = needs attention). Unavailable data shows `–`, never `0`.

## Window behaviour

Frameless, always on top (optional), out of the taskbar and Alt+Tab, never takes focus on updates. Drag from anywhere on
the bar (a 4 px threshold separates click from drag); it snaps to work-area edges, remembers its position, and is brought
back onto a visible monitor when displays change (the saved position is kept until you drag it again). Panels open down,
or up near the bottom edge, attached to the bar (bar never moves), scrolling internally when space is short. Escape or
clicking away collapses (unless *Keep panel open* is on). Right-click or `⋯` opens the menu.

## Lifecycle

* Mini off: nothing changes.
* Mini on: a tray icon exists; closing the main window **hides** it to the tray. Quit from the tray or Mini menu.
  Minimize still minimizes. A second launch restores the existing main window.
* By default Mini shows only while the main window is hidden, minimized or unfocused (*Show only when OfferPath is
  hidden*). `--hidden` (used by *Start with Windows*) starts straight to the tray.
* The server does mail checks, calendar sync and counting whether or not any window is open, so hiding the main window
  does not stop background work. Mini adds one read-only request every 20 s (60 s→120 s backoff on failure), only while it is
  visible, from the main process. It does not poll mail, calendars or the browser extension itself.
* Sleep/resume and display changes trigger a refresh and re-clamp.

## Privacy and security

* Mini reads `GET /api/mini/summary` (admin only; bidder sessions get 403) with the app's existing session cookie, from the
  main process. The Mini page has no network, no cookies and no Node access, and a strict CSP.
* By default message subjects/senders are **not** requested. *Show message subjects* and *Privacy mode* (hides bidder,
  company and mailbox names) are separate options. The bar itself only ever shows counts and times.
* Windows logoff/shutdown and update restarts bypass hide-to-tray, so they are never blocked.
* Sign-in, sign-out and workspace changes replace the session cookie (a refresh of the same cookie is ignored): Mini clears everything and ignores any in-flight
  response from the previous session.
* Joining a meeting uses the server's vetted `https` address, once per click burst. Navigation targets are an allow-list
  with integer ids only.

## Known limits

* Preferences are per computer (menu), not in the web Settings page.
* No desktop notifications from Mini; it adds no new notification path to deduplicate.
* Colour theme follows the OS light/dark setting, not the web app's palette.
* Interview times use this computer's time zone (the calendar's default). A different zone chosen inside the web Calendar is stored in the web page and is not visible to Mini.
* Moving the bar between monitors of different scale can change its size on some Windows versions; it is re-fitted on the next move or display change.
* Fullscreen-aware hiding is not implemented.
* While Mini is on the app stays in the tray, so a downloaded update installs on the next Quit or via *Restart now*.
* Cancelled interviews drop off the list rather than appearing struck through.
