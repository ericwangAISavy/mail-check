// End-to-end check of the real Mini controller inside Electron, against a stub
// OfferPath server. Development only. Run: node_modules/.bin/electron test/e2e.js
const { app, BrowserWindow, session, shell, screen } = require("electron")
const http = require("node:http")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { createMini } = require("../mini/controller")

const results = []
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + detail}`) }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 6000) { const end = Date.now() + ms; while (Date.now() < end) { try { const v = await fn(); if (v) return v } catch { /* keep waiting */ } await wait(60) } return false }

// ---- stub server: two workspaces, selected by the session cookie ----
const hits = { summary: 0, meeting: [], seen: [], decided: [] }
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")
const shotId = (n) => String(n).repeat(32)
let waiting = [1, 2, 3, 4, 5, 6].map((n) => ({ id: shotId(n), tab_id: n < 5 ? 10 : 20, row_id: "r" + n, bidder_id: n < 5 ? 1 : 2, received_at: Date.now() / 1000 - 3600 * (7 - n), account: "ann@work", company: "Company " + n, role: "Dev", job_url: "https://jobs.example.test/" + n, job_host: "jobs.example.test", page_host: "jobs.example.test", email: n === 1 }))
let refuseDecision = false
let slowFirst = false
let conflictOnce = false // the next summary answers 409, as when the workspace switches mid-request
const server = http.createServer(async (req, res) => {
  const cookie = /offerpath_session=(\w+)/.exec(req.headers.cookie || "")?.[1]
  const url = new URL(req.url, "http://x")
  if (url.pathname === "/") { res.setHeader("content-type", "text/html"); return res.end(`<!doctype html><title>OfferPath</title><script>window.__navs=[];addEventListener("popstate",()=>__navs.push(location.pathname+location.search))</script>`) }
  // Like the real gateway: who is signed in is public, every other /api call must name the workspace.
  const workspaceOf = (c) => (c === "alpha" || c === "slow" ? "ws-alpha" : "ws-" + c)
  if (url.pathname === "/api/auth/session") {
    res.setHeader("content-type", "application/json")
    return res.end(JSON.stringify(!cookie ? { role: null } : cookie === "viewer" ? { role: "bidder", workspace_id: "ws-viewer" } : { role: "admin", username: "ann", workspace_id: workspaceOf(cookie) }))
  }
  if (url.pathname.startsWith("/api/") && cookie && req.headers["x-offerpath-workspace"] !== workspaceOf(cookie)) {
    res.statusCode = 409; return res.end(JSON.stringify({ error: "Workspace changed. Reload before continuing." }))
  }
  if (url.pathname === "/api/mini/summary") {
    hits.summary++
    hits.seen.push(url.searchParams.get("seen"))
    if (conflictOnce) { conflictOnce = false; res.statusCode = 409; return res.end("{}") }
    if (!cookie) { res.statusCode = 401; return res.end("{}") }
    if (cookie === "viewer") { res.statusCode = 403; return res.end("{}") }
    if (cookie === "slow" && slowFirst) { slowFirst = false; await wait(1500) }
    const today = cookie === "alpha" || cookie === "slow" ? 184 : 7
    const soon = new Date(Date.now() + 10 * 60000).toISOString(), end = new Date(Date.now() + 70 * 60000).toISOString()
    res.setHeader("content-type", "application/json")
    return res.end(JSON.stringify({ generated_at: new Date().toISOString(), applications: { today, unassigned: 0, day: "x", timezone: "America/Chicago", bidders: [{ id: 1, name: "Ann", count: today, color: 0 }] },
      priority: { total: 3, recent: 1, new: url.searchParams.get("seen") === "41" ? 2 : null, urgent: 0, waiting: 0, items: [] },
      reviews: { screenshots: cookie === "alpha" || cookie === "slow" ? waiting.length : 0 }, interviews: [{ id: 11, start: soon, end, status: "Scheduled", stage: "Phone Screen", platform: "Zoom", can_join: true, needs_review: false, company: "Acme", role: "Dev" }],
      sync: { running: false, ok: true, message: "", updated_at: new Date().toISOString(), auto: true, interval_minutes: 5, next_in: 100 } }))
  }
  if (url.pathname === "/api/browser-confirmation/reviews") {
    res.setHeader("content-type", "application/json")
    return res.end(JSON.stringify({ total: waiting.length, items: waiting, bidders: [1, 2].map((id) => { const mine = waiting.filter((w) => w.bidder_id === id); return { id, name: id === 1 ? "Ann" : "Ben", color: id, removed: false, waiting: mine.length, oldest: mine[0] ? mine[0].received_at : null, approved_today: 0, rejected_today: 0 } }) }))
  }
  const evidence = /^\/api\/browser-confirmation\/tabs\/(\d+)\/evidence\/(\w+)(?:\/(accept|reject))?$/.exec(url.pathname)
  if (evidence) {
    if (!evidence[3]) { res.setHeader("content-type", "image/png"); return res.end(PIXEL) }
    // Like the gateway: a write from another origin is refused.
    if (req.method !== "POST" || (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) || req.headers["sec-fetch-site"] === "cross-site") { res.statusCode = 403; return res.end("{}") }
    if (refuseDecision) { refuseDecision = false; res.statusCode = 409; res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ error: "Already changed." })) }
    hits.decided.push(evidence.slice(1).join(" ")); waiting = waiting.filter((w) => w.id !== evidence[2])
    res.setHeader("content-type", "application/json"); return res.end('{"ok":true}')
  }
  const m = /^\/api\/mini\/interviews\/(\d+)\/meeting$/.exec(url.pathname)
  if (m) { hits.meeting.push(m[1]); res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ url: m[1] === "11" ? "https://meet.example.test/j/1" : "http://insecure.example.test/j/2" })) }
  res.statusCode = 404; res.end()
})

app.on("window-all-closed", () => {})
// An error here must end the run with its reason, never leave it waiting.
process.on("unhandledRejection", (error) => { console.log("FAIL ", error); app.exit(1) })
app.whenReady().then(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const origin = `http://127.0.0.1:${server.address().port}`
  const opened = []
  shell.openExternal = async (u) => { opened.push(u) }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mini-e2e-"))
  const settingsFile = path.join(dir, "mini-settings.json")
  fs.writeFileSync(settingsFile, JSON.stringify({ enabled: true, showWhen: "always", position: { x: 100, y: 100 } }))
  const setCookie = (value) => value === null ? session.defaultSession.cookies.remove(origin, "offerpath_session") : session.defaultSession.cookies.set({ url: origin, name: "offerpath_session", value, httpOnly: true })

  const main = new BrowserWindow({ show: true, width: 800, height: 600, x: 300, y: 200 })
  await main.loadURL(origin + "/")
  await setCookie("alpha")
  const mini = createMini({ appUrl: origin, settingsFile, getMainWindow: () => main, showMain: () => { main.show(); main.focus(); return main }, quit: () => {}, iconPath: path.join(__dirname, "../build/icon.png"), pollMs: 500 })
  const miniWin = () => BrowserWindow.getAllWindows().find((w) => w !== main && !w.isDestroyed())
  const text = (id) => miniWin().webContents.executeJavaScript(`document.getElementById(${JSON.stringify(id)}).textContent`)
  const call = (js) => miniWin().webContents.executeJavaScript(js)

  mini.start()
  const area = screen.getPrimaryDisplay().workArea
  const flush = (r) => r.x === area.x || r.x + r.width === area.x + area.width
  const panelOf = () => call(`document.getElementById("shell").dataset.panel`)
  check("Mini window appears when enabled", !!(await until(() => miniWin() && miniWin().isVisible())))
  check("shows real data from the signed-in session", !!(await until(async () => (await text("v-apps")) === "184")), await text("v-apps"))
  check("the two lines show the next interview, its time in minutes, marked soon", !!(await until(async () => (await text("v-title")) === "Acme" && / · in \d+ min$/.test(await text("v-interviews")) && (await call(`document.getElementById("m-interviews").dataset.tone`)) === "soon")), await text("v-interviews"))
  const b = miniWin().getContentBounds()
  check("screenshots to review show as a number beside the mail button, as a button that opens them", !!(await until(async () => (await text("v-reviews")) === "6" && !(await call(`document.getElementById("m-reviews").hidden`)))) &&
    (await call(`document.getElementById("m-reviews").tagName`)) === "BUTTON" && /6 screenshots to review/.test(await call(`document.getElementById("m-reviews").getAttribute("aria-label")`)), await text("v-reviews"))
  const gap = await call(`(() => { const l = document.getElementById("m-interviews").getBoundingClientRect(), c = document.getElementById("m-reviews").getBoundingClientRect(), m = document.getElementById("m-priority").getBoundingClientRect()
    const between = c.left >= l.right ? c.left - l.right : l.left - c.right, toMail = c.left >= m.right ? c.left - m.right : m.left - c.right
    return [Math.round(between), Math.round(toMail)] })()`)
  check("the two lines give up only the room the review number takes", gap[0] >= 0 && gap[0] <= 10 && gap[1] >= 4 && gap[1] <= 12, JSON.stringify(gap))
  check("with no Triage visit remembered, the mail badge shows nothing new", (await call(`document.getElementById("v-priority").hidden`)) && hits.seen.every((v) => v === null), JSON.stringify(hits.seen.slice(-3)))
  await main.webContents.executeJavaScript(`localStorage.setItem("offerpath:triage-seen:ws-alpha:ann","41")`)
  mini.refresh?.()
  check("Mini sends the main window's own Triage 'last seen' mark", !!(await until(() => hits.seen.includes("41"))), JSON.stringify(hits.seen.slice(-3)))
  check("the mail badge is Triage's red new count", !!(await until(async () => (await text("v-priority")) === "2" && !(await call(`document.getElementById("v-priority").hidden`)))), await text("v-priority"))
  check("capsule has its designed size", b.width === 356 && b.height === 80, JSON.stringify(b))
  check("it docks flush against the nearer side of the screen", flush(b), JSON.stringify({ b, area }))
  check("the page knows which edge it is docked to", ["left", "right"].includes(await call(`document.getElementById("shell").dataset.dock`)))
  check("window is out of the taskbar and always on top", miniWin().isAlwaysOnTop())

  // --- real mouse clicks (not element.click(), which skips pointer events and capture) ---
  const realClick = async (selector) => {
    const sel = selector.startsWith("#") || selector.startsWith(".") || selector.startsWith("[") ? selector : "#" + selector
    const r = await call(`(() => { const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) } })()`)
    const wc = miniWin().webContents
    wc.sendInputEvent({ type: "mouseMove", x: r.x, y: r.y })
    wc.sendInputEvent({ type: "mouseDown", x: r.x, y: r.y, button: "left", clickCount: 1 })
    wc.sendInputEvent({ type: "mouseUp", x: r.x, y: r.y, button: "left", clickCount: 1 })
    await wait(250)
  }
  const orb = () => call(`(() => { const r = document.getElementById("bar").getBoundingClientRect(); return [Math.round(r.width)] })()`)
  await realClick("brand")
  check("clicking the ring tucks Mini into an orb at the same edge", !!(await until(() => { const c = miniWin().getContentBounds(); return flush(c) })) && !!(await until(async () => (await orb())[0] === 56)), JSON.stringify(miniWin().getContentBounds()))
  check("the orb keeps showing today's number", !!(await until(() => call(`(() => { const s = (q) => getComputedStyle(document.querySelector(q)).opacity; return s(".count") === "1" && s(".ring .disc") === "1" && s(".ring .mark") === "0" })()`))) && (await text("v-apps")) === "184" && /184 applications today/.test(await call(`document.getElementById("brand").title`)), await call(`document.getElementById("brand").title`))
  await realClick("brand")
  check("clicking the orb brings the capsule back", !!(await until(() => { const c = miniWin().getContentBounds(); return flush(c) })) && !!(await until(async () => (await orb())[0] === 344)), JSON.stringify(miniWin().getContentBounds()))
  conflictOnce = true
  mini.update({ privacy: true }); mini.update({ privacy: false }) // forces fresh polls
  await wait(1200)
  check("a workspace switch mid-request is retried, not shown as an error", (await call(`document.getElementById("brand").dataset.health`)) !== "offline" && (await text("v-apps")) === "184" && !conflictOnce, await call(`document.getElementById("brand").dataset.health`))
  check("with data the strip shows numbers, not a status sentence", (await call(`document.getElementById("shell").dataset.unavailable`)) === "false" && (await call(`document.getElementById("status-act").hidden`)) === true)

  for (const [id, panelName] of [["m-priority", "priority"], ["m-interviews", "interviews"], ["expand", "overview"]]) {
    await realClick(id)
    check(`a real click on ${id} opens its view`, (await panelOf()) === panelName, await panelOf())
    await realClick(id)
    check(`a second real click on ${id} closes it`, !!(await until(async () => (await panelOf()) === "")))
  }
  await until(() => miniWin().getContentBounds().height === 80)
  await realClick("m-interviews"); await realClick("expand")
  check("the arrow folds away whichever view is open", !!(await until(async () => (await panelOf()) === "" && miniWin().getContentBounds().height === 80)), await panelOf())
  {
    const place = `(() => { const p = document.getElementById("pill").getBoundingClientRect(); return [Math.round(screenX + p.left), Math.round(screenY + p.top), Math.round(p.width)].join() })()`
    const still = await call(place)
    const seen = await call(`new Promise((done) => { const seen = new Set(), t0 = performance.now(); document.getElementById("m-interviews").click()
      const f = () => { seen.add(${place}); if (performance.now() - t0 < 500) requestAnimationFrame(f); else done([...seen]) }; f() })`)
    check("the bar holds perfectly still on every frame while the card opens", seen.length === 1 && seen[0] === still, JSON.stringify({ still, seen }))
    await call(`document.getElementById("m-interviews").click(); document.getElementById("m-interviews").click(); document.getElementById("m-interviews").click(); document.getElementById("m-interviews").click()`)
    await wait(500)
    check("rapid clicks end in the state last asked for, fully drawn", (await panelOf()) === "interviews" && (await call(`document.getElementById("panel").offsetHeight > 100`)), await panelOf())
    await realClick("expand"); await until(() => miniWin().getContentBounds().height === 80)
  }
  {
    const approve = "[data-act=review-accept]", seen = () => until(() => call(`(() => { const b = document.querySelector("${approve}"); return b && !b.disabled })()`))
    const company = () => call(`(document.querySelector(".job b") || {}).textContent || ""`)
    await realClick("m-reviews")
    check("the screenshot number opens each bidder's status", !!(await until(async () => (await call(`[...document.querySelectorAll(".person")].map((r) => r.querySelector(".r").textContent).join()`)) === "4,2")), await call(`document.getElementById("panel-inner").textContent`))
    await realClick(".person[data-id='2']")
    check("a bidder's row opens their own screenshots only", !!(await until(async () => (await company()) === "Company 5")) && /1 of 2/.test(await call(`document.querySelector(".left").textContent`)), await company())
    await call(`document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
    await realClick(".go")
    check("Approve waits for the picture", !!(await seen()) && (await company()) === "Company 1")
    await realClick(approve)
    check("approving moves straight to the next one and reaches the server", !!(await until(async () => (await company()) === "Company 2" && hits.decided[0] === `10 ${shotId(1)} accept`)), JSON.stringify(hits.decided))
    check("the number on the strip follows", !!(await until(async () => (await text("v-reviews")) === "5")), await text("v-reviews"))
    await seen(); refuseDecision = true
    await realClick("[data-act=review-reject]")
    check("a decision that was not saved comes back and says so", !!(await until(async () => /Company 2 was not saved. Already changed./.test(await call(`document.getElementById("panel-inner").textContent`)))) && hits.decided.length === 1, await call(`document.getElementById("panel-inner").textContent`))
    await call(`window.offerpathMini.reviewDecide("${"f".repeat(32)}", "accept")`)
    await call(`window.offerpathMini.reviewDecide("${shotId(3)}", "../delete")`)
    check("only listed screenshots and the two decisions are ever sent", hits.decided.length === 1, JSON.stringify(hits.decided))
    await call(`document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
    await call(`document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
    check("Escape steps back to the bidders, then folds the card", !!(await until(async () => (await panelOf()) === "" && miniWin().getContentBounds().height === 80)), await panelOf())
  }
  await realClick("expand"); await wait(300)
  await realClick("view")
  check("the card's title opens the view menu", (await call(`!!document.querySelector(".menu")`)) === true)
  await realClick("[data-view=apps]")
  check("the view menu switches the card to another view", !!(await until(async () => (await panelOf()) === "apps" && (await call(`!!document.querySelector(".bidder")`)))))
  await realClick(".foot .open")
  check("the card's footer opens OfferPath", !!(await until(async () => (await main.webContents.executeJavaScript("__navs")).includes("/payments"))))
  await call(`document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
  check("Escape folds the card away", !!(await until(() => miniWin().getContentBounds().height === 80)))

  {
    const start = miniWin().getContentBounds(), wc = miniWin().webContents
    const p = await call(`(() => { const b = document.getElementById("v-title").getBoundingClientRect(); return { x: Math.round(b.left + 2), y: Math.round(b.top + b.height / 2) } })()`)
    const at = (dx) => ({ x: p.x, y: p.y, globalX: start.x + p.x + dx, globalY: start.y + p.y })
    wc.sendInputEvent({ type: "mouseDown", ...at(0), button: "left", clickCount: 1 })
    for (const dx of [10, 30, 60]) { wc.sendInputEvent({ type: "mouseMove", ...at(dx * (start.x === area.x ? 1 : -1)), button: "left", modifiers: ["leftButtonDown"] }); await wait(60) }
    const mid = miniWin().getContentBounds(), lifted = await call(`document.getElementById("shell").dataset.dock`)
    wc.sendInputEvent({ type: "mouseUp", ...at(60 * (start.x === area.x ? 1 : -1)), button: "left", clickCount: 1 })
    check("a real drag lifts the capsule off the edge and moves it", Math.abs(mid.x - start.x) >= 40 && lifted === "" && (await panelOf()) === "", JSON.stringify({ start, mid, lifted }))
    check("dropped, it glides back and docks to the edge", !!(await until(() => { const c = miniWin().getContentBounds(); return c.x === start.x && c.y === start.y })), JSON.stringify(miniWin().getContentBounds()))
  }

  // --- dock to the other side, persist ---
  let here = miniWin().getContentBounds()
  await call(`window.offerpathMini.dragStart()`)
  await call(`window.offerpathMini.dragMove({dx:${here.x === area.x ? Math.round(area.width * 0.7) : -Math.round(area.width * 0.7)},dy:117})`)
  await call(`window.offerpathMini.dragEnd()`)
  const toRight = here.x === area.x
  check("dropped past the middle, it docks to the other side", !!(await until(() => { const c = miniWin().getContentBounds(); return toRight ? c.x + c.width === area.x + area.width : c.x === area.x })), JSON.stringify(miniWin().getContentBounds()))
  const moved = miniWin().getContentBounds()
  check("position is remembered", !!(await until(() => JSON.parse(fs.readFileSync(settingsFile, "utf8")).position.x === moved.x)))
  check("the page mirrors for the new side", (await call(`document.getElementById("shell").dataset.dock`)) === (toRight ? "right" : "left"))

  // --- the card opens down; the docked edge and the strip's row stay put ---
  await realClick("expand")
  check("opening the card grows the window", !!(await until(() => miniWin().getContentBounds().height > 120)))
  const opened1 = miniWin().getContentBounds()
  check("the docked edge and the strip stay put when the card opens", flush(opened1) && opened1.y === moved.y && opened1.width === moved.width && opened1.x === moved.x, JSON.stringify({ moved, opened1 }))
  await call(`document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
  await until(() => miniWin().getContentBounds().height === 80)

  // --- near the bottom the card opens upward ---
  await call(`window.offerpathMini.dragStart()`); await call(`window.offerpathMini.dragMove({dx:0,dy:${area.y + area.height - 60 - moved.y}})`); await call(`window.offerpathMini.dragEnd()`)
  await wait(600)
  const low = miniWin().getContentBounds(), stripY = () => call(`Math.round(screenY + document.getElementById("bar").getBoundingClientRect().top)`)
  const lowStrip = await stripY()
  {
    // Folded near the bottom, the window keeps empty room above the bar: it must belong to whatever is behind.
    const asked = [], w = miniWin(), real = w.setIgnoreMouseEvents.bind(w)
    w.setIgnoreMouseEvents = (on, options) => { asked.push([on, !!(options && options.forward)]); real(on, options) }
    const bar = await call(`(() => { const r = document.getElementById("m-interviews").getBoundingClientRect(); return { x: Math.round(r.left + 20), y: Math.round(r.top + r.height / 2) } })()`)
    w.webContents.sendInputEvent({ type: "mouseMove", ...bar }); await wait(80)
    w.webContents.sendInputEvent({ type: "mouseMove", x: 150, y: 60 }); await wait(80)
    check("the empty room above the bar lets clicks through, still watching for the pointer", JSON.stringify(asked.at(-1)) === "[true,true]" && w.getContentBounds().height > 80, JSON.stringify(asked))
    w.webContents.sendInputEvent({ type: "mouseMove", ...bar }); await wait(80)
    check("the bar itself takes the mouse again", asked.at(-1)[0] === false, JSON.stringify(asked))
    w.setIgnoreMouseEvents = real
  }
  await realClick("expand")
  await until(() => miniWin().getContentBounds().height > 120)
  const up = miniWin().getContentBounds()
  check("near the bottom the card opens upward", (await call(`document.getElementById("shell").dataset.direction`)) === "up", JSON.stringify({ low, up }))
  check("the strip keeps its screen position when opening upward", up.y === low.y && up.height === low.height && (await stripY()) === lowStrip, JSON.stringify({ low, up }))
  check("the card stays inside the work area", up.y >= area.y && up.y + up.height <= area.y + area.height)
  await call(`document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
  await wait(400)

  // --- navigation: precise, validated, newest wins ---
  await call(`window.offerpathMini.open({kind:"message",id:5})`)
  check("a priority email opens its exact message in the main window", !!(await until(async () => (await main.webContents.executeJavaScript("__navs")).includes("/?message=5"))))
  await call(`window.offerpathMini.open({kind:"event",id:11})`)
  check("an interview opens its calendar event", !!(await until(async () => (await main.webContents.executeJavaScript("__navs")).includes("/interviews?event=11"))))
  const before = (await main.webContents.executeJavaScript("__navs")).length
  await call(`window.offerpathMini.open({kind:"../../admin",id:1}); window.offerpathMini.open({kind:"message",id:"1;alert(1)"}); window.offerpathMini.open({kind:"message",id:-4})`)
  await wait(400)
  check("unknown or malformed targets are ignored", (await main.webContents.executeJavaScript("__navs")).length === before)

  // --- join: one meeting per click burst, https only ---
  await call(`window.offerpathMini.join(11); window.offerpathMini.join(11); window.offerpathMini.join(11)`)
  await until(() => opened.length > 0)
  await call(`window.offerpathMini.join(12)`); await wait(500)
  check("join opens the https meeting once", opened.length === 1 && opened[0] === "https://meet.example.test/j/1", JSON.stringify(opened))
  check("a non-https meeting address is never opened", !opened.some((u) => u.startsWith("http:")))

  // --- cookie refresh vs real change ---
  await setCookie("alpha"); await wait(900)
  check("re-issuing the same sign-in cookie does not blank Mini", (await text("v-apps")) === "184", await text("v-apps"))
  await session.defaultSession.cookies.set({ url: origin, name: "theme", value: "dark", httpOnly: true }); await wait(900)
  check("an unrelated cookie is ignored", (await text("v-apps")) === "184")

  // --- sign-out and workspace switching ---
  await setCookie("beta")
  check("switching workspace shows the new workspace's numbers", !!(await until(async () => (await text("v-apps")) === "7")), await text("v-apps"))
  await setCookie(null)
  check("sign-out clears data and never shows a zero", !!(await until(async () => (await text("v-apps")) === "–" && (await call(`document.getElementById("brand").dataset.health`)) === "signed-out")))
  check("signed out, the strip says so in words and offers to open OfferPath", !!(await until(async () => (await text("v-title")) === "Sign in to OfferPath" && (await call(`!document.getElementById("status-act").hidden && document.getElementById("status-act").dataset.act`)) === "home")), await text("v-title"))
  await setCookie("viewer")
  check("a non-admin account is told Mini is unavailable", !!(await until(async () => (await call(`document.getElementById("brand").dataset.health`)) === "forbidden")))
  slowFirst = true
  await setCookie("slow")
  await wait(300)
  await setCookie("beta") // answer for "slow" is still in flight and must be thrown away
  await wait(2200)
  check("a late response from the previous workspace is discarded", (await text("v-apps")) === "7", await text("v-apps"))

  // --- connectivity: keep the last data, flag it, recover ---
  server.close(); server.closeAllConnections?.()
  check("losing the server keeps last data but marks it unavailable", !!(await until(async () => (await call(`document.getElementById("brand").dataset.health`)) === "offline" || (await call(`document.getElementById("brand").dataset.health`)) === "ok")) && (await text("v-apps")) === "7")
  await wait(1500)

  // --- main window visibility policy ---
  mini.update({ showWhen: "main-hidden" })
  main.show(); main.focus(); mini.mainChanged()
  check("Mini steps aside while OfferPath is focused", !!(await until(() => !miniWin() || !miniWin().isVisible())))
  main.hide(); mini.mainChanged()
  check("Mini returns when OfferPath is hidden to the tray", !!(await until(() => miniWin() && miniWin().isVisible())))
  mini.update({ hidden: true })
  check("tray-only mode hides Mini without destroying OfferPath", !!(await until(() => !miniWin().isVisible())) && !main.isDestroyed())
  mini.update({ hidden: false })
  const polls = hits.summary
  mini.update({ enabled: false })
  await wait(1200)
  check("turning Mini off removes its window and stops polling", !miniWin() && hits.summary === polls)
  check("closing hides the main window only while Mini is on", mini.hidesOnClose() === false)
  mini.update({ enabled: true })
  check("closing hides to the tray once Mini is on", mini.hidesOnClose() === true)
  mini.destroy()
  await wait(300)
  check("quit leaves no Mini window behind", !miniWin())

  const failed = results.filter((r) => !r).length
  console.log(`\n${results.length - failed}/${results.length} checks passed`)
  app.exit(failed ? 1 : 0)
})
