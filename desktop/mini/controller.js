// OfferPath Mini: the floating status window, its tray icon and its data feed.
//
// One reader for everything. The server already does the mail checks, calendar
// sync and counting in the background whether or not any window is open; Mini
// only asks the same signed-in session for a small read-only summary, from here
// in the main process, so no second renderer repeats polling or holds a login.
const path = require("node:path")
const { BrowserWindow, Menu, Tray, nativeImage, screen, session, shell, ipcMain, powerMonitor, globalShortcut, dialog, app, clipboard, systemPreferences } = require("electron")
const settingsStore = require("./settings")
const place = require("./placement")

// Pebble's capsule at its 0.8 UI scale: a 56 px strip (the ring's diameter) inside a 12 px transparent
// margin that holds the soft shadow. Compact is Pebble's orb, tucked into the edge. Every size is a
// multiple of 4 so it lands on whole device pixels at 125-200% scaling.
// These are the bar's own sizes; the window is always WINDOW_WIDTH wide (see placement.windowBounds).
const SIZES = { standard: { width: 356, height: 80 }, compact: { width: 68, height: 80 } }
const WINDOW_WIDTH = 356
const CARD_ROOM = 440 // the most the card may add to the window; longer lists scroll
const GLIDE_MS = 320 // Pebble's dock time: sliding to the screen edge after a drag
const POLL_MS = 20000, POLL_MAX_MS = 120000, STALE_MS = 15000
const SHORTCUT = "CommandOrControl+Alt+M"
const MAX_REVIVES = 3
const MAX_IMAGE_BYTES = 12 * 1024 * 1024

function createMini({ appUrl, settingsFile, getMainWindow, showMain, quit, iconPath, onChange = () => {}, mainStartsVisible = false, pollMs = POLL_MS }) {
  const origin = new URL(appUrl).origin
  const logFile = path.join(path.dirname(settingsFile), "mini.log")
  // Tiny diagnostic trail (what failed, never message content); trimmed so it cannot grow.
  function note(text) {
    try {
      const fs = require("node:fs")
      let old = ""
      try { old = fs.readFileSync(logFile, "utf8").split("\n").slice(-60).join("\n") } catch {}
      fs.writeFileSync(logFile, `${old}${old && !old.endsWith("\n") ? "\n" : ""}${new Date().toISOString()} ${text}\n`)
    } catch {}
  }
  let settings = settingsStore.load(settingsFile)
  let win = null, tray = null
  let anchor = null // the bar's own rectangle on screen; the card attaches to it
  // The page listens before Electron stops calling it "loading"; going by that dropped the first answer.
  let pageReady = false
  let panelOpen = false, direction = "down", room = 0
  // side: the edge it is docked to ("" while floating); align: which way round it is drawn, kept while it is lifted.
  let drag = null, side = "right", align = "right", glideTimer = null
  const reducedMotion = () => { try { return !!systemPreferences.getAnimationSettings().prefersReducedMotion } catch { return false } }
  let epoch = 0, seq = 0, applied = 0 // guards against stale or out-of-order responses
  let snapshot = { data: null, session: "loading", fetchedAt: 0, error: false, refreshing: false }
  const sessionCookies = new Map() // name -> value of the sign-in cookie, to tell a real change from a refresh
  let pollTimer = null, failures = 0, polling = false
  let mainBlocking = mainStartsVisible, blurTimer = null, revives = []
  let quitting = false
  const joined = new Map()
  // Right after Mini is turned on it shows briefly even over a focused main window, so people see where it is.
  let peekUntil = 0, peekTimer = null
  const diag = { lastOk: 0, lastFailure: "", lastFailureAt: 0, lastStatus: "" }
  function peek(ms = 8000) {
    peekUntil = Date.now() + ms
    clearTimeout(peekTimer)
    peekTimer = setTimeout(() => { peekUntil = 0; applyVisibility() }, ms + 50)
    peekTimer.unref?.()
  }

  const mode = () => (settings.compact ? "compact" : "standard")
  const areas = () => screen.getAllDisplays().map((d) => d.workArea)
  const alive = () => win && !win.isDestroyed()
  const shown = () => alive() && win.isVisible()
  const wantVisible = () => settings.enabled && !settings.hidden && (Date.now() < peekUntil || !(settings.showWhen === "main-hidden" && mainBlocking))

  /* ----- settings ----- */
  function update(changes) {
    const before = settings
    settings = settingsStore.sanitize({ ...settings, ...changes })
    settingsStore.save(settingsFile, settings)
    if (settings.enabled && !settings.hidden && (!before.enabled || before.hidden)) peek()
    if (before.enabled !== settings.enabled) settings.enabled ? start() : stop()
    if (before.compact !== settings.compact) relayout()
    if (before.alwaysOnTop !== settings.alwaysOnTop && alive()) win.setAlwaysOnTop(settings.alwaysOnTop, "floating")
    if (before.privacy !== settings.privacy || before.showSubjects !== settings.showSubjects) { epoch++; snapshot = { ...snapshot, data: null }; pollNow() }
    if (before.launchAtLogin !== settings.launchAtLogin && app.isPackaged) app.setLoginItemSettings({ openAtLogin: settings.launchAtLogin, args: ["--hidden"] })
    if (before.shortcutEnabled !== settings.shortcutEnabled) bindShortcut()
    if (before.hidden !== settings.hidden || before.showWhen !== settings.showWhen) applyVisibility()
    refreshMenus()
    onChange()
    push()
  }

  /* ----- window ----- */
  function create() {
    const size = SIZES[mode()]
    anchor = { ...place.restore(settings.rememberPosition ? settings.position : null, size, areas()) }
    if (settings.edgeSnapping) anchor = place.dock(anchor, place.pickArea(anchor, areas()), settings.rememberPosition && settings.position ? "" : "right")
    panelOpen = pageReady = false
    win = new BrowserWindow({
      ...anchor, width: WINDOW_WIDTH, show: false, frame: false, resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: settings.alwaysOnTop, focusable: true, title: "OfferPath Mini", transparent: true, backgroundColor: "#00000000",
      hasShadow: true, roundedCorners: true, useContentSize: true, thickFrame: false,
      ...(process.platform === "win32" ? { type: "toolbar" } : {}), // keeps it out of Alt+Tab
      webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: true, spellcheck: false },
    })
    win.setMenuBarVisibility(false)
    if (settings.alwaysOnTop) win.setAlwaysOnTop(true, "floating")
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    win.webContents.on("will-navigate", (event) => event.preventDefault())
    win.on("blur", () => { clearTimeout(blurTimer); blurTimer = setTimeout(() => alive() && win.webContents.send("mini:collapse"), 120) })
    win.on("focus", () => clearTimeout(blurTimer))
    win.on("closed", () => {
      win = null
      const now = Date.now()
      revives = revives.filter((t) => now - t < 60000)
      if (!quitting && settings.enabled && revives.length < MAX_REVIVES) { revives.push(now); setTimeout(() => { if (settings.enabled && !win) { create(); applyVisibility() } }, 800) }
    })
    win.webContents.on("render-process-gone", () => { pageReady = false; if (alive()) win.reload() })
    void win.loadFile(path.join(__dirname, "ui", "index.html"))
    relayout()
  }

  // The bar never moves or changes width when the card opens: the window only gains transparent room on the
  // side the card unfolds to, once, and the page animates inside it. Opening upward, that room is kept while
  // folded too, because Windows shows a window whose top edge moves with its old picture for a frame.
  function applyBounds() {
    if (!alive()) return
    const reserve = panelOpen || direction === "up" ? room : 0
    // Windows can change a window's size when it crosses between displays of different scale; set both every time.
    win.setContentBounds(place.windowBounds(anchor, { width: WINDOW_WIDTH, align, direction, reserve }), false)
  }

  /** `settle`: the bar came to rest somewhere new, so choose the opening side again even if the card is open. */
  function relayout({ settle = false } = {}) {
    if (!alive()) return
    const size = SIZES[mode()]
    // Changing size (tucking, untucking) keeps the bar's end that sits at the edge.
    if (align === "right" && anchor.width !== size.width) anchor = { ...anchor, x: anchor.x + anchor.width - size.width }
    anchor = { ...anchor, ...size }
    const area = place.pickArea(anchor, areas())
    anchor = { ...place.clamp(anchor, area) }
    side = drag ? "" : place.dockSide(anchor, area)
    if (side) align = side
    if (!drag && (settle || !panelOpen)) ({ direction, room } = place.cardRoom(anchor, area, CARD_ROOM))
    applyBounds()
    win.webContents.send("mini:layout", { direction, room, open: panelOpen, mode: mode(), dock: side, align })
  }

  function applyVisibility() {
    if (!settings.enabled) return
    if (!alive()) { create() }
    if (wantVisible()) {
      if (!win.isVisible()) { snapshot = { ...snapshot, refreshing: snapshot.fetchedAt > 0 }; push(); win.showInactive(); pollNow() }
      schedule()
    } else { if (win.isVisible()) win.hide(); clearTimeout(pollTimer) }
    refreshMenus()
  }

  /* ----- data ----- */
  // The gateway only answers /api calls that name the signed-in workspace, exactly as the web
  // app does. Ask who is signed in first (public endpoint, same cookie), then send that id.
  // `pathname` may be a function of the signed-in identity (it can be async).
  async function authed(pathname, { timeout = 10000, ...init } = {}) {
    const base = { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(timeout) }
    const who = await session.defaultSession.fetch(`${origin}/api/auth/session`, { ...base, headers: { Accept: "application/json" } })
    if (who.status === 401) return { status: 401 }
    if (!who.ok) throw new Error(`HTTP ${who.status} (session)`)
    const identity = await who.json()
    if (!identity || !identity.role) return { status: 401 }
    if (identity.role !== "admin") return { status: 403 }
    const headers = { Accept: "application/json", ...(identity.workspace_id ? { "X-OfferPath-Workspace": identity.workspace_id } : {}) }
    const path = typeof pathname === "function" ? await pathname(identity) : pathname
    return { res: await session.defaultSession.fetch(`${origin}${path}`, { ...base, ...init, headers }) }
  }

  // Triage's red "new" badge counts queue mail that arrived after the newest message this person
  // last had on screen in Triage. The web app keeps that mark in this origin's localStorage, under
  // the same key it uses itself (App.tsx `seenKey`), so Mini asks the main window for it rather
  // than keeping a second, disagreeing mark. No main window, or no mark yet: no "new" count.
  async function triageSeen(identity) {
    const main = getMainWindow && getMainWindow()
    if (!main || main.isDestroyed() || !main.webContents.getURL().startsWith(origin)) return null
    const key = `offerpath:triage-seen:${identity.workspace_id || "default"}:${identity.username || ""}`
    try {
      const value = await Promise.race([
        main.webContents.executeJavaScript(`(function(k){try{return localStorage.getItem(k)}catch(e){return null}})(${JSON.stringify(key)})`),
        new Promise((resolve) => setTimeout(resolve, 1500, null)),
      ])
      return typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : null
    } catch { return null }
  }

  async function pollNow() {
    if (!settings.enabled || !wantVisible() || polling) { if (polling) pendingAgain = true; return }
    polling = true
    const mine = epoch, ticket = ++seq
    const base = `details=${!settings.privacy}&subjects=${settings.showSubjects && !settings.privacy}`
    const summary = async (identity) => {
      const seen = await triageSeen(identity)
      return `/api/mini/summary?${base}${seen == null ? "" : `&seen=${seen}`}`
    }
    let next
    try {
      let { res, status } = await authed(summary)
      // The workspace changed between "who is signed in" and the summary: ask again once.
      if (res && res.status === 409) ({ res, status } = await authed(summary))
      if (status === 401 || (res && res.status === 401)) next = { data: null, session: "signed-out", error: false, fetchedAt: Date.now() }
      else if (status === 403 || res.status === 403) next = { data: null, session: "forbidden", error: false, fetchedAt: Date.now() }
      else if (res.ok) next = { data: await res.json(), session: "ok", error: false, fetchedAt: Date.now() }
      else throw new Error(`HTTP ${res.status}`)
      failures = 0
      diag.lastOk = Date.now(); diag.lastStatus = next.session
    } catch (e) { failures++; next = { error: true, reason: String((e && e.message) || e).slice(0, 80) }; note(`poll failed: ${next.reason}`); diag.lastFailure = next.reason; diag.lastFailureAt = Date.now() }
    polling = false
    snapshot = { ...snapshot, refreshing: false }
    // Drop the answer if the person or workspace changed meanwhile, or a newer answer already landed.
    if (mine === epoch && ticket > applied) {
      applied = ticket
      snapshot = next.error ? { ...snapshot, error: true, reason: next.reason } : { ...next, refreshing: false }
      push()
    }
    schedule()
    if (pendingAgain) { pendingAgain = false; pollNow() }
  }
  let pendingAgain = false

  function schedule() {
    clearTimeout(pollTimer)
    if (!settings.enabled || !wantVisible()) return
    const wait = Math.min(Math.max(POLL_MAX_MS, pollMs), pollMs * 2 ** Math.min(failures, 3))
    pollTimer = setTimeout(pollNow, wait)
    pollTimer.unref?.()
  }

  function push() {
    if (!alive() || !pageReady) return
    const { compact, privacy, showSubjects, pinPanel } = settings
    win.webContents.send("mini:state", { ...snapshot, settings: { compact, privacy, showSubjects, pinPanel } })
  }

  // A new sign-in, sign-out or workspace swaps the session cookie: forget everything shown for the previous one.
  let cookieTimer = null
  function onCookie(_event, cookie, _cause, removed) {
    if (!/session|workspace/i.test(cookie.name)) return
    // Only a different person or workspace (or none) resets Mini; the server refreshing the same cookie does not.
    const value = removed ? null : cookie.value
    if ((sessionCookies.get(cookie.name) ?? null) === value) return
    if (value === null) sessionCookies.delete(cookie.name); else sessionCookies.set(cookie.name, value)
    clearTimeout(cookieTimer)
    cookieTimer = setTimeout(() => { epoch++; applied = seq; reviewTabs.clear(); snapshot = { data: null, session: "loading", fetchedAt: 0, error: false, refreshing: false }; failures = 0; push(); pollNow() }, 250)
  }

  /* ----- navigation ----- */
  const ROUTES = { home: "/", triage: "/", bidders: "/payments", calendar: "/interviews", sourcing: "/sourcing", reviews: "/sourcing?review=1" }
  function routeFor(target) {
    if (!target || typeof target !== "object") return null
    const id = Number.isSafeInteger(target.id) && target.id > 0 ? target.id : null
    if (target.kind === "message") return id ? `/?message=${id}` : null
    if (target.kind === "reviews" && id) return `/sourcing?review=1&bidder=${id}`
    if (target.kind === "event") return id ? `/interviews?event=${id}` : null
    return Object.prototype.hasOwnProperty.call(ROUTES, target.kind) ? ROUTES[target.kind] : null
  }
  let navTicket = 0
  async function open(target) {
    const route = routeFor(target)
    if (!route) return
    const ticket = ++navTicket
    const main = showMain()
    if (!main || main.isDestroyed()) return
    const wc = main.webContents
    if (wc.isLoading()) await new Promise((resolve) => wc.once("did-finish-load", resolve))
    if (ticket !== navTicket) return // a newer request wins
    if (!wc.getURL().startsWith(origin)) { void main.loadURL(origin + route); return }
    wc.executeJavaScript(`(function(p){if(location.pathname+location.search!==p){history.pushState(null,"",p);dispatchEvent(new PopStateEvent("popstate"))}})(${JSON.stringify(route)})`).catch(() => {})
  }

  async function join(id) {
    if (!Number.isSafeInteger(id) || id <= 0) return
    const last = joined.get(id)
    if (last && Date.now() - last < 8000) return // one click, one meeting
    joined.set(id, Date.now())
    try {
      const { res } = await authed(`/api/mini/interviews/${id}/meeting`)
      if (!res || !res.ok) return
      const { url } = await res.json()
      const parsed = new URL(url)
      if (parsed.protocol === "https:" && !parsed.username && !parsed.password) await shell.openExternal(parsed.href)
    } catch { /* the meeting stays reachable from the calendar */ }
  }

  /* ----- screenshot review ----- */
  // The same queue, image and decision endpoints as Job Sourcing's review window. The page names a
  // screenshot only by an id this process has just listed, so it cannot ask the server for anything else.
  const reviewTabs = new Map() // evidence id -> sheet id
  async function reviewCall(work) {
    const mine = epoch
    try {
      const result = await work()
      return mine === epoch ? result : { ok: false, error: "You switched workspace." }
    } catch (e) {
      const reason = String((e && e.message) || e).slice(0, 80)
      note(`review failed: ${reason}`)
      return { ok: false, error: /timeout|aborted/i.test(reason) ? "OfferPath did not answer in time." : "Can't reach OfferPath." }
    }
  }
  /** What the server said, in words; its own message when it sent one. */
  async function refusal(status, res) {
    if (status === 401 || (res && res.status === 401)) return "Sign in to OfferPath first."
    if (status === 403) return "An admin account is needed."
    if (res.status === 410) return "This screenshot has expired."
    let text = ""
    try { const body = await res.json(); text = body.error || body.detail || "" } catch {}
    return typeof text === "string" && text && text.length <= 200 ? text : `OfferPath answered ${res.status}.`
  }
  const loadReviews = () => reviewCall(async () => {
    const { res, status } = await authed(`/api/browser-confirmation/reviews?details=${!settings.privacy}`)
    if (res && res.status === 404) return { ok: false, unsupported: true, error: "This OfferPath server needs an update first." }
    if (!res || !res.ok) return { ok: false, error: await refusal(status, res) }
    const queue = await res.json()
    reviewTabs.clear()
    for (const item of queue.items) if (/^[0-9a-f]{32}$/.test(item.id) && Number.isSafeInteger(item.tab_id)) reviewTabs.set(item.id, item.tab_id)
    return { ok: true, queue: { ...queue, items: queue.items.filter((item) => reviewTabs.has(item.id)) } }
  })
  const reviewPath = (id) => (typeof id === "string" && reviewTabs.has(id) ? `/api/browser-confirmation/tabs/${reviewTabs.get(id)}/evidence/${id}` : null)
  const loadReviewImage = (id) => reviewCall(async () => {
    const path = reviewPath(id)
    if (!path) return { ok: false, error: "This screenshot is no longer waiting." }
    const { res, status } = await authed(`${path}?image=true`, { timeout: 20000 })
    if (!res || !res.ok) return { ok: false, error: await refusal(status, res) }
    const type = (res.headers.get("content-type") || "").split(";")[0]
    const bytes = Buffer.from(await res.arrayBuffer())
    if (!["image/webp", "image/png"].includes(type) || !bytes.length || bytes.length > MAX_IMAGE_BYTES) return { ok: false, error: "Could not display the screenshot." }
    return { ok: true, url: `data:${type};base64,${bytes.toString("base64")}` }
  })
  const decideReview = (id, decision) => reviewCall(async () => {
    const path = reviewPath(id)
    if (!path || !["accept", "reject"].includes(decision)) return { ok: false, error: "This screenshot is no longer waiting." }
    const { res, status } = await authed(`${path}/${decision}`, { method: "POST" })
    if (!res || !res.ok) return { ok: false, error: await refusal(status, res) }
    pollNow() // the number on the strip follows
    return { ok: true }
  })

  /** Plain facts for a support request: no names, mail or cookies. */
  function diagnostics() {
    const at = (t) => (t ? new Date(t).toISOString() : "never")
    return [
      `OfferPath desktop ${app.getVersion()} (Electron ${process.versions.electron}, ${process.platform} ${process.getSystemVersion?.() || ""})`,
      `Server: ${origin}`,
      `Mini: ${settings.enabled ? "on" : "off"}${settings.hidden ? ", hidden" : ""}, ${settings.compact ? "compact" : "standard"}, show ${settings.showWhen}`,
      `Session: ${snapshot.session || "unknown"}; last success ${at(diag.lastOk)}`,
      `Last failure: ${diag.lastFailure || "none"} at ${at(diag.lastFailureAt)}; consecutive failures ${failures}`,
      `Displays: ${screen.getAllDisplays().map((d) => `${d.size.width}x${d.size.height}@${d.scaleFactor}`).join(", ")}`,
    ].join("\n")
  }

  /* ----- menus & tray ----- */
  function menuTemplate() {
    const flag = (label, key, extra = {}) => ({ label, type: "checkbox", checked: !!settings[key], click: (item) => update({ [key]: item.checked }), ...extra })
    return [
      { label: "Open OfferPath", click: () => open({ kind: "home" }) },
      { label: "Refresh now", click: () => { failures = 0; pollNow() }, enabled: settings.enabled },
      { type: "separator" },
      { label: "Show OfferPath Mini", type: "checkbox", checked: settings.enabled && !settings.hidden, click: (item) => (item.checked ? update({ enabled: true, hidden: false }) : update({ hidden: true })) },
      flag("Tuck into the edge", "compact"),
      flag("Always on top", "alwaysOnTop"),
      { label: "Show only when OfferPath is hidden", type: "checkbox", checked: settings.showWhen === "main-hidden", click: (item) => update({ showWhen: item.checked ? "main-hidden" : "always" }) },
      { type: "separator" },
      flag("Privacy mode (hide names)", "privacy"),
      flag("Show message subjects", "showSubjects", { enabled: !settings.privacy }),
      flag("Keep panel open when clicking away", "pinPanel"),
      flag("Dock to the screen edge", "edgeSnapping"),
      flag("Remember position", "rememberPosition"),
      ...(app.isPackaged ? [flag("Start with Windows", "launchAtLogin")] : []),
      flag(`Shortcut ${SHORTCUT.replace("CommandOrControl", "Ctrl")}`, "shortcutEnabled"),
      { type: "separator" },
      { label: "Help", submenu: [
        { label: "Copy diagnostics", click: () => clipboard.writeText(diagnostics()) },
        { label: "Open diagnostic log", click: () => { note("log opened"); void shell.openPath(logFile) } },
      ] },
      { type: "separator" },
      { label: "Turn off OfferPath Mini", click: () => update({ enabled: false }) },
      { label: "Quit OfferPath", click: quit },
    ]
  }
  const refreshMenus = () => { if (tray && !tray.isDestroyed()) tray.setContextMenu(Menu.buildFromTemplate(menuTemplate())) }

  // A blank tray slot is what people see if the icon file is missing, so fall back to Mini's own
  // logo, and give Windows a sharp bitmap for every display scale instead of one stretched 16 px.
  function trayImage() {
    let source = nativeImage.createFromPath(iconPath)
    if (source.isEmpty()) { note(`tray icon missing at ${iconPath}`); source = nativeImage.createFromPath(path.join(__dirname, "ui", "offerpath.png")) }
    if (source.isEmpty()) return source
    const image = nativeImage.createEmpty()
    for (const scaleFactor of [1, 1.25, 1.5, 2]) {
      const px = Math.round(16 * scaleFactor)
      image.addRepresentation({ scaleFactor, buffer: source.resize({ width: px, height: px, quality: "best" }).toPNG() })
    }
    return image
  }

  function makeTray() {
    if (tray) return
    tray = new Tray(trayImage())
    tray.setToolTip("OfferPath")
    tray.on("click", () => open({ kind: "home" }))
    refreshMenus()
  }

  function bindShortcut() {
    globalShortcut.unregister(SHORTCUT)
    if (!settings.shortcutEnabled || !settings.enabled) return
    const ok = globalShortcut.register(SHORTCUT, () => {
      if (settings.hidden) update({ hidden: false }); else if (alive() && win.isVisible()) { win.focus(); win.webContents.send("mini:command", "toggle-overview") }
    })
    if (!ok) {
      settings = settingsStore.sanitize({ ...settings, shortcutEnabled: false }); settingsStore.save(settingsFile, settings)
      dialog.showMessageBox({ type: "info", title: "OfferPath Mini", message: `${SHORTCUT.replace("CommandOrControl", "Ctrl")} is already used by another application.`, detail: "The shortcut was left off. Nothing was changed in the other application." })
      refreshMenus()
    }
  }

  /* ----- lifecycle ----- */
  function start() {
    if (!settings.enabled) return
    makeTray()
    session.defaultSession.cookies.on("changed", onCookie)
    // Remember who is signed in now, so a refresh of the same cookie is not mistaken for a new sign-in.
    session.defaultSession.cookies.get({ url: origin }).then((all) => { for (const c of all) if (/session|workspace/i.test(c.name)) sessionCookies.set(c.name, c.value) }).catch(() => {})
    screen.on("display-removed", reposition); screen.on("display-added", reposition); screen.on("display-metrics-changed", reposition)
    powerMonitor.on("resume", onResume); powerMonitor.on("unlock-screen", onResume)
    bindShortcut()
    applyVisibility()
  }
  function stop() {
    clearTimeout(pollTimer); clearTimeout(blurTimer); clearTimeout(cookieTimer)
    session.defaultSession.cookies.removeListener("changed", onCookie)
    screen.removeListener("display-removed", reposition); screen.removeListener("display-added", reposition); screen.removeListener("display-metrics-changed", reposition)
    powerMonitor.removeListener("resume", onResume); powerMonitor.removeListener("unlock-screen", onResume)
    globalShortcut.unregister(SHORTCUT)
    if (alive()) { const w = win; win = null; w.destroy() }
    if (tray && !tray.isDestroyed()) tray.destroy()
    tray = null
    snapshot = { data: null, session: "loading", fetchedAt: 0, error: false, refreshing: false } // nothing stays in memory while off
    sessionCookies.clear(); reviewTabs.clear()
  }
  const onResume = () => setTimeout(() => { reposition(); pollNow() }, 1500)
  function reposition() {
    if (!alive()) return
    anchor = { ...place.restore(settings.rememberPosition ? settings.position || anchor : anchor, SIZES[mode()], areas()) }
    if (settings.edgeSnapping) anchor = place.dock(anchor, place.pickArea(anchor, areas()))
    relayout({ settle: true })
  }

  /* ----- IPC from the Mini page only ----- */
  const fromMini = (event) => alive() && event.sender === win.webContents
  ipcMain.on("mini:ready", (event) => { if (fromMini(event)) { pageReady = true; panelOpen = false; relayout(); push() } })
  ipcMain.on("mini:panel", (event, value) => {
    if (!fromMini(event)) return
    const next = !!(value && value.open === true)
    if (next === panelOpen) return
    panelOpen = next
    relayout()
  })
  ipcMain.on("mini:drag-start", (event) => {
    if (!fromMini(event)) return
    clearInterval(glideTimer)
    drag = { origin: { x: anchor.x, y: anchor.y } } // lifted off the edge: both ends round while it moves
    relayout()
  })
  ipcMain.on("mini:drag-move", (event, delta) => {
    if (!fromMini(event) || !drag || !delta || !Number.isFinite(delta.dx) || !Number.isFinite(delta.dy)) return
    // The renderer's screenX is already in DIPs.
    const next = { x: drag.origin.x + delta.dx, y: drag.origin.y + delta.dy, ...SIZES[mode()] }
    anchor = place.clamp(next, place.pickArea(next, areas()))
    applyBounds()
  })
  ipcMain.on("mini:drag-end", (event) => {
    if (!fromMini(event) || !drag) return
    drag = null
    const size = SIZES[mode()]
    const area = place.pickArea(anchor, areas())
    // Like Pebble: dropped, it glides to the nearer side edge and docks there.
    const target = settings.edgeSnapping ? place.dock({ ...anchor, ...size }, area) : place.clamp({ ...anchor, ...size }, area)
    const finish = () => { anchor = target; relayout({ settle: true }); if (settings.rememberPosition) update({ position: { x: anchor.x, y: anchor.y } }) }
    glideTo(target, finish)
  })
  function glideTo(target, done) {
    clearInterval(glideTimer)
    const from = { x: anchor.x, y: anchor.y }, start = Date.now()
    if (reducedMotion() || (from.x === target.x && from.y === target.y)) return done()
    glideTimer = setInterval(() => {
      if (!alive() || drag) { clearInterval(glideTimer); return }
      const k = Math.min(1, (Date.now() - start) / GLIDE_MS), e = 1 - Math.pow(1 - k, 3) // eased, no overshoot
      anchor = { ...anchor, x: Math.round(from.x + (target.x - from.x) * e), y: Math.round(from.y + (target.y - from.y) * e) }
      applyBounds()
      if (k >= 1) { clearInterval(glideTimer); done() }
    }, 16)
  }
  ipcMain.on("mini:tuck", (event, tucked) => { if (fromMini(event) && typeof tucked === "boolean") update({ compact: tucked }) })
  // The transparent margin around the capsule lets clicks through to the window behind it.
  ipcMain.on("mini:pass-through", (event, on) => { if (fromMini(event) && typeof on === "boolean") win.setIgnoreMouseEvents(on, on ? { forward: true } : undefined) })
  ipcMain.on("mini:menu", (event, point) => {
    if (!fromMini(event)) return
    Menu.buildFromTemplate(menuTemplate()).popup({ window: win, x: Number.isFinite(point && point.x) ? Math.round(point.x) : undefined, y: Number.isFinite(point && point.y) ? Math.round(point.y) : undefined })
  })
  ipcMain.on("mini:open", (event, target) => { if (fromMini(event)) void open(target) })
  ipcMain.on("mini:join", (event, id) => { if (fromMini(event)) void join(id) })
  const refused = { ok: false, error: "Not allowed." }
  ipcMain.handle("mini:reviews", (event) => (fromMini(event) ? loadReviews() : refused))
  ipcMain.handle("mini:review-image", (event, id) => (fromMini(event) ? loadReviewImage(id) : refused))
  ipcMain.handle("mini:review-decide", (event, id, decision) => (fromMini(event) ? decideReview(id, decision) : refused))
  ipcMain.on("mini:refresh", (event) => { if (fromMini(event)) { failures = 0; snapshot = { ...snapshot, refreshing: snapshot.fetchedAt > 0 }; push(); pollNow() } })
  ipcMain.on("mini:refresh-if-stale", (event) => { if (fromMini(event) && Date.now() - snapshot.fetchedAt > STALE_MS) pollNow() })

  return {
    settings: () => settings,
    update,
    start,
    stop,
    enabled: () => settings.enabled,
    /** True when closing the main window should hide it to the tray rather than quit. */
    hidesOnClose: () => settings.enabled && settings.closeToTray && !quitting,
    markQuitting: (value = true) => { quitting = value },
    mainChanged: () => {
      const main = getMainWindow()
      const next = !!main && !main.isDestroyed() && main.isVisible() && !main.isMinimized() && main.isFocused()
      if (next === mainBlocking) return
      mainBlocking = next
      // Wait a moment on hide so a brief focus change (a dialog, a click on Mini) does not flicker the toolbar.
      if (next) applyVisibility(); else setTimeout(() => { if (!mainBlocking) applyVisibility() }, 350)
    },
    menuTemplate,
    destroy: () => { quitting = true; stop() },
  }
}

module.exports = { createMini, SIZES }
