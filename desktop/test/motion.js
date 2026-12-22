// Motion check (development only): opens, switches and folds the card in the real Mini and records, on
// every frame, where the strip sits on screen. Run: node_modules/.bin/electron test/motion.js [down|up]
const { app, screen, BrowserWindow, session } = require("electron")
const http = require("node:http"), fs = require("node:fs"), os = require("node:os"), path = require("node:path")
const { createMini } = require("../mini/controller")
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const iso = (min) => new Date(Date.now() + min * 60000).toISOString()
const summary = { applications: { today: 149, unassigned: 0, bidders: [1, 2, 3, 4, 5, 6].map((id) => ({ id, name: `Bidder ${id}`, count: 50 - id * 6, color: id })) },
  priority: { total: 40, recent: 3, new: null, urgent: 0, waiting: 0, items: [{ pk: 1, category: "offer", label: "Offer", tier: "act", account: "a@work", received: iso(-20), fresh: true }] },
  reviews: { screenshots: 1 }, interviews: [180, 270, 1500, 9000].map((m, i) => ({ id: i + 1, start: iso(m), end: iso(m + 60), status: "Scheduled", stage: "Phone Screen", can_join: false, needs_review: true, company: `Company ${i}`, role: "Engineer" })),
  sync: { ok: true, running: false, auto: true, interval_minutes: 5, next_in: 100, updated_at: iso(-1) } }
const server = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json")
  res.end(JSON.stringify(req.url.startsWith("/api/auth/session") ? { role: "admin", username: "a", workspace_id: "w" } : summary))
})
app.on("window-all-closed", () => {})
app.whenReady().then(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const origin = `http://127.0.0.1:${server.address().port}`, area = screen.getPrimaryDisplay().workArea
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mini-motion-")), "s.json")
  fs.writeFileSync(file, JSON.stringify({ enabled: true, showWhen: "always", pinPanel: true, position: { x: area.x + area.width - 100, y: process.argv[2] === "up" ? area.y + area.height - 120 : area.y + 120 } }))
  await session.defaultSession.cookies.set({ url: origin, name: "offerpath_session", value: "a", httpOnly: true })
  const mini = createMini({ appUrl: origin, settingsFile: file, getMainWindow: () => null, showMain: () => null, quit() {}, iconPath: path.join(__dirname, "../build/icon.png") })
  mini.start(); await wait(2500)
  const win = BrowserWindow.getAllWindows()[0]
  if (!(await win.webContents.executeJavaScript("!!state.data"))) { console.log("FAIL  no data 2.5 s after start, long before the second poll"); return app.exit(1) }
  let resizes = 0; win.on("resize", () => resizes++)
  const run = async (name, js) => {
    resizes = 0
    const r = await win.webContents.executeJavaScript(`new Promise((done) => {
      const pill = document.getElementById("pill"), card = document.getElementById("panel"), seen = [], heights = [], gaps = []; let last = performance.now(); const t0 = last
      ;(${js})()
      const f = (t) => { const b = pill.getBoundingClientRect(); seen.push([Math.round(screenX + b.left), Math.round(screenY + b.top), Math.round(b.width)].join()); heights.push(card.hidden ? 0 : Math.round(card.getBoundingClientRect().height)); gaps.push(t - last); last = t
        if (t - t0 < 600) requestAnimationFrame(f); else done({ strip: [...new Set(seen)], heights: [...new Set(heights)].length, worst: Math.max(...gaps.slice(1)) }) }
      requestAnimationFrame(f) })`)
    console.log(name.padEnd(18), `strip positions ${r.strip.length} (${r.strip.slice(0, 4).join(" | ")})`, `card height steps ${r.heights}`, `native resizes ${resizes}`, `worst frame ${r.worst.toFixed(1)} ms`)
  }
  const click = (id) => `() => document.getElementById("${id}").click()`
  await run("open interviews", click("m-interviews"))
  await run("switch to priority", click("m-priority"))
  await run("fold", click("expand"))
  await run("tuck", click("brand"))
  await run("untuck", click("brand"))
  mini.destroy(); app.exit(0)
})
