// OfferPath Mini renderer, in Pebble's design. It holds no credentials and talks to nothing but
// the main process: state arrives over IPC, actions leave as small validated requests.
"use strict"
const M = window.MiniModel
const api = window.offerpathMini
const $ = (id) => document.getElementById(id)
const shell = $("shell"), card = $("panel"), inner = $("panel-inner")
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)")

const ICON = {
  open: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>',
  video: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m16 13 5.2 3.5a.5.5 0 0 0 .8-.4V7.9a.5.5 0 0 0-.8-.4L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 4v5h-5"/></svg>',
  chev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  dots: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/></svg>',
}
const STATUS_ICON = { home: "M7 17 17 7M8 7h9v9", refresh: "M20 12a8 8 0 1 1-2.3-5.7M20 4v4.5h-4.5" }
const CHEVRON = { down: "m6 9 6 6 6-6", up: "m18 15-6-6-6 6" }
const VIEWS = { overview: "Overview", apps: "Applications", priority: "Priority inbox", interviews: "Interviews" }

let state = { settings: {}, data: null, session: "loading", fetchedAt: 0, error: false }
let open = "" // "", "overview", "apps", "priority", "interviews"
let direction = "down", dock = "right", align = "right"
let room = 0 // what the window can give the card, beyond the strip
let menuOpen = false
let bidderOrder = null // fixed while the card is open so rows do not jump under the cursor
let acknowledged = 0 // urgent mail the person has already looked at (Mini only; mail is never marked read)
let timer = 0, housekeeping = 0, opener = null, closing = 0, revealing = 0
let lastSignature = "", lastView = "", spinUntil = 0

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
const privacy = () => !!state.settings.privacy
const compact = () => !!state.settings.compact
const now = () => new Date()
const health = () => M.health({ session: state.session, fetchedAt: state.fetchedAt, error: state.error, reason: state.reason, refreshing: state.refreshing, sync: state.data && state.data.sync })
const unavailable = () => !state.data || ["signed-out", "forbidden"].includes(state.session)
const plural = (n, word) => `${M.formatCount(n)} ${word}${n === 1 ? "" : "s"}`

/* ---------- text that fades through and rises into place ---------- */
function swapText(el, text) {
  if (el.textContent === text) return
  const had = el.textContent !== "" && el.textContent !== "–"
  el.textContent = text
  if (had && !REDUCED.matches) { el.classList.remove("swap"); void el.offsetWidth; el.classList.add("swap") }
}
const setText = (el, text) => { if (el.textContent !== text) el.textContent = text }

/* ---------- the ring (Pebble's RingDisc + ProgressRing) ---------- */
const RING = { c: 28, r: 22.4, w: 3.7, disc: 28 }
function mix(a, b, t) {
  const p = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))
  const [x, y] = [p(a), p(b)]
  return "#" + x.map((v, i) => Math.round(v + (y[i] - v) * Math.min(1, Math.max(0, t))).toString(16).padStart(2, "0")).join("")
}
// Cyan at the top, through blue, to lavender, as the arc goes round.
const sweep = (t) => (t < 0.5 ? mix("#63d7f6", "#7fa8ff", t * 2) : mix("#7fa8ff", "#b2a4ff", (t - 0.5) * 2))
function arc(r, a0, a1) {
  const { c } = RING, x = (a) => (c + r * Math.cos(a)).toFixed(2), y = (a) => (c + r * Math.sin(a)).toFixed(2)
  if (a1 - a0 >= Math.PI * 2 - 0.001) return `M${c} ${c - r}A${r} ${r} 0 1 1 ${c - 0.01} ${c - r}`
  return `M${x(a0)} ${y(a0)}A${r} ${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${x(a1)} ${y(a1)}`
}
let ringShown = -1, ringTarget = 0, ringFrom = 0, ringStart = 0, ringFrame = 0, ringTone = "", ringSpin = false
function drawRing(frac) {
  const { c, r, w, disc } = RING, top = -Math.PI / 2
  let html = `<circle cx="${c}" cy="${c}" r="${disc}" fill="#10131d"/>` +
    `<circle cx="${c}" cy="${c - disc * 0.32}" r="${disc * 0.66}" fill="#fff" fill-opacity=".022"/>` +
    `<circle cx="${c}" cy="${c}" r="${disc - 0.5}" fill="none" stroke="#fff" stroke-opacity=".07" stroke-width="1"/>`
  for (let i = 0; i < 6; i++) { const s = 0.35 + i * 0.17; html += `<path d="${arc(disc - 0.5, top - s, top + s)}" fill="none" stroke="#fff" stroke-opacity=".035" stroke-width="1"/>` }
  html += `<circle cx="${c}" cy="${c}" r="${disc - 2.4}" fill="none" stroke="#000" stroke-opacity=".25" stroke-width="1"/>`
  html += `<circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="#fff" stroke-opacity=".13" stroke-width="${w}"/>`
  if (ringSpin) {
    html += `<g class="spin"><path d="${arc(r, top, top + 0.28 * Math.PI * 2)}" fill="none" stroke="#63d7f6" stroke-width="${w}" stroke-linecap="round"/></g>`
  } else if (frac > 0.002) {
    const end = top + Math.min(1, frac) * Math.PI * 2
    const solid = ringTone === "warn" ? "#e6c07a" : ringTone === "bad" ? "#e9a08f" : ""
    html += `<path d="${arc(r, top, end)}" fill="none" stroke="${solid || sweep(frac * 0.5)}" stroke-opacity=".14" stroke-width="${w * 2.5}" stroke-linecap="round"/>`
    const steps = Math.max(1, Math.ceil((end - top) / 0.14))
    for (let k = 0; k < steps; k++) {
      const s0 = top + ((end - top) * k) / steps, s1 = top + ((end - top) * (k + 1)) / steps
      html += `<path d="${arc(r, s0, s1 + (k < steps - 1 ? 0.01 : 0))}" fill="none" stroke="${solid || sweep((s0 - top + s1 - top) / 2 / (Math.PI * 2))}" stroke-width="${w}" stroke-linecap="${k === 0 || k === steps - 1 ? "round" : "butt"}"/>`
    }
    if (frac < 0.995) html += `<circle cx="${(c + r * Math.cos(end)).toFixed(2)}" cy="${(c + r * Math.sin(end)).toFixed(2)}" r="${w * 0.42}" fill="#fff" fill-opacity=".9"/>`
  }
  $("ring-svg").innerHTML = html
}
function setRing(target, tone, spin) {
  const changed = tone !== ringTone || spin !== ringSpin
  ringTone = tone; ringSpin = spin
  if (Math.abs(target - ringTarget) < 0.001 && ringShown >= 0 && !changed) return
  ringFrom = ringShown < 0 || REDUCED.matches ? target : ringShown
  ringTarget = target; ringStart = performance.now()
  cancelAnimationFrame(ringFrame)
  // Springs to its new value in Pebble's layout time x 1.6 (gentle start and stop, no overshoot).
  const step = (t) => {
    const k = Math.min(1, (t - ringStart) / 384), e = 1 - Math.pow(1 - k, 3)
    ringShown = ringFrom + (ringTarget - ringFrom) * e
    drawRing(ringShown)
    if (k < 1) ringFrame = requestAnimationFrame(step)
  }
  if (ringFrom === target) { ringShown = target; drawRing(target) } else ringFrame = requestAnimationFrame(step)
}

/* ---------- the strip ---------- */
function renderBar() {
  const h = health(), data = unavailable() ? null : state.data
  const brand = $("brand")
  brand.dataset.health = h.kind
  shell.dataset.health = h.kind
  shell.dataset.mode = compact() ? "compact" : "standard"
  const cycle = M.syncCycle(state.data && state.data.sync, state.fetchedAt, Date.now())
  setRing(cycle == null ? 0 : cycle, ["stale", "offline"].includes(h.kind) ? "warn" : ["error", "signed-out", "forbidden"].includes(h.kind) ? "bad" : "", h.kind === "syncing")
  brand.dataset.cycle = cycle == null ? "none" : "on"
  swapText($("v-apps"), data ? M.formatCount(data.applications.today) : "–")
  const appsText = data ? `${plural(data.applications.today, "application")} today. ` : ""
  brand.setAttribute("aria-label", compact() ? `Show OfferPath Mini. ${h.label}` : `${appsText}${h.label}. Tuck into the edge`)
  brand.title = compact() ? "Show OfferPath Mini" : `${appsText}${h.label}${h.hint ? `. ${h.hint}` : ""}`

  const lines = $("m-interviews"), sub = $("sub"), act = $("status-act")
  const status = M.barStatus(h, !!data)
  shell.dataset.unavailable = String(!!status)
  act.hidden = !(status && status.action)
  if (status) {
    // No numbers: the two lines say why, and the filled button does the one thing that helps.
    swapText($("v-title"), compact() ? status.short : status.text)
    setText($("v-interviews"), h.hint || (status.action === "home" ? "Opens OfferPath to sign in" : "Mini keeps trying"))
    sub.dataset.tone = "hint"; sub.dataset.clock = "false"
    lines.dataset.act = status.action || ""
    lines.title = h.hint || h.label
    if (status.action) {
      act.dataset.act = status.action
      act.setAttribute("aria-label", status.action === "refresh" ? "Retry now" : "Open OfferPath")
      act.title = status.actionLabel
      $("status-icon").setAttribute("d", STATUS_ICON[status.action])
    }
    $("v-priority").hidden = true
    showReviews(0)
    delete shell.dataset.due
  } else {
    delete lines.dataset.act
    const line = M.interviewLines(data.interviews, now(), ZONE, { privacy: privacy() })
    swapText($("v-title"), line.title)
    swapText($("v-interviews"), line.sub)
    sub.dataset.tone = line.tone; sub.dataset.clock = String(line.clock)
    lines.title = line.id ? `Next interview: ${line.title}, ${line.sub}` : "No interviews in the next 7 days"
    lines.setAttribute("aria-label", `${line.title}. ${line.sub}. Show interviews`)
    $("m-interviews").dataset.tone = line.level === "soon" ? "soon" : line.level || ""
    const cell = M.priorityCell(data.priority, acknowledged)
    const badge = $("v-priority")
    badge.hidden = !cell.value
    swapText(badge, M.formatCount(cell.value))
    const pri = $("m-priority")
    pri.dataset.tone = cell.attention ? "attention" : ""
    const priText = (cell.value ? `${cell.value} new in Triage` : "Nothing new in Triage") + (cell.total ? `, ${cell.total} in the queue` : "") + (cell.attention ? ". Includes an offer, interview or assessment" : "")
    pri.setAttribute("aria-label", priText); pri.title = priText
    showReviews(M.reviewCount(data))
    if (line.tone === "urgent") shell.dataset.due = "urgent"
    else if (line.tone === "soon" || cell.attention) shell.dataset.due = "soon"
    else delete shell.dataset.due
  }
  fitTitle()
  scheduleTick()
}

// Screenshots waiting for review sit beside the mail button; the two lines give up just the room the number takes.
function showReviews(count) {
  const chip = $("m-reviews"), strip = $("bar")
  chip.hidden = !count
  if (!count) { strip.style.removeProperty("--buttons-in"); return }
  setText($("v-reviews"), M.formatCount(count))
  const label = `${M.formatCount(count)} screenshot${count === 1 ? "" : "s"} to review in Job Sourcing`
  chip.setAttribute("aria-label", label); chip.title = label
  strip.style.setProperty("--buttons-in", `${76 + Math.ceil(chip.offsetWidth) + 6}px`)
}

// A title wider than its slot fades at the end and glides into view while pointed at.
let glide = null, glideWait = 0
function fitTitle() {
  const clip = document.querySelector(".title-clip"), title = $("v-title")
  clip.classList.toggle("cut", title.scrollWidth > clip.clientWidth + 0.5)
}
function startGlide() {
  const clip = document.querySelector(".title-clip"), title = $("v-title")
  const travel = title.scrollWidth - clip.clientWidth + 2
  if (travel <= 0 || REDUCED.matches) return
  clearTimeout(glideWait)
  glideWait = setTimeout(() => {
    const move = Math.max(600, (travel / 42) * 1000), rest = 1200, total = 400 + move + rest + move + rest
    clip.classList.add("moved")
    glide = title.animate([
      { transform: "translateX(0)", offset: 0 },
      { transform: "translateX(0)", offset: 400 / total, easing: "cubic-bezier(.45,0,.55,1)" },
      { transform: `translateX(${-travel}px)`, offset: (400 + move) / total },
      { transform: `translateX(${-travel}px)`, offset: (400 + move + rest) / total, easing: "cubic-bezier(.45,0,.55,1)" },
      { transform: "translateX(0)", offset: (400 + 2 * move + rest) / total },
      { transform: "translateX(0)", offset: 1 },
    ], { duration: total, iterations: Infinity })
  }, 350)
}
function stopGlide() {
  clearTimeout(glideWait)
  if (!glide) return
  const title = $("v-title"), current = getComputedStyle(title).transform
  glide.cancel(); glide = null
  document.querySelector(".title-clip").classList.remove("moved")
  if (current && current !== "none") title.animate([{ transform: current }, { transform: "translateX(0)" }], { duration: 520, easing: "cubic-bezier(.22,.8,.26,1)" })
}
$("m-interviews").addEventListener("mouseenter", startGlide)
$("m-interviews").addEventListener("mouseleave", stopGlide)

function scheduleTick() {
  clearTimeout(timer)
  if (document.hidden) return
  const { primary } = M.pickInterview(state.data && state.data.interviews, now())
  const wait = M.nextTick(primary, now())
  if (wait) timer = setTimeout(() => { renderBar(); if (open) renderPanel() }, wait)
}

/* ---------- the list card ---------- */
const initial = (name) => (name || "?").trim().charAt(0).toUpperCase() || "?"
const clockAt = (iso) => new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(new Date(iso))

function header(view, left) {
  return `<div class="head">
    <button class="view" id="view" type="button" aria-haspopup="menu" aria-expanded="${menuOpen}">${esc(VIEWS[view])}${ICON.chev}</button>
    <span class="left">${esc(left || "")}</span>
    <button class="dots" id="more" type="button" aria-label="More options" title="More">${ICON.dots}</button></div>`
}
function viewMenu() {
  if (!menuOpen) return ""
  const item = (v) => `<button type="button" role="menuitemradio" aria-checked="${v === open}" data-view="${v}">${esc(VIEWS[v])}</button>`
  return `<div class="menu" role="menu">${["overview", "apps", "priority", "interviews"].map(item).join("")}<hr><button type="button" role="menuitem" data-act="options">Options…</button></div>`
}
function banner(h) {
  if (["ok", "syncing", "loading"].includes(h.kind)) return ""
  const at = state.fetchedAt ? ` Last updated ${M.ago(new Date(state.fetchedAt).toISOString())}.` : ""
  return `<div class="note"><span><b>${esc(h.label)}.</b>${esc(at)}</span><button data-act="refresh">Retry</button></div>`
}
function foot(label, act) {
  const h = health()
  const degraded = !["ok", "syncing", "loading"].includes(h.kind)
  return `<div class="foot"><button class="open" data-act="${act}">${ICON.open}<span>${esc(label)}</span></button>
    <span class="state">${esc(degraded ? "Last known data" : h.label)}</span>
    <button class="refresh" data-act="refresh" aria-label="Refresh now" title="Refresh now">${ICON.refresh}</button></div>`
}
const group = (title, tone) => `<div class="group" data-tone="${tone}">${esc(title)}</div>`
const empty = (title, hint) => `<div class="empty"><b>${esc(title)}</b>${hint ? `<span>${esc(hint)}</span>` : ""}</div>`

function overviewView(data) {
  const h = health()
  const items = M.overviewItems({ data, now: now(), zone: ZONE }) // a problem is the banner's to tell, once
  const sections = [
    ["interview", "Interviews", "cyan"], ["reviews", "Job Sourcing", "lavender"],
    ["urgent", "Priority inbox", "lavender"], ["priority", "Priority inbox", "lavender"], ["backlog", "Priority inbox", "lavender"], ["applications", "Applications", "mint"],
  ]
  let html = "", last = "", nowMarked = false
  for (const [kind, title, tone] of sections) {
    for (const i of items.filter((x) => x.kind === kind)) {
      if (title !== last) { html += group(title, tone); last = title }
      const act = { interview: "event", urgent: "priority", reviews: "sourcing", priority: "priority", backlog: "priority", applications: "apps" }[i.kind]
      const isNow = !nowMarked && ["live", "imminent", "soon", "hour", "attention"].includes(i.tone)
      if (isNow) nowMarked = true
      const extra = i.extra ? ` <span class="tag">+${i.extra} overlapping</span>` : ""
      html += `<button class="row${isNow ? " now" : ""}" data-act="${act}" data-id="${i.id || ""}" data-tone="${i.tone}"><span class="o"></span><span class="t">${esc(i.title)}${extra}</span></button>`
    }
  }
  const left = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" }).format(now())
  return header("overview", left) + banner(h) + `<div class="list">${html || empty("All quiet", "Nothing needs you right now")}</div>` + foot("Open OfferPath", "home")
}

function appsView(data) {
  const rows = M.bidderRows(data.applications.bidders, bidderOrder)
  if (!bidderOrder) bidderOrder = rows.map((r) => r.id)
  let html = rows.map((r, index) => `<button class="row bidder${r.count ? "" : " zero"}" data-act="bidders" data-c="${Number(r.color) % 7}" title="${esc(privacy() ? `Bidder ${index + 1}` : r.name)}: ${r.count} today">
      <span class="av" aria-hidden="true">${esc(privacy() ? String(index + 1) : initial(r.name))}</span>
      <span class="t">${esc(privacy() ? `Bidder ${index + 1}` : r.name)}</span>
      <span class="bar" role="img" aria-label="${Math.round(r.share * 100)}% of the top bidder"><i data-w="${(r.share * 100).toFixed(1)}"></i></span>
      <span class="r num">${M.formatCount(r.count)}</span></button>`).join("")
  if (data.applications.unassigned) html += `<div class="row bidder zero"><span class="av" aria-hidden="true">·</span><span class="t">Unassigned</span><span class="bar"></span><span class="r num">${M.formatCount(data.applications.unassigned)}</span></div>`
  const body = data.applications.today === 0 && !rows.some((r) => r.count) ? empty("No applications yet today", "Counted in Chicago time") : html || empty("No bidders yet")
  return header("apps", `${M.formatCount(data.applications.today)} today`) + banner(health()) + `<div class="list">${body}</div>` + foot("Bidder management", "bidders")
}

function priorityView(data) {
  const p = data.priority
  let html = ""
  for (const g of M.priorityGroups(p.items)) {
    html += group(g.title, g.tone)
    html += g.items.map((item) => {
      const tone = ["interview_invite", "offer", "assessment"].includes(item.category) && item.fresh ? "attention" : item.fresh ? "info" : "quiet"
      const who = privacy() ? "" : state.settings.showSubjects && item.subject ? item.subject : item.account || ""
      return `<button class="row" data-act="message" data-id="${Number(item.pk)}" data-tone="${tone}"><span class="o"></span>
        <span class="t">${esc(item.label)}${who ? `<small>${esc(who)}</small>` : ""}</span><span class="r">${esc(item.received ? M.ago(item.received) : "")}</span></button>`
    }).join("")
  }
  if (p.waiting) html += `<div class="empty"><span>${plural(p.waiting, "message")} waiting to be classified</span></div>`
  const cell = M.priorityCell(p)
  const left = (cell.value ? `${M.formatCount(cell.value)} new` : "Nothing new") + (p.total ? ` · ${M.formatCount(p.total)} in queue` : "")
  return header("priority", left) + banner(health()) + `<div class="list">${html || empty("You're all caught up", "Nothing new in 24 hours")}</div>` + foot("Open Triage", "triage")
}

const when = (e, cd) => (cd.level === "live" ? "Live" : clockAt(e.start))
function interviewsView(data) {
  const { primary } = M.pickInterview(data.interviews, now())
  let html = ""
  for (const g of M.interviewGroups(data.interviews, now(), ZONE)) {
    html += group(g.title, g.tone)
    html += g.items.map((e) => {
      const cd = M.countdown(e, now(), ZONE)
      const title = privacy() ? "Interview" : e.company || "Interview"
      const detail = privacy() ? e.stage : [e.stage, e.role].filter(Boolean).join(" · ")
      const flags = [e.status === "Rescheduled" && "Rescheduled", e.needs_review && "Needs review"].filter(Boolean)
      const second = [...flags.map((f) => `<span class="flag">${f}</span>`), ...(detail ? [esc(detail)] : [])].join(" · ")
      const spoken = [title, when(e, cd), ...flags, detail].filter(Boolean).join(", ")
      const joinable = e.can_join && ["live", "imminent", "soon", "hour"].includes(cd.level)
      const tone = ["live", "imminent", "soon", "hour"].includes(cd.level) ? cd.level : "quiet"
      const right = joinable ? `<button class="join" data-act="join" data-id="${Number(e.id)}">${ICON.video}Join</button>` : `<span class="r${["live", "imminent"].includes(cd.level) ? " warm" : e === primary ? " cyan" : ""}">${esc(when(e, cd))}</span>`
      return `<div class="row${second ? " two" : ""}${e === primary ? " now" : ""}" data-tone="${tone}" data-act="event" data-id="${Number(e.id)}" role="button" tabindex="0" aria-label="${esc(spoken)}" title="${esc(spoken)}"><span class="o"></span>
        <span class="t"><b>${esc(title)}</b>${second ? `<small>${second}</small>` : ""}</span>${right}</div>`
    }).join("")
  }
  const n = (data.interviews || []).length
  return header("interviews", n ? `${n} in 7 days` : "Next 7 days") + banner(health()) + `<div class="list">${html || empty("No upcoming interviews", "Booked calls show here")}</div>` + foot("Open calendar", "calendar")
}

function unavailableView() {
  const h = health()
  const status = M.barStatus(h, false) || { text: h.label }
  const hint = h.kind === "signed-out" ? "Sign in to OfferPath to see activity." : h.kind === "forbidden" ? "OfferPath Mini is available to admin accounts." : h.hint || "Mini keeps trying."
  return header(open, "") + `<div class="list">${empty(status.text, hint)}</div>` + foot("Open OfferPath", "home")
}

function renderPanel() {
  if (!open) return
  const data = unavailable() ? null : state.data
  const html = (!data ? unavailableView() : { apps: appsView, priority: priorityView, interviews: interviewsView, overview: overviewView }[open](data)) + viewMenu()
  // Re-render only when something visible changed, so hover and focus survive live updates.
  const signature = open + "|" + html
  if (signature === lastSignature) return
  const focused = document.activeElement && document.activeElement.dataset ? (document.activeElement.dataset.act || document.activeElement.dataset.view || document.activeElement.id || "") + (document.activeElement.dataset.id || "") : ""
  const list = inner.querySelector(".list"), scroll = list && lastView === open ? list.scrollTop : 0 // another view starts at its top
  inner.innerHTML = html
  // Dynamic styling goes through the DOM, not style attributes, so the page keeps a strict CSP.
  for (const el of inner.querySelectorAll("[data-c]")) el.style.setProperty("--c", `var(--c${el.dataset.c})`)
  for (const el of inner.querySelectorAll("[data-w]")) el.style.width = `${el.dataset.w}%`
  const next = inner.querySelector(".list")
  lastSignature = signature
  lastView = open
  sizeCard()
  if (next) {
    const edge = () => card.classList.toggle("scrolled", next.scrollTop > 0.5)
    next.scrollTop = scroll; edge()
    next.addEventListener("scroll", edge, { passive: true })
  }
  spinRefresh()
  if (focused) { const again = [...inner.querySelectorAll("button,[tabindex]")].find((el) => (el.dataset.act || el.dataset.view || el.id || "") + (el.dataset.id || "") === focused); if (again) again.focus({ preventScroll: true }) }
}

// The card is as tall as its content, up to the room there is; then only the list scrolls. CSS animates
// between heights, so opening, switching view and live updates all move the same way, and can be interrupted.
const CARD_UNDER = 14 // tucked beneath the strip
function sizeCard() {
  if (!open || card.hidden) return
  const list = inner.querySelector(".list"), menu = inner.querySelector(".menu")
  const most = room + CARD_UNDER
  // A short card still has to hold its open menu.
  const least = menu ? menu.offsetTop + menu.offsetHeight + 10 + (direction === "up" ? CARD_UNDER : 0) : 0
  inner.style.minHeight = least ? `${Math.min(least, most)}px` : ""
  if (list && room > 0) list.style.maxHeight = `${Math.max(60, most - (inner.offsetHeight - list.offsetHeight))}px`
  if (card.classList.contains("shown")) card.style.height = `${Math.min(inner.offsetHeight, most)}px`
}

const later = (fn, ms) => setTimeout(fn, REDUCED.matches ? 0 : ms)
const hasRoom = () => window.innerHeight >= $("bar").offsetHeight + 24 + room - 1
// Unfold only once the window really has the room, so no frame shows a cut-off card.
function reveal(force) {
  if (!revealing || !open || !(force || hasRoom())) return
  clearTimeout(revealing); revealing = 0
  card.classList.add("shown")
  sizeCard()
}

function setOpen(next) {
  if (next === open) next = ""
  const was = open
  menuOpen = false
  if (!next) {
    if (!was) return
    open = ""
    clearTimeout(revealing); revealing = 0
    syncExpanded()
    card.classList.remove("shown")
    card.style.height = "0px"
    clearTimeout(closing)
    closing = later(finishClose, 200)
    if (was === "priority") renderBar()
    return
  }
  clearTimeout(closing); closing = 0
  open = next
  bidderOrder = null
  lastSignature = ""
  syncExpanded()
  if (open === "priority" && state.data) acknowledged = state.data.priority.urgent // the person has now looked at them
  if (card.hidden) { card.hidden = false; card.style.height = "0px" }
  renderPanel()
  if (was) { const list = inner.querySelector(".list"); if (list) list.classList.add("arrive") }
  else {
    void card.offsetHeight // the folded state is the start of the animation, also when unfolding again mid-fold
    clearTimeout(revealing)
    revealing = setTimeout(() => reveal(true), 150) // never wait on a resize that does not come
    api.panel({ open: true })
    reveal()
  }
  if (open === "priority" || was === "priority") renderBar()
  api.refreshIfStale()
}
const foldCard = () => { if (open) setOpen("") }
function finishClose() {
  closing = 0
  card.hidden = true
  card.classList.remove("scrolled")
  inner.innerHTML = ""
  lastSignature = lastView = ""
  api.panel({ open: false })
}
// One turn of the refresh arrow for every press, however quickly the answer comes.
function spinRefresh() {
  const left = spinUntil - performance.now(), icon = inner.querySelector(".refresh svg")
  if (left > 0 && icon && !REDUCED.matches) icon.animate([{ transform: `rotate(${360 - (left / 700) * 360}deg)` }, { transform: "rotate(360deg)" }], { duration: left, easing: "ease-out" })
}
function syncExpanded() {
  shell.dataset.panel = open
  for (const el of document.querySelectorAll(".strip [data-panel]")) el.setAttribute("aria-expanded", String(el === $("expand") ? !!open : el.dataset.panel === open))
  chevron()
}
function chevron() {
  const expanded = !!open // it folds whatever is open; the card's own menu switches views
  const down = (direction === "down") !== expanded
  document.querySelector(".chev").setAttribute("d", down ? CHEVRON.down : CHEVRON.up)
  $("expand").setAttribute("aria-label", expanded ? "Fold the card away" : "Show overview")
  $("expand").title = expanded ? "Fold away (Esc)" : "Overview"
}

function tuck(on) {
  if (on) foldCard()
  api.tuck(on)
}

/* ---------- interaction ---------- */
document.addEventListener("click", (event) => {
  if (dragged) { dragged = false; event.preventDefault(); return }
  const target = event.target.closest("[data-view],[data-panel],[data-act],#brand,#more,#view")
  if (!target) { if (menuOpen) { menuOpen = false; renderPanel() } return }
  if (target.id === "brand") return tuck(!compact())
  if (target.id === "view") { menuOpen = !menuOpen; renderPanel(); if (menuOpen && event.detail === 0) { const first = inner.querySelector(".menu [aria-checked=true]"); if (first) first.focus() } return }
  if (target.id === "more") { const r = target.getBoundingClientRect(); return api.menu({ x: Math.round(r.left), y: Math.round(r.bottom) }) }
  if (target.dataset.view) { const v = target.dataset.view; menuOpen = false; if (v !== open) setOpen(v); else renderPanel(); if (event.detail === 0 && $("view")) $("view").focus(); return }
  if (target.dataset.act) return act(target, event)
  if (target.dataset.panel) { opener = target; return setOpen(target.id === "expand" && open ? "" : target.dataset.panel) }
})
function act(target, event) {
  const id = Number(target.dataset.id) || null
  switch (target.dataset.act) {
    case "home": return api.open({ kind: "home" })
    case "bidders": return api.open({ kind: "bidders" })
    case "triage": return api.open({ kind: "triage" })
    case "calendar": return api.open({ kind: "calendar" })
    case "sourcing": return api.open({ kind: "sourcing" })
    case "message": return id && api.open({ kind: "message", id })
    case "event": { if (event.target.closest("[data-act=join]")) return; return api.open(id ? { kind: "event", id } : { kind: "calendar" }) }
    case "join": return id && api.join(id)
    case "refresh": spinUntil = performance.now() + 700; spinRefresh(); return api.refresh()
    case "options": { menuOpen = false; renderPanel(); const r = $("more").getBoundingClientRect(); return api.menu({ x: Math.round(r.left), y: Math.round(r.bottom) }) }
    case "priority": return open !== "priority" && setOpen("priority")
    case "apps": return open !== "apps" && setOpen("apps")
  }
}
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (menuOpen) { event.preventDefault(); menuOpen = false; renderPanel(); $("view") && $("view").focus(); return }
    if (open) { event.preventDefault(); setOpen(open); (opener || $("expand")).focus(); return }
  }
  if ((event.key === "Enter" || event.key === " ") && event.target.matches("[role=button][data-act]")) { event.preventDefault(); event.target.click() }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const items = [...inner.querySelectorAll(menuOpen ? ".menu button" : ".list button, .list [role=button]")]
    const i = items.indexOf(document.activeElement)
    if (items.length && (i >= 0 || menuOpen)) { event.preventDefault(); items[(i + (event.key === "ArrowDown" ? 1 : items.length - 1) + items.length) % items.length].focus() }
  }
  if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
    const items = [...document.querySelectorAll(".strip button")].filter((el) => !el.hidden && el.offsetParent !== null)
    const i = items.indexOf(document.activeElement)
    if (i >= 0) { event.preventDefault(); items[(i + (event.key === "ArrowRight" ? 1 : items.length - 1)) % items.length].focus() }
  }
})
document.addEventListener("contextmenu", (event) => { event.preventDefault(); api.menu({ x: event.clientX, y: event.clientY }) })

// Everything transparent (the shadow's margin, and the room kept for the card) lets clicks through to
// whatever is behind, as in Pebble. That is also where it rests while the pointer is elsewhere.
let through = null, inside = false
const solid = (el) => !!(el && el.closest && el.closest(".pill,.ring,.lines,.round,.reviews,.card"))
function setThrough(next) { if (next !== through) { through = next; api.passThrough(next) } }
const rest = () => { if (!inside && !press) setThrough(window.innerHeight > $("bar").offsetHeight + 24 || compact()) }
document.addEventListener("mousemove", (event) => {
  inside = true
  if (!press) setThrough(!solid(event.target))
})
document.documentElement.addEventListener("mouseleave", () => { inside = false; rest() })

// Drag from anywhere on the strip; a movement over 4 px is a drag, anything less is a click.
let press = null, dragged = false
$("bar").addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return
  // No pointer capture yet: capturing on press retargets the click to the strip, so no button would work.
  press = { x: event.screenX, y: event.screenY, moving: false, id: event.pointerId }
})
$("bar").addEventListener("pointermove", (event) => {
  if (!press) return
  const dx = event.screenX - press.x, dy = event.screenY - press.y
  if (!press.moving) {
    if (Math.hypot(dx, dy) < 4) return
    press.moving = true; dragged = true
    try { $("bar").setPointerCapture(press.id) } catch { /* pointer already gone */ }
    stopGlide()
    foldCard()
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

new ResizeObserver(sizeCard).observe(inner)
window.addEventListener("resize", () => { reveal(); rest() })
$("bar").addEventListener("transitionend", (event) => { if (event.target === $("bar")) fitTitle() })
function keepFresh() {
  clearInterval(housekeeping)
  if (document.hidden) return
  // Ages ("3m ago"), the ring and the stale warning only need a slow clock.
  housekeeping = setInterval(() => { renderBar(); if (open) renderPanel() }, 15000)
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) { renderBar(); renderPanel() } else clearTimeout(timer); keepFresh() })
keepFresh()

/* ---------- from the main process ---------- */
api.onState((next) => {
  const wasCompact = compact()
  state = { ...state, ...next }
  if (state.data && state.data.priority.urgent < acknowledged) acknowledged = state.data.priority.urgent
  if (!state.data || state.session !== "ok") { acknowledged = 0; if (!state.data) bidderOrder = null }
  if (compact()) foldCard()
  renderBar()
  if (open) renderPanel()
  if (wasCompact !== compact()) requestAnimationFrame(fitTitle)
})
api.onLayout((layout) => {
  const flipped = layout.direction !== direction, turned = layout.align !== align
  direction = layout.direction; room = layout.room
  dock = layout.dock; align = layout.align
  shell.dataset.direction = direction
  shell.dataset.dock = dock
  shell.dataset.align = align
  shell.dataset.mode = layout.mode
  if (flipped) chevron()
  if (turned && shell.classList.contains("ready") && !REDUCED.matches) {
    shell.classList.remove("turned"); void shell.offsetWidth; shell.classList.add("turned")
    setTimeout(() => shell.classList.remove("turned"), 220)
  }
  // Placed for the first time without moving there; from then on changes glide.
  if (!shell.classList.contains("ready")) { void shell.offsetWidth; shell.classList.add("ready") }
  sizeCard()
  reveal()
  rest()
  requestAnimationFrame(fitTitle)
})
api.onCollapse(() => { if (!state.settings.pinPanel) foldCard() })
api.onCommand((command) => {
  if (command === "toggle-overview") { if (compact()) tuck(false); else setOpen("overview") }
})
drawRing(0)
chevron()
api.ready()
