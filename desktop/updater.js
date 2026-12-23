// Automatic updates from the GitHub release marked "Latest" (see package.json build.publish).
// There is always exactly one state, shown in the title bar and the Help menu, so nobody has to
// guess whether an update is running or try again:
//   idle -> checking -> current | downloading -> ready -> installing      (failed can follow any step)
// Checks in the background stay silent until they find something.
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000
const NOTE_MS = 6000 // how long "up to date" and "updated" stay

/** Words for a state: `text` in the title bar, `menu` in the Help menu, and whether each can be clicked. */
function describe({ phase, version, percent }) {
  const name = version ? `OfferPath ${version}` : "the update"
  switch (phase) {
    case "checking": return { text: "Checking for updates…", menu: "Checking for updates…", busy: true }
    case "downloading": return { text: `Downloading update · ${percent}%`, menu: `Downloading ${name} · ${percent}%`, busy: true, hint: "You can keep working. OfferPath tells you when it is ready." }
    case "ready": return { text: "Restart to update", menu: `Restart to update to ${version}`, action: "install", hint: `${name} is ready. It also installs by itself the next time you quit OfferPath.` }
    case "installing": return { text: "Installing update…", menu: "Installing update…", busy: true }
    case "current": return { text: "OfferPath is up to date", menu: "Check for updates", action: "check" }
    case "updated": return { text: `Updated to ${version}`, menu: "Check for updates", action: "check" }
    case "failed": return { text: "Update failed · Try again", menu: "Update failed · Try again", action: "check", hint: "OfferPath could not get the update. Check your internet connection and try again." }
    case "unavailable": return { text: "Updates work in the installed app", menu: "Check for updates", action: "check" }
    default: return { text: "", menu: "Check for updates", action: "check" }
  }
}

function createUpdates({ updater, packaged, onState = () => {}, beforeInstall = async () => true, onInstall = () => {}, setTimer = setTimeout }) {
  let state = { phase: "idle", version: "", percent: 0, nudge: 0 }
  let checking = false, asked = false
  const set = (phase, more = {}) => {
    state = { ...state, percent: 0, ...more, phase }
    if (phase === "current" || phase === "updated" || phase === "unavailable") {
      const shown = state
      setTimer(() => { if (state === shown) set("idle") }, NOTE_MS)
    }
    onState(state)
  }
  const busy = () => ["checking", "downloading", "installing", "ready"].includes(state.phase)

  function check(manual = false) {
    // Asking again while something is already happening points at it instead of starting over.
    if (busy()) { if (manual) set(state.phase, { percent: state.percent, nudge: state.nudge + 1 }); return }
    if (!packaged) { if (manual) set("unavailable"); return }
    if (manual) { asked = true; set("checking") }
    if (checking) return
    checking = true
    // Failures arrive through the "error" event; the promises only need to not be left unhandled.
    Promise.resolve(updater.checkForUpdates()).then((result) => result?.downloadPromise?.catch(() => {}), () => {})
  }

  async function install() {
    if (state.phase !== "ready") return
    if (!(await beforeInstall())) return // the person chose to stay and save their work
    set("installing")
    onInstall(state)
    // Long enough to read that OfferPath reopens by itself.
    setTimer(() => updater.quitAndInstall(true, true), 2000)
  }

  updater.on("update-available", ({ version }) => { checking = asked = false; set("downloading", { version }) })
  updater.on("download-progress", ({ percent }) => {
    const whole = Math.max(0, Math.min(99, Math.floor(percent || 0)))
    if (state.phase === "downloading" && whole > state.percent) set("downloading", { percent: whole })
  })
  updater.on("update-not-available", () => { checking = false; if (asked) { asked = false; set("current") } })
  updater.on("update-downloaded", ({ version }) => { checking = asked = false; set("ready", { version }) })
  updater.on("error", () => {
    const visible = asked || state.phase === "downloading" || state.phase === "installing"
    checking = asked = false
    if (visible) set("failed") // a quiet background check just tries again later
  })
  return { check, install, state: () => state, updated: (version) => set("updated", { version }) }
}

module.exports = { createUpdates, describe, CHECK_EVERY_MS }
