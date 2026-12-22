// Window geometry for OfferPath Mini: edge snapping, keeping the window on a real
// screen, and choosing which way the panel opens. Pure functions over plain
// rectangles ({x, y, width, height}); main.js feeds them Electron's display data.
const SNAP = 12 // px within which a dragged edge sticks to the work-area edge
const MARGIN = 8 // resting distance from a screen edge when none is saved

const right = (r) => r.x + r.width
const bottom = (r) => r.y + r.height
const overlap = (a, b) => Math.max(0, Math.min(right(a), right(b)) - Math.max(a.x, b.x)) * Math.max(0, Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y))

/** The display whose work area holds most of `rect` (else the nearest by centre). */
function pickArea(rect, areas) {
  let best = areas[0], score = -1
  for (const area of areas) {
    const covered = overlap(rect, area)
    if (covered > score) { best = area; score = covered }
  }
  if (score > 0) return best
  const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2
  const gap = (a) => Math.hypot(Math.max(a.x - cx, 0, cx - right(a)), Math.max(a.y - cy, 0, cy - bottom(a)))
  return areas.reduce((m, a) => (gap(a) < gap(m) ? a : m), areas[0])
}

/** Keep the whole rectangle inside the work area. */
function clamp(rect, area) {
  const width = Math.min(rect.width, area.width), height = Math.min(rect.height, area.height)
  return { x: Math.min(Math.max(rect.x, area.x), right(area) - width), y: Math.min(Math.max(rect.y, area.y), bottom(area) - height), width, height }
}

/** Stick to the work-area edges (with a small margin) when released near one. */
function snap(rect, area, enabled = true) {
  const next = clamp(rect, area)
  if (!enabled) return next
  const near = (value, edge) => Math.abs(value - edge) <= SNAP
  if (near(next.x, area.x + MARGIN) || near(next.x, area.x)) next.x = area.x + MARGIN
  else if (near(right(next), right(area) - MARGIN) || near(right(next), right(area))) next.x = right(area) - MARGIN - next.width
  if (near(next.y, area.y + MARGIN) || near(next.y, area.y)) next.y = area.y + MARGIN
  else if (near(bottom(next), bottom(area) - MARGIN) || near(bottom(next), bottom(area))) next.y = bottom(area) - MARGIN - next.height
  return next
}

/**
 * Which way the card opens and how much room it gets, decided once for a resting place rather than
 * per view, so every view opens the same way: down when `want` fits below, else the roomier side.
 * Room is a multiple of 4 so it lands on whole device pixels at 125-200% scaling.
 */
function cardRoom(anchor, area, want) {
  const below = bottom(area) - bottom(anchor), above = anchor.y - area.y
  const direction = below >= want || below >= above ? "down" : "up"
  return { direction, room: Math.max(0, Math.floor(Math.min(want, direction === "down" ? below : above) / 4) * 4) }
}

/**
 * The window around the bar. Its width never changes, and `reserve` only adds height on the side the
 * card opens to, so the bar's own pixels never move when the card opens or Mini tucks into its orb.
 * `align` is the end the bar keeps when it is narrower than the window.
 */
function windowBounds(anchor, { width, align, direction, reserve }) {
  return {
    x: Math.round(align === "right" ? right(anchor) - width : anchor.x),
    y: Math.round(direction === "up" ? anchor.y - reserve : anchor.y),
    width, height: anchor.height + reserve,
  }
}

const DOCK_MARGIN = 12 // kept from the top and bottom of the work area while docked

/** Which side edge the bar sits flush against: "right", "left" or "" (floating). */
function dockSide(rect, area) {
  if (right(rect) >= right(area) - 1) return "right"
  if (rect.x <= area.x + 1) return "left"
  return ""
}

/** Pebble-style docking: flush against the nearer side edge, kept inside the top and bottom margins. */
function dock(rect, area, side = "") {
  const width = Math.min(rect.width, area.width), height = Math.min(rect.height, area.height)
  const toRight = side ? side === "right" : rect.x + width / 2 >= area.x + area.width / 2
  const minY = area.y + DOCK_MARGIN, maxY = bottom(area) - DOCK_MARGIN - height
  return { x: toRight ? right(area) - width : area.x, y: maxY < minY ? minY : Math.min(Math.max(rect.y, minY), maxY), width, height }
}

/** Recover a saved position after monitors changed: keep it where it still fits, else bring it in. */
function restore(saved, size, areas) {
  const rect = { x: saved ? saved.x : NaN, y: saved ? saved.y : NaN, ...size }
  if (!saved || !Number.isFinite(rect.x) || !Number.isFinite(rect.y)) {
    const a = areas[0]
    return { x: right(a) - MARGIN - size.width, y: a.y + MARGIN, ...size }
  }
  return clamp(rect, pickArea(rect, areas))
}

module.exports = { SNAP, MARGIN, DOCK_MARGIN, dockSide, dock, pickArea, clamp, snap, cardRoom, windowBounds, restore }
