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
 * Where the panel opens. Prefer downward; go upward only when there is not room
 * below but there is above. If neither fits, use the larger side and let the
 * panel scroll. Returns { direction, height } where height is the panel's room.
 */
function panelRoom(anchor, area, wanted) {
  const below = bottom(area) - bottom(anchor), above = anchor.y - area.y
  if (wanted <= below) return { direction: "down", height: wanted }
  if (wanted <= above) return { direction: "up", height: wanted }
  return below >= above ? { direction: "down", height: Math.max(0, below) } : { direction: "up", height: Math.max(0, above) }
}

/** Window bounds for an anchored bar plus an attached panel. The bar never moves on screen. */
function expandedBounds(anchor, area, panelHeight, panelWidth = anchor.width) {
  const { direction, height } = panelRoom(anchor, area, panelHeight)
  const width = Math.max(anchor.width, panelWidth)
  // Only shift sideways when the wider window would leave the screen; the bar then stays put relative to the panel edge.
  const x = Math.min(Math.max(anchor.x, area.x), Math.max(area.x, right(area) - width))
  const y = direction === "down" ? anchor.y : anchor.y - height
  return { bounds: { x, y, width, height: anchor.height + height }, direction, panelHeight: height, barOffset: anchor.x - x }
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

module.exports = { SNAP, MARGIN, DOCK_MARGIN, dockSide, dock, pickArea, clamp, snap, panelRoom, expandedBounds, restore }
