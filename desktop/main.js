// OfferPath desktop: opens the OfferPath web workspace in its own window.
// The web app is unchanged; this is only a secure Chromium window around it.
const { app, Menu, Notification, clipboard, dialog, shell, screen } = require("electron")
const { autoUpdater } = require("electron-updater")
const fs = require("node:fs")
const path = require("node:path")
const { countFromTitle, updateBadge } = require("./badge")
const { createUpdates, describe, CHECK_EVERY_MS } = require("./updater")
const { createFrame } = require("./window")
const { menus, shortcuts, drawable, run } = require("./menu")
const { installContextMenu } = require("./context-menu")
const { createMini } = require("./mini/controller")

const APP_URL = process.env.OFFERPATH_URL || "https://app.offerpath.bid"
const APP_ORIGIN = new URL(APP_URL).origin
const stateFile = () => path.join(app.getPath("userData"), "window-state.json")

// OfferPath Mini (floating status window). Off until the person turns it on, so existing
// close/minimize/quit behaviour is unchanged for everyone else.
let mini = null
let updates = null
let leaving = false // the next close is final: nothing may hold it up
const startHidden = process.argv.includes("--hidden")

/** Remembered size/position, kept on a visible display. */
function loadBounds() {
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile(), "utf8"))
    const visible = screen.getAllDisplays().some(({ workArea: a }) =>
      saved.x < a.x + a.width && saved.x + saved.width > a.x && saved.y < a.y + a.height && saved.y + saved.height > a.y)
    if (visible && saved.width >= 800 && saved.height >= 600) return saved
  } catch { /* first launch or unreadable state */ }
  return { width: 1440, height: 900 }
}

function saveBounds(win) {
  try {
    const bounds = win.isMaximized() || win.isFullScreen() ? win.getNormalBounds() : win.getBounds()
    fs.writeFileSync(stateFile(), JSON.stringify({ ...bounds, maximized: win.isMaximized() }))
  } catch { /* a missing preference is harmless */ }
}

const sameApp = (url) => {
  try { return new URL(url).origin === APP_ORIGIN } catch { return false }
}

/** Text in the web app that is not saved yet makes the page ask before it goes away. */
function mayLeave(win) {
  return dialog.showMessageBoxSync(win, {
    type: "warning", title: "OfferPath", message: "Leave without saving?",
    detail: "Some of your changes are not saved yet and will be lost.",
    buttons: ["Stay", "Leave"], defaultId: 0, cancelId: 0, noLink: true }) === 1
}

/** Empties the page; false when the person chose to stay. A page that no longer answers cannot hold the window. */
function leavePage(win) {
  const page = win.webContents
  return new Promise((resolve) => {
    const timer = setTimeout(() => done(true), 3000)
    const stayed = (_event, stay) => done(!stay)
    function done(left) { clearTimeout(timer); page.off("leave-answered", stayed); resolve(left) }
    page.on("leave-answered", stayed)
    page.loadURL("about:blank").then(() => done(true), () => {})
  })
}

function createWindow() {
  const bounds = loadBounds()
  let commands = []
  const frame = createFrame({
    bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
    icon: path.join(__dirname, "build", "icon.png"), pagePreload: path.join(__dirname, "preload.js"),
    onCommand: (id) => run(commands, id),
    onReady: () => { if (!win.isDestroyed() && !win.isVisible() && !(startHidden && mini && mini.enabled())) { win.show(); page.focus() } },
  })
  const { win } = frame, page = win.webContents
  if (bounds.maximized) win.maximize()

  const history = page.navigationHistory
  const back = () => history.canGoBack() && history.goBack(), forward = () => history.canGoForward() && history.goForward()
  const actions = {
    miniOn: () => mini.update({ enabled: true, hidden: false }),
    miniOptions: () => Menu.buildFromTemplate(mini.menuTemplate()).popup({ window: win, x: 34, y: 36 }),
    quit: () => app.quit(), back, forward,
    reload: () => (sameApp(page.getURL()) ? page.reload() : void page.loadURL(APP_URL)),
    edit: (command) => { page.focus(); page[command]() },
    zoom: (step) => page.setZoomLevel(step ? Math.max(-4, Math.min(6, page.getZoomLevel() + step / 2)) : 0),
    fullscreen: () => win.setFullScreen(!win.isFullScreen()),
    devtools: () => page.toggleDevTools(),
    copyAddress: () => clipboard.writeText(sameApp(page.getURL()) ? page.getURL() : APP_URL),
    update: () => (updates.state().phase === "ready" ? void updates.install() : updates.check(true)),
  }
  /** Redraw the title bar and shortcuts from what is true now. */
  function refresh() {
    if (win.isDestroyed()) return
    const update = { ...updates.state(), ...describe(updates.state()) }
    const canBack = history.canGoBack(), canForward = history.canGoForward()
    commands = menus(actions, { mini: mini.enabled(), canBack, canForward, fullscreen: win.isFullScreen(), update, version: app.getVersion() })
    Menu.setApplicationMenu(Menu.buildFromTemplate(shortcuts(commands)))
    frame.show({ menus: drawable(commands), update, canBack, canForward })
  }
  win.refresh = refresh
  win.showUpdate = () => {
    const state = updates.state()
    // The same progress on the taskbar button, for when the window is behind something else.
    win.setProgressBar(state.phase === "downloading" ? Math.max(0.02, state.percent / 100) : state.phase === "installing" ? 2 : -1)
    frame.cover(state.phase === "installing")
    refresh()
  }
  for (const name of ["did-navigate", "did-navigate-in-page"]) page.on(name, refresh)
  for (const name of ["enter-full-screen", "leave-full-screen"]) win.on(name, refresh)

  // Mini shows itself whenever this window is hidden, minimized or in the background.
  win.on("session-end", () => { leaving = true; if (mini) mini.markQuitting() }) // Windows logoff/shutdown must not be held up by hide-to-tray
  for (const name of ["show", "hide", "minimize", "restore", "focus", "blur"]) win.on(name, () => mini && mini.mainChanged())

  // Only OfferPath runs inside the window; other links open in the default browser.
  page.setWindowOpenHandler(({ url }) => {
    if (!sameApp(url) && /^https?:|^mailto:/i.test(url)) void shell.openExternal(url)
    return { action: "deny" }
  })
  page.on("will-navigate", (event, url) => {
    if (sameApp(url)) return
    event.preventDefault()
    if (/^https?:|^mailto:/i.test(url)) void shell.openExternal(url)
  })

  page.on("will-prevent-unload", (event) => {
    const leave = mayLeave(win)
    if (leave) event.preventDefault() // in Electron this means: go ahead and leave
    page.emit("leave-answered", null, !leave)
  })

  installContextMenu(win, { Menu, clipboard, shell })

  // Offer a retry instead of a blank window when the server cannot be reached.
  page.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return // -3: navigation replaced by another
    const page = `<!doctype html><meta charset="utf-8"><title>OfferPath</title>
      <body style="margin:0;display:grid;place-items:center;height:100vh;background:#080f19;color:#e6f1f7;font:15px system-ui,sans-serif">
      <div style="text-align:center"><h2 style="margin:0 0 8px">OfferPath is not reachable</h2>
      <p style="color:#8aa3b5;margin:0 0 18px">${description.replace(/[<>&]/g, "")} · ${APP_ORIGIN}</p>
      <a href="${url.replace(/"/g, "")}" style="color:#67d6f3">Try again</a></div></body>`
    void page.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(page))
  })

  // The web app titles itself "(5) OfferPath" when items need attention.
  page.on("page-title-updated", (_event, title) => { updateBadge(app, win, countFromTitle(title)).catch(() => {}) })

  win.on("close", (event) => {
    saveBounds(win)
    // With Mini on, closing hides OfferPath to the tray; it keeps working until Quit.
    if (leaving) return
    event.preventDefault()
    if (mini && mini.hidesOnClose()) { win.hide(); return }
    void leavePage(win).then((left) => { if (left) { leaving = true; win.destroy() } else if (mini) mini.markQuitting(false) })
  })
  win.on("closed", () => app.quit())
  void page.loadURL(APP_URL)
  return win
}

// A second launch focuses the existing window instead of opening another.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  let mainWindow = null
  /** Bring the one main window forward from wherever it is (hidden, minimized, behind). */
  const showMain = () => {
    if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createWindow()
    if (mainWindow.isMinimized()) mainWindow.restore()
    if (!mainWindow.isVisible()) mainWindow.show()
    mainWindow.focus()
    return mainWindow
  }
  app.on("second-instance", () => { if (mainWindow) showMain() })
  app.on("before-quit", () => { if (mini) mini.markQuitting() })
  app.whenReady().then(() => {
    // The installer's own id, so Windows shows our notifications. A development copy must not use it:
    // Windows would then give the installed app the development copy's name and icon.
    if (app.isPackaged) app.setAppUserModelId("bid.offerpath.desktop")
    const refresh = () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.refresh() }
    const notify = (title, body, click) => {
      if (!Notification.isSupported()) return
      const note = new Notification({ title, body, icon: path.join(__dirname, "build", "icon.png") })
      if (click) note.on("click", click)
      note.show()
    }
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.logger = null
    updates = createUpdates({
      updater: autoUpdater, packaged: app.isPackaged,
      onState: ({ phase, version }) => {
        if (!mainWindow || mainWindow.isDestroyed()) return
        mainWindow.showUpdate()
        if (phase === "ready" && !mainWindow.isFocused()) notify(`OfferPath ${version} is ready`, "Open OfferPath and choose Restart to update.", showMain)
        // The install did not start, so bring the workspace back.
        if (phase === "failed" && !sameApp(mainWindow.webContents.getURL())) { leaving = false; mini.markQuitting(false); void mainWindow.webContents.loadURL(APP_URL) }
      },
      beforeInstall: () => leavePage(mainWindow),
      onInstall: ({ version }) => {
        leaving = true
        mini.markQuitting()
        notify(`Installing OfferPath ${version}`, "OfferPath opens again by itself, usually within a minute.")
      },
    })
    mini = createMini({
      appUrl: APP_URL, settingsFile: path.join(app.getPath("userData"), "mini-settings.json"),
      iconPath: path.join(__dirname, "build", "icon.png"), getMainWindow: () => mainWindow,
      showMain: () => showMain(), quit: () => app.quit(), onChange: refresh, mainStartsVisible: !startHidden,
    })
    mainWindow = createWindow()
    mainWindow.refresh()
    mini.start()
    // The first start after an update says so.
    const versionFile = path.join(app.getPath("userData"), "last-version.txt")
    let before = ""
    try { before = fs.readFileSync(versionFile, "utf8") } catch { /* first launch */ }
    if (before !== app.getVersion()) { try { fs.writeFileSync(versionFile, app.getVersion()) } catch { /* only a missed note */ } }
    updates.check()
    if (before && before !== app.getVersion()) updates.updated(app.getVersion())
    setInterval(() => updates.check(), CHECK_EVERY_MS).unref?.()
    app.on("activate", () => { showMain() })
  })
  app.on("window-all-closed", () => app.quit())
  app.on("will-quit", () => { if (mini) mini.destroy() })
}
