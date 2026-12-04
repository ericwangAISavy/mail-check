/** Eased scrolling for in-page section menus (Accounts, Settings): accelerate, then settle,
 * instead of jumping. One delegated listener covers every `.settings-nav` link. */

const easeInOut = (t: number) => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
const GAP = 12
let frame = 0

function scroller(element: Element): Element {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY
    if ((overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight) return node
  }
  return document.scrollingElement || document.documentElement
}

export function scrollToSection(target: HTMLElement) {
  cancelAnimationFrame(frame)
  const box = scroller(target)
  const top = box === document.documentElement || box === document.scrollingElement ? () => 0 : () => box.getBoundingClientRect().top
  // Measured every frame: content that loads on the way must not make the landing miss.
  const destination = () => Math.max(0, Math.min(box.scrollTop + target.getBoundingClientRect().top - top() - GAP, box.scrollHeight - box.clientHeight))
  const arrive = () => {
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1")
    target.focus({ preventScroll: true })
  }
  const from = box.scrollTop
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) { box.scrollTop = destination(); arrive(); return }
  // Longer trips take a little longer, within a comfortable range.
  const duration = Math.min(750, Math.max(320, Math.abs(destination() - from) * 0.45))
  let start = 0
  // The reader's own scrolling always wins.
  const events = ["wheel", "touchstart", "mousedown", "keydown"] as const
  const stop = () => { cancelAnimationFrame(frame); events.forEach(name => window.removeEventListener(name, stop)) }
  events.forEach(name => window.addEventListener(name, stop, { passive: true }))
  const step = (now: number) => {
    start ||= now
    const progress = Math.min(1, (now - start) / duration)
    box.scrollTop = from + (destination() - from) * easeInOut(progress)
    if (progress < 1) frame = requestAnimationFrame(step)
    else { stop(); arrive() }
  }
  frame = requestAnimationFrame(step)
}

export function installSectionScroll(root: Document = document) {
  const onClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const link = (event.target as Element | null)?.closest?.('.settings-nav a[href^="#"]')
    const id = link?.getAttribute("href")?.slice(1)
    const target = id ? root.getElementById(id) : null
    if (!target) return
    event.preventDefault()
    history.replaceState(history.state, "", `#${id}`)
    scrollToSection(target)
  }
  root.addEventListener("click", onClick)
  return () => root.removeEventListener("click", onClick)
}
