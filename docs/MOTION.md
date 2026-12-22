# Motion system

A small, shared set of motion tokens and primitives, so animation reads as one
system across the app rather than being invented per page.

## CSS tokens (`frontend/src/design/foundation.css`)

`--ui-motion` (pre-existing) is the default for hover/selection color
transitions. Additive tokens for the categories it didn't cover:

- `--ease-out-soft`, `--ease-in-out-smooth` — easing curves.
- `--motion-page` — once-per-mount page entrance (`design/components.css`,
  `.page-wrap`'s `ui-page-rise` keyframe). Skipped under
  `prefers-reduced-motion: reduce`.
- `--motion-expand` — reserved for expand/collapse transitions.
- `--motion-metric` / `--motion-metric-initial` — mirrored in
  `lib/motion.ts`'s `MOTION.metric` / `MOTION.metricInitial`; keep both in
  sync if either changes.
- `--motion-graph` — mirrored in `MOTION.graph`.

## JS primitives (`frontend/src/lib/motion.ts`)

- `prefersReducedMotion()` / `useReducedMotion()` — read the OS setting;
  the hook form updates live if the user changes it while the page is open.
- `useCountUp(value)` — ties a displayed number to an interruptible
  `requestAnimationFrame` tween: 0 → value on first mount
  (`MOTION.metricInitial`), previous → new value on every later change
  (`MOTION.metric`). A value that arrives mid-flight redirects from
  wherever the tween actually is — it never restarts from zero or queues a
  stale target. Snaps instantly under reduced motion, and for
  `null`/`undefined`. Returns only the live number; the caller keeps using
  its own formatter, so separators, currency, decimals and "N/A" fallbacks
  are unaffected. Never writes outside its own component's render state.
- `chartMotion(reduced)` — returns the `isAnimationActive` /
  `animationDuration` / `animationEasing` props to spread onto a recharts
  `Bar`, `Line` or `Area`, in place of a hardcoded `isAnimationActive={false}`.
- `components/count-up.tsx` exports `<CountUp value format? />`, a drop-in
  replacement for a plain formatted number that uses `useCountUp` under the
  hood.

## Where it's wired in

- Page entrance: every route's `.page-wrap` (`design/components.css`),
  app-wide.
- Tab color transitions: every `[role="tab"]`, app-wide.
- Background-sync continuity: the Inbox live-status pill
  (`components/inbox-refresh-status.tsx`) fades between tones (live /
  busy / warn / off) instead of snapping, via a `--ui-motion` transition
  on `.inbox-live-status`/`.inbox-live-pill`.
- Metric count-up:
  - Team Channel's four KPI tiles and the roster's interview mini-bar.
  - Dashboard's two weekly-summary figures (Applications, Interviews) and
    each "Needs attention" item's count.
  - Payments' three `bm-metric` figures (today/this-week counts, payments
    recorded).
  - Triage's message-list total (`list-count`).
- Chart entrance/update motion: Team Channel's member and trend charts,
  Dashboard's `TrendChart` and `DailyStrips`.

`CountUp` is safe to use even on a page that polls in the background
(Payments' and Dashboard's queries refetch, though not on Payments'
30-second interval specifically — see below): `useCountUp` only starts a
tween when the value actually changes, so an unchanged number from a
no-op refetch never animates.

## Where it's deliberately not wired in

- **Bidder activity / Payments live chart** (`components/bidder-activity.tsx`):
  this view polls every 30 seconds (`refetchInterval: 30_000`). Unlike
  `CountUp`, recharts' `isAnimationActive` re-triggers the *entrance* draw-in
  on every render regardless of whether the data changed, so animating it
  would replay a draw-in effect on a fixed timer — motion that fights the
  content instead of supporting it. Also covers its `WeeklyHeatmap`, for the
  same reason. Left as `isAnimationActive={false}`.
- **Dialog exit animations.** Tried and reverted (added `[data-state="closed"]`
  keyframes to `.dialog-overlay`/`.dialog-content` in `index.css`, confirmed
  via Playwright that they never fire, removed them again). This app's
  dialogs are mounted
  conditionally by their *caller* (`{open && <SomeDialog onClose={...} />}`,
  with the inner `<Dialog open onOpenChange={...}>` always `open`), not by
  toggling a real `open` boolean on an always-mounted `Dialog`. Radix's
  `Presence` (which defers unmount for a CSS exit animation) only works
  when the `Dialog` itself stays mounted and `open` flips to `false`; here
  the whole subtree is removed by the caller before Radix gets a chance to
  animate it out. Fixing this means restructuring every call site — keeping
  the dialog component mounted, holding onto its last-known data while
  `open={false}` so its content doesn't blank out mid-fade, and passing a
  real boolean — across every dialog in the app, not just Team Channel's
  four. It would also make jsdom-based tests that assert a dialog's content
  is gone right after closing hang, since jsdom never fires `animationend`.
  Out of scope for this pass; a real fix needs its own reviewed change.
- A sliding tab indicator (vs. the color-transition fix above), calendar
  event position/size morphing, and per-badge count animation (triage's
  `tab-count`, pipeline's `pb-count`): considered and left out. These are
  either small UI-state counters that update instantly in response to a
  click (animating them would add perceived latency to a direct action,
  not reduce it) or would need bespoke per-page geometry work with real
  regression risk, for a small visual payoff. Headline/summary numbers and
  real data changes get motion; local UI-state counters don't.

## Testing a page that uses `CountUp` or `chartMotion`

Stub reduced motion in that page's test file so behavioral/data assertions
land in the same tick a value changes, instead of racing an in-flight tween:

```ts
beforeEach(() => { vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true })) })
```

This exercises the same code path a user with the OS reduced-motion setting
on would see — it isn't a workaround, it's the deterministic path through
the same component. See `frontend/src/pages/team-channel.test.tsx`,
`frontend/src/pages/dashboard.test.tsx`, `frontend/src/pages/payments.test.tsx`,
`frontend/src/pages/triage.test.tsx` and `frontend/src/lib/motion.test.ts`.

Triage already stubs `matchMedia` for an unrelated compact-viewport check
(`setCompactViewport` in `triage.test.tsx`); its stub was extended to also
force `prefers-reduced-motion: reduce`, rather than adding a second,
conflicting stub.

`useReducedMotion`'s subscription effect also tolerates a `matchMedia` stub
that returns a plain `{ matches }` object with no `addEventListener` —
several existing test files already stub it that way for other purposes,
and very old Safari only ever had the deprecated `addListener`. It falls
back to the one-time snapshot instead of throwing; see the "doesn't throw"
test in `motion.test.ts`.

Note: `prefersReducedMotion()` caches the `MediaQueryList` it gets from
`window.matchMedia` once, for the page's lifetime — matching how
`window.matchMedia` itself never changes identity in a real browser. A test
file that stubs `matchMedia` more than once must keep reusing the same
stubbed object and only flip its `.matches` flag; swapping in a fresh object
mid-file won't be picked up.

Verification for this release: full frontend suite and production build
passed. Team Channel's count-up and chart motion were checked visually
against synthetic API data at desktop and mobile widths. Dialog exit
animation was prototyped and verified, via Playwright instrumentation
(animation events, a MutationObserver on `data-state`), to never actually
fire with the app's current dialog-mounting pattern, before being reverted.
No server-side business behavior or production data changed.
