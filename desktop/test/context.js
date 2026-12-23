// Real right-clicks in a real window (development only). Run: node_modules/.bin/electron test/context.js
const { app, BrowserWindow, Menu, clipboard } = require("electron")
const http = require("node:http")
const { installContextMenu } = require("../context-menu")
app.whenReady().then(async () => {
  const server = http.createServer((_q, r) => { r.setHeader("content-type", "text/html"); r.end(`<body style="margin:0;font:20px sans-serif"><a id=a style="position:absolute;top:20px;left:20px" href="https://jobs.example.test/1?a=b&c=d" target=_blank><svg width=30 height=30><rect width=30 height=30 /></svg></a><input id=i style="position:absolute;top:100px;left:20px" value=hello>`) })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const page = `http://127.0.0.1:${server.address().port}/sourcing?tab=2`
  const win = new BrowserWindow({ width: 500, height: 400, show: true })
  let menu = null, failed = 0, copied = ""
  installContextMenu(win, { clipboard: { writeText: (t) => { copied = t } }, shell: { openExternal: () => {} }, Menu: { buildFromTemplate: (t) => { menu = Menu.buildFromTemplate(t); return { popup() {} } } } })
  await win.loadURL(page)
  await new Promise((r) => setTimeout(r, 400)) // input sent before the first frame is dropped
  const labels = async (x, y) => {
    menu = null
    win.webContents.sendInputEvent({ type: "mouseDown", x, y, button: "right", clickCount: 1 }); win.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "right", clickCount: 1 })
    for (let i = 0; i < 40 && !menu; i++) await new Promise((r) => setTimeout(r, 50))
    return menu ? menu.items.map((i) => i.label) : []
  }
  const check = (name, ok, detail) => { if (!ok) failed++; console.log(ok ? "PASS" : "FAIL", name, ok ? "" : detail) }
  let seen = await labels(30, 30)
  check("an icon link offers its address", seen.includes("Copy link address"), seen)
  menu?.items.find((i) => i.label === "Copy link address")?.click()
  check("and copies it exactly", copied === "https://jobs.example.test/1?a=b&c=d", copied)
  seen = await labels(40, 112)
  check("a text field offers paste", seen.includes("Paste") && !seen.includes("Copy page address"), seen)
  seen = await labels(300, 300)
  menu?.items.find((i) => i.label === "Copy page address")?.click()
  check("empty space copies the page address", copied === page, seen)
  // The real clipboard too, but only when it holds plain text that can be put back afterwards.
  const saved = await clipboard.readText()
  if (saved) {
    await clipboard.writeText(page)
    check("the system clipboard receives it", (await clipboard.readText()) === page, "")
    await clipboard.writeText(saved)
  } else console.log("SKIP the system clipboard holds no text to put back")
  server.close(); app.exit(failed ? 1 : 0)
})
