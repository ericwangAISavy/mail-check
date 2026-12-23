// Run with: npm test (node --test). Covers the pure Mini logic; no Electron needed.
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const M = require("../mini/model")
const P = require("../mini/placement")
const S = require("../mini/settings")

const Z = "America/Chicago"
const at = (iso) => new Date(iso)
const iv = (start, minutes = 60) => ({ id: 1, start, end: new Date(Date.parse(start) + minutes * 60000).toISOString() })

test("counts stay narrow and never go negative", () => {
  assert.equal(M.formatCount(0), "0")
  assert.equal(M.formatCount(184), "184")
  assert.equal(M.formatCount(1234), "1,234")
  assert.equal(M.formatCount(12345), "12.3k")
  assert.equal(M.formatCount(120000), "120k")
  assert.equal(M.formatCount(-4), "0")
  assert.equal(M.formatCount(undefined), "0")
})

test("countdown escalates by minutes and changes its wording, not just its colour", () => {
  const now = at("2026-12-20T15:00:00Z")
  const level = (offsetMin) => M.countdown(iv(new Date(now.getTime() + offsetMin * 60000).toISOString()), now, Z)
  assert.deepEqual([level(90).level, level(45).level, level(14).level, level(4).level], ["later", "hour", "soon", "imminent"])
  assert.equal(level(23).value, "23m")
  assert.equal(level(0.5).value, "Now")
  assert.equal(level(90).value, "1h 30m")
  const live = M.countdown(iv("2026-12-20T14:30:00Z"), now, Z)
  assert.equal(live.level, "live")
  assert.equal(live.value, "Live")
  assert.equal(M.countdown(null, now, Z).level, "none")
})

test("a later day reads as Tomorrow or a weekday using the local calendar, across DST", () => {
  // 2026-03-08 is the US spring-forward Sunday: 23-hour day.
  const sat = at("2026-03-07T23:30:00-06:00")
  assert.equal(M.countdown(iv("2026-03-08T09:00:00-05:00"), sat, Z).caption, "Tomorrow")
  assert.equal(M.countdown(iv("2026-03-10T09:00:00-05:00"), sat, Z).value, "Tue")
  // Across local midnight: 11:50 pm now, 12:10 am meeting is tomorrow, not today.
  assert.equal(M.countdown(iv("2026-12-21T00:10:00-06:00"), at("2026-12-20T23:50:00-06:00"), Z).level, "hour")
  assert.equal(M.dayDistance(at("2026-12-20T23:50:00-06:00"), at("2026-12-21T00:10:00-06:00"), Z), 1)
})

test("tick wakes at the next minute edge and rests when far away", () => {
  const e = iv("2026-12-20T16:00:00Z")
  assert.equal(M.nextTick(null), null)
  assert.equal(M.nextTick(e, at("2026-12-20T15:30:20Z")), 40000)
  assert.equal(M.nextTick(e, at("2026-12-20T10:00:00Z")), 300000)
})

test("a live interview outranks an earlier-listed future one, and overlaps are counted", () => {
  const now = at("2026-12-20T15:00:00Z")
  const later = { ...iv("2026-12-20T16:00:00Z"), id: 2 }
  const running = { ...iv("2026-12-20T14:30:00Z", 90), id: 3 }
  const overlap = { ...iv("2026-12-20T15:30:00Z"), id: 4 }
  const picked = M.pickInterview([later, running, overlap], now)
  assert.equal(picked.primary.id, 3)
  assert.equal(picked.extra, 1)
  assert.deepEqual(M.pickInterview([], now), { primary: null, extra: 0 })
})

test("bars show share of the leader, handle zero, and hold their order while open", () => {
  const people = [{ id: 1, name: "A", count: 5 }, { id: 2, name: "B", count: 10 }, { id: 3, name: "C", count: 0 }]
  const rows = M.bidderRows(people)
  assert.deepEqual(rows.map((r) => r.id), [2, 1, 3])
  assert.deepEqual(rows.map((r) => r.share), [1, 0.5, 0])
  assert.ok(M.bidderRows(people.map((p) => ({ ...p, count: 0 }))).every((r) => r.share === 0))
  const overtaken = M.bidderRows([{ id: 1, name: "A", count: 50 }, { id: 2, name: "B", count: 10 }, { id: 3, name: "C", count: 0 }], [2, 1, 3])
  assert.deepEqual(overtaken.map((r) => r.id), [2, 1, 3])
  assert.equal(overtaken[1].share, 1)
})

test("health never turns missing data into a zero", () => {
  const now = Date.now()
  assert.equal(M.health({ session: "signed-out" }, now).kind, "signed-out")
  assert.equal(M.health({}, now).kind, "loading")
  assert.equal(M.health({ error: true }, now).kind, "offline")
  assert.equal(M.health({ fetchedAt: now - 120000 }, now).kind, "offline")
  assert.equal(M.health({ fetchedAt: now, sync: { ok: false, message: "Login failed" } }, now).kind, "error")
  assert.equal(M.health({ fetchedAt: now, sync: { ok: true, running: true } }, now).kind, "syncing")
  const old = new Date(now - 3 * 3600000).toISOString()
  assert.equal(M.health({ fetchedAt: now, sync: { ok: true, auto: true, interval_minutes: 5, updated_at: old } }, now).kind, "stale")
  assert.equal(M.health({ fetchedAt: now, sync: { ok: true, auto: false, updated_at: old } }, now).kind, "ok")
})

test("old data being replaced after Mini reappears reads as updating, not as an outage", () => {
  const now = Date.now()
  assert.equal(M.health({ fetchedAt: now - 600000, refreshing: true }, now).kind, "syncing")
  assert.equal(M.health({ fetchedAt: now - 600000, refreshing: true, error: true }, now).kind, "offline")
  assert.equal(M.health({ fetchedAt: now - 600000 }, now).kind, "offline")
})

test("priority shows new mail; the backlog is context and attention needs unacknowledged urgency", () => {
  const cell = M.priorityCell({ total: 400, recent: 3, urgent: 1 }, 0)
  assert.equal(cell.value, 3)
  assert.equal(cell.backlog, 397)
  assert.equal(cell.attention, true)
  assert.equal(M.priorityCell({ total: 400, recent: 3, urgent: 1 }, 1).attention, false)
})

test("the mail badge is Triage's red new count, not the 24-hour count or the backlog", () => {
  const cell = M.priorityCell({ total: 460, recent: 9, new: 2, urgent: 1 }, 0)
  assert.equal(cell.value, 2)
  assert.equal(cell.total, 460)
  assert.equal(cell.attention, true)
  // No "last seen" mark yet (Triage never opened in this app): nothing is new, as in the sidebar.
  assert.deepEqual([M.priorityCell({ total: 460, recent: 9, new: null, urgent: 1 }).value, M.priorityCell({ total: 460, recent: 9, new: null, urgent: 1 }).attention], [0, false])
  assert.equal(M.priorityCell({ total: 460, recent: 9, new: 0, urgent: 0 }).value, 0)
})

test("screenshots to review show as a number, and only when some are waiting", () => {
  assert.equal(M.reviewCount({ reviews: { screenshots: 6 } }), 6)
  for (const none of [{ reviews: { screenshots: 0 } }, { reviews: { screenshots: null } }, {}, null]) assert.equal(M.reviewCount(none), 0)
  const data = { applications: { today: 3 }, priority: { total: 4, recent: 1, new: 1, urgent: 0 }, interviews: [], reviews: { screenshots: 6 } }
  const items = M.overviewItems({ data, health: { kind: "ok" }, now: new Date(), zone: Z })
  assert.deepEqual(items.map((i) => i.kind), ["reviews", "priority", "backlog", "applications"])
  assert.equal(items[0].title, "6 screenshots to review")
  assert.equal(items[2].title, "3 more in the Triage queue")
})

test("overview leaves out empty sections but keeps problems", () => {
  const data = { applications: { today: 0 }, priority: { total: 0, recent: 0, urgent: 0 }, interviews: [] }
  const quiet = M.overviewItems({ data, health: { kind: "ok" }, now: new Date(), zone: Z })
  assert.deepEqual(quiet.map((i) => i.kind), ["applications"])
  const broken = M.overviewItems({ data, health: { kind: "error", label: "Mail check failed" }, now: new Date(), zone: Z })
  assert.equal(broken[0].kind, "health")
})

const area = { x: 0, y: 0, width: 1920, height: 1040 }

test("dragging near an edge snaps with a margin and never leaves the screen", () => {
  const snapped = P.snap({ x: 1500, y: 4, width: 392, height: 48 }, area)
  assert.equal(snapped.y, P.MARGIN)
  assert.deepEqual(P.snap({ x: 1500, y: 300, width: 392, height: 48 }, area, false).x, 1500)
  assert.equal(P.snap({ x: -300, y: 2000, width: 392, height: 48 }, area, false).x, 0)
  assert.equal(P.snap({ x: 1920 - 392 - 5, y: 300, width: 392, height: 48 }, area).x, 1920 - 392 - P.MARGIN)
})

test("the card opens down when it fits, up near the bottom, and never past the screen", () => {
  const bar = { width: 356, height: 80 }
  assert.deepEqual(P.cardRoom({ x: 1564, y: 12, ...bar }, area, 440), { direction: "down", room: 440 })
  assert.deepEqual(P.cardRoom({ x: 1564, y: 940, ...bar }, area, 440), { direction: "up", room: 440 })
  const small = { ...area, height: 603 } // room is short both ways: the larger side, in whole multiples of 4
  const tight = P.cardRoom({ x: 1564, y: 300, ...bar }, small, 440)
  assert.deepEqual(tight, { direction: "up", room: 300 })
})

test("opening the card or tucking never moves or resizes the bar", () => {
  const bar = { x: 1564, y: 300, width: 356, height: 80 }
  const place = (anchor, direction, reserve, align = "right") => P.windowBounds(anchor, { width: 356, align, direction, reserve })
  const closed = place(bar, "down", 0), open = place(bar, "down", 440)
  assert.deepEqual([open.x, open.y, open.width], [closed.x, closed.y, closed.width])
  assert.equal(open.height, 520)
  const up = place(bar, "up", 440) // the bar sits at the window's bottom
  assert.deepEqual([up.x, up.width, up.y + up.height - 80], [bar.x, 356, bar.y])
  // The orb is narrower, but the window keeps its place; the orb stays at the docked end.
  assert.deepEqual(place({ ...bar, x: 1852, width: 68 }, "down", 0), closed)
  assert.equal(place({ ...bar, x: 0, width: 68 }, "down", 0, "left").x, 0)
})

test("a removed monitor brings the saved window back onto a visible screen", () => {
  const second = { x: 1920, y: 0, width: 1920, height: 1040 }
  const home = P.restore({ x: 2500, y: 100 }, { width: 392, height: 48 }, [area])
  assert.ok(home.x + 392 <= 1920)
  assert.deepEqual(P.restore({ x: 2500, y: 100 }, { width: 392, height: 48 }, [area, second]).x, 2500)
  assert.equal(P.restore(null, { width: 392, height: 48 }, [area]).y, P.MARGIN)
})

test("settings ignore unknown or mistyped values and write atomically", () => {
  const clean = S.sanitize({ enabled: "yes", compact: true, showWhen: "never", position: { x: 1.4, y: "2" }, hack: 1 })
  assert.equal(clean.enabled, false)
  assert.equal(clean.compact, true)
  assert.equal(clean.showWhen, "main-hidden")
  assert.equal(clean.position, null)
  assert.equal("hack" in clean, false)
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mini-")), "s.json")
  S.save(file, { ...S.DEFAULTS, enabled: true, position: { x: 10.6, y: 20 } })
  assert.deepEqual(S.load(file).position, { x: 11, y: 20 })
  assert.equal(S.load(file).enabled, true)
  assert.equal(S.load(path.join(os.tmpdir(), "does-not-exist.json")).enabled, false)
})

test("failures read as words a person can act on, never a bare status code", () => {
  assert.equal(M.failure("HTTP 503").short, "OfferPath server error")
  assert.equal(M.failure("HTTP 409").short, "Switching workspace…")
  assert.equal(M.failure("The operation was aborted due to timeout").short, "OfferPath is not responding")
  assert.equal(M.failure("fetch failed").short, "Can't reach OfferPath")
  assert.equal(M.health({ error: true, reason: "HTTP 500" }).label, "OfferPath server error")
  assert.doesNotMatch(M.health({ error: true, reason: "HTTP 500" }).label, /HTTP/)
})

test("with no numbers the bar states why and offers the one useful action", () => {
  assert.deepEqual(M.barStatus(M.health({ session: "signed-out" }), false).action, "home")
  assert.equal(M.barStatus(M.health({ error: true, reason: "fetch failed" }), false).action, "refresh")
  assert.equal(M.barStatus(M.health({}), false).action, null)
  const now = Date.now()
  assert.equal(M.barStatus(M.health({ fetchedAt: now, error: true }, now), true), null, "old numbers stay visible, only dimmed")
})

test("the ring follows the server's own mail-check schedule and shows nothing without one", () => {
  const t = 1_000_000
  assert.equal(M.syncCycle({ auto: true, interval_minutes: 5, next_in: 300 }, t, t), 0)
  assert.equal(M.syncCycle({ auto: true, interval_minutes: 5, next_in: 150 }, t, t), 0.5)
  assert.equal(M.syncCycle({ auto: true, interval_minutes: 5, next_in: 60 }, t, t + 120000), 1)
  assert.equal(M.syncCycle({ auto: false, interval_minutes: 5, next_in: 60 }, t, t), null)
  assert.equal(M.syncCycle({ auto: true, interval_minutes: 5, next_in: null }, t, t), null)
})

test("every file the app loads at runtime is shipped in the installer", () => {
  // A file outside build.files is missing from app.asar: the tray showed a blank square that way.
  const pkg = require("../package.json")
  const shipped = (rel) => pkg.build.files.some((pattern) => {
    const re = new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\0/g, ".*") + "$")
    return re.test(rel)
  })
  const root = path.join(__dirname, "..")
  for (const file of ["main.js", "mini/controller.js"]) {
    const source = fs.readFileSync(path.join(root, file), "utf8")
    for (const [, parts] of source.matchAll(/path\.join\(__dirname,\s*((?:"[^"]+",?\s*)+)\)/g)) {
      const rel = path.posix.join(path.posix.dirname(file), ...[...parts.matchAll(/"([^"]+)"/g)].map((m) => m[1]))
      if (!/\.(png|ico|html|js)$/.test(rel)) continue
      assert.ok(fs.existsSync(path.join(root, rel)), `${rel} exists`)
      assert.ok(shipped(rel), `${rel} is listed in build.files`)
    }
  }
})

test("docking: flush to the nearer side edge, inside the top and bottom margins", () => {
  const area = { x: 0, y: 0, width: 1920, height: 1040 }
  const s = { width: 332, height: 80 }
  assert.deepEqual(P.dock({ x: 1200, y: 300, ...s }, area), { x: 1920 - 332, y: 300, ...s })
  assert.deepEqual(P.dock({ x: 500, y: 300, ...s }, area), { x: 0, y: 300, ...s })
  assert.equal(P.dock({ x: 500, y: -50, ...s }, area).y, P.DOCK_MARGIN)
  assert.equal(P.dock({ x: 500, y: 2000, ...s }, area).y, 1040 - P.DOCK_MARGIN - 80)
  assert.equal(P.dock({ x: 100, y: 300, ...s }, area, "right").x, 1920 - 332)
  assert.equal(P.dockSide({ x: 1920 - 332, y: 0, ...s }, area), "right")
  assert.equal(P.dockSide({ x: 0, y: 0, ...s }, area), "left")
  assert.equal(P.dockSide({ x: 300, y: 0, ...s }, area), "")
})

test("capsule lines read like Pebble: title, then the time and how far away it is", () => {
  const now = at("2026-12-20T15:00:00Z"), iso = (m) => new Date(now.getTime() + m * 60000).toISOString()
  const e = (start, end, extra = {}) => ({ id: 1, company: "Acme", start: iso(start), end: iso(end), ...extra })
  const soon = M.interviewLines([e(12, 60)], now, Z)
  assert.equal(soon.title, "Acme")
  assert.equal(soon.sub, "9:12 AM · in 12 min")
  assert.equal(soon.tone, "soon")
  assert.equal(M.interviewLines([e(120, 180)], now, Z).sub, "11:00 AM · in 2 hr")
  assert.equal(M.interviewLines([e(-5, 40)], now, Z).sub, "Live now · ends in 40 min")
  assert.equal(M.interviewLines([e(-5, 40)], now, Z).tone, "urgent")
  assert.equal(M.interviewLines([e(60 * 20, 60 * 21)], now, Z).sub, "Tomorrow · 5:00 AM")
  assert.equal(M.interviewLines([e(12, 60)], now, Z, { privacy: true }).title, "Interview")
  assert.equal(M.interviewLines([e(12, 60), e(20, 50, { id: 2 })], now, Z).title, "Acme +1")
  const none = M.interviewLines([], now, Z)
  assert.equal(none.tone, "quiet"); assert.equal(none.clock, false)
})

test("card groups: interviews by day, priority mail by what it asks", () => {
  const now = at("2026-12-20T15:00:00Z"), iso = (m) => new Date(now.getTime() + m * 60000).toISOString()
  const groups = M.interviewGroups([{ id: 1, start: iso(30), end: iso(60) }, { id: 2, start: iso(60 * 20), end: iso(60 * 21) }, { id: 3, start: iso(60 * 70), end: iso(60 * 71) }, { id: 4, start: iso(-90), end: iso(-30) }], now, Z)
  assert.deepEqual(groups.map((g) => [g.title, g.tone, g.items.length]), [["Today", "cyan", 1], ["Tomorrow", "lavender", 1], ["Wednesday, Dec 23", "muted", 1]])
  const pri = M.priorityGroups([{ tier: "act" }, { tier: "reply" }, { tier: "act" }])
  assert.deepEqual(pri.map((g) => [g.title, g.items.length]), [["Needs action", 2], ["Needs a reply", 1]])
})

test("each bidder's waiting screenshots drop as they are decided, finished bidders last", () => {
  const item = (id, bidder_id) => ({ id, bidder_id }), who = (id, waiting) => ({ id, waiting, approved_today: 1, rejected_today: 0 })
  const queue = { total: 3, items: [item("a", 1), item("b", 2), item("c", 1)], bidders: [who(1, 2), who(2, 1), who(3, 0)] }
  const decided = new Map([["b", "accept"]])
  assert.deepEqual(M.reviewItems(queue, decided).map((i) => i.id), ["a", "c"])
  assert.deepEqual(M.reviewItems(queue, decided, 2), [])
  assert.deepEqual(M.reviewPeople(queue, decided).map((p) => [p.id, p.waiting, p.done]), [[1, 2, 1], [2, 0, 2], [3, 0, 1]])
  assert.deepEqual(M.reviewItems(null, decided), [])
})

test("right-click offers what a browser would for a link, text, a field and the page", () => {
  const { template } = require("../context-menu")
  const copied = [], act = { copy: (t) => copied.push(t) }, labels = (p) => template({ pageURL: "https://app.offerpath.bid/sourcing", ...p }, act).map((i) => i.label || i.role || "-")
  assert.deepEqual(labels({ linkURL: "https://a.test/x", linkText: "Acme" }), ["Open link in browser", "Copy link address", "Copy link text", "-", "Copy page address"])
  assert.deepEqual(labels({ linkURL: "javascript:void(0)" }), ["Back", "Forward", "reload", "-", "Copy page address"])
  assert.deepEqual(labels({ selectionText: "https://b.test/y" }), ["copy", "Open address in browser", "-", "Copy page address"])
  assert.ok(labels({ isEditable: true, editFlags: {} }).includes("paste"))
  template({ linkURL: "mailto:ann%2Bjobs@a.test?subject=Hi" }, act)[0].click()
  assert.deepEqual(copied, ["ann+jobs@a.test"])
})
