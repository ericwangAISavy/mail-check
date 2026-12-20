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
  function health({ session, fetchedAt, error, sync, refreshing }, now = Date.now()) {
    if (session === "signed-out") return { kind: "signed-out", label: "Sign in to OfferPath" }
    if (session === "forbidden") return { kind: "forbidden", label: "Not available for this account" }
    if (!fetchedAt) return error ? { kind: "offline", label: "Can't reach OfferPath" } : { kind: "loading", label: "Connecting…" }
    // Just un-hidden after a while: the old data is being replaced, which is not an outage.
    if (refreshing && !error) return { kind: "syncing", label: "Updating…" }
    if (error || now - fetchedAt > STALE_AFTER_MS) return { kind: "offline", label: "Can't reach OfferPath", stale: true }
    if (sync && sync.ok === false) return { kind: "error", label: sync.message || "Mail check failed" }
    if (sync && sync.running) return { kind: "syncing", label: "Checking mail…" }
    if (sync && sync.auto && sync.updated_at) {
      const age = now - Date.parse(sync.updated_at), limit = Math.max(3 * (sync.interval_minutes || 5), 30) * MINUTE
      if (age > limit) return { kind: "stale", label: `Mail last checked ${ago(sync.updated_at, now)}` }
    }
    return { kind: "ok", label: sync && sync.updated_at ? `Mail checked ${ago(sync.updated_at, now)}` : "Connected" }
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
  function priorityCell(priority, acknowledgedUrgent = 0) {
    if (!priority) return { value: 0, attention: false, backlog: 0 }
    return { value: priority.recent, attention: priority.urgent > acknowledgedUrgent, backlog: Math.max(0, priority.total - priority.recent), urgent: priority.urgent }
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
    if (data.priority.recent) items.push({ kind: "priority", tone: "info", title: `${data.priority.recent} new in the priority inbox` })
    if (data.priority.total > data.priority.recent) items.push({ kind: "backlog", tone: "quiet", title: `${data.priority.total - data.priority.recent} older in the queue` })
    items.push({ kind: "applications", tone: "quiet", title: `${formatCount(data.applications.today)} application${data.applications.today === 1 ? "" : "s"} today` })
    return items
  }

  return { STALE_AFTER_MS, formatCount, countdown, nextTick, pickInterview, bidderRows, health, ago, priorityCell, overviewItems, dayDistance }
})
