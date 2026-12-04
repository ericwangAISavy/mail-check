import { afterEach, expect, it, vi } from "vitest"
import { installSectionScroll } from "./section-scroll"

let remove = () => {}
afterEach(() => { remove(); document.body.innerHTML = ""; vi.unstubAllGlobals() })

it("eases to the chosen section instead of jumping, and moves focus there", () => {
  document.body.innerHTML = '<nav class="settings-nav"><a href="#team">Team</a></nav><div id="box" style="overflow-y:auto"><section id="team"></section></div>'
  const box = document.getElementById("box")!, target = document.getElementById("team")!
  Object.defineProperties(box, { scrollHeight: { value: 2000 }, clientHeight: { value: 500 } })
  target.getBoundingClientRect = () => ({ top: 812 - box.scrollTop } as DOMRect)
  box.getBoundingClientRect = () => ({ top: 0 } as DOMRect)
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback))
  vi.stubGlobal("cancelAnimationFrame", () => {})
  remove = installSectionScroll()
  const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })
  document.querySelector("a")!.dispatchEvent(click)
  expect(click.defaultPrevented).toBe(true)
  const positions: number[] = []
  for (let time = 1000; frames.length; time += 50) { frames.shift()!(time); positions.push(box.scrollTop) }
  expect(positions[0]).toBe(0)
  expect(positions[1]).toBeLessThan(positions[2] - positions[1])  // starts slowly, then accelerates
  expect(positions.at(-1)).toBe(800)
  expect(location.hash).toBe("#team")
  expect(document.activeElement).toBe(target)
})
