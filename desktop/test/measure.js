// Idle resource sample for the Mini window (development only). Run: node_modules/.bin/electron test/measure.js
const { app, BrowserWindow, session } = require("electron")
const http = require("node:http"), fs = require("node:fs"), os = require("node:os"), path = require("node:path")
const { createMini } = require("../mini/controller")
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const server = http.createServer((req, res) => {
  if (req.url.startsWith("/api/mini/summary")) {
    const t = new Date(Date.now() + 90 * 60000).toISOString()
    res.setHeader("content-type", "application/json")
    return res.end(JSON.stringify({ applications: { today: 184, unassigned: 0, bidders: [] }, priority: { total: 9, recent: 2, urgent: 0, waiting: 0, items: [] },
      interviews: [{ id: 1, start: t, end: t, status: "Scheduled", stage: "", platform: "", can_join: false, needs_review: false }], sync: { ok: true, running: false, auto: true, interval_minutes: 5, updated_at: new Date().toISOString() } }))
  }
  res.setHeader("content-type", "text/html"); res.end("<title>x</title>")
})
app.on("window-all-closed", () => {})
app.whenReady().then(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const origin = `http://127.0.0.1:${server.address().port}`
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mini-m-")), "s.json")
  fs.writeFileSync(file, JSON.stringify({ enabled: true, showWhen: "always" }))
  await session.defaultSession.cookies.set({ url: origin, name: "offerpath_session", value: "a", httpOnly: true })
  const mini = createMini({ appUrl: origin, settingsFile: file, getMainWindow: () => null, showMain: () => null, quit() {}, iconPath: path.join(__dirname, "../build/icon.png") })
  mini.start()
  await wait(8000) // settle
  const mem = () => app.getAppMetrics().filter((m) => m.type === "Tab" || m.type === "Browser" || m.type === "GPU").map((m) => ({ type: m.type, cpu: m.cpu.percentCPUUsage, mb: Math.round(m.memory.workingSetSize / 1024) }))
  const samples = []
  for (let i = 0; i < 6; i++) { await wait(5000); samples.push(mem()) }
  const byType = {}
  for (const s of samples) for (const m of s) { (byType[m.type] ||= { cpu: [], mb: [] }); byType[m.type].cpu.push(m.cpu); byType[m.type].mb.push(m.mb) }
  const avg = (a) => (a.reduce((x, y) => x + y, 0) / a.length)
  for (const [type, v] of Object.entries(byType)) console.log(type.padEnd(8), "cpu avg", avg(v.cpu).toFixed(2) + "%", "max", Math.max(...v.cpu).toFixed(2) + "%", "| working set avg", Math.round(avg(v.mb)), "MB")
  mini.destroy(); app.exit(0)
})
