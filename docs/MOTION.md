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
- Metric count-up: Team Channel's four KPI tiles.
- Chart entrance/update motion: Team Channel's member and trend charts,
  Dashboard's `TrendChart` and `DailyStrips`.

## Where it's deliberately not wired in

- **Bidder activity / Payments live chart** (`components/bidder-activity.tsx`):
  this view polls every 30 seconds (`refetchInterval: 30_000`). Recharts
  re-triggers entrance animation on every data change, so animating it would
  replay a draw-in effect on a fixed timer — motion that fights the content
  instead of supporting it. Left as `isAnimationActive={false}`.
- Dashboard headline figures, Payments summary numbers, Triage's total
  count: not yet moved onto `CountUp`. Candidates for a follow-up pass.
- Dialog exit animations, a sliding tab indicator, calendar event
  morphing, heatmap cell-level animation, and per-row/per-badge count
  animation (triage's `tab-count`, pipeline's `pb-count`): out of scope —
  see the Team Channel and Dashboard code for the "headline metrics only"
  boundary this system currently holds to.

## Testing a page that uses `CountUp` or `chartMotion`

Stub reduced motion in that page's test file so behavioral/data assertions
land in the same tick a value changes, instead of racing an in-flight tween:

```ts
beforeEach(() => { vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true })) })
```

This exercises the same code path a user with the OS reduced-motion setting
on would see — it isn't a workaround, it's the deterministic path through
the same component. See `frontend/src/pages/team-channel.test.tsx` and
`frontend/src/lib/motion.test.ts`.

Note: `prefersReducedMotion()` caches the `MediaQueryList` it gets from
`window.matchMedia` once, for the page's lifetime — matching how
`window.matchMedia` itself never changes identity in a real browser. A test
file that stubs `matchMedia` more than once must keep reusing the same
stubbed object and only flip its `.matches` flag; swapping in a fresh object
mid-file won't be picked up.

Verification for this release: full frontend suite (747 tests) and
production build passed. Team Channel's count-up and chart motion were
checked visually against synthetic API data at desktop and mobile widths.
No server-side business behavior or production data changed.
