// Pure presentation logic for OfferPath Mini. No DOM, no Electron: it runs in the
// Mini window (as a classic script) and under `node --test`.
;(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory()
  else root.MiniModel = factory()
})(typeof self !== "undefined" ? self : this, function () {
  const MINUTE = 60000, HOUR = 3600000, DAY = 86400000
  /** A poll older than this is shown as stale (the app polls every 20 s). */
  const STALE_AFTER_MS = 75000
  const IMMINENT_MIN = 5, SOON_MIN = 15, HOUR_MIN = 60

  /** 0 -> "0", 1234 -> "1,234", 12345 -> "12.3k". Never wider than 5 characters. */
  function formatCount(value) {
    const n = Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
    if (n < 10000) return n.toLocaleString("en-US")
    if (n < 1e6) return `${(n / 1000).toFixed(n < 100000 ? 1 : 0).replace(/\.0$/, "")}k`
    return `${(n / 1e6).toFixed(1).replace(/\.0$/, "")}M`
  }

  const clock = (date, zone) => new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: zone }).format(date)
  const dayKey = (date, zone) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: zone }).format(date)
  const weekday = (date, zone) => new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: zone }).format(date)

  /** Calendar days between two instants in `zone`, DST-safe because it compares local dates. */
  function dayDistance(from, to, zone) {
    const a = Date.parse(dayKey(from, zone) + "T00:00:00Z"), b = Date.parse(dayKey(to, zone) + "T00:00:00Z")
    return Math.round((b - a) / DAY)
  }

  /**
   * How one interview reads right now.
   * value: the short text for the toolbar (<= 7 characters, so the cell never resizes).
   * level: none | later | hour | soon | imminent | live. Colour is never the only signal:
   * the value itself changes ("Live", "Now", "23m", a clock time).
   */
  function countdown(event, now = new Date(), zone) {
    if (!event) return { level: "none", value: "None", caption: "No interviews", minutes: null }
    const start = new Date(event.start), end = new Date(event.end), nowMs = now.getTime()
    if (nowMs >= start.getTime() && nowMs < end.getTime())
      return { level: "live", value: "Live", caption: "In progress", minutes: 0, endsInMinutes: Math.ceil((end - nowMs) / MINUTE) }
    const ms = start.getTime() - nowMs
    const minutes = Math.ceil(ms / MINUTE)
    if (minutes <= 1) return { level: "imminent", value: "Now", caption: "Starting", minutes: Math.max(0, minutes) }
    if (minutes <= IMMINENT_MIN) return { level: "imminent", value: `${minutes}m`, caption: "Next call", minutes }
    if (minutes <= SOON_MIN) return { level: "soon", value: `${minutes}m`, caption: "Next call", minutes }
    if (minutes < HOUR_MIN) return { level: "hour", value: `${minutes}m`, caption: "Next call", minutes }
    const days = dayDistance(now, start, zone)
    if (days <= 0) {
      const h = Math.floor(minutes / 60), m = minutes % 60
      return { level: "later", value: ms < 6 * HOUR ? `${h}h ${String(m).padStart(2, "0")}m` : clock(start, zone), caption: "Today", minutes }
    }
    if (days === 1) return { level: "later", value: clock(start, zone), caption: "Tomorrow", minutes }
    return { level: "later", value: weekday(start, zone), caption: clock(start, zone), minutes }
  }

  /** Milliseconds until the toolbar text can next change, or null when it never will. */
  function nextTick(event, now = new Date()) {
    if (!event) return null
    const nowMs = now.getTime(), start = Date.parse(event.start), end = Date.parse(event.end)
    if (nowMs >= end) return 1000
    const target = nowMs >= start ? end : start
    const away = target - nowMs
    // Minutes are the finest unit shown; wake exactly at the next minute edge, no faster.
    const toMinute = away % MINUTE || MINUTE
    return Math.max(1000, Math.min(away > HOUR ? 5 * MINUTE : toMinute, away))
  }

  /** The interview that matters most: a live one, else the soonest. Overlaps are counted. */
  function pickInterview(list, now = new Date()) {
    const open = (list || []).filter((e) => Date.parse(e.end) > now.getTime())
    if (!open.length) return { primary: null, extra: 0 }
    const live = open.filter((e) => Date.parse(e.start) <= now.getTime())
    const primary = (live.length ? live : open)[0]
    const overlapping = open.filter((e) => e !== primary && Date.parse(e.start) < Date.parse(primary.end) && Date.parse(e.end) > Date.parse(primary.start)).length
    return { primary, extra: overlapping }
  }

  /** Bars show each bidder's share of the leader. The app defines no per-bidder target, so none is implied. */
  function bidderRows(bidders, previousOrder) {
    const rows = (bidders || []).map((b) => ({ ...b }))
    const max = rows.reduce((m, r) => Math.max(m, r.count), 0)
    const rank = (a, b) => b.count - a.count || a.id - b.id
    let ordered
    if (previousOrder && previousOrder.length) {
      // Live updates change numbers, not positions; order only changes when the panel is reopened.
      const index = new Map(previousOrder.map((id, i) => [id, i]))
      const known = rows.filter((r) => index.has(r.id)).sort((a, b) => index.get(a.id) - index.get(b.id))
      ordered = known.concat(rows.filter((r) => !index.has(r.id)).sort(rank))
    } else ordered = rows.sort(rank)
    return ordered.map((r) => ({ ...r, share: max ? r.count / max : 0 }))
  }

  /** Overall health: unavailable data is never shown as a zero. */
  function health({ session, fetchedAt, error, sync, refreshing, reason }, now = Date.now()) {
    if (session === "signed-out") return { kind: "signed-out", label: "Sign in to OfferPath" }
    if (session === "forbidden") return { kind: "forbidden", label: "Not available for this account" }
    if (!fetchedAt) return error ? { kind: "offline", label: failure(reason).short, hint: failure(reason).hint } : { kind: "loading", label: "Connecting…" }
    // Just un-hidden after a while: the old data is being replaced, which is not an outage.
    if (refreshing && !error) return { kind: "syncing", label: "Updating…" }
    if (error || now - fetchedAt > STALE_AFTER_MS) return { kind: "offline", label: error ? failure(reason).short : "Can't reach OfferPath", hint: error ? failure(reason).hint : "No answer for a while. Mini keeps retrying.", stale: true }
    if (sync && sync.ok === false) return { kind: "error", label: sync.message || "Mail check failed" }
    if (sync && sync.running) return { kind: "syncing", label: "Checking mail…" }
    if (sync && sync.auto && sync.updated_at) {
      const age = now - Date.parse(sync.updated_at), limit = Math.max(3 * (sync.interval_minutes || 5), 30) * MINUTE
      if (age > limit) return { kind: "stale", label: `Mail last checked ${ago(sync.updated_at, now)}` }
    }
    return { kind: "ok", label: sync && sync.updated_at ? `Mail checked ${ago(sync.updated_at, now)}` : "Connected" }
  }

  /** 0..1 progress toward the next automatic mail check, or null when there is no schedule to show. */
  function syncCycle(sync, fetchedAt, now = Date.now()) {
    if (!sync || !sync.auto || !(sync.interval_minutes > 0) || typeof sync.next_in !== "number" || !fetchedAt) return null
    const span = sync.interval_minutes * 60
    const left = sync.next_in - (now - fetchedAt) / 1000
    return Math.min(1, Math.max(0, 1 - left / span))
  }

  /** A raw failure in words a person can act on. The raw reason only goes to the diagnostic log. */
  function failure(reason) {
    const text = String(reason || "")
    const code = Number((/HTTP (\d{3})/.exec(text) || [])[1])
    if (code === 409) return { short: "Switching workspace…", hint: "OfferPath changed workspace. Mini is catching up." }
    if (code >= 500) return { short: "OfferPath server error", hint: `The server answered ${code}. Mini keeps retrying.` }
    if (code) return { short: "OfferPath refused the request", hint: `The server answered ${code}. Try signing in again.` }
    if (/timeout|aborted/i.test(text)) return { short: "OfferPath is not responding", hint: "No answer within 10 seconds. Mini keeps retrying." }
    if (/JSON|Unexpected token/i.test(text)) return { short: "Unexpected reply from OfferPath", hint: "The server sent something Mini could not read." }
    return { short: "Can't reach OfferPath", hint: "Check your connection, or whether OfferPath is running." }
  }

  /** What the bar says in place of the numbers when it has none to show; null when numbers are shown. */
  function barStatus(h, hasData) {
    if (hasData && !["signed-out", "forbidden"].includes(h.kind)) return null
    switch (h.kind) {
      case "signed-out": return { text: "Sign in to OfferPath", short: "Sign in", action: "home", actionLabel: "Open" }
      case "forbidden": return { text: "Mini needs an admin account", short: "Admin only", action: "home", actionLabel: "Open" }
      case "offline": case "stale": case "error": return { text: h.label, short: "Offline", action: "refresh", actionLabel: "Retry" }
      default: return { text: "Connecting to OfferPath…", short: "Connecting…", action: null }
    }
  }

  /** In Pebble's words: "in 15 min", "in 2 hr". */
  function inTime(minutes) {
    if (minutes < 60) return `in ${Math.max(1, minutes)} min`
    return `in ${Math.round(minutes / 60)} hr`
  }

  /**
   * The capsule's two lines: the next interview, and when it is in the accent colour.
   * tone: urgent (live or within 5 minutes) | soon (within 15) | normal | quiet (nothing booked).
   */
  function interviewLines(list, now = new Date(), zone, { privacy = false } = {}) {
    const { primary, extra } = pickInterview(list, now)
    if (!primary) return { title: "No interviews coming up", sub: "Next 7 days", tone: "quiet", clock: false, id: null }
    const cd = countdown(primary, now, zone)
    const title = (privacy ? "Interview" : primary.company || "Interview") + (extra ? ` +${extra}` : "")
    const at = clock(new Date(primary.start), zone)
    let sub
    if (cd.level === "live") sub = `Live now · ends ${inTime(cd.endsInMinutes)}`
    else if (cd.minutes <= 1) sub = `${at} · starting now`
    else if (cd.caption === "Today" || cd.minutes < 60) sub = `${at} · ${inTime(cd.minutes)}`
    else if (cd.caption === "Tomorrow") sub = `Tomorrow · ${at}`
    else sub = `${weekday(new Date(primary.start), zone)} · ${at}`
    const tone = cd.level === "live" || cd.level === "imminent" ? "urgent" : cd.level === "soon" ? "soon" : "normal"
    return { title, sub, tone, clock: true, id: primary.id, level: cd.level, minutes: cd.minutes }
  }

  /** Interviews grouped by day, the way Pebble groups tasks by category. */
  function interviewGroups(list, now = new Date(), zone) {
    const groups = []
    for (const e of (list || []).filter((x) => Date.parse(x.end) > now.getTime())) {
      const d = dayDistance(now, new Date(e.start), zone)
      const title = d <= 0 ? "Today" : d === 1 ? "Tomorrow" : new Intl.DateTimeFormat("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: zone }).format(new Date(e.start))
      const tone = d <= 0 ? "cyan" : d === 1 ? "lavender" : "muted"
      let g = groups.find((x) => x.title === title)
      if (!g) groups.push((g = { title, tone, items: [] }))
      g.items.push(e)
    }
    return groups
  }

  /** Priority mail grouped by what it asks of you. Empty groups are left out. */
  function priorityGroups(items) {
    const act = [], reply = [], rest = []
    for (const item of items || []) (item.tier === "act" ? act : item.tier === "reply" ? reply : rest).push(item)
    return [
      { title: "Needs action", tone: "lavender", items: act },
      { title: "Needs a reply", tone: "cyan", items: reply },
      { title: "Other", tone: "muted", items: rest },
    ].filter((g) => g.items.length)
  }

  function ago(iso, now = Date.now()) {
    const sec = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
    if (sec < 45) return "just now"
    const min = Math.round(sec / 60)
    if (min < 60) return `${min}m ago`
    const h = Math.round(min / 60)
    return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`
  }

  /** What the priority cell shows: new actionable mail, with the backlog kept as context only. */
  /** The mail badge: Triage's red "new" count (queue mail since Triage was last on screen), never the backlog.
   *  A server without that count (`new` absent) falls back to the last 24 hours; no mark yet (`null`) means none new. */
  function priorityCell(priority, acknowledgedUrgent = 0) {
    if (!priority) return { value: 0, attention: false, backlog: 0, total: 0 }
    const value = priority.new === undefined ? priority.recent : Math.max(0, priority.new || 0)
    return { value, attention: value > 0 && priority.urgent > acknowledgedUrgent, backlog: Math.max(0, priority.total - value), total: priority.total, urgent: priority.urgent }
  }

  /** Application screenshots waiting for an admin's review; 0 when there are none or the server has no such review. */
  function reviewCount(data) {
    const n = data && data.reviews && data.reviews.screenshots
    return Number.isSafeInteger(n) && n > 0 ? n : 0
  }

  /** Screenshots still to decide, oldest first: the whole queue or one bidder's. `decided` ids left the screen already. */
  function reviewItems(queue, decided, bidder = 0) {
    return ((queue && queue.items) || []).filter((item) => !decided.has(item.id) && (!bidder || item.bidder_id === bidder))
  }

  /** Where each bidder stands: most waiting first, then the ones already finished today. */
  function reviewPeople(queue, decided) {
    const gone = new Map()
    for (const item of (queue && queue.items) || []) if (decided.has(item.id)) gone.set(item.bidder_id, (gone.get(item.bidder_id) || 0) + 1)
    return ((queue && queue.bidders) || [])
      .map((p) => ({ ...p, waiting: Math.max(0, p.waiting - (gone.get(p.id) || 0)), done: p.approved_today + p.rejected_today + (gone.get(p.id) || 0) }))
      .sort((a, b) => b.waiting - a.waiting || b.done - a.done || a.id - b.id)
  }

  /** Overview rows in order of relevance; empty sections are left out, problems never are. */
  function overviewItems({ data, health: h, now = new Date(), zone }) {
    const items = []
    if (h && ["error", "stale", "offline"].includes(h.kind)) items.push({ kind: "health", tone: "danger", title: h.label })
    if (!data) return items
    const { primary, extra } = pickInterview(data.interviews, now)
    const cd = countdown(primary, now, zone)
    if (primary && ["live", "imminent", "soon", "hour"].includes(cd.level)) items.push({ kind: "interview", tone: cd.level, id: primary.id, title: cd.level === "live" ? "Interview in progress" : `Interview in ${cd.value}`, extra })
    if (data.priority.urgent) items.push({ kind: "urgent", tone: "attention", title: `${data.priority.urgent} new offer, interview or assessment email${data.priority.urgent === 1 ? "" : "s"}` })
    if (primary && cd.level === "later") items.push({ kind: "interview", tone: "later", id: primary.id, title: `Next interview ${cd.caption === "Today" ? "today" : cd.caption.toLowerCase()} · ${cd.value}`, extra })
    const reviews = reviewCount(data)
    if (reviews) items.push({ kind: "reviews", tone: "attention", title: `${formatCount(reviews)} screenshot${reviews === 1 ? "" : "s"} to review` })
    const cell = priorityCell(data.priority)
    if (cell.value) items.push({ kind: "priority", tone: "info", title: `${formatCount(cell.value)} new in Triage` })
    if (cell.backlog) items.push({ kind: "backlog", tone: "quiet", title: `${formatCount(cell.backlog)} ${cell.value ? "more " : ""}in the Triage queue` })
    items.push({ kind: "applications", tone: "quiet", title: `${formatCount(data.applications.today)} application${data.applications.today === 1 ? "" : "s"} today` })
    return items
  }

  return { STALE_AFTER_MS, inTime, interviewLines, interviewGroups, priorityGroups, formatCount, countdown, nextTick, pickInterview, bidderRows, health, failure, barStatus, syncCycle, ago, priorityCell, reviewCount, reviewItems, reviewPeople, overviewItems, dayDistance }
})
