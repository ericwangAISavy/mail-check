import { useEffect, useRef, useState } from "react"

/** The application's motion tokens for everything driven from JS (numeric count-up,
 * chart entrance/update). Mirrors the CSS custom properties in design/foundation.css —
 * `--motion-page`, `--motion-graph`, `--motion-metric`, `--motion-metric-initial` — which
 * drive the same categories in plain CSS (page entrance, tab/hover color transitions).
 * Keep the two in sync; see docs/MOTION.md. */
export const MOTION = {
  /** A metric's later changes: previous value -> new value. */
  metric: 300,
  /** A metric's first presentation: 0 -> value. */
  metricInitial: 550,
  /** Chart entrance and data-update transitions (recharts' own animation). */
  graph: 420,
} as const

let query: MediaQueryList | null = null
/** A one-off read, for code that isn't a component (e.g. a plain prop computed once). */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  query ??= window.matchMedia("(prefers-reduced-motion: reduce)")
  return query.matches
}

/** Reactive version of prefersReducedMotion(), for components: updates if the user
 * changes the OS setting while the page is open. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(prefersReducedMotion)
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const media = window.matchMedia("(prefers-reduced-motion: reduce)")
    // A real MediaQueryList always has addEventListener, but a test's stand-in (or a very
    // old Safari, which only had the deprecated addListener) may not — fall back to the
    // one-time snapshot from useState rather than throwing.
    if (typeof media.addEventListener !== "function") return
    const onChange = () => setReduced(media.matches)
    media.addEventListener("change", onChange)
    return () => media.removeEventListener("change", onChange)
  }, [])
  return reduced
}

// A soft deceleration (ease-out cubic) for the numeric tween below. Chosen to read the
// same way as --ease-out-soft without needing to resolve a CSS easing string in JS.
const easeOutSoft = (t: number) => 1 - (1 - t) ** 3

/**
 * Animates a displayed number toward `value`, so a summary metric grows from 0 on its
 * first presentation (MOTION.metricInitial) and glides from its previous value on every
 * later change (MOTION.metric) rather than jumping. Interruptible: a value that arrives
 * mid-flight redirects from whatever is on screen right now — it never restarts from
 * zero and never queues a stale target. Snaps instantly under reduced motion, and for
 * null/undefined (nothing to count toward yet).
 *
 * Returns only the live number; the caller keeps using its own formatter
 * (.toLocaleString(), a money() helper, "N/A" for null, …) so every existing numeric
 * presentation — separators, currency, decimals, negatives — is unchanged. The animated
 * value is never written anywhere but this component's own render: business logic,
 * caches and stores only ever see the authoritative `value` passed in.
 */
export function useCountUp(value: number | null | undefined): number | null {
  const reduced = useReducedMotion()
  // Reduced motion (or nothing to count toward yet) shows the real value right away; a
  // normal first mount starts at 0, so the very first paint never flashes the final number
  // before the tween below pulls it back down to animate from zero.
  const initial = value == null || reduced ? (value ?? null) : 0
  const [display, setDisplay] = useState<number | null>(initial)
  const liveRef = useRef<number | null>(initial)
  const frameRef = useRef<number | null>(null)
  // Has a real value ever been shown by this component instance? False again after a
  // remount (a fresh page visit), which is exactly when a 0 -> value reveal is wanted.
  const seenRef = useRef(false)

  useEffect(() => {
    if (frameRef.current != null) cancelAnimationFrame(frameRef.current)
    if (value == null) { liveRef.current = null; setDisplay(null); return }
    const from = seenRef.current ? (liveRef.current ?? 0) : 0
    const to = value
    const duration = seenRef.current ? MOTION.metric : MOTION.metricInitial
    seenRef.current = true
    if (reduced || from === to) { liveRef.current = to; setDisplay(to); return }
    const startedAt = performance.now()
    const tick = (now: number) => {
      // Clamped on both ends: an animation-frame timestamp is allowed to arrive at or
      // before the instant this tween started (seen in jsdom, and not impossible in a
      // real browser either), and a negative t would send easeOutSoft below 0.
      const t = Math.min(1, Math.max(0, (now - startedAt) / duration))
      const current = from + (to - from) * easeOutSoft(t)
      liveRef.current = current
      setDisplay(current)
      frameRef.current = t < 1 ? requestAnimationFrame(tick) : null
    }
    frameRef.current = requestAnimationFrame(tick)
    return () => { if (frameRef.current != null) cancelAnimationFrame(frameRef.current) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, reduced])

  return display
}

/** Shared recharts entrance/update motion — pass to every Bar, Line and Area instead of
 * `isAnimationActive={false}`. Off entirely under reduced motion; one duration everywhere
 * so related charts never animate out of step with each other. */
export function chartMotion(reduced: boolean) {
  return { isAnimationActive: !reduced, animationDuration: MOTION.graph, animationEasing: "ease-out" as const }
}
