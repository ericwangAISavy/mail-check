const read = key => chrome.storage.session.get(key).then(result => result[key])
const write = (key, value) => chrome.storage.session.set({[key]:value})
let activeCapture
let launching = false
let pendingNavigation = Promise.resolve()

function updateAttempt(action) {
  const result = pendingNavigation.then(action)
  pendingNavigation = result.catch(() => {})
  return result
}

const previewSlot = tabId => `preview:${tabId}`
const noticeSlot = tabId => `notice:${tabId}`
// Last decision OfferPath reported for an attempt, so a local refresh needs no network.
const statusSlot = attempt => `status:${attempt}`
const readTabs = async () => await read("applicationTabs") || {}
const expired = tab => !!tab?.attempt && tab.expires * 1000 <= Date.now()

async function resetApplications() {
  const tabs = await readTabs()
  await chrome.storage.session.remove(["applicationTabs", ...Object.keys(tabs).flatMap(id => [previewSlot(id), noticeSlot(id)])])
}

function clearPreview(tabId, key) {
  return updateAttempt(async () => {
    const slot = previewSlot(tabId)
    if (key && (await read(slot))?.key === key) await chrome.storage.session.remove(slot)
  })
}

function safePage(value) {
  try {
    const url = new URL(value)
    if (url.protocol === "https:" && !url.username && !url.password) {
      return url.origin + url.pathname
    }
  } catch {}
  return null
}

function matchesCapturePage(context, frame) {
  return frame?.documentLifecycle === "active" && frame.documentId === context.documentId &&
    safePage(frame.url) === context.path
}

function posting(value) {
  if (!value) return null
  const url = new URL(value)
  const parts = url.pathname.replace(/^\//, "").split("/")
  if (["boards.greenhouse.io","job-boards.greenhouse.io"].includes(url.hostname) && parts[1] === "jobs" && /^\d+$/.test(parts[2])) {
    return `greenhouse:${parts[0]}:${parts[2]}`
  }
  if (["jobs.ashbyhq.com","jobs.lever.co","jobs.eu.lever.co"].includes(url.hostname) &&
      /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(parts[1])) return `${url.hostname}:${parts[0]}:${parts[1].toLowerCase()}`
  if (url.hostname.endsWith(".myworkdayjobs.com")) {
    const reference = /(?:^|[^a-z0-9])(R[-_]?\d{4,})(?![a-z0-9])/i.exec(url.pathname)
    if (reference) return `${url.hostname}:${reference[1].toUpperCase()}`
  }
  return null
}

// Whether this move is one a bidder normally makes while applying. An unusual
// one is still followed (and flagged) so a redirect or a back button never costs
// the bidder their place; only a different job posting ends the association.
function expectedMove(context, details, page) {
  const qualifiers = details.transitionQualifiers || []
  const originalPage = safePage(context.url)
  const redirected = qualifiers.some(q => q === "server_redirect" || q === "client_redirect")
  // Chrome can report an extension-initiated navigation as typed even when the
  // first committed document is the result of a redirect.
  const firstDocument = !context.documentId
  if (context.followed && firstDocument) return true
  if (firstDocument && page.replace(/\/$/, "") === originalPage?.replace(/\/$/, "")) return true
  const previous = context.path || context.url
  const sameOrigin = new URL(previous).origin === new URL(page).origin
  if (firstDocument && redirected) return true
  if (!firstDocument && context.documentId === details.documentId && sameOrigin) return true
  if (qualifiers.includes("from_address_bar") || !firstDocument && details.transitionType === "typed") return false
  if (sameOrigin || redirected) return true
  if (context.documentId && ["link", "form_submit"].includes(details.transitionType)) return true
  if (qualifiers.includes("forward_back") && new URL(context.url).origin === new URL(page).origin) return true
  return false
}

function judge(context, details) {
  const page = safePage(details.url)
  // Error pages, http pages and the like are not application pages, but they are
  // also not a reason to forget the job: capture simply waits for a real page.
  if (!page) return {verdict:"ignore", reason:"unsupported-page"}
  if (new URL(page).origin === context.offerPathOrigin) return {verdict:"ignore", reason:"offerpath-page"}
  const originalJob = context.posting || posting(safePage(context.url))
  const nextJob = posting(page)
  if (originalJob && nextJob && originalJob !== nextJob) return {verdict:"invalid", reason:"different-posting", path:page}
  const expected = expectedMove(context, details, page)
  return {verdict:"accept", path:page, unverified:!expected, reason:expected ? "" : "unusual-navigation"}
}

// Navigation diagnostics: what the extension saw and decided, kept only for this
// browser session and only as origin + path (never queries, fragments or credentials).
const DIAGNOSTIC_LIMIT = 40
function describe(value) {
  const page = safePage(value)
  if (page) return page.replace(/^https:\/\//, "")
  try {return new URL(value).protocol + "(not tracked)"} catch {return "(unreadable)"}
}
async function record(context, details, outcome) {
  try {
    const list = await read("diagnostics") || []
    list.push({at:new Date().toISOString(), tab:details.tabId, from:describe(context?.path || context?.url || ""),
      to:describe(details.url), type:details.transitionType || "", qualifiers:details.transitionQualifiers || [],
      verdict:outcome.verdict, reason:outcome.reason || ""})
    await write("diagnostics", list.slice(-DIAGNOSTIC_LIMIT))
  } catch {}
}

async function bridge(pair, operation, data = {}) {
  if (!pair) throw new Error("Connect to OfferPath from the Sourcing tab.")
  const result = await chrome.tabs.sendMessage(pair.tabId, {target:"offerpath-bridge", operation,
    workspace:pair.workspace, bidder:pair.bidder, ...data}, {documentId:pair.documentId}).catch(() => null)
  if (!result || result.error) {
    const error = new Error(result?.error || "Reconnect from the OfferPath Sourcing tab.")
    error.reconnect = !result || result.reconnect
    error.location = result?.location
    throw error
  }
  return result
}

async function pair(tab) {
  const frame = await chrome.webNavigation.getFrame({tabId:tab.id, frameId:0})
  const url = new URL(frame?.url)
  const {origin} = await chrome.storage.local.get("origin")
  if (!origin) throw new Error("Save your OfferPath web address first.")
  if (url.origin !== origin || url.pathname.replace(/\/$/, "") !== "/sourcing") {
    throw new Error("Open Sourcing on your configured OfferPath site to connect.")
  }
  await chrome.scripting.executeScript({target:{tabId:tab.id}, files:["bridge.js"]})
  const context = {tabId:tab.id, documentId:frame.documentId, origin:url.origin}
  const authorization = await bridge(context, "session")
  await updateAttempt(async () => {
    const settings = await chrome.storage.local.get("origin")
    if (settings.origin !== url.origin) throw new Error("Open Sourcing on your configured OfferPath site to connect.")
    const previous = await read("pair")
    const sameBidder = previous?.origin === url.origin &&
      previous.workspace === authorization.workspace && previous.bidder === authorization.bidder
    if (!sameBidder) {
      await resetApplications()
    }
    await chrome.storage.session.remove([noticeSlot(tab.id),"appearance"])
    await write("pair", {...context, ...authorization, windowId:tab.windowId})
  })
}

function isPairedDocument(linked, sender) {
  return linked && sender.tab?.id === linked.tabId && sender.documentId === linked.documentId && sender.origin === linked.origin
}

async function syncAppearance(message, sender) {
  const linked = await read("pair")
  if (!isPairedDocument(linked, sender)) return
  await write("appearance", {tabId:linked.tabId, documentId:linked.documentId,
    theme:message.theme === "light" ? "light" : "dark", palette:message.palette})
}

async function focusTab(tab) {
  try {
    await chrome.tabs.update(tab.id, {active:true})
    await chrome.windows.update(tab.windowId, {focused:true})
    return true
  } catch (error) {
    if (!await chrome.tabs.get(tab.id).catch(() => null)) return false
    throw error
  }
}

async function focusExistingJob(requested) {
  const existing = Object.values(await readTabs()).find(tab => !tab.invalid && !expired(tab) &&
    tab.sourcingTab === requested.tabId && tab.rowId === requested.rowId)
  if (!existing) return false
  const tab = await chrome.tabs.get(existing.tabId).catch(() => null)
  if (!tab) return false
  return focusTab(tab)
}

async function launch(message, sender, fromPanel = false) {
  const linked = await read("pair")
  if (!linked || !fromPanel && !isPairedDocument(linked, sender)) {
    throw new Error("Connect the extension from this OfferPath tab first.")
  }
  if (launching || activeCapture) throw new Error("Wait for the current application action to finish.")
  launching = true
  let destination
  try {
    await pendingNavigation
    if (await focusExistingJob(message)) return {ok:true, focused:true}
    const platform = await chrome.tabs.get(linked.tabId)
    destination = await chrome.tabs.create({windowId:fromPanel && Number.isInteger(message.windowId) ? message.windowId : platform.windowId,
      url:"about:blank", active:false})
    const data = await bridge(linked, "launch", {tabId:message.tabId, rowId:message.rowId, created:message.created, version:message.version,
      operationId:message.operationId || crypto.randomUUID()})
    const url = new URL(data.url)
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("This application destination is unavailable.")
    }
    await updateAttempt(async () => {
      const current = await read("pair")
      if (current?.origin !== linked.origin || current.workspace !== linked.workspace || current.bidder !== linked.bidder) {
        throw new Error("Your OfferPath session changed. Open the job again from To do.")
      }
      const tabs = await readTabs()
      tabs[destination.id] = {...data, tabId:destination.id, windowId:destination.windowId,
        sourcingTab:message.tabId, rowId:message.rowId, offerPathOrigin:linked.origin,
        path:null, documentId:null}
      await write("applicationTabs", tabs)
    })
    await chrome.tabs.update(destination.id, {url:data.url, active:true})
    return {ok:true}
  } catch (error) {
    if (destination) await chrome.tabs.remove(destination.id).catch(() => {})
    throw error
  } finally {launching = false}
}

async function navigate(details) {
  if (details.frameId !== 0 || details.documentLifecycle !== "active") return
  const tabs = await readTabs()
  const context = tabs[details.tabId]
  // A tab that left the job's posting recovers on its own when it comes back.
  if (!context || context.invalid && context.invalidReason !== "posting") return
  if (context.standalone) {
    delete tabs[details.tabId]
    await chrome.storage.session.remove(previewSlot(details.tabId))
    await write("applicationTabs", tabs)
    return
  }
  if (!context.documentId && /^(?:about:blank$|chrome-error:)/.test(details.url)) return
  const outcome = judge(context, details)
  await record(context, details, outcome)
  if (outcome.verdict === "ignore") return
  const invalid = outcome.verdict === "invalid"
  if (invalid) await chrome.storage.session.remove(previewSlot(details.tabId))
  tabs[details.tabId] = {...context, path:invalid ? null : outcome.path, documentId:details.documentId,
    posting:context.posting || (invalid ? undefined : posting(outcome.path)),
    unverified:!invalid && outcome.unverified,
    invalid, invalidReason:invalid ? "posting" : undefined}
  await write("applicationTabs", tabs)
}

function trackNavigation(details) {
  if (details.frameId !== 0 || details.documentLifecycle !== "active") return
  if (activeCapture && activeCapture.tabId === details.tabId && !matchesCapturePage(activeCapture, details)) {
    activeCapture.changed = true
  }
  void updateAttempt(() => navigate(details))
}

chrome.webNavigation.onCommitted.addListener(trackNavigation)
chrome.webNavigation.onHistoryStateUpdated.addListener(trackNavigation)
chrome.webNavigation.onReferenceFragmentUpdated.addListener(trackNavigation)
chrome.tabs.onActivated.addListener(({tabId, windowId}) => {
  if (activeCapture && activeCapture.windowId === windowId && activeCapture.tabId !== tabId) activeCapture.changed = true
})
chrome.tabs.onRemoved.addListener(tabId => void invalidate(tabId))
chrome.tabs.onAttached.addListener((tabId, {newWindowId}) => {
  if (activeCapture && tabId === activeCapture.tabId) activeCapture.changed = true
  void updateAttempt(async () => {
    const tabs = await readTabs()
    if (!tabs[tabId]) return
    tabs[tabId] = {...tabs[tabId], windowId:newWindowId}
    await write("applicationTabs", tabs)
  })
})
// Chrome swaps a tab for a prerendered one without the bidder doing anything.
chrome.tabs.onReplaced.addListener((added, removed) => {
  if (activeCapture && removed === activeCapture.tabId) activeCapture.changed = true
  void updateAttempt(async () => {
    const tabs = await readTabs()
    if (!tabs[removed]) return
    const preview = await read(previewSlot(removed))
    tabs[added] = {...tabs[removed], tabId:added}
    delete tabs[removed]
    await chrome.storage.session.remove([previewSlot(removed), noticeSlot(removed)])
    if (preview) await write(previewSlot(added), preview)
    await write("applicationTabs", tabs)
  })
})
// An "Apply" button that opens a new tab keeps the job: the new tab inherits it.
chrome.webNavigation.onCreatedNavigationTarget.addListener(details => {
  void updateAttempt(async () => {
    const tabs = await readTabs()
    const source = tabs[details.sourceTabId]
    if (!source || source.standalone || source.invalid || expired(source) || tabs[details.tabId]) return
    const tab = await chrome.tabs.get(details.tabId).catch(() => null)
    if (!tab) return
    const {path, documentId, preview, unverified, ...inherited} = source
    tabs[details.tabId] = {...inherited, tabId:details.tabId, windowId:tab.windowId, path:null, documentId:null, followed:true}
    await write("applicationTabs", tabs)
    await record(source, {...details, tabId:details.tabId}, {verdict:"follow", reason:"opened-from-job-tab"})
  })
})

function invalidate(tabId) {
  if (activeCapture && tabId === activeCapture.tabId) activeCapture.changed = true
  return updateAttempt(async () => {
    const tabs = await readTabs()
    await chrome.storage.session.remove([previewSlot(tabId), noticeSlot(tabId)])
    if (!tabs[tabId]) return
    delete tabs[tabId]
    await write("applicationTabs", tabs)
  })
}

async function checkDocument(context) {
  if (!context || context.invalid || expired(context)) {
    throw new Error("Open the job from OfferPath again.")
  }
  if (!context.path) throw new Error("Wait for the application page to finish loading, then try again.")
  const [frame, active] = await Promise.all([
    chrome.webNavigation.getFrame({tabId:context.tabId, frameId:0}),
    chrome.tabs.query({active:true, windowId:context.windowId}),
  ])
  if (active[0]?.id !== context.tabId) throw new Error("Switch back to the tab you want to capture.")
  if (!matchesCapturePage(context, frame)) throw new Error("The page changed. Once it loads, capture it again.")
}

async function capture(context, fromPanel = false) {
  if (activeCapture || launching) throw new Error("Wait for the current screenshot action to finish.")
  // Chrome pins the stream to this tab ID. Window focus does not change its source.
  const captureState = {...context, changed:false}
  activeCapture = captureState
  try {
    await checkDocument(context)
    let streamId
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({targetTabId:context.tabId})
    } catch (error) {
      if (fromPanel && /activeTab|invok|permission|access/i.test(error.message)) {
        throw Object.assign(new Error("Click OfferPath in Chrome’s toolbar to capture this tab."), {code:"toolbar-capture-required"})
      }
      throw error
    }
    await chrome.offscreen.createDocument({url:"frame.html", reasons:["USER_MEDIA"], justification:"Capture one screenshot of the bidder’s active application tab."})
    const frame = await chrome.runtime.sendMessage({target:"offerpath-frame", streamId})
    await checkDocument(context)
    await updateAttempt(async () => {
      const tabs = await readTabs()
      const current = tabs[context.tabId]
      const trackedChanged = !current || current.attempt !== context.attempt ||
        current.invalid || expired(current) || current.documentId !== context.documentId || current.path !== context.path
      if (captureState.changed || trackedChanged) {
        throw new Error("The tab or page changed during capture. Open the page you want and capture it again.")
      }
      if (!frame?.image) throw new Error(frame?.error || "Chrome did not return a screenshot. Capture it again.")
      try {
        await chrome.storage.session.set({[previewSlot(context.tabId)]:{
          attempt:context.attempt, key:crypto.randomUUID(), image:frame.image, mime:frame.mime, page:context.path,
        }})
      } catch (error) {
        if (/quota|storage limit/i.test(error.message)) {
          throw new Error("Screenshot storage is full. Send or discard a preview from another tab, then try again.")
        }
        throw error
      }
      await chrome.storage.session.remove(noticeSlot(context.tabId))
    })
  } finally {
    await chrome.offscreen.closeDocument().catch(() => {})
    activeCapture = undefined
  }
}

async function captureTab(tab, fromPanel = false) {
  await pendingNavigation
  const context = (await readTabs())[tab.id]
  if (!context || context.standalone || context.invalid || expired(context)) {
    throw new Error("Open the job from OfferPath’s To do list to capture a screenshot.")
  }
  if (!context.attempt) throw new Error("This job uses its existing completion workflow.")
  // The session is confirmed when the screenshot is sent, so capturing never waits on the network.
  return capture({...context, windowId:tab.windowId}, fromPanel)
}

async function toolbarAction(tab) {
  const {origin} = await chrome.storage.local.get("origin")
  const frame = await chrome.webNavigation.getFrame({tabId:tab.id, frameId:0})
  const page = safePage(frame?.url)
  if (page && new URL(page).origin === origin && new URL(page).pathname.replace(/\/$/, "") === "/sourcing") return pair(tab)
  return captureTab(tab)
}

chrome.action.onClicked.addListener(tab => {
  void chrome.sidePanel.open({windowId:tab.windowId}).catch(() => {})
  void toolbarAction(tab).catch(error => write(noticeSlot(tab.id), error.message))
})

async function panel(message) {
  if (message.type === "open-job") return launch(message, null, true)
  if (message.type === "configure") {
    let url
    try {url = new URL(message.origin)}
    catch {throw new Error("Enter your OfferPath HTTPS web address.")}
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new Error("Enter your OfferPath HTTPS web address.")
    }
    await updateAttempt(async () => {
      await chrome.storage.local.set({origin:url.origin})
      await resetApplications()
      await chrome.storage.session.remove(["pair","notice","appearance"])
    })
    return {connected:false, origin:url.origin}
  }
  if (message.type === "diagnostics") return {entries:await read("diagnostics") || []}
  if (message.type === "location") return bridge(await read("pair"), "location")
  if (message.type === "todo") return bridge(await read("pair"), "todo", {tabId:message.tabId, cursor:message.cursor, limit:message.limit})
  await pendingNavigation
  const [active] = await chrome.tabs.query(Number.isInteger(message.windowId)
    ? {active:true, windowId:message.windowId} : {active:true, lastFocusedWindow:true})
  const browserTabId = active?.id
  if (message.type !== "state" && message.browserTabId != null && message.browserTabId !== browserTabId) {
    throw new Error("The active tab changed. Try the action again on the correct tab.")
  }
  const tabs = await readTabs()
  const savedTab = tabs[browserTabId]
  const context = savedTab?.standalone ? undefined : savedTab
  const {pair:linked, appearance:updated, [previewSlot(browserTabId)]:preview, [noticeSlot(browserTabId)]:storedNotice} =
    await chrome.storage.session.get(["pair","appearance",previewSlot(browserTabId),noticeSlot(browserTabId)])
  const appearance = updated && linked && updated.tabId === linked.tabId && updated.documentId === linked.documentId ? updated : linked
  const colors = {theme:appearance?.theme, palette:appearance?.palette}
  let notice = storedNotice
  const {origin} = await chrome.storage.local.get("origin")
  const disconnected = warning => ({connected:false, origin, ...colors, browserTabId, notice:warning})
  // The panel refreshes locally every few seconds and asks for a network check only now and then.
  const local = !!message.local
  if (message.type === "state" && linked && !context?.attempt && !local) {
    try {await bridge(linked, "session-check")}
    catch (error) {
      if (error.reconnect) return disconnected(error.message)
      notice = error.message
    }
  }
  if (message.type === "focus-current") {
    const tab = context && await chrome.tabs.get(context.tabId).catch(() => null)
    if (!tab || !await focusTab(tab)) throw new Error("This application tab is closed.")
    return {ok:true, focused:true}
  }
  if (message.type === "return-job" && context?.queue_attempt) {
    await chrome.tabs.remove(context.tabId).catch(() => {})
    await bridge(linked, "return-job", {tabId:context.sourcingTab, rowId:context.rowId, attempt:context.queue_attempt})
    await invalidate(context.tabId)
    return {ok:true}
  }
  if (message.type === "relink") {
    if (!context || !active) throw new Error("Open the job from OfferPath’s To do list first.")
    const frame = await chrome.webNavigation.getFrame({tabId:active.id, frameId:0})
    const outcome = judge({...context, invalid:false}, {url:frame?.url, documentId:frame?.documentId, frameId:0, transitionType:"link", transitionQualifiers:[]})
    if (outcome.verdict === "invalid") throw new Error("This tab shows a different job posting. Go back to the job, or reopen it from To do.")
    if (outcome.verdict === "ignore") throw new Error("Open the job’s page in this tab first, then try again.")
    await updateAttempt(async () => {
      const latest = await readTabs()
      if (!latest[active.id]) return
      latest[active.id] = {...latest[active.id], path:outcome.path, documentId:frame.documentId, invalid:false, invalidReason:undefined, unverified:true}
      await write("applicationTabs", latest)
    })
    return {ok:true}
  }
  if (message.type === "capture") {
    if (!active) throw new Error("Open the job from OfferPath’s To do list to capture a screenshot.")
    await captureTab(active, true)
    return {ok:true}
  }
  if (message.type === "discard") {
    await clearPreview(browserTabId, message.key)
    return {ok:true}
  }
  if (message.type === "upload" && !context?.attempt) {
    throw new Error("OfferPath screenshot submission is unavailable for this job.")
  }
  const invalid = context?.invalid || expired(context)
  const invalidReason = invalid ? context?.invalidReason || (context?.invalid ? "navigation" : "expired") : undefined
  const waitingForPage = !!context?.url && !invalid && !context.path
  if (invalid && preview) await clearPreview(browserTabId, preview.key)
  const current = context && !invalid ? {tabId:context.sourcingTab, rowId:context.rowId} : undefined
  const openJobs = Object.values(tabs).filter(tab => !tab.standalone && !tab.invalid && !expired(tab))
    .map(tab => ({tabId:tab.sourcingTab, rowId:tab.rowId}))
  const currentPreview = context && !invalid && preview?.attempt === context.attempt ? preview : undefined
  const tabState = {browserTabId, openJobs, current, invalid, invalidReason, waitingForPage, unverified:!!context?.unverified && !invalid}
  if (!context?.attempt) return {connected:!!linked, notice, origin, ...colors, ...tabState,
    url:context?.url, queue_attempt:!!context?.queue_attempt, local_only:!!context}
  if (message.type === "upload") {
    if (!currentPreview || message.key !== currentPreview.key) throw new Error("Capture a screenshot again.")
    const {attempt, key, image, page} = currentPreview
    const result = await bridge(linked, "upload", {attempt, key, image, page, grant:context.grant})
    await write(statusSlot(context.attempt), {decision:result.decision, completed:!!result.completed})
    await clearPreview(browserTabId, key)
    return {decision:result.decision, ...(result.completed ? {completed:true} : {})}
  }
  let decision, completed
  let warning = notice
  const known = local ? await read(statusSlot(context.attempt)) : undefined
  if (known) ({decision, completed} = known)
  else try {
    const status = await bridge(linked, "status", {attempt:context.attempt, grant:context.grant})
    decision = status.decision
    completed = status.completed
    await write(statusSlot(context.attempt), {decision, completed})
  }
  catch (error) {
    if (error.reconnect) return disconnected(error.message)
    warning = error.message
  }
  if ((completed || decision === "pending" || decision === "accepted") && currentPreview) {
    await clearPreview(browserTabId, currentPreview.key)
  }
  return {connected:!!linked, origin, candidate:context.candidate, title:context.title, company:context.company,
    url:context.url, ...colors, ...tabState, decision, completed, notice:warning,
    preview:completed || decision === "pending" || decision === "accepted" ? undefined : currentPreview}
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target === "offerpath-frame") return
  if (message?.type === "appearance") {
    syncAppearance(message, sender).then(() => respond({ok:true}), () => respond({ok:false}))
    return true
  }
  const action = message?.type === "launch" ? launch(message, sender)
    : sender.url === chrome.runtime.getURL("index.html") ? panel(message) : null
  if (!action) return
  action.then(respond, error => respond({error:error.message,
    ...(error.location ? {location:error.location} : {}),
    ...(error.code === "toolbar-capture-required" ? {code:error.code} : {})}))
  return true
})
