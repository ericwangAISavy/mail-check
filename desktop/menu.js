// One list of commands for both the title bar's menus and the keyboard shortcuts.
const SEPARATOR = { separator: true }

/** `on` does the work; `state` is what is true right now. */
function menus(on, state) {
  return [
    { label: "OfferPath", items: [
      state.mini ? { id: "mini", label: "OfferPath Mini options…", run: on.miniOptions } : { id: "mini", label: "Turn on OfferPath Mini", run: on.miniOn },
      SEPARATOR,
      { id: "quit", label: "Quit", run: on.quit }] },
    { label: "Edit", items: [
      { id: "undo", label: "Undo", keys: "Ctrl+Z", native: true, run: () => on.edit("undo") },
      { id: "redo", label: "Redo", keys: "Ctrl+Y", native: true, run: () => on.edit("redo") },
      SEPARATOR,
      { id: "cut", label: "Cut", keys: "Ctrl+X", native: true, run: () => on.edit("cut") },
      { id: "copy", label: "Copy", keys: "Ctrl+C", native: true, run: () => on.edit("copy") },
      { id: "paste", label: "Paste", keys: "Ctrl+V", native: true, run: () => on.edit("paste") },
      { id: "selectAll", label: "Select all", keys: "Ctrl+A", native: true, run: () => on.edit("selectAll") }] },
    { label: "View", items: [
      { id: "back", label: "Back", keys: "Alt+Left", enabled: state.canBack, run: on.back },
      { id: "forward", label: "Forward", keys: "Alt+Right", enabled: state.canForward, run: on.forward },
      { id: "reload", label: "Reload", keys: "Ctrl+R", run: on.reload },
      SEPARATOR,
      { id: "zoomIn", label: "Zoom in", keys: "Ctrl+=", also: "Ctrl+Plus", run: () => on.zoom(1) },
      { id: "zoomOut", label: "Zoom out", keys: "Ctrl+-", run: () => on.zoom(-1) },
      { id: "zoomReset", label: "Actual size", keys: "Ctrl+0", run: () => on.zoom(0) },
      SEPARATOR,
      { id: "fullscreen", label: state.fullscreen ? "Leave full screen" : "Full screen", keys: "F11", run: on.fullscreen }] },
    { label: "Help", items: [
      { id: "copyAddress", label: "Copy page address", run: on.copyAddress },
      { id: "devtools", label: "Developer tools", keys: "Ctrl+Shift+I", run: on.devtools },
      SEPARATOR,
      { id: "update", label: state.update.menu, enabled: !state.update.busy, run: on.update },
      { id: "version", label: `Version ${state.version}`, enabled: false }] },
  ]
}

/** The invisible application menu: only there so shortcuts work wherever the focus is. */
function shortcuts(list) {
  return list.map(({ label, items }) => ({ label, submenu: items.filter((item) => item.keys && !item.native).flatMap((item) =>
    [item.keys, item.also].filter(Boolean).map((accelerator) => ({ label: item.label, accelerator, click: item.run }))) })).filter((menu) => menu.submenu.length)
}

/** What the title bar page needs to draw the menus; it can only send an id back. */
const drawable = (list) => list.map(({ label, items }) => ({ label, items: items.map(({ id, label, keys, enabled, separator }) => separator ? { separator } : { id, label, keys, enabled: enabled !== false }) }))

function run(list, id) {
  const item = list.flatMap((menu) => menu.items).find((entry) => entry.id === id)
  if (item && item.run && item.enabled !== false) item.run()
}

module.exports = { menus, shortcuts, drawable, run }
