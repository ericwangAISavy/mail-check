// OfferPath Mini renderer. It holds no credentials and talks to nothing but the
// main process: state arrives over IPC, actions leave as small validated requests.
"use strict"
const M = window.MiniModel
const api = window.offerpathMini
const $ = (id) => document.getElementById(id)
const shell = $("shell"), panel = $("panel"), inner = $("panel-inner")
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone

const ICON = {
  link: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>',
  video: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg>',
}
const CHEVRON = { down: "m6 9 6 6 6-6", up: "m18 15-6-6-6 6" }

let state = { settings: {}, data: null, session: "loading", fetchedAt: 0, error: false, blurred: false }
let open = "" // "", "overview", "apps", "priority", "interviews"
let direction = "down"
let bidderOrder = null // fixed while the panel is open so rows do not jump under the cursor
let acknowledged = 0 // urgent mail the person has already looked at (Mini only; mail is never marked read)
let timer = 0, housekeeping = 0, opener = null
let lastSignature = ""

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
const privacy = () => !!state.settings.privacy
const now = () => new Date()
const health = () => M.health({ session: state.session, fetchedAt: state.fetchedAt, error: state.error, reason: state.reason, refreshing: state.refreshing, sync: state.data && state.data.sync })
const unavailable = () => !state.data || ["signed-out", "forbidden"].includes(state.session)

function plural(n, word) { return `${M.formatCount(n)} ${word}${n === 1 ? "" : "s"}` }
function mask(text, fallback) { return privacy() ? fallback : text || fallback }

/* ---------- toolbar ---------- */
function setText(el, text) { if (el.textContent !== text) el.textContent = text }
function setTone(el, tone) { if ((el.dataset.tone || "") !== tone) el.dataset.tone = tone }

function renderBar() {
  const h = health(), data = unavailable() ? null : state.data
  $("brand").dataset.health = h.kind
  $("brand").title = h.label + (h.hint ? `. ${h.hint}` : "") + " · Open OfferPath"
  // Ring: how far along the wait for the next automatic mail check is, from the server's own schedule.
  const cycle = M.syncCycle(state.data && state.data.sync, state.fetchedAt, Date.now())
  $("arc").style.strokeDasharray = `${Math.round((cycle == null ? 0 : cycle) * 100)} 100`
  $("brand").dataset.cycle = cycle == null ? "none" : "on"
  shell.dataset.mode = state.settings.compact ? "compact" : "standard"
  for (const el of document.querySelectorAll(".metric")) el.dataset.stale = String(["offline", "stale"].includes(h.kind))
  const apps = $("m-apps"), pri = $("m-priority"), itv = $("m-interviews")
  // With nothing to show, say why in words and offer the one action that helps, instead of dashes.
  const status = M.barStatus(h, !!data)
  shell.dataset.unavailable = String(!!status)
  $("status").hidden = !status
  if (status) {
    setText($("status-text"), state.settings.compact ? status.short : status.text)
    $("status-text").title = h.hint || h.label
    const act = $("status-act")
    act.hidden = !status.action
    act.dataset.act = status.action || ""
    setText(act, status.actionLabel || "")
    act.setAttribute("aria-label", status.action === "refresh" ? "Retry now" : "Open OfferPath")
  }
  if (!data) {
    for (const id of ["v-apps", "v-priority", "v-interviews"]) setText($(id), "–")
    setText($("l-interviews"), "Next call")
    for (const el of [apps, pri, itv]) { setTone(el, ""); el.title = h.label }
    return
  }
  setText($("v-apps"), M.formatCount(data.applications.today))
  apps.title = `${plural(data.applications.today, "application")} today`
  const cell = M.priorityCell(data.priority, acknowledged)
  setText($("v-priority"), M.formatCount(cell.value))
  setTone(pri, cell.attention ? "attention" : "")
  pri.title = `${cell.value} new priority email${cell.value === 1 ? "" : "s"}` + (cell.backlog ? `, ${cell.backlog} older in the queue` : "") + (cell.attention ? ". Includes an offer, interview or assessment." : "")
  const { primary, extra } = M.pickInterview(data.interviews, now())
  const cd = M.countdown(primary, now(), ZONE)
  setText($("v-interviews"), cd.value)
  setText($("l-interviews"), cd.caption)
  setTone(itv, ["hour", "soon", "imminent", "live"].includes(cd.level) ? cd.level : "")
  itv.title = primary ? (cd.level === "live" ? "Interview in progress" : `Next interview ${cd.caption === "Today" ? "today" : cd.caption.toLowerCase()} ${cd.value}`) + (extra ? ` (+${extra} overlapping)` : "") : "No upcoming interviews"
  scheduleTick()
}

function scheduleTick() {
  clearTimeout(timer)
  if (document.hidden) return
  const { primary } = M.pickInterview(state.data && state.data.interviews, now())
  const wait = M.nextTick(primary, now())
  if (wait) timer = setTimeout(() => { renderBar(); if (open === "interviews" || open === "overview") renderPanel() }, wait)
}

/* ---------- panels ---------- */
const initial = (name) => (name || "?").trim().charAt(0).toUpperCase() || "?"

function banner(h) {
  if (["ok", "syncing", "loading"].includes(h.kind)) return ""
  const at = state.fetchedAt ? ` Last updated ${M.ago(new Date(state.fetchedAt).toISOString())}.` : ""
  if (h.kind === "signed-out") return `<div class="note"><span><b>Signed out.</b> Sign in to OfferPath to see activity.</span><button data-act="home">Open</button></div>`
  if (h.kind === "forbidden") return `<div class="note"><span><b>Not available.</b> Mini is for admin accounts.</span></div>`
  return `<div class="note"><span><b>${esc(h.label)}.</b>${esc(at)}</span><button data-act="refresh">Retry</button></div>`
}

function footer(extra) {
  const h = health()
  const degraded = !["ok", "syncing", "loading"].includes(h.kind)
  return `<div class="foot"><span class="state"><span class="pulse" data-health="${h.kind}"></span>${esc(degraded ? "Showing last known data" : h.label)}</span>${extra || ""}</div>`
}

function appsPanel(data) {
  const rows = M.bidderRows(data.applications.bidders, bidderOrder)
  if (!bidderOrder) bidderOrder = rows.map((r) => r.id)
  const lines = rows.map((r, index) => `<button class="row bidder${r.count ? "" : " zero"}" data-act="bidders" data-c="${Number(r.color) % 7}" title="${esc(mask(r.name, "Bidder"))}: ${r.count} today">
      <span class="avatar" aria-hidden="true">${esc(privacy() ? String(index + 1) : initial(r.name))}</span>
      <span class="who">${esc(privacy() ? `Bidder ${index + 1}` : r.name)}</span>
      <span class="track" role="img" aria-label="${Math.round(r.share * 100)}% of the top bidder"><div class="fill" data-w="${(r.share * 100).toFixed(1)}"></div></span>
      <span class="num">${M.formatCount(r.count)}</span></button>`).join("")
  const unassigned = data.applications.unassigned ? `<div class="row bidder zero"><span class="avatar" aria-hidden="true">·</span><span class="who">Unassigned</span><span class="track"></span><span class="num">${M.formatCount(data.applications.unassigned)}</span></div>` : ""
  const body = lines || unassigned ? `<div class="rows">${lines}${unassigned}</div>` : ""
  return `<div class="head"><div><h2>Applications today</h2><div class="sub">All bidders</div></div><div><div class="big num">${M.formatCount(data.applications.today)}</div><div class="sub">Chicago time</div></div></div>
    ${banner(health())}${data.applications.today === 0 && !lines ? '<div class="empty">No applications yet today</div>' : body || '<div class="empty">No bidders yet</div>'}
    ${footer(`<button class="link" data-act="bidders">Bidder management ${ICON.link}</button>`)}`
}

function priorityPanel(data) {
  const p = data.priority, h = health()
  const rows = p.items.map((item) => {
    const when = item.received ? M.ago(item.received) : ""
    const subject = state.settings.showSubjects && !privacy() && item.subject ? `<div class="meta">${esc(item.sender ? `${item.sender} · ` : "")}${esc(item.subject)}</div>` : ""
    const tone = ["interview_invite", "offer", "assessment"].includes(item.category) && item.fresh ? "attention" : item.fresh ? "info" : "quiet"
    return `<button class="row item" data-act="message" data-id="${Number(item.pk)}" data-tone="${tone}"><span class="dot"></span>
      <span><div class="title">${esc(item.label)}</div><div class="meta">${esc(privacy() ? "Mailbox hidden" : item.account || "")}</div>${subject}</span><span class="when">${esc(when)}</span></button>`
  }).join("")
  const waiting = p.waiting ? `<div class="meta waiting">${plural(p.waiting, "message")} waiting to be classified</div>` : ""
  return `<div class="head"><div><h2>Priority inbox</h2><div class="sub">${p.recent ? `${p.recent} new in 24 hours` : "Nothing new in 24 hours"}${p.total > p.recent ? ` · ${M.formatCount(p.total - p.recent)} older` : ""}</div></div><div class="big num">${M.formatCount(p.recent)}</div></div>
    ${banner(h)}${rows ? `<div class="rows">${rows}</div>` : '<div class="empty">You are all caught up</div>'}${waiting}
    ${footer(`<button class="link" data-act="triage">Open Triage ${ICON.link}</button>`)}`
}

function interviewPanel(data) {
  const list = data.interviews, h = health()
  const { primary } = M.pickInterview(list, now())
  const rows = list.map((e) => {
    const cd = M.countdown(e, now(), ZONE)
    const start = new Date(e.start)
    const time = cd.level === "live" ? "Live" : new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(start)
    const day = M.dayDistance(now(), start, ZONE)
    const dayText = day <= 0 ? "Today" : day === 1 ? "Tomorrow" : new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" }).format(start)
    const minutes = Math.max(1, Math.round((Date.parse(e.end) - Date.parse(e.start)) / 60000))
    const title = privacy() ? "Interview" : (e.company || "Interview")
    const detail = privacy() ? e.stage : [e.role, e.stage].filter(Boolean).join(" · ")
    const tags = (e.status === "Rescheduled" ? '<span class="tag warn">Rescheduled</span>' : "") + (e.needs_review ? '<span class="tag warn">Needs review</span>' : "")
    const joinable = e.can_join && ["live", "imminent", "soon", "hour"].includes(cd.level)
    const join = joinable ? `<button class="join" data-act="join" data-id="${Number(e.id)}">${ICON.video}Join${e.platform ? ` ${esc(e.platform)}` : ""}</button>` : ""
    const tone = ["live", "imminent", "soon", "hour"].includes(cd.level) ? cd.level : "quiet"
    return `<div class="row item" data-tone="${tone}" data-act="event" data-id="${Number(e.id)}" role="button" tabindex="0"><span class="dot"></span>
      <span><div class="title">${esc(title)}${tags}</div><div class="meta">${esc(detail)}${detail ? " · " : ""}${minutes} min</div>${join}</span>
      <span><div class="cd time${e === primary ? "" : " later"}">${esc(e === primary && cd.level !== "later" ? cd.value : time)}</div><div class="when right">${esc(e === primary && cd.level !== "later" ? time : dayText)}</div></span></div>`
  }).join("")
  return `<div class="head"><div><h2>Upcoming interviews</h2><div class="sub">${list.length ? `Next 7 days · ${list.length} shown` : "Next 7 days"}</div></div></div>
    ${banner(h)}${rows ? `<div class="rows">${rows}</div>` : '<div class="empty">No upcoming interviews</div>'}
    ${footer(`<button class="link" data-act="calendar">Open calendar ${ICON.link}</button>`)}`
}

function overviewPanel(data) {
  const h = health()
  const items = M.overviewItems({ data, health: h, now: now(), zone: ZONE })
  const rows = items.map((i) => {
    const act = { interview: "event", urgent: "priority", priority: "priority", backlog: "priority", applications: "apps", health: i.kind === "health" ? "refresh" : "home" }[i.kind]
    const extra = i.extra ? ` <span class="tag">+${i.extra} overlapping</span>` : ""
    return `<button class="row item" data-act="${act}" data-id="${i.id || ""}" data-tone="${i.tone}"><span class="dot"></span><span class="title">${esc(i.title)}${extra}</span><span></span></button>`
  }).join("")
  return `<div class="head"><div><h2>Overview</h2><div class="sub">${esc(new Intl.DateTimeFormat("en-US", { weekday: "long", month: "short", day: "numeric" }).format(now()))}</div></div></div>
    ${banner(h)}<div class="rows">${rows}</div>${footer(`<button class="link" data-act="home">Open OfferPath ${ICON.link}</button>`)}`
}

function emptyPanel() {
  const h = health()
  const text = h.kind === "signed-out" ? "Sign in to OfferPath to see your activity." : h.kind === "forbidden" ? "OfferPath Mini is available to admin accounts." : h.kind === "loading" ? "Connecting to OfferPath…" : `${h.label}. Showing nothing rather than a zero.`
  const action = h.kind === "signed-out" ? '<button class="link" data-act="home">Open OfferPath</button>' : h.kind === "offline" ? '<button class="link" data-act="refresh">Retry</button>' : ""
  return `<div class="head"><div><h2>${esc(h.label)}</h2></div></div><div class="empty">${esc(text)}</div>${action ? `<div class="foot"><span></span>${action}</div>` : ""}`
}

function renderPanel() {
  if (!open) return
  const data = unavailable() ? null : state.data
  const html = !data ? emptyPanel() : { apps: appsPanel, priority: priorityPanel, interviews: interviewPanel, overview: overviewPanel }[open](data)
  // Re-render only when something visible changed, so hover and focus survive live updates.
  const signature = open + "|" + html
  if (signature === lastSignature) return
  const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.act + document.activeElement.dataset.id : ""
  inner.innerHTML = html
  // Dynamic styling goes through the DOM, not style attributes, so the page can keep a strict CSP.
  for (const el of inner.querySelectorAll("[data-c]")) el.style.setProperty("--c", `var(--activity-color-${el.dataset.c})`)
  for (const el of inner.querySelectorAll("[data-w]")) el.style.width = `${el.dataset.w}%`
  lastSignature = signature
  if (focused) { const again = [...inner.querySelectorAll("[data-act]")].find((el) => el.dataset.act + el.dataset.id === focused); if (again) again.focus({ preventScroll: true }) }
  reportHeight()
}

function reportHeight() {
  if (!open) return
  const wanted = Math.ceil(inner.getBoundingClientRect().height) + 1
  api.panel({ height: wanted })
}

function setOpen(next) {
  if (next === open) next = ""
  const was = open
  open = next
  bidderOrder = null
  lastSignature = ""
  for (const el of document.querySelectorAll("[data-panel]")) if (el.id) el.setAttribute("aria-expanded", String(el.dataset.panel === open))
  shell.dataset.panel = open
  panel.hidden = !open
  if (open === "priority" && state.data) acknowledged = state.data.priority.urgent // the person has now looked at them
  if (open) renderPanel(); else api.panel({ height: 0 })
  if (open === "priority" || was === "priority") renderBar()
  chevron()
  if (open) api.refreshIfStale()
}

function chevron() {
  const expanded = open === "overview"
  const down = (direction === "down") !== expanded
  document.querySelector(".chev").setAttribute("d", down ? CHEVRON.down : CHEVRON.up)
  $("expand").setAttribute("aria-label", expanded ? "Hide overview" : "Show overview")
}

/* ---------- interaction ---------- */
document.addEventListener("click", (event) => {
  if (dragged) { dragged = false; event.preventDefault(); return }
  const target = event.target.closest("[data-panel],[data-act],#brand,#more")
  if (!target) return
  if (target.id === "brand") return api.open({ kind: "home" })
  if (target.id === "more") { const r = target.getBoundingClientRect(); return api.menu({ x: Math.round(r.left), y: Math.round(r.bottom) }) }
  if (target.dataset.panel) { opener = target; return setOpen(target.dataset.panel) }
  const id = Number(target.dataset.id) || null
  switch (target.dataset.act) {
    case "home": return api.open({ kind: "home" })
    case "bidders": return api.open({ kind: "bidders" })
    case "triage": return api.open({ kind: "triage" })
    case "calendar": return api.open({ kind: "calendar" })
    case "message": return id && api.open({ kind: "message", id })
    case "event": { if (event.target.closest("[data-act=join]")) return; return api.open(id ? { kind: "event", id } : { kind: "calendar" }) }
    case "join": return id && api.join(id)
    case "refresh": return api.refresh()
    case "priority": return setOpen("priority")
    case "apps": return setOpen("apps")
  }
})
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && open) { event.preventDefault(); setOpen(open); (opener || $("expand")).focus() }
  if ((event.key === "Enter" || event.key === " ") && event.target.matches("[role=button][data-act]")) { event.preventDefault(); event.target.click() }
  if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
    const items = [...document.querySelectorAll(".bar button")]
    const i = items.indexOf(document.activeElement)
    if (i >= 0) { event.preventDefault(); items[(i + (event.key === "ArrowRight" ? 1 : items.length - 1)) % items.length].focus() }
  }
})
document.addEventListener("contextmenu", (event) => { event.preventDefault(); api.menu({ x: event.clientX, y: event.clientY }) })

// Drag from anywhere on the bar; a movement over 4 px is a drag, anything less is a click.
let press = null, dragged = false
$("bar").addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return
  // No pointer capture yet: capturing on press retargets the click to the bar, so no button would work.
  press = { x: event.screenX, y: event.screenY, moving: false, id: event.pointerId }
})
$("bar").addEventListener("pointermove", (event) => {
  if (!press) return
  const dx = event.screenX - press.x, dy = event.screenY - press.y
  if (!press.moving) {
    if (Math.hypot(dx, dy) < 4) return
    press.moving = true; dragged = true
    try { $("bar").setPointerCapture(press.id) } catch { /* pointer already gone */ }
    if (open) setOpen(open) // the window is just the bar while it moves, pinned or not
    api.dragStart()
  }
  api.dragMove({ dx, dy })
})
const finishPress = (event) => {
  if (!press || event.pointerId !== press.id) return
  if (press.moving) { api.dragEnd(); setTimeout(() => { dragged = false }, 0) }
  press = null
  try { $("bar").releasePointerCapture(event.pointerId) } catch { /* already released */ }
}
$("bar").addEventListener("pointerup", finishPress)
$("bar").addEventListener("pointercancel", finishPress)

new ResizeObserver(() => reportHeight()).observe(inner)
function keepFresh() {
  clearInterval(housekeeping)
  if (document.hidden) return
  // Ages ("3m ago") and the stale warning only need a slow clock.
  housekeeping = setInterval(() => { renderBar(); if (open) renderPanel() }, 30000)
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) { renderBar(); renderPanel() } else clearTimeout(timer); keepFresh() })
keepFresh()

/* ---------- from the main process ---------- */
api.onState((next) => {
  const wasUrgent = state.data && state.data.priority.urgent
  state = { ...state, ...next }
  if (state.data && wasUrgent !== undefined && state.data.priority.urgent < acknowledged) acknowledged = state.data.priority.urgent
  if (!state.data || state.session !== "ok") { acknowledged = 0; if (!state.data) bidderOrder = null }
  renderBar()
  if (open) renderPanel()
})
api.onLayout((layout) => {
  const changed = layout.direction !== direction
  direction = layout.direction
  shell.dataset.direction = direction
  panel.style.maxHeight = layout.panelHeight ? `${layout.panelHeight}px` : ""
  shell.style.setProperty("--bar-offset", `${layout.barOffset || 0}px`)
  if (changed) chevron()
})
api.onCollapse(() => { if (open && !state.settings.pinPanel) setOpen(open) })
api.onCommand((command) => { if (command === "toggle-overview") setOpen("overview") })
chevron()
api.ready()
