// Draws the title bar from the state it is sent. Every action goes back as a command id.
const $ = (id) => document.getElementById(id)
const MARKS = { checking: "M8 2.5a5.5 5.5 0 1 1-5.5 5.5", downloading: "M8 3v7m-3-3 3 3 3-3M4 13h8", ready: "M13 8a5 5 0 1 1-1.5-3.6M13 2.6v2.6h-2.6", installing: "M8 2.5a5.5 5.5 0 1 1-5.5 5.5",
  current: "m3.5 8.5 3 3 6-7", updated: "m3.5 8.5 3 3 6-7", failed: "M8 4.5v4M8 11.4v.1M8 2a6 6 0 1 1 0 12A6 6 0 0 1 8 2", unavailable: "M8 7.5v4M8 4.6v.1M8 2a6 6 0 1 1 0 12A6 6 0 0 1 8 2" }
let state = {}, open = -1, nudge = 0, phase = ""

const tops = () => [...$("menus").children]
const items = () => [...$("menu").querySelectorAll("button")]
const wrap = (n, size) => (n + size) % size

function close({ focus = false } = {}) {
  if (open < 0) return
  const top = tops()[open]
  open = -1
  $("menu").hidden = $("backdrop").hidden = true
  tops().forEach((button) => button.setAttribute("aria-expanded", "false"))
  if (focus) top.focus()
  else document.activeElement?.blur()
  bar.menu(false)
}

function fill(menu) {
  const focused = items().indexOf(document.activeElement)
  $("menu").replaceChildren(...menu.items.map((item) => {
    if (item.separator) return document.createElement("hr")
    const button = document.createElement("button"), label = document.createElement("span")
    button.setAttribute("role", "menuitem"); button.tabIndex = -1
    label.textContent = item.label; button.append(label)
    if (item.keys) { const keys = document.createElement("kbd"); keys.textContent = item.keys.replace("Left", "←").replace("Right", "→"); button.append(keys) }
    if (item.enabled) button.onclick = () => { close(); bar.run(item.id, { x: Math.round($("menu").offsetLeft), y: 36 }) }
    else button.setAttribute("aria-disabled", "true")
    button.onpointermove = () => { if (document.activeElement !== button) button.focus({ preventScroll: true }) }
    return button
  }))
  return focused
}

function show(index, { first = false } = {}) {
  if (open < 0) bar.menu(true)
  open = index
  const top = tops()[index]
  tops().forEach((button, i) => button.setAttribute("aria-expanded", String(i === index)))
  fill(state.menus[index])
  $("menu").setAttribute("aria-label", state.menus[index].label)
  $("menu").style.left = `${top.offsetLeft}px`
  $("menu").hidden = $("backdrop").hidden = false
  if (first) items()[0]?.focus(); else top.focus({ focusVisible: false })
}

function drawMenus() {
  if (tops().length !== state.menus.length) $("menus").replaceChildren(...state.menus.map(({ label }, index) => {
    const button = document.createElement("button")
    button.textContent = label
    button.setAttribute("role", "menuitem"); button.setAttribute("aria-haspopup", "menu"); button.setAttribute("aria-expanded", "false")
    button.tabIndex = index ? -1 : 0
    button.onpointerdown = (event) => { if (event.button === 0) { event.preventDefault(); if (open === index) close(); else show(index) } }
    button.onpointerenter = () => { if (open >= 0 && open !== index) show(index) }
    button.onclick = (event) => { if (event.detail === 0) show(index, { first: true }) } // keyboard and screen readers
    return button
  }))
  if (open >= 0) { const focused = fill(state.menus[open]); if (focused >= 0) items()[focused]?.focus() } // the update line changes while open
}

function drawUpdate({ phase: next, text, hint, action, busy, percent, version, nudge: times }) {
  const pill = $("update")
  pill.hidden = !text
  pill.dataset.phase = next
  pill.querySelector(".label").textContent = text
  pill.querySelector("path").setAttribute("d", MARKS[next] || "")
  pill.querySelector(".fill").style.width = next === "downloading" ? `${percent}%` : "0"
  pill.title = hint || ""
  pill.setAttribute("aria-disabled", String(!!busy))
  pill.onclick = action ? () => bar.run("update") : null
  if (times !== nudge) { nudge = times; pill.classList.remove("nudge"); void pill.offsetWidth; pill.classList.add("nudge") }
  if (next !== phase) { phase = next; $("announce").textContent = [text.replace(/ · \d+%$/, ""), hint].filter(Boolean).join(". ") }
  $("installing").hidden = next !== "installing"
  $("installing-title").textContent = `Installing OfferPath ${version}`
}

bar.onState((next) => {
  state = next
  document.body.classList.toggle("inactive", state.active === false)
  const root = document.documentElement.style, { colors } = state
  root.setProperty("--bg", colors.background); root.setProperty("--text", colors.text)
  root.setProperty("--accent", colors.accent); root.setProperty("--on-accent", colors.onAccent)
  if (state.active === false) close()
  if (state.menus) drawMenus()
  if (state.update) drawUpdate(state.update)
  $("back").disabled = !state.canBack
  $("forward").disabled = !state.canForward
})
bar.onFocus(() => tops()[0]?.focus())
for (const id of ["back", "forward", "reload"]) $(id).onclick = () => bar.run(id)
$("backdrop").onpointerdown = () => close()

addEventListener("keydown", (event) => {
  const list = items(), at = list.indexOf(document.activeElement), top = open >= 0 ? open : tops().indexOf(document.activeElement)
  const go = (n) => { list[wrap(n, list.length)]?.focus() }
  const across = (n) => { const to = wrap(top + n, tops().length); if (open >= 0) show(to, { first: true }); else tops()[to].focus() }
  if (event.key === "Alt" || event.key === "Escape") { if (open >= 0) close({ focus: event.key === "Escape" }); else { document.activeElement?.blur(); bar.menu(false) } }
  else if (top < 0) return
  else if (event.key === "ArrowRight") across(1)
  else if (event.key === "ArrowLeft") across(-1)
  else if (event.key === "ArrowDown") { if (open < 0) show(top, { first: true }); else go(at + 1) }
  else if (event.key === "ArrowUp") { if (open >= 0) go(at < 0 ? -1 : at - 1) }
  else if (event.key === "Home" && open >= 0) go(0)
  else if (event.key === "End" && open >= 0) go(-1)
  else return
  event.preventDefault()
})
addEventListener("contextmenu", (event) => event.preventDefault())
bar.ready()
