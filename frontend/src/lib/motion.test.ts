import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { MOTION, chartMotion, prefersReducedMotion, useCountUp, useReducedMotion } from "./motion"

// prefersReducedMotion() caches the MediaQueryList it gets from window.matchMedia on first
// use (module-level, for the life of the page) — same as the browser would, since
// window.matchMedia itself never changes identity in production. Tests must therefore keep
// reusing this one instance across the file, flipping `.matches` rather than re-stubbing a
// fresh object, or they'd be exercising a swap that can't happen outside a test.
const media = Object.assign(new EventTarget(), { matches: false })
beforeEach(() => { media.matches = false; vi.stubGlobal("matchMedia", () => media) })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

function stubRaf() {
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.push(cb); return frames.length })
  vi.stubGlobal("cancelAnimationFrame", () => {})
  vi.spyOn(performance, "now").mockReturnValue(0)
  return { frames, run(times: number[]) { for (const t of times) { frames.shift()?.(t) } } }
}

it("reports the OS reduced-motion preference, reactively", () => {
  const { result } = renderHook(() => useReducedMotion())
  expect(result.current).toBe(false)
  act(() => { media.matches = true; media.dispatchEvent(new Event("change")) })
  expect(result.current).toBe(true)
})

it("doesn't throw when window.matchMedia returns a plain object with no addEventListener", () => {
  // Some tests elsewhere in the app stub matchMedia with a bare { matches } object (no
  // addEventListener/removeEventListener) — and very old Safari only ever had the
  // deprecated addListener/removeListener. Either way, mounting (and unmounting) must fall
  // back to the one-time snapshot instead of throwing.
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })))
  const { result, unmount } = renderHook(() => useReducedMotion())
  expect(typeof result.current).toBe("boolean")
  expect(() => unmount()).not.toThrow()
})

it("prefersReducedMotion reads the same media query without a component", () => {
  media.matches = true
  expect(prefersReducedMotion()).toBe(true)
})

it("counts up from 0 on first presentation and glides between later values, never jumping", () => {
  const raf = stubRaf()
  const { result, rerender } = renderHook(({ value }) => useCountUp(value), { initialProps: { value: 100 } })
  expect(result.current).toBe(0) // the very first paint never flashes the final value
  act(() => raf.run([0]))
  expect(result.current).toBeGreaterThanOrEqual(0)
  expect(result.current).toBeLessThan(100)
  act(() => raf.run([MOTION.metricInitial]))
  expect(result.current).toBe(100)

  rerender({ value: 300 })
  act(() => raf.run([MOTION.metricInitial / 2]))
  expect(result.current).toBeGreaterThan(100)
  expect(result.current).toBeLessThan(300)
  act(() => raf.run([MOTION.metricInitial + MOTION.metric]))
  expect(result.current).toBe(300)
})

it("redirects mid-flight instead of restarting from zero when the value changes again before finishing", () => {
  const raf = stubRaf()
  const { result, rerender } = renderHook(({ value }) => useCountUp(value), { initialProps: { value: 100 } })
  act(() => raf.run([0]))
  act(() => raf.run([MOTION.metricInitial / 2]))
  const midFlight = result.current!
  expect(midFlight).toBeGreaterThan(0)
  expect(midFlight).toBeLessThan(100)

  rerender({ value: 40 }) // changes again before the first tween reaches 100
  act(() => raf.run([0]))
  const afterRedirect = result.current!
  expect(afterRedirect).toBeLessThan(midFlight) // continues from wherever it actually was, not from 100 or 0
  expect(afterRedirect).toBeGreaterThanOrEqual(0)
})

it("snaps instantly under reduced motion, and for null/undefined", () => {
  media.matches = true
  const raf = stubRaf()
  const { result, rerender } = renderHook(({ value }: { value: number | null }) => useCountUp(value), { initialProps: { value: 50 as number | null } })
  expect(raf.frames).toHaveLength(0)
  expect(result.current).toBe(50)
  rerender({ value: null })
  expect(result.current).toBeNull()
})

it("returns recharts animation props tied to the shared graph duration, and turns off under reduced motion", () => {
  expect(chartMotion(false)).toEqual({ isAnimationActive: true, animationDuration: MOTION.graph, animationEasing: "ease-out" })
  expect(chartMotion(true).isAnimationActive).toBe(false)
})
