// Installed only by the bidder invoking the extension on the OfferPath Sourcing tab.
if (!globalThis.offerPathConfirmationBridge) {
  globalThis.offerPathConfirmationBridge = true
  const root = document.documentElement
  const appearance = () => ({theme:root.dataset.theme, palette:root.dataset.palette || "classic"})
  new MutationObserver(() => {
    void chrome.runtime.sendMessage({type:"appearance", ...appearance()}).catch(() => {})
  }).observe(root, {attributes:true, attributeFilter:["data-theme", "data-palette"]})

  window.addEventListener("message", async event => {
    const data = event.data
    if (event.source !== window || event.origin !== location.origin || data?.type !== "offerpath:screenshot-launch") return
    let reply
    try {
      reply = await chrome.runtime.sendMessage({type:"launch", tabId:data.tabId, rowId:data.rowId,
        created:data.created})
    } catch {
      reply = {error:"Connect the OfferPath extension on this tab again."}
    }
    window.postMessage({type:"offerpath:screenshot-launch-result", operation:data.operation, error:reply?.error}, location.origin)
  })

  // The session and the connection location rarely change, and the panel re-checks both
  // on a timer, so reads reuse a recent answer. Anything that changes data (launch, upload,
  // return) always confirms the session first.
  const SESSION_FRESH_MS = 20_000
  const LOCATION_FRESH_MS = 10_000
  let knownSession, knownLocation
  const currentSession = async fresh => {
    if (!fresh && knownSession && Date.now() - knownSession.at < SESSION_FRESH_MS) return knownSession.value
    const value = await fetch("/api/auth/session", {cache:"no-store"}).then(response => response.json())
    knownSession = {at:Date.now(), value}
    return value
  }
  const currentLocation = async (session, fresh) => {
    if (!fresh && knownLocation && Date.now() - knownLocation.at < LOCATION_FRESH_MS) return knownLocation.value
    const response = await fetch("/api/auth/location", {cache:"no-store",
      headers:{"X-OfferPath-Workspace":session.workspace_id}})
    if (!response.ok) throw new Error("Could not check your connection location. Try again.")
    const {country, vpn} = await response.json()
    const value = {country:typeof country === "string" ? country.trim().toUpperCase() : "",
      vpn:vpn === "yes" || vpn === "no" ? vpn : ""}
    knownLocation = {at:Date.now(), value}
    return value
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message?.target !== "offerpath-bridge") return
    const request = async () => {
      const changes = ["launch", "upload", "return-job"].includes(message.operation)
      const session = await currentSession(changes || message.operation === "session")
      if (session.role !== "bidder" || !session.workspace_id || !session.bidder_id) {
        return {error:"Sign in to OfferPath as a bidder.", reconnect:true}
      }
      if (message.operation === "session") return {workspace:session.workspace_id, bidder:session.bidder_id, ...appearance()}
      if (session.workspace_id !== message.workspace || session.bidder_id !== message.bidder) {
        return {error:"Your OfferPath session changed. Connect again.", reconnect:true}
      }
      if (message.operation === "session-check") return {ok:true}
      if (["location", "todo", "launch"].includes(message.operation)) {
        const location = await currentLocation(session, message.operation === "location")
        if (message.operation === "location") return {location}
        if (location.country && location.country !== "US") {
          return {location, error:"To do is paused outside the United States."}
        }
      }
      const base = "/api/browser-confirmation"
      let endpoint, body
      if (message.operation === "launch" && Number.isInteger(message.tabId) && /^[\w-]{1,64}$/.test(message.rowId)) {
        endpoint = `${base}/tabs/${message.tabId}/launch`
        body = {row_id:message.rowId, job_created_at:message.created, operation_id:message.operationId, link_version:message.version}
      } else if (message.operation === "todo") {
        const query = new URLSearchParams()
        if (message.tabId != null) query.set("tab_id", message.tabId)
        if (Number.isInteger(message.limit)) query.set("limit", message.limit)
        if (message.cursor) {
          query.set("before", message.cursor.before)
          query.set("position", message.cursor.position)
        }
        endpoint = base + "/todo?" + query
      } else if (message.operation === "return-job" && Number.isInteger(message.tabId) &&
          /^[\w-]{1,64}$/.test(message.rowId) && /^[a-f0-9-]{36}$/.test(message.attempt)) {
        endpoint = `/api/sourcing/tabs/${message.tabId}/application-outcome`
        body = {row_id:message.rowId, attemptId:message.attempt, operationId:crypto.randomUUID(),
          outcome:"not_submitted", evidence:"no_click_tab_closed"}
      } else if (["status","upload"].includes(message.operation) && /^[a-f0-9]{32}$/.test(message.attempt)) {
        endpoint = `${base}/attempts/${message.attempt}/${message.operation}`
        body = {grant:message.grant}
        if (message.operation === "upload") Object.assign(body, {operation:message.key, image:message.image, page:message.page})
      } else throw new Error("Unsupported OfferPath action.")
      const response = await fetch(endpoint, {method:body ? "POST" : "GET", cache:"no-store", headers: {
        "Content-Type":"application/json", "X-OfferPath-Workspace":session.workspace_id,
      }, ...(body ? {body:JSON.stringify(body)} : {})})
      const data = await response.json()
      if (!response.ok && data.location && (message.operation === "todo" || message.operation === "launch")) {
        return {location:data.location, error:data.error || "To do is paused outside the United States."}
      }
      if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : data.error || "OfferPath could not complete the request.")
      if (message.operation === "launch") {
        window.postMessage({type:"offerpath:job-opened", tabId:message.tabId}, location.origin)
      }
      return data
    }
    request().then(respond, error => respond({error:error.message}))
    return true
  })
}
