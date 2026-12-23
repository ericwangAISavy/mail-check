// Visual QA harness (development only): renders the real Mini page with sample data
// and saves screenshots. Run: node_modules/.bin/electron test/harness.js <outDir>
const { app, BrowserWindow, ipcMain, nativeTheme } = require("electron")
const fs = require("node:fs")
const path = require("node:path")
const place = require("../mini/placement")
const out = process.argv[2] || path.join(__dirname, "shots")
fs.mkdirSync(out, { recursive: true })
const { SIZES } = { SIZES: { standard: { width: 356, height: 80 }, compact: { width: 68, height: 80 } } }
const iso = (min) => new Date(Date.now() + min * 60000).toISOString()
const people = (names, counts) => names.map((name, i) => ({ id: i + 1, name, count: counts[i] ?? 0, color: i % 7 }))
const base = (over = {}) => ({
  generated_at: iso(0),
  applications: { today: 184, unassigned: 0, day: "2026-12-20", timezone: "America/Chicago",
    bidders: people(["Daniel", "Darah2", "EW", "Jay", "Nani", "Nifemi", "Sam", "Solos"], [42, 35, 31, 26, 21, 15, 9, 5]) },
  priority: { total: 212, recent: 5, new: 3, urgent: 0, waiting: 0, items: [
    { pk: 1, category: "interview_invite", label: "Interview invite", tier: "act", account: "daniel@work", received: iso(-25), fresh: true },
    { pk: 2, category: "assessment", label: "Assessment", tier: "act", account: "jay@work", received: iso(-130), fresh: true },
    { pk: 3, category: "info_request", label: "Needs a reply", tier: "reply", account: "nani@work", received: iso(-60 * 30), fresh: false },
    { pk: 4, category: "offer", label: "Offer", tier: "act", account: "sam@work", received: iso(-60 * 50), fresh: false } ] },
  interviews: [
    { id: 11, start: iso(23), end: iso(83), status: "Scheduled", stage: "Phone Screen", platform: "Zoom", can_join: true, needs_review: false, company: "Northwind Labs", role: "Senior Engineer" },
    { id: 12, start: iso(60 * 26), end: iso(60 * 27), status: "Rescheduled", stage: "Technical Interview", platform: "Teams", can_join: true, needs_review: false, company: "Contoso", role: "Backend Developer" },
    { id: 13, start: iso(60 * 75), end: iso(60 * 76), status: "Scheduled", stage: "Onsite", platform: "", can_join: false, needs_review: true, company: "Fabrikam", role: "Staff Engineer" } ],
  reviews: { screenshots: 6 },
  sync: { running: false, ok: true, message: "", updated_at: iso(-1), auto: true, interval_minutes: 5, next_in: 120 }, ...over })
const state = (data, extra = {}, settings = {}) => ({ data, session: "ok", fetchedAt: Date.now(), error: false, settings: { compact: false, privacy: false, showSubjects: false, pinPanel: false, ...settings }, ...extra })

const PAGE = `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="860" font-family="Segoe UI"><rect width="1440" height="860" fill="#fff"/><rect width="1440" height="72" fill="#12323b"/><text x="60" y="46" font-size="26" fill="#fff">Northwind Labs Careers</text><text x="220" y="220" font-size="40" fill="#152">Thank you for applying!</text><text x="220" y="280" font-size="22" fill="#333">Your application for Senior Engineer was submitted. We will be in touch soon.</text><rect x="220" y="340" width="1000" height="320" rx="12" fill="#f1f4f5"/><text x="250" y="400" font-size="20" fill="#444">Application ID 48213-A</text></svg>`).toString("base64")}`
const reviewItem = (n, bidder_id, company, over = {}) => ({ id: String(n).repeat(32), tab_id: bidder_id, bidder_id, row_id: "r", received_at: Date.now() / 1000 - 5400 * (6 - n), account: "daniel@work", company, role: "Senior Engineer", job_host: "job-boards.greenhouse.io", page_host: "job-boards.greenhouse.io", email: false, ...over })
const reviewQueue = (items) => ({ ok: true, queue: { total: items.length, items, bidders: [[1, "Daniel"], [2, "Darah2"], [3, "EW"]].map(([id, name]) => { const mine = items.filter((i) => i.bidder_id === id); return { id, name, color: id, removed: false, waiting: mine.length, oldest: mine[0] ? mine[0].received_at : null, approved_today: 4, rejected_today: 0 } }) } })
const queued = [reviewItem(1, 1, "Northwind Labs", { email: true }), reviewItem(2, 1, "Contoso"), reviewItem(3, 1, "Fabrikam"), reviewItem(4, 2, "Bartholomew Featherstonehaugh Industries", { page_host: "jobs.lever.co" }), reviewItem(5, 2, "Acme")]
let reviewAnswer = reviewQueue(queued)
ipcMain.handle("mini:reviews", () => reviewAnswer)
ipcMain.handle("mini:review-image", () => ({ ok: true, url: PAGE }))
ipcMain.handle("mini:review-decide", () => ({ ok: true }))
const startAll = `document.querySelector("[data-act=review-start]").click()`

const only = process.argv[3] || "" // e.g. "4": just the scenarios whose name starts with it
const scenarios = {
  "40-reviews": { s: state(base()), click: "m-reviews" },
  "41-review-one": { s: state(base()), click: "m-reviews", js: startAll },
  "42-review-other-site": { s: state(base()), click: "m-reviews", js: `document.querySelector(".person[data-id='2']").click()`, dock: "left" },
  "43-review-zoomed": { s: state(base()), click: "m-reviews", js: `${startAll};setTimeout(()=>document.dispatchEvent(new KeyboardEvent("keydown",{key:"z",bubbles:true})),200)` },
  "44-review-privacy": { s: state(base(), {}, { privacy: true }), click: "m-reviews", js: startAll },
  "45-review-done": { s: state(base()), click: "m-reviews", reviews: reviewQueue([]) },
  "46-review-error": { s: state(base()), click: "m-reviews", reviews: { ok: false, error: "Can't reach OfferPath." } },
  "47-review-up": { s: state(base()), click: "m-reviews", js: startAll, bottom: true },
  "01-standard": { s: state(base()) },
  "02-compact": { s: state(base(), {}, { compact: true }) },
  "34-no-reviews": { s: state(base({ reviews: { screenshots: 0 } })) },
  "35-many-reviews-left": { s: state(base({ reviews: { screenshots: 128 } })), dock: "left" },
  "03-apps": { s: state(base()), view: "apps" },
  "04-priority": { s: state(base({ priority: { ...base().priority, urgent: 2 } })), click: "m-priority" },
  "05-interviews": { s: state(base()), click: "m-interviews" },
  "06-overview": { s: state(base({ priority: { ...base().priority, urgent: 1 } })), click: "expand" },
  "07-attention-bar": { s: state(base({ priority: { ...base().priority, urgent: 2, recent: 7 } })) },
  "08-imminent-bar": { s: state(base({ interviews: [{ ...base().interviews[0], start: iso(3), end: iso(63) }] })) },
  "09-live-bar": { s: state(base({ interviews: [{ ...base().interviews[0], start: iso(-10), end: iso(50) }] })) },
  "10-empty": { s: state(base({ applications: { ...base().applications, today: 0, bidders: people(["Ann", "Ben"], [0, 0]) }, priority: { total: 0, recent: 0, urgent: 0, waiting: 0, items: [] }, interviews: [] })), click: "expand" },
  "11-signed-out": { s: state(null, { session: "signed-out", fetchedAt: 0 }), view: "apps" },
  "12-offline-stale": { s: state(base(), { error: true }), view: "apps" },
  "13-sync-error": { s: state(base({ sync: { running: false, ok: false, message: "Mail check failed", updated_at: iso(-200), auto: true, interval_minutes: 5 } })), click: "expand" },
  "14-large-numbers": { s: state(base({ applications: { ...base().applications, today: 12480 }, priority: { ...base().priority, recent: 1204, total: 5100 }, interviews: [{ ...base().interviews[0], start: iso(60 * 3 + 5), end: iso(60 * 4) }] })) },
  "15-many-long-names": { s: state(base({ applications: { ...base().applications, today: 233, unassigned: 4, bidders: people(["Bartholomew Featherstonehaugh-Smythe", "Christopher", "Dmitri Alexandrovich Volkov", "Eve", "Fatima", "Gwendolyn", "Hiro", "Ines", "Jorge", "Kwame", "Lena", "Mateo"], [48, 40, 33, 27, 22, 18, 15, 12, 9, 6, 3, 0]) } })), view: "apps" },
  "16-privacy": { s: state(base(), {}, { privacy: true }), view: "apps" },
  "17-subjects": { s: state(base({ priority: { ...base().priority, items: base().priority.items.map((i) => ({ ...i, subject: "Next steps for your application", sender: "Recruiting" })) } }), {}, { showSubjects: true }), click: "m-priority" },
  "18-light-standard": { s: state(base()), theme: "light" },
  "19-light-apps": { s: state(base()), view: "apps", theme: "light" },
  "20-up-direction": { s: state(base()), view: "apps", bottom: true },
  "21-bar-signed-out": { s: state(null, { session: "signed-out", fetchedAt: 0 }) },
  "22-bar-server-error": { s: state(null, { error: true, reason: "HTTP 500", fetchedAt: 0 }) },
  "23-bar-connecting": { s: state(null, { fetchedAt: 0 }) },
  "24-bar-compact-offline": { s: state(null, { error: true, reason: "fetch failed", fetchedAt: 0 }, { compact: true }) },
  "25-bar-syncing": { s: state(base({ sync: { ...base().sync, running: true } })) },
  "27-dock-left": { s: state(base()), dock: "left" },
  "28-dock-left-panel": { s: state(base()), dock: "left", click: "expand" },
  "29-orb": { s: state(base(), {}, { compact: true }) },
  "30-orb-due": { s: state(base({ interviews: [{ ...base().interviews[0], start: iso(3), end: iso(63) }] }), {}, { compact: true }) },
  "31-view-menu": { s: state(base()), click: "expand", js: `document.getElementById("view").click()` },
  "36-review-heavy": { s: state(base({ interviews: ["Castelion", "Pushpay", "Korrine with 1872 consulting", "Farm Credit Bank of Texas", "The Walt Disney Company"].map((company, i) => ({ id: i + 1, start: iso([180, 270, 275, 1500, 9000][i]), end: iso([240, 300, 330, 1560, 9060][i]), status: "Scheduled", stage: ["Phone Screen", "Other", "Phone Screen", "Onsite", "Phone Screen"][i], platform: "", can_join: false, needs_review: i < 4, company, role: i === 4 ? "Sr Software Engineer" : "" })) })), click: "m-interviews" },
  "37-up-menu": { s: state(base()), click: "expand", bottom: true, js: `document.getElementById("view").click()` },
  "38-empty-menu": { s: state(base({ interviews: [] })), click: "m-interviews", js: `document.getElementById("view").click()` },
  "48-orb-thousands": { s: state(base({ applications: { ...base().applications, today: 1284 } }), {}, { compact: true }) },
  "49-orb-zero": { s: state(base({ applications: { ...base().applications, today: 0 } }), {}, { compact: true }) },
  "50-orb-offline": { s: state(base(), { error: true, reason: "fetch failed", fetchedAt: Date.now() - 20 * 60000 }, { compact: true }) },
  "39-orb-left": { s: state(base(), {}, { compact: true }), dock: "left" },
  "32-floating": { s: state(base()), dock: "" },
  "33-long-title": { s: state(base({ interviews: [{ ...base().interviews[0], company: "Bartholomew Featherstonehaugh Industries International" }] })) },
  "26-light-signed-out": { s: state(null, { session: "signed-out", fetchedAt: 0 }), theme: "light" },
}

app.on("window-all-closed", () => {})
app.whenReady().then(async () => {
  for (const [name, sc] of Object.entries(scenarios)) {
    if (!name.startsWith(only)) continue
    reviewAnswer = sc.reviews || reviewQueue(queued)
    nativeTheme.themeSource = sc.theme || "dark"
    const compact = !!sc.s.settings.compact
    const size = SIZES[compact ? "compact" : "standard"]
    const area = { x: 0, y: 0, width: 1280, height: 800 }
    const dock = sc.dock ?? "right"
    const anchor = { x: dock === "left" ? 0 : dock === "" ? 400 : area.width - size.width, y: sc.bottom ? 700 : 20, ...size }
    const align = dock || "right", { direction, room } = place.cardRoom(anchor, area, 440)
    const win = new BrowserWindow({ ...anchor, width: 356, show: true, frame: false, resizable: false, useContentSize: true, transparent: true, backgroundColor: "#00000000",
      webPreferences: { preload: path.join(__dirname, "../mini/preload.js"), sandbox: true, contextIsolation: true } })
    const ready = new Promise((r) => ipcMain.once("mini:ready", r))
    for (let attempt = 0; attempt < 3; attempt++) { try { await win.loadFile(path.join(__dirname, "../mini/ui/index.html")); break } catch (e) { console.log("retry", e.message); await new Promise((r) => setTimeout(r, 500)) } }
    await ready
    const layoutFor = (open) => {
      win.setBounds(place.windowBounds(anchor, { width: 356, align, direction, reserve: open || direction === "up" ? room : 0 }))
      return { direction, room, open, mode: compact ? "compact" : "standard", dock, align }
    }
    const onPanel = (_e, v) => win.webContents.send("mini:layout", layoutFor(v.open))
    ipcMain.on("mini:panel", onPanel)
    win.webContents.send("mini:layout", layoutFor(false))
    win.webContents.send("mini:state", sc.s)
    await new Promise((r) => setTimeout(r, 900))
    if (sc.view) {
      await win.webContents.executeJavaScript(`document.getElementById("expand").click()`); await new Promise((r) => setTimeout(r, 400))
      await win.webContents.executeJavaScript(`document.getElementById("view").click()`); await new Promise((r) => setTimeout(r, 100))
      await win.webContents.executeJavaScript(`document.querySelector('[data-view=${sc.view}]').click()`); await new Promise((r) => setTimeout(r, 500))
    }
    if (sc.click) { await win.webContents.executeJavaScript(`document.getElementById(${JSON.stringify(sc.click)}).click()`); await new Promise((r) => setTimeout(r, 500)) }
    if (sc.js) { await win.webContents.executeJavaScript(sc.js); await new Promise((r) => setTimeout(r, 400)) }
    const image = await win.webContents.capturePage()
    fs.writeFileSync(path.join(out, name + ".png"), image.toPNG())
    const b = win.getBounds()
    console.log(name, b.width + "x" + b.height)
    ipcMain.removeListener("mini:panel", onPanel)
    win.destroy()
    await new Promise((r) => setTimeout(r, 400))
  }
  app.quit()
})
