// The only bridge between the Mini page and the desktop app: a handful of small,
// validated requests. The page gets no Node.js, no network and no cookies.
const { contextBridge, ipcRenderer } = require("electron")

const on = (channel) => (callback) => ipcRenderer.on(channel, (_event, payload) => callback(payload))

contextBridge.exposeInMainWorld("offerpathMini", {
  ready: () => ipcRenderer.send("mini:ready"),
  onState: on("mini:state"),
  onLayout: on("mini:layout"),
  onCollapse: on("mini:collapse"),
  onCommand: on("mini:command"),
  panel: (value) => ipcRenderer.send("mini:panel", value),
  dragStart: () => ipcRenderer.send("mini:drag-start"),
  dragMove: (delta) => ipcRenderer.send("mini:drag-move", delta),
  dragEnd: () => ipcRenderer.send("mini:drag-end"),
  menu: (point) => ipcRenderer.send("mini:menu", point),
  open: (target) => ipcRenderer.send("mini:open", target),
  join: (id) => ipcRenderer.send("mini:join", id),
  reviews: () => ipcRenderer.invoke("mini:reviews"),
  reviewImage: (id) => ipcRenderer.invoke("mini:review-image", id),
  reviewDecide: (id, decision) => ipcRenderer.invoke("mini:review-decide", id, decision),
  refresh: () => ipcRenderer.send("mini:refresh"),
  refreshIfStale: () => ipcRenderer.send("mini:refresh-if-stale"),
  tuck: (tucked) => ipcRenderer.send("mini:tuck", tucked === true),
  passThrough: (on) => ipcRenderer.send("mini:pass-through", on === true),
})
