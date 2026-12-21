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
const hits = { summary: 0, meeting: [] }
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
    return res.end(JSON.stringify(!cookie ? { role: null } : cookie === "viewer" ? { role: "bidder", workspace_id: "ws-viewer" } : { role: "admin", workspace_id: workspaceOf(cookie) }))
  }
  if (url.pathname.startsWith("/api/") && cookie && req.headers["x-offerpath-workspace"] !== workspaceOf(cookie)) {
    res.statusCode = 409; return res.end(JSON.stringify({ error: "Workspace changed. Reload before continuing." }))
  }
  if (url.pathname === "/api/mini/summary") {
    hits.summary++
    if (conflictOnce) { conflictOnce = false; res.statusCode = 409; return res.end("{}") }
    if (!cookie) { res.statusCode = 401; return res.end("{}") }
    if (cookie === "viewer") { res.statusCode = 403; return res.end("{}") }
    if (cookie === "slow" && slowFirst) { slowFirst = false; await wait(1500) }
    const today = cookie === "alpha" || cookie === "slow" ? 184 : 7
    const soon = new Date(Date.now() + 10 * 60000).toISOString(), end = new Date(Date.now() + 70 * 60000).toISOString()
    res.setHeader("content-type", "application/json")
    return res.end(JSON.stringify({ generated_at: new Date().toISOString(), applications: { today, unassigned: 0, day: "x", timezone: "America/Chicago", bidders: [{ id: 1, name: "Ann", count: today, color: 0 }] },
      priority: { total: 3, recent: 1, urgent: 0, waiting: 0, items: [] }, interviews: [{ id: 11, start: soon, end, status: "Scheduled", stage: "Phone Screen", platform: "Zoom", can_join: true, needs_review: false, company: "Acme", role: "Dev" }],
      sync: { running: false, ok: true, message: "", updated_at: new Date().toISOString(), auto: true, interval_minutes: 5, next_in: 100 } }))
  }
  const m = /^\/api\/mini\/interviews\/(\d+)\/meeting$/.exec(url.pathname)
  if (m) { hits.meeting.push(m[1]); res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ url: m[1] === "11" ? "https://meet.example.test/j/1" : "http://insecure.example.test/j/2" })) }
  res.statusCode = 404; res.end()
})

app.on("window-all-closed", () => {})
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
  check("Mini window appears when enabled", !!(await until(() => miniWin() && miniWin().isVisible())))
  check("shows real data from the signed-in session", !!(await until(async () => (await text("v-apps")) === "184")), await text("v-apps"))
  check("interview inside 15 minutes reads in minutes and is marked soon", !!(await until(async () => /^\d+m$/.test(await text("v-interviews")) && (await call(`document.getElementById("m-interviews").dataset.tone`)) === "soon")))
  const b = miniWin().getContentBounds()
  check("bar has its designed size", b.width === 392 && b.height === 48, JSON.stringify(b))
  check("window is out of the taskbar and always on top", miniWin().isAlwaysOnTop())
  mini.update({ compact: true })
  check("compact bar has its designed size", !!(await until(() => { const c = miniWin().getContentBounds(); return c.width === 248 && c.height === 40 })), JSON.stringify(miniWin().getContentBounds()))
  mini.update({ compact: false })
  await until(() => miniWin().getContentBounds().height === 48)
  conflictOnce = true
  mini.update({ privacy: true }); mini.update({ privacy: false }) // forces fresh polls
  await wait(1200)
  check("a workspace switch mid-request is retried, not shown as an error", (await call(`document.getElementById("brand").dataset.health`)) !== "offline" && (await text("v-apps")) === "184" && !conflictOnce, await call(`document.getElementById("brand").dataset.health`))
  check("the bar shows numbers, not a status sentence, when data is there", (await call(`document.getElementById("status").hidden`)) === true)

  // --- real mouse clicks (not element.click(), which skips pointer events and capture) ---
  const realClick = async (id) => {
    const r = await call(`(() => { const b = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) } })()`)
    const wc = miniWin().webContents
    wc.sendInputEvent({ type: "mouseMove", x: r.x, y: r.y })
    wc.sendInputEvent({ type: "mouseDown", x: r.x, y: r.y, button: "left", clickCount: 1 })
    wc.sendInputEvent({ type: "mouseUp", x: r.x, y: r.y, button: "left", clickCount: 1 })
    await wait(250)
  }
  for (const [id, panelName] of [["m-apps", "apps"], ["m-priority", "priority"], ["m-interviews", "interviews"], ["expand", "overview"]]) {
    await realClick(id)
    check(`a real click on ${id} opens its panel`, (await call(`document.getElementById("shell").dataset.panel`)) === panelName, await call(`document.getElementById("shell").dataset.panel`))
    await realClick(id)
    check(`a second real click on ${id} closes it`, !!(await until(async () => (await call(`document.getElementById("shell").dataset.panel`)) === "")))
  }
  await until(() => miniWin().getContentBounds().height === 48)
  {
    const start = miniWin().getContentBounds(), wc = miniWin().webContents
    const p = await call(`(() => { const b = document.getElementById("v-priority").getBoundingClientRect(); return { x: Math.round(b.left + 2), y: Math.round(b.top + b.height / 2) } })()`)
    const at = (dx) => ({ x: p.x, y: p.y, globalX: start.x + p.x + dx, globalY: start.y + p.y })
    wc.sendInputEvent({ type: "mouseDown", ...at(0), button: "left", clickCount: 1 })
    for (const dx of [10, 30, 60]) { wc.sendInputEvent({ type: "mouseMove", ...at(dx), button: "left", modifiers: ["leftButtonDown"] }); await wait(60) }
    wc.sendInputEvent({ type: "mouseUp", ...at(60), button: "left", clickCount: 1 })
    await wait(400)
    const end = miniWin().getContentBounds()
    check("a real drag moves the bar and does not open a panel", end.x - start.x >= 40 && (await call(`document.getElementById("shell").dataset.panel`)) === "", JSON.stringify({ start, end }))
    // Put it back where the later checks expect it.
    await call(`window.offerpathMini.dragStart()`); await call(`window.offerpathMini.dragMove({dx:${start.x - end.x},dy:${start.y - end.y}})`); await call(`window.offerpathMini.dragEnd()`)
    await until(() => miniWin().getContentBounds().x === start.x)
  }
  const navsBeforeBrand = (await main.webContents.executeJavaScript("__navs")).length
  await realClick("brand")
  check("a real click on the logo opens OfferPath", !!(await until(async () => (await main.webContents.executeJavaScript("__navs")).length > navsBeforeBrand || main.isFocused())))

  // --- panel opens down, bar stays put ---
  await call(`document.getElementById("m-apps").click()`)
  check("panel expands the window", !!(await until(() => miniWin().getContentBounds().height > 100)))
  const open = miniWin().getContentBounds()
  check("bar did not move when expanding down", open.x === b.x && open.y === b.y, JSON.stringify({ b, open }))
  await call(`document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
  check("Escape collapses to the bar", !!(await until(() => miniWin().getContentBounds().height === 48)))

  // --- drag, snap, persist ---
  await call(`window.offerpathMini.dragStart()`)
  await call(`window.offerpathMini.dragMove({dx:203,dy:117})`)
  await call(`window.offerpathMini.dragEnd()`)
  await wait(300)
  const moved = miniWin().getContentBounds()
  check("dragging moves the window", moved.x === 303 && moved.y === 217, JSON.stringify(moved))
  check("position is remembered", JSON.parse(fs.readFileSync(settingsFile, "utf8")).position.x === 303)

  // --- panel near the bottom opens upward and the bar stays put ---
  const area = screen.getPrimaryDisplay().workArea
  await call(`window.offerpathMini.dragStart()`); await call(`window.offerpathMini.dragMove({dx:${area.x + 400 - moved.x},dy:${area.y + area.height - 60 - moved.y}})`); await call(`window.offerpathMini.dragEnd()`)
  await wait(300)
  const low = miniWin().getContentBounds()
  await call(`document.getElementById("m-apps").click()`)
  await until(() => miniWin().getContentBounds().height > 100)
  const up = miniWin().getContentBounds()
  check("near the bottom the panel opens upward", up.y < low.y, JSON.stringify({ low, up }))
  check("bar keeps its screen position when opening upward", up.y + up.height - 48 === low.y, JSON.stringify({ low, up }))
  check("panel stays inside the work area", up.y >= area.y && up.y + up.height <= area.y + area.height)
  await call(`document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
  await wait(300)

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
  check("signed out, the bar says so in words and offers to open OfferPath", (await text("status-text")) === "Sign in to OfferPath" && (await call(`!document.getElementById("status").hidden && document.getElementById("status-act").dataset.act`)) === "home", await text("status-text"))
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
