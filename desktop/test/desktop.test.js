// Update states and menus, without a window.
const test = require("node:test")
const assert = require("node:assert/strict")
const { EventEmitter } = require("node:events")
const { createUpdates, describe } = require("../updater")
const { menus, shortcuts, drawable, run } = require("../menu")

function setup(options = {}) {
  const updater = new EventEmitter(), seen = [], timers = []
  Object.assign(updater, { checks: 0, installs: 0, checkForUpdates() { this.checks++; return Promise.resolve(null) }, quitAndInstall() { this.installs++ } })
  const updates = createUpdates({ updater, packaged: true, onState: (s) => seen.push(s.phase), setTimer: (fn) => timers.push(fn), ...options })
  return { updater, updates, seen, timers }
}

test("a manual check is visible from start to finish", () => {
  const { updater, updates, timers } = setup()
  updates.check(true)
  assert.equal(describe(updates.state()).text, "Checking for updates…")
  updater.emit("update-not-available")
  assert.equal(describe(updates.state()).text, "OfferPath is up to date")
  timers.pop()()
  assert.equal(describe(updates.state()).text, "")
})

test("asking again never starts a second check; it points at the running one", () => {
  const { updater, updates } = setup()
  updates.check(true); updates.check(true); updates.check(true)
  assert.equal(updater.checks, 1)
  assert.equal(updates.state().nudge, 2)
  updater.emit("update-available", { version: "9.0.0" })
  updater.emit("download-progress", { percent: 41.7 })
  updates.check(true)
  assert.equal(updater.checks, 1)
  assert.equal(describe(updates.state()).text, "Downloading update · 41%")
  assert.equal(describe(updates.state()).busy, true)
})

test("asking during a silent background check shows that check", () => {
  const { updater, updates, seen } = setup()
  updates.check()
  assert.deepEqual(seen, [])
  updates.check(true)
  assert.equal(updater.checks, 1)
  updater.emit("update-not-available")
  assert.deepEqual(seen, ["checking", "current"])
})

test("background checks stay quiet when nothing is found or the network is down", () => {
  const { updater, updates, seen } = setup()
  updates.check(); updater.emit("error", new Error("offline"))
  updates.check(); updater.emit("update-not-available")
  assert.deepEqual(seen, [])
  assert.equal(updater.checks, 2)
})

test("failures the person can see offer another try", () => {
  const { updater, updates } = setup()
  updates.check(true); updater.emit("error", new Error("offline"))
  assert.deepEqual([updates.state().phase, describe(updates.state()).action], ["failed", "check"])
  updates.check(true)
  assert.equal(updater.checks, 2)
  updater.emit("update-available", { version: "9.0.0" }); updater.emit("error", new Error("cut off"))
  assert.equal(updates.state().phase, "failed")
})

test("progress only moves forward and never claims 100% before it is ready", () => {
  const { updater, updates } = setup()
  updater.emit("update-available", { version: "9.0.0" })
  for (const percent of [50, 20, 100]) updater.emit("download-progress", { percent })
  assert.equal(updates.state().percent, 99)
  updater.emit("update-downloaded", { version: "9.0.0" })
  assert.equal(describe(updates.state()).menu, "Restart to update to 9.0.0")
})

test("installing waits for unsaved work, says so, and happens once", async () => {
  let answer = false
  const { updater, updates, timers } = setup({ beforeInstall: async () => answer })
  updater.emit("update-downloaded", { version: "9.0.0" })
  await updates.install()
  assert.equal(updates.state().phase, "ready")
  answer = true
  await updates.install(); await updates.install()
  assert.equal(updates.state().phase, "installing")
  assert.equal(updater.installs, 0)
  timers.pop()()
  assert.equal(updater.installs, 1)
  updater.emit("error", new Error("could not start"))
  assert.equal(updates.state().phase, "failed")
})

test("a development copy explains itself", () => {
  const { updater, updates } = setup({ packaged: false })
  updates.check(); assert.equal(updates.state().phase, "idle")
  updates.check(true); assert.equal(updates.state().phase, "unavailable")
  assert.equal(updater.checks, 0)
})

const state = (update) => ({ mini: false, canBack: false, canForward: true, fullscreen: false, version: "1.7.0", update: describe(update) })
test("the menus run only commands that are listed and available", () => {
  const calls = [], on = new Proxy({}, { get: (_t, name) => (...a) => calls.push([name, ...a]) })
  const list = menus(on, state({ phase: "downloading", version: "9.0.0", percent: 5 }))
  for (const id of ["back", "update", "version", "nope", "forward", "copy"]) run(list, id)
  assert.deepEqual(calls, [["forward"], ["edit", "copy"]])
  assert.ok(drawable(list).every((menu) => menu.items.every((item) => typeof item.run === "undefined")))
})

test("shortcuts are unique and leave copy and paste to the page", () => {
  const keys = shortcuts(menus({}, state({ phase: "idle" }))).flatMap((menu) => menu.submenu.map((item) => item.accelerator))
  assert.equal(new Set(keys).size, keys.length)
  assert.ok(keys.includes("Ctrl+R") && !keys.includes("Ctrl+C"))
})
