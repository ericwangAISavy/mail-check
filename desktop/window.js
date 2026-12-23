// The main window: a slim OfferPath title bar on top and the web app below it. Windows draws its own
// minimize, maximize and close buttons in the bar, so snapping and accessibility stay native.
const { BaseWindow, WebContentsView, ipcMain } = require("electron")
const path = require("node:path")

const BAR = 36
const START = { background: "#131824", accent: "#8ea2ff", onAccent: "#0d1120" }

/** Readable text on `hex`: near-white on dark bars, near-black on light ones. */
function ink(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3 ? "#1b1f2a" : "#e9edf6"
}

function createFrame({ bounds, icon, pagePreload, onCommand, onReady }) {
  const win = new BaseWindow({
    ...bounds, minWidth: 800, minHeight: 600, show: false, title: "OfferPath", icon, backgroundColor: START.background,
    titleBarStyle: "hidden", titleBarOverlay: { color: START.background, symbolColor: ink(START.background), height: BAR - 1 },
  })
  const secure = { contextIsolation: true, nodeIntegration: false, sandbox: true }
  const page = new WebContentsView({ webPreferences: { ...secure, preload: pagePreload, spellcheck: true } })
  const bar = new WebContentsView({ webPreferences: { ...secure, preload: path.join(__dirname, "titlebar", "preload.js") } })
  page.setBackgroundColor(START.background)
  bar.setBackgroundColor("#00000000")
  win.contentView.addChildView(page)
  win.contentView.addChildView(bar)
  // The rest of the app keeps treating the web app as this window's contents.
  Object.defineProperty(win, "webContents", { value: page.webContents })

  let covering = false, colors = START, shown = {}
  function layout() {
    if (win.isDestroyed()) return
    const { width, height } = win.getContentBounds(), top = win.isFullScreen() ? 0 : BAR
    page.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top) })
    // An open menu needs room below the bar; otherwise the bar never overlaps the web app.
    bar.setBounds({ x: 0, y: 0, width, height: covering ? height : top })
  }
  const send = (channel, value) => { if (!bar.webContents.isDestroyed()) bar.webContents.send(channel, value) }
  const show = (more) => { shown = { ...shown, ...more }; send("bar:state", shown) }
  function cover(on) { covering = on; layout() }

  for (const name of ["resize", "enter-full-screen", "leave-full-screen", "maximize", "unmaximize", "restore"]) win.on(name, layout)
  win.on("focus", () => show({ active: true }))
  win.on("blur", () => show({ active: false }))

  // The web app announces its theme through <meta name="theme-color">; the bar follows it.
  const hex = (value, fallback) => (/^#[0-9a-f]{6}$/i.test(value || "") ? value : fallback)
  const paint = (more) => { colors = { ...colors, ...more }; show({ colors: { ...colors, text: ink(colors.background) } }) }
  page.webContents.on("did-change-theme-color", async (_event, color) => {
    if (!/^#[0-9a-f]{6}/i.test(color || "")) return
    const background = color.slice(0, 7)
    win.setBackgroundColor(background)
    page.setBackgroundColor(background)
    win.setTitleBarOverlay({ color: background, symbolColor: ink(background), height: BAR - 1 })
    paint({ background })
    // The accent can only be read once the page has loaded.
    const [accent, onAccent] = await page.webContents.executeJavaScript(`(()=>{const s=getComputedStyle(document.documentElement);return ["--primary","--primary-foreground"].map(n=>s.getPropertyValue(n).trim())})()`).catch(() => [])
    if (!win.isDestroyed()) paint({ accent: hex(accent, START.accent), onAccent: hex(onAccent, START.onAccent) })
  })

  // Alt on its own moves to the menus, as in every Windows app.
  let alt = false
  page.webContents.on("before-input-event", (_event, input) => {
    if (input.type === "keyDown") alt = input.key === "Alt" && !input.isAutoRepeat ? true : input.key === "Alt" && alt
    else if (input.key === "Alt" && alt) { alt = false; if (!win.isFullScreen()) { bar.webContents.focus(); send("bar:focus") } }
  })
  page.webContents.on("before-mouse-event", () => { alt = false })

  const mine = (event) => !bar.webContents.isDestroyed() && event.sender === bar.webContents
  const listeners = {
    "bar:ready": () => { send("bar:state", shown); onReady() },
    "bar:menu": (open) => { cover(open === true); if (open !== true) page.webContents.focus() },
    "bar:run": (id, at) => { if (typeof id === "string") onCommand(id, at) },
  }
  const attached = Object.entries(listeners).map(([name, listener]) => [name, (event, ...args) => { if (mine(event)) listener(...args) }])
  for (const [name, listener] of attached) ipcMain.on(name, listener)
  win.on("closed", () => {
    for (const [name, listener] of attached) ipcMain.removeListener(name, listener)
    // Views do not close with a window by themselves.
    for (const view of [page, bar]) if (!view.webContents.isDestroyed()) view.webContents.close()
  })

  layout()
  show({ active: true, colors: { ...colors, text: ink(colors.background) } })
  void bar.webContents.loadFile(path.join(__dirname, "titlebar", "index.html"))
  return { win, show, cover, bar: bar.webContents }
}

module.exports = { createFrame, ink, BAR }
