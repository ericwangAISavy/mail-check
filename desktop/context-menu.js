// The right-click menu a web browser gives for free: copy a link, text or picture, paste,
// spelling, and the page's own address (this window has no address bar to copy it from).
const WEB = /^https?:/i, MAIL = /^mailto:/i

/** The address someone would paste elsewhere; "" when a link is not a real address (blob:, javascript:, #). */
function linkAddress(url) {
  if (WEB.test(url)) return { label: "Copy link address", text: url }
  if (!MAIL.test(url)) return null
  const address = url.slice(7).split("?")[0]
  try { return { label: "Copy email address", text: decodeURIComponent(address) } } catch { return { label: "Copy email address", text: address } }
}

/** Menu entries for what was clicked. `act` does the work, so this stays testable without a window. */
function template(params, act) {
  const groups = [], flags = params.editFlags || {}, selection = (params.selectionText || "").trim()
  const link = linkAddress(params.linkURL || "")
  if (params.isEditable && params.misspelledWord) groups.push([
    ...(params.dictionarySuggestions || []).slice(0, 5).map((word) => ({ label: word, click: () => act.replace(word) })),
    { label: "Add to dictionary", click: () => act.learn(params.misspelledWord) }])
  if (link) groups.push([
    ...(WEB.test(params.linkURL) ? [{ label: "Open link in browser", click: () => act.open(params.linkURL) }] : []),
    { label: link.label, click: () => act.copy(link.text) },
    ...(params.linkText && params.linkText.trim() && params.linkText.trim() !== link.text ? [{ label: "Copy link text", click: () => act.copy(params.linkText.trim()) }] : [])])
  if (params.mediaType === "image" && params.hasImageContents) groups.push([{ label: "Copy image", click: () => act.copyImage(params.x, params.y) }])
  if (params.isEditable) groups.push([
    { role: "undo", enabled: !!flags.canUndo }, { role: "redo", enabled: !!flags.canRedo }, { type: "separator" },
    { role: "cut", enabled: !!flags.canCut }, { role: "copy", enabled: !!flags.canCopy }, { role: "paste", enabled: !!flags.canPaste }, { role: "selectAll" }])
  else if (selection) groups.push([{ role: "copy" },
    ...(/^https?:\/\/\S+$/i.test(selection) && !link ? [{ label: "Open address in browser", click: () => act.open(selection) }] : [])])
  if (!groups.length) groups.push([
    { label: "Back", enabled: !!act.canBack, click: act.back }, { label: "Forward", enabled: !!act.canForward, click: act.forward }, { role: "reload" }])
  if (!params.isEditable && WEB.test(params.pageURL || "")) groups.push([{ label: "Copy page address", click: () => act.copy(params.pageURL) }])
  return groups.flatMap((group, i) => (i ? [{ type: "separator" }, ...group] : group))
}

function installContextMenu(win, { Menu, clipboard, shell }) {
  const wc = win.webContents
  wc.on("context-menu", (_event, params) => {
    const history = wc.navigationHistory
    Menu.buildFromTemplate(template(params, {
      copy: (text) => clipboard.writeText(text),
      open: (url) => void shell.openExternal(url),
      copyImage: (x, y) => wc.copyImageAt(x, y),
      replace: (word) => wc.replaceMisspelling(word),
      learn: (word) => wc.session.addWordToSpellCheckerDictionary(word),
      canBack: history.canGoBack(), canForward: history.canGoForward(),
      back: () => history.goBack(), forward: () => history.goForward(),
    })).popup({ window: win })
  })
}

module.exports = { installContextMenu, template, linkAddress }
