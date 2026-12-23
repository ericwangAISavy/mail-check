// The real main.js in a real window against a stub site (development only).
// Run: node_modules/.bin/electron test/window.js [folder for screenshots]
const { app, BaseWindow, Notification, dialog } = require("electron")
Notification.isSupported = () => false // a real one makes Windows add a Start menu shortcut
const http = require("node:http"), fs = require("node:fs"), os = require("node:os"), path = require("node:path")
const shots = process.argv.find((a) => a.startsWith("shots="))?.slice(6)
app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "offerpath-window-"))) // never the real profile
const server = http.createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(`<!doctype html><html style="--primary:#8ea2ff;--primary-foreground:#0d1120"><meta name="theme-color" content="#131824"><title>OfferPath</title><body style="margin:0;background:#131824;color:#fff;font:16px sans-serif"><textarea id=t style="position:absolute;top:0;left:0">draft</textarea><p style="margin:60px">${req.url}</p>`) })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = await fn(); if (v) return v } catch { /* not yet */ } await wait(50) } return false }
let failed = 0
const check = (name, ok, detail = "") => { if (!ok) failed++; console.log(ok ? "PASS" : "FAIL", name, ok ? "" : JSON.stringify(detail)) }

server.listen(0, "127.0.0.1", async () => {
  process.env.OFFERPATH_URL = `http://127.0.0.1:${server.address().port}`
  const { autoUpdater } = require("electron-updater")
  let installs = 0
  autoUpdater.quitAndInstall = () => { installs++ }
  const realExit = () => app.exit(failed ? 1 : 0)
  require("../main.js")
  await app.whenReady()
  try {
    const win = await until(() => BaseWindow.getAllWindows().find((w) => w.showUpdate && w.isVisible()))
    const [page, bar] = win.contentView.children, js = (code) => bar.webContents.executeJavaScript(code)
    const shot = async (name) => { if (!shots) return; await wait(250); const { desktopCapturer } = require("electron"); const all = await desktopCapturer.getSources({ types: ["window"], thumbnailSize: { width: 1440, height: 900 } }); const own = all.find((s) => s.id === win.getMediaSourceId()); if (own) fs.writeFileSync(path.join(shots, name + ".png"), own.thumbnail.toPNG()) }
    await until(() => page.webContents.getURL().startsWith("http") && !page.webContents.isLoading())
    win.setSize(1100, 640); win.focus(); await wait(200)
    const mouse = (type, x, y) => bar.webContents.sendInputEvent({ type, x, y, button: "left", clickCount: 1 })
    const key = (keyCode, target = bar.webContents) => { target.sendInputEvent({ type: "keyDown", keyCode }); target.sendInputEvent({ type: "keyUp", keyCode }) }
    const label = () => js(`document.getElementById("update").hidden ? "" : document.querySelector("#update .label").textContent`)
    const openMenu = () => js(`document.getElementById("menu").hidden ? "" : document.getElementById("menu").getAttribute("aria-label")`)

    check("the web app starts below the bar and nothing covers it", page.getBounds().y === 36 && bar.getBounds().height === 36, [page.getBounds(), bar.getBounds()])
    check("the menus read OfferPath, Edit, View, Help", (await until(async () => (await js(`[...document.querySelectorAll("#menus button")].map(b=>b.textContent).join()`)) === "OfferPath,Edit,View,Help")))
    const at = await js(`[...document.querySelectorAll("#menus button")].map(b=>{const r=b.getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)]})`)
    await shot("1-bar")
    mouse("mouseMove", ...at[0]); mouse("mouseDown", ...at[0]); mouse("mouseUp", ...at[0])
    check("a click opens a menu above the web app", (await until(async () => (await openMenu()) === "OfferPath")) && bar.getBounds().height > 400, await openMenu())
    mouse("mouseMove", ...at[2])
    check("moving along the bar switches menus", !!(await until(async () => (await openMenu()) === "View")), await openMenu())
    await shot("2-menu")
    mouse("mouseMove", 700, 400); mouse("mouseDown", 700, 400); mouse("mouseUp", 700, 400)
    check("clicking elsewhere closes it and frees the web app", !!(await until(async () => (await openMenu()) === "" && bar.getBounds().height === 36)), bar.getBounds())

    page.webContents.focus()
    key("Alt", page.webContents)
    check("Alt moves to the menus", !!(await until(() => js(`document.activeElement.textContent === "OfferPath"`))))
    key("Right"); key("Down")
    check("arrow keys open and walk the menus", !!(await until(async () => (await openMenu()) === "Edit" && (await js(`document.activeElement.textContent`)).startsWith("Undo"))), await js(`document.activeElement.textContent`))
    key("Escape"); key("Escape")
    check("Escape returns to the web app", !!(await until(() => page.webContents.isFocused())) && (await openMenu()) === "")

    await page.webContents.loadURL(process.env.OFFERPATH_URL + "/second")
    check("back works from the bar once there is somewhere to go", !!(await until(() => js(`!document.getElementById("back").disabled`))))
    await js(`document.getElementById("back").click()`)
    check("and goes there", !!(await until(() => new URL(page.webContents.getURL()).pathname === "/")), page.webContents.getURL())

    await page.webContents.executeJavaScript(`document.documentElement.style.setProperty("--primary","#7a4a2b");document.querySelector("meta[name=theme-color]").content="#EFE8DF"`)
    check("the bar follows a light theme with dark text", !!(await until(async () => (await js(`document.documentElement.style.getPropertyValue("--bg")+document.documentElement.style.getPropertyValue("--text")`)).toLowerCase() === "#efe8df#1b1f2a")))
    await shot("3-light")
    await page.webContents.executeJavaScript(`document.documentElement.style.setProperty("--primary","#8ea2ff");document.querySelector("meta[name=theme-color]").content="#131824"`)

    // Ask Windows itself what is under a point: 2 is a title bar (drag, double-click, snap), 1 is content.
    const hit = (x, y) => {
      const b = win.getContentBounds(), p = require("electron").screen.dipToScreenPoint({ x: b.x + x, y: b.y + y }), handle = win.getNativeWindowHandle().readBigUInt64LE()
      const code = `$t=Add-Type -PassThru -Name W -Namespace O -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v); [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h,uint m,IntPtr w,IntPtr l);'; [void]$t::SetProcessDpiAwarenessContext([IntPtr]-4); [int]$t::SendMessage([IntPtr]${handle},0x84,[IntPtr]0,[IntPtr]${(p.y & 0xffff) * 65536 + (p.x & 0xffff)})`
      return new Promise((resolve) => require("node:child_process").execFile("powershell", ["-NoProfile", "-Command", code], (_e, out) => resolve(Number(out))))
    }
    const hits = [await hit(600, 18), await hit(at[0][0], at[0][1]), await hit(600, 300)]
    check("the empty bar drags the window; menus and the web app do not", hits.join() === "2,1,1", hits)

    win.setFullScreen(true)
    check("full screen gives the whole screen to the web app", !!(await until(() => page.getBounds().y === 0)), page.getBounds())
    win.setFullScreen(false)
    check("and the bar comes back", !!(await until(() => page.getBounds().y === 36)))

    win.focus(); await wait(400)
    autoUpdater.emit("update-available", { version: "9.9.9" }); autoUpdater.emit("download-progress", { percent: 42 })
    check("downloading shows its progress", !!(await until(async () => (await label()) === "Downloading update · 42%")), await label())
    await shot("4-downloading")
    autoUpdater.emit("update-downloaded", { version: "9.9.9" })
    check("a finished download asks for a restart, highlighted", !!(await until(async () => (await label()) === "Restart to update")), await label())
    await shot("5-ready")

    // Unsaved work: a real edit, so the page is allowed to ask.
    let asked = 0, answer = 0
    dialog.showMessageBoxSync = () => { asked++; return answer }
    await page.webContents.executeJavaScript(`addEventListener("beforeunload",e=>e.preventDefault())`)
    page.webContents.focus()
    for (const type of ["mouseDown", "mouseUp"]) page.webContents.sendInputEvent({ type, x: 20, y: 20, button: "left", clickCount: 1 })
    await wait(300)
    await js(`document.getElementById("update").click()`)
    await until(() => asked)
    await wait(300)
    check("choosing Stay keeps the page and does not install", asked === 1 && page.webContents.getURL().startsWith("http") && (await label()) === "Restart to update", [asked, page.webContents.getURL(), await label()])
    win.close(); await wait(500)
    check("closing the window asks too", asked === 2 && !win.isDestroyed(), asked)
    answer = 1
    await js(`document.getElementById("update").click()`)
    check("then installing fills the window and says OfferPath reopens", !!(await until(() => js(`!document.getElementById("installing").hidden`))) && bar.getBounds().height > 400, bar.getBounds())
    await shot("6-installing")
    check("and the installer starts once", !!(await until(() => installs === 1)), installs)
    autoUpdater.emit("error", new Error("could not start"))
    check("if it cannot start, the workspace comes back with another try", !!(await until(async () => page.webContents.getURL().startsWith("http") && (await label()) === "Update failed · Try again")), [page.webContents.getURL(), await label()])
    await shot("7-failed")
    win.once("closed", () => { console.log("PASS closing the window ends the app"); realExit() })
    win.close()
    await wait(5000); check("closing the window ends the app", false); realExit()
  } catch (error) { console.log("FAIL", error); app.exit(1) }
})
