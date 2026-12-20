// OfferPath Mini preferences. They belong to this computer (window position, always
// on top), so they live beside the window state in the app's user-data folder
// rather than in the workspace on the server.
const fs = require("node:fs")

const DEFAULTS = Object.freeze({
  enabled: false, // existing users keep today's behaviour until they turn Mini on
  hidden: false, // tray-only: Mini stays on but out of sight
  closeToTray: true, // while Mini is on, closing the main window hides it instead of quitting
  showWhen: "main-hidden", // "main-hidden" | "always"
  compact: false,
  alwaysOnTop: true,
  rememberPosition: true,
  edgeSnapping: true,
  privacy: false, // mask names of bidders, companies and mailboxes
  showSubjects: false, // message subjects and senders stay out of Mini unless asked for
  pinPanel: false, // keep an opened panel open when clicking elsewhere
  launchAtLogin: false,
  shortcutEnabled: false,
  position: null, // { x, y }
})
const SHOW_WHEN = ["main-hidden", "always"]

/** Accept only known keys of the right type; anything else falls back to the default. */
function sanitize(value) {
  const input = value && typeof value === "object" ? value : {}
  const out = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    if (key === "position") {
      const p = input.position
      out.position = p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: Math.round(p.x), y: Math.round(p.y) } : null
    } else if (key === "showWhen") out.showWhen = SHOW_WHEN.includes(input.showWhen) ? input.showWhen : DEFAULTS.showWhen
    else if (typeof input[key] === "boolean") out[key] = input[key]
  }
  return out
}

function load(file) {
  try { return sanitize(JSON.parse(fs.readFileSync(file, "utf8"))) } catch { return sanitize({}) }
}

/** Write through a temp file so a crash cannot leave half a settings file. */
function save(file, settings) {
  try {
    fs.writeFileSync(file + ".tmp", JSON.stringify(sanitize(settings)))
    fs.renameSync(file + ".tmp", file)
  } catch { /* a missing preference is harmless */ }
}

module.exports = { DEFAULTS, sanitize, load, save }
