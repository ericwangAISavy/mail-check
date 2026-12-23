// The title bar page can receive its state and send back a command id. Nothing else.
const { contextBridge, ipcRenderer } = require("electron")
contextBridge.exposeInMainWorld("bar", {
  onState: (fn) => ipcRenderer.on("bar:state", (_event, state) => fn(state)),
  onFocus: (fn) => ipcRenderer.on("bar:focus", () => fn()),
  ready: () => ipcRenderer.send("bar:ready"),
  menu: (open) => ipcRenderer.send("bar:menu", open),
  run: (id, at) => ipcRenderer.send("bar:run", id, at),
})
