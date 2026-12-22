import {readFileSync} from "node:fs"
import {resolve} from "node:path"
import {createContext, runInContext} from "node:vm"
import {describe, expect, it, vi} from "vitest"

const source = readFileSync(resolve("confirmation/public/worker.js"), "utf8")
const frameSource = readFileSync(resolve("confirmation/public/frame.js"), "utf8")
const bridgeSource = readFileSync(resolve("confirmation/public/bridge.js"), "utf8")
const event = {addListener() {}}

function chromeEvent<T>() {
  const listeners: ((value: T, ...rest: number[]) => void)[] = []
  return {
    addListener(listener: (value: T, ...rest: number[]) => void) {listeners.push(listener)},
    emit(value: T, ...rest: number[]) {for (const listener of listeners) listener(value, ...rest)},
  }
}

it("guards To do and launch with a fresh location check and resumes for a US VPN", async () => {
  let country = "GB"
  let listener: (message: object, sender: object, respond: (result: unknown) => void) => void = () => {}
  const fetch = vi.fn(async (path: string) => ({
    ok:true,
    json:async () => path === "/api/auth/session" ? {role:"bidder", workspace_id:"work", bidder_id:1}
      : path === "/api/auth/location" ? {country, vpn:"yes"} : {ok:true},
  }))
  runInContext(bridgeSource, createContext({
    URLSearchParams, fetch, document:{documentElement:{dataset:{}}},
    MutationObserver:class { observe() {} },
    window:{addEventListener() {}, postMessage() {}}, location:{origin:"https://offerpath.test"},
    chrome:{runtime:{id:"extension", onMessage:{addListener:(callback: typeof listener) => {listener = callback}}}},
  }))
  const request = (operation: string) => new Promise(resolve => listener({
    operation, target:"offerpath-bridge", workspace:"work", bidder:1, tabId:4, rowId:"job",
  }, {id:"extension"}, resolve))
  for (const operation of ["todo", "launch"]) {
    expect(await request(operation)).toMatchObject({error:expect.stringContaining("paused"), location:{country:"GB"}})
  }
  expect(fetch.mock.calls.some(([path]) => path.startsWith("/api/browser-confirmation/"))).toBe(false)
  country = "US"
  expect(await request("location")).toEqual({location:{country:"US", vpn:"yes"}})
  await request("todo")
  expect(fetch).toHaveBeenCalledWith("/api/browser-confirmation/todo?tab_id=4", expect.anything())
})

it("reuses a recent session and location for reads but confirms the session before changing anything", async () => {
  let listener: (message: object, sender: object, respond: (result: unknown) => void) => void = () => {}
  const fetch = vi.fn(async (path: string) => ({
    ok:true,
    json:async () => path === "/api/auth/session" ? {role:"bidder", workspace_id:"work", bidder_id:1}
      : path === "/api/auth/location" ? {country:"US", vpn:"no"} : {ok:true},
  }))
  runInContext(bridgeSource, createContext({
    URLSearchParams, fetch, document:{documentElement:{dataset:{}}},
    MutationObserver:class { observe() {} },
    window:{addEventListener() {}, postMessage() {}}, location:{origin:"https://offerpath.test"},
    chrome:{runtime:{id:"extension", onMessage:{addListener:(callback: typeof listener) => {listener = callback}}}},
  }))
  const request = (operation: string, extra = {}) => new Promise(resolve => listener({
    operation, target:"offerpath-bridge", workspace:"work", bidder:1, tabId:4, rowId:"job", attempt:"a".repeat(32), ...extra,
  }, {id:"extension"}, resolve))
  const calls = (path: string) => fetch.mock.calls.filter(([url]) => url === path).length
  await request("todo"); await request("todo"); await request("status"); await request("session-check")
  expect(calls("/api/auth/session")).toBe(1)
  expect(calls("/api/auth/location")).toBe(1)
  await request("launch", {operationId:"op"})
  expect(calls("/api/auth/session")).toBe(2)
  expect(calls("/api/auth/location")).toBe(1)
  await request("location")
  expect(calls("/api/auth/location")).toBe(2)
})

function applications(storage: Record<string, unknown>) {
  return storage.applicationTabs as Record<number, Record<string, unknown>>
}

function worker() {
  const current = {attempt:"started", tabId:8, windowId:1, sourcingTab:4,
    rowId:"first", url:"https://example.test/first", expires:Date.now()/1000+180}
  const origin = "https://offerpath.test"
  const identity = {workspace:"workspace", bidder:7}
  const storage: Record<string, unknown> = {applicationTabs:{8:current}, pair:{...identity, origin, tabId:2, documentId:"paired"}}
  const status = {decision:"ready", completed:false}
  const chrome = {
    storage:{local:{get:async () => ({origin})},
      session:{get:async (keys: string | string[]) => Object.fromEntries([keys].flat().map(key => [key, storage[key]])),
        set:vi.fn(async (value: object) => Object.assign(storage,value)),
        remove:async (keys: string | string[]) => {[keys].flat().forEach(key => delete storage[key])}}},
    scripting:{executeScript:vi.fn()},
    webNavigation:{onCommitted:chromeEvent<object>(),onHistoryStateUpdated:chromeEvent<object>(),
      onReferenceFragmentUpdated:chromeEvent<object>(),onCreatedNavigationTarget:chromeEvent<object>(),
      getFrame:async () => ({url:origin + "/sourcing", documentId:"new-document"})},
    tabs:{
      query:vi.fn(async () => [{id:8, windowId:1}]),
      get:vi.fn(async (id: number) => ({id, windowId:1})),
      create:vi.fn(async () => ({id:9,windowId:1})),
      update:vi.fn(async () => ({})),
      sendMessage:vi.fn(async (_id: number, message: {operation: string}) => {
        if (message.operation === "session") return identity
        if (message.operation === "status") return status
        return {url:"https://example.test/second", attempt:"follow-up", expires:Date.now()/1000+180}
      }),
      onActivated:chromeEvent<{tabId:number;windowId:number}>(),onRemoved:event,onAttached:event,onReplaced:chromeEvent<number>(),
    },
    windows:{onFocusChanged:chromeEvent<number>(),update:vi.fn(async () => ({}))},
    action:{onClicked:event}, runtime:{onMessage:event},
  }
  const context = createContext({chrome,URL})
  runInContext(source, context)
  const launch = (rowId: string) => context.launch({tabId:4,rowId,created:100,operationId:"operation"}, null, true)
  return {launch, chrome, status, storage, context, identity}
}

// The page a move is accepted onto as an ordinary application step, or null when it is
// refused or merely tolerated (unusual moves are followed but flagged).
const pathOf = (context: any, application: object, details: object) => {
  const result = context.judge(application, details)
  return result.verdict === "accept" && !result.unverified ? result.path as string : null
}

describe("extension job opening", () => {
  it("opens a second job while the first job is still unfinished", async () => {
    const {launch, chrome, storage} = worker()
    expect(await launch("second")).toEqual({ok:true})
    expect(chrome.tabs.update).toHaveBeenCalledWith(9, {url:"https://example.test/second", active:true})
    expect(chrome.tabs.sendMessage.mock.calls.map(([, message]) => message.operation)).toEqual(["launch"])
    expect(applications(storage)[8]).toMatchObject({rowId:"first"})
    expect(applications(storage)[9]).toMatchObject({rowId:"second"})
  })

  it("restores a separate preview on each job tab and blocks a stale Send click", async () => {
    const {launch, chrome, context, storage} = worker()
    await launch("second")
    storage["preview:8"] = {attempt:"started", key:"first-shot", image:"first-image"}
    storage["preview:9"] = {attempt:"follow-up", key:"second-shot", image:"second-image"}
    expect(await context.panel({type:"state"})).toMatchObject({
      current:{rowId:"first"}, preview:{key:"first-shot"},
      openJobs:[{tabId:4,rowId:"first"},{tabId:4,rowId:"second"}],
    })
    chrome.tabs.query.mockResolvedValue([{id:9,windowId:1}])
    expect(await context.panel({type:"state"})).toMatchObject({
      current:{rowId:"second"}, preview:{key:"second-shot"},
    })
    await expect(context.panel({type:"upload", browserTabId:8, key:"first-shot"})).rejects.toThrow("active tab changed")
    expect(chrome.tabs.sendMessage.mock.calls.some(([, message]) => message.operation === "upload")).toBe(false)
    chrome.tabs.sendMessage.mockResolvedValueOnce({decision:"pending", completed:false})
    expect(await context.panel({type:"upload", browserTabId:9, key:"second-shot"})).toEqual({decision:"pending"})
    expect(chrome.tabs.sendMessage).toHaveBeenLastCalledWith(2, expect.objectContaining({
      operation:"upload", attempt:"follow-up", image:"second-image",
    }), {documentId:"paired"})
    expect(storage["preview:9"]).toBeUndefined()
    chrome.tabs.query.mockResolvedValue([{id:8,windowId:1}])
    expect(await context.panel({type:"state"})).toMatchObject({preview:{key:"first-shot"}})
  })

  it.each([{decision:"pending", completed:false}, {decision:"ready", completed:true}])(
    "opens the next job once review starts or OfferPath completes the current row", async result => {
      const {launch, chrome, status} = worker()
      Object.assign(status, result)
      expect(await launch("second")).toEqual({ok:true})
      expect(chrome.tabs.create).toHaveBeenCalledOnce()
      expect(chrome.tabs.update).toHaveBeenCalledWith(9, {url:"https://example.test/second",active:true})
    },
  )

  it("reuses an existing tab for the same row, including after evidence upload", async () => {
    const {launch, chrome, status} = worker()
    status.decision = "pending"
    expect(await launch("first")).toEqual({ok:true, focused:true})
    expect(chrome.tabs.create).not.toHaveBeenCalled()
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled()
  })

  it("lets the bidder reopen the same application after its original tab becomes invalid", async () => {
    const {launch, chrome, storage} = worker()
    applications(storage)[8] = {...(applications(storage)[8] as object), invalid:true}
    expect(await launch("first")).toEqual({ok:true})
    expect(chrome.tabs.create).toHaveBeenCalledOnce()
  })

  it("keeps a replacement application when the previous tab closes during launch", async () => {
    const {launch, chrome, context, status, storage} = worker()
    status.completed = true
    let allowWrite = () => {}
    let replacementStarted = () => {}
    const replacement = new Promise<void>(resolve => {replacementStarted = resolve})
    chrome.storage.session.set.mockImplementationOnce(async value => {
      replacementStarted()
      await new Promise<void>(resolve => {allowWrite = resolve})
      return Object.assign(storage, value)
    })
    const opening = launch("second")
    await replacement
    const closing = context.invalidate(8)
    allowWrite()
    await Promise.all([opening, closing])
    expect(applications(storage)[8]).toBeUndefined()
    expect(applications(storage)[9]).toMatchObject({tabId:9, rowId:"second"})
    expect(applications(storage)[9]).not.toHaveProperty("invalid")
  })
})

describe("extension reconnect", () => {
  it("shows reconnect when Sourcing reloads and keeps the same bidder's work", async () => {
    const {chrome, context, storage} = worker()
    const original = applications(storage)[8]
    storage["preview:8"] = {attempt:"started", tabId:8, key:"preview", image:"preview-image"}
    chrome.tabs.sendMessage.mockRejectedValueOnce(new Error("No receiver"))
    expect(await context.panel({type:"state"})).toMatchObject({connected:false, notice:expect.stringContaining("Reconnect")})
    await context.pair({id:2, windowId:1})
    expect(applications(storage)[8]).toBe(original)
    expect(await context.panel({type:"state"})).toMatchObject({connected:true, preview:{key:"preview"}})
  })

  it("clears the previous bidder's application and preview on an identity change", async () => {
    const {context, storage, identity} = worker()
    storage["preview:8"] = {attempt:"started", tabId:8, key:"preview", image:"preview-image"}
    identity.bidder = 10
    await context.pair({id:2, windowId:1})
    expect(storage.applicationTabs).toBeUndefined()
    expect(storage["preview:8"]).toBeUndefined()
  })

  it("keeps a preview and the same retry key after a service worker restart", async () => {
    const {chrome, storage} = worker()
    storage["preview:8"] = {attempt:"started", tabId:8, key:"same-upload", image:"preview-image",
      page:"https://example.test/first"}
    const restarted = createContext({chrome, URL})
    runInContext(source, restarted)
    expect(await restarted.panel({type:"state"})).toMatchObject({preview:{key:"same-upload", image:"preview-image"}})
    chrome.tabs.sendMessage.mockResolvedValueOnce({decision:"pending", completed:false})
    expect(await restarted.panel({type:"upload", key:"same-upload"})).toEqual({decision:"pending"})
    expect(chrome.tabs.sendMessage).toHaveBeenLastCalledWith(2,
      expect.objectContaining({operation:"upload", key:"same-upload"}), {documentId:"paired"})
    expect(storage["preview:8"]).toBeUndefined()
  })
})

describe("capturing while applying", () => {
  const jobUrl = "https://job-boards.greenhouse.io/acme/jobs/12345"
  const accountUrl = "https://accounts.acme.test/create?session=private"
  const application = {url:jobUrl, path:jobUrl, documentId:"original", offerPathOrigin:"https://offerpath.test"}

  function captureWithEvents(onFrame: (chrome: ReturnType<typeof worker>["chrome"]) => void) {
    const fixture = worker()
    const {chrome, context, storage} = fixture
    applications(storage)[8] = {...applications(storage)[8], ...application}
    Object.assign(chrome.webNavigation, {getFrame:async () => ({
      url:jobUrl, documentId:application.documentId, documentLifecycle:"active",
    })})
    Object.assign(chrome, {
      tabCapture:{getMediaStreamId:async () => "stream-id"},
      offscreen:{createDocument:async () => {}, closeDocument:async () => {}},
    })
    Object.assign(chrome.runtime, {sendMessage:async () => {
      onFrame(chrome)
      return {image:"frame", mime:"image/webp"}
    }})
    context.crypto = {randomUUID:() => "preview-key"}
    return fixture
  }

  it("keeps capture valid during page scripts' query and fragment updates or unrelated Chrome events", async () => {
    const {context} = captureWithEvents(chrome => {
      const frame = {tabId:8, frameId:0, documentLifecycle:"active", documentId:application.documentId}
      chrome.webNavigation.onHistoryStateUpdated.emit({...frame, url:jobUrl+"?tracking=value"})
      chrome.webNavigation.onReferenceFragmentUpdated.emit({...frame, url:jobUrl+"?tracking=value#apply"})
      chrome.tabs.onActivated.emit({tabId:8, windowId:1})
      chrome.tabs.onActivated.emit({tabId:15, windowId:2})
      chrome.windows.onFocusChanged.emit(-1)
    })
    expect(await context.panel({type:"capture", browserTabId:8})).toEqual({ok:true})
    expect(await context.panel({type:"state"})).toMatchObject({preview:{image:"frame",page:jobUrl}})
  })

  it.each(["tab switch", "different document", "different path"])("discards a frame after a real %s", async change => {
    const {context, storage} = captureWithEvents(chrome => {
      if (change === "tab switch") {
        chrome.tabs.onActivated.emit({tabId:9, windowId:1})
        chrome.tabs.onActivated.emit({tabId:8, windowId:1})
        return
      }
      chrome.webNavigation.onCommitted.emit({tabId:8, frameId:0, documentLifecycle:"active",
        documentId:change === "different document" ? "new-document" : application.documentId,
        url:change === "different path" ? jobUrl+"/apply" : jobUrl})
    })
    await expect(context.panel({type:"capture", browserTabId:8})).rejects.toThrow("changed during capture")
    expect(storage["preview:8"]).toBeUndefined()
  })

  it("tracks account creation, redirects and the return to the tracked job", () => {
    const {context} = worker()
    expect(pathOf(context, application, {url:jobUrl + "/start/account", transitionType:"link"}))
      .toBe(jobUrl + "/start/account")
    const account = pathOf(context, application, {url:accountUrl, transitionType:"link"})
    expect(account).toBe("https://accounts.acme.test/create")
    const verification = pathOf(context, {...application, path:account}, {
      url:"https://verify.acme.test/check?code=private", transitionType:"form_submit",
    })
    expect(verification).toBe("https://verify.acme.test/check")
    expect(pathOf(context, {...application, path:verification}, {
      url:jobUrl + "/confirmation", transitionQualifiers:["server_redirect"],
    })).toBe(jobUrl + "/confirmation")
  })

  it("rejects a different posting, address-bar visits, and the OfferPath workspace", () => {
    const {context} = worker()
    for (const details of [
      {url:"https://job-boards.greenhouse.io/acme/jobs/12346", transitionType:"link"},
      {url:accountUrl, transitionType:"typed", transitionQualifiers:["from_address_bar"]},
      {url:application.offerPathOrigin + "/sourcing", transitionType:"link"},
    ]) expect(pathOf(context, application, details)).toBeNull()
  })

  it("keeps a new launch valid through loading and Chrome's typed redirect to the employer", async () => {
    const {context, storage} = worker()
    const destination = "https://careers.ey.com/ey/job/New-York-Director/12345/"
    applications(storage)[8] = {...(applications(storage)[8] as object), url:"https://example.test/ey-listing", path:null, documentId:null}
    const frame = {frameId:0, tabId:8, documentId:"ey", documentLifecycle:"active"}
    await context.navigate({...frame, url:"chrome-error://chromewebdata/"})
    await context.navigate({...frame, url:destination, documentLifecycle:"prerender"})
    expect(await context.panel({type:"state"})).toMatchObject({waitingForPage:true})
    await context.navigate({...frame, url:destination, transitionType:"typed", transitionQualifiers:["server_redirect"]})
    expect(applications(storage)[8]).toMatchObject({invalid:false, documentId:"ey", path:destination})
    await context.navigate({...frame, url:destination.slice(0, -1) + "#cookies", transitionType:"typed"})
    expect(await context.panel({type:"state"})).toMatchObject({invalid:false, waitingForPage:false})
    // Typing another address is followed but flagged, so the bidder keeps their place.
    await context.navigate({...frame, documentId:"other", url:"https://careers.ey.com/ey/job/Other/12346/",
      transitionType:"typed", transitionQualifiers:["from_address_bar"]})
    expect(await context.panel({type:"state"})).toMatchObject({invalid:false, unverified:true})
  })

  it("refreshes locally without network calls and checks OfferPath only when asked", async () => {
    const {chrome, context, storage} = worker()
    const operations = () => chrome.tabs.sendMessage.mock.calls.map(([, message]: [unknown, {operation: string}]) => message.operation)
    await context.panel({type:"state"})
    expect(operations()).toEqual(["status"])
    chrome.tabs.sendMessage.mockClear()
    await context.panel({type:"state", local:true})
    await context.panel({type:"state", local:true})
    expect(operations()).toEqual([])
    expect(await context.panel({type:"state", local:true})).toMatchObject({decision:"ready"})
    await context.panel({type:"state", local:false})
    expect(operations()).toEqual(["status"])
    void storage
  })

  it("captures without a session round trip", async () => {
    const {chrome, context} = worker()
    Object.assign(chrome, {tabCapture:{getMediaStreamId:vi.fn(async () => {throw new Error("stop here")})}})
    chrome.tabs.sendMessage.mockClear()
    await expect(context.panel({type:"capture"})).rejects.toThrow()
    expect(chrome.tabs.sendMessage.mock.calls.some(([, message]: [unknown, {operation: string}]) => message.operation === "session-check")).toBe(false)
  })

  it("keeps the job through error pages and recovers after a different posting", async () => {
    const {chrome, context, storage} = worker()
    applications(storage)[8] = {...applications(storage)[8], ...application}
    const frame = {frameId:0, tabId:8, documentLifecycle:"active"}
    await context.navigate({...frame, documentId:"d2", url:"chrome-error://chromewebdata/", transitionType:"link"})
    await context.navigate({...frame, documentId:"d3", url:"http://tracker.example/hop", transitionType:"link"})
    expect(applications(storage)[8]).toMatchObject({documentId:application.documentId, path:jobUrl})
    await context.navigate({...frame, documentId:"d4", url:"https://job-boards.greenhouse.io/acme/jobs/12346", transitionType:"link"})
    expect(await context.panel({type:"state"})).toMatchObject({invalid:true, invalidReason:"posting"})
    await context.navigate({...frame, documentId:"d5", url:jobUrl + "/apply", transitionType:"link"})
    expect(await context.panel({type:"state"})).toMatchObject({invalid:false})
    const log = (await context.panel({type:"diagnostics"})).entries
    expect(log.map((entry: {verdict: string}) => entry.verdict)).toEqual(["ignore", "ignore", "invalid", "accept"])
    expect(JSON.stringify(log)).not.toContain("?")
    void chrome
  })

  it("links a lost tab back to the job and refuses a different posting", async () => {
    const {chrome, context, storage} = worker()
    applications(storage)[8] = {...(applications(storage)[8] as object), ...application, invalid:true, invalidReason:"posting"}
    Object.assign(chrome.webNavigation, {getFrame:async () => ({url:"https://job-boards.greenhouse.io/acme/jobs/12346", documentId:"x"})})
    await expect(context.panel({type:"relink"})).rejects.toThrow("different job posting")
    Object.assign(chrome.webNavigation, {getFrame:async () => ({url:jobUrl + "/apply", documentId:"y"})})
    expect(await context.panel({type:"relink"})).toEqual({ok:true})
    expect(applications(storage)[8]).toMatchObject({invalid:false, documentId:"y", path:jobUrl + "/apply"})
  })

  it("follows a new tab opened from the job tab and carries the job across a tab swap", async () => {
    const {chrome, storage} = worker()
    chrome.webNavigation.onCreatedNavigationTarget.emit({sourceTabId:8, tabId:12, url:"https://careers.acme.com/apply"})
    await vi.waitFor(() => expect(applications(storage)[12]).toMatchObject({followed:true, attempt:(applications(storage)[8] as {attempt:string}).attempt, path:null}))
    chrome.tabs.onReplaced.emit(20, 12)
    await vi.waitFor(() => expect(applications(storage)[20]).toMatchObject({tabId:20, followed:true}))
    expect(applications(storage)[12]).toBeUndefined()
  })

  it("still rejects a different known posting on the first redirect", () => {
    const {context} = worker()
    expect(pathOf(context, {...application, documentId:null, path:null}, {
      url:"https://job-boards.greenhouse.io/acme/jobs/12346",
      transitionType:"typed", transitionQualifiers:["server_redirect"],
    })).toBeNull()
  })

  it.each([undefined, "queue-id"])("blocks capture without an evidence attempt (queue=%s)", async queueAttempt => {
    const {chrome, context, storage} = worker()
    applications(storage)[8] = {...applications(storage)[8], ...application, attempt:undefined, queue_attempt:queueAttempt}
    const getMediaStreamId = vi.fn()
    Object.assign(chrome, {tabCapture:{getMediaStreamId}})
    expect(await context.panel({type:"state"})).toMatchObject({url:jobUrl, local_only:true, queue_attempt:!!queueAttempt})
    await expect(context.panel({type:"capture"})).rejects.toThrow("existing completion workflow")
    expect(getMediaStreamId).not.toHaveBeenCalled()
  })

  it.each([false,true])("blocks unrelated tabs from both capture controls (old local context=%s)", async oldPreview => {
    const {chrome, context, storage} = worker()
    const tab = {id:9,windowId:1}
    chrome.tabs.query.mockResolvedValue([tab])
    Object.assign(chrome.webNavigation, {getFrame:async () => ({url:accountUrl, documentId:"other", documentLifecycle:"active"})})
    const getMediaStreamId = vi.fn()
    Object.assign(chrome, {tabCapture:{getMediaStreamId}})
    if (oldPreview) {
      applications(storage)[9] = {standalone:true, url:accountUrl}
      storage["preview:9"] = {image:"old-frame"}
    }
    const state = await context.panel({type:"state"})
    expect(state.url).toBeUndefined()
    expect(state.preview).toBeUndefined()
    for (const capture of [context.toolbarAction(tab), context.panel({type:"capture", browserTabId:9})]) {
      await expect(capture).rejects.toThrow("To do list")
    }
    expect(getMediaStreamId).not.toHaveBeenCalled()
    expect(applications(storage)[8]).toMatchObject({rowId:"first"})
  })

  it("sends a captured account page for the current job even after another application step loads", async () => {
    const {chrome, context, storage} = worker()
    applications(storage)[8] = {...(applications(storage)[8] as object), ...application,
      path:"https://accounts.acme.test/create", documentId:"account"}
    let frame = {url:accountUrl, documentId:"account", documentLifecycle:"active"}
    Object.assign(chrome.tabs, {query:async () => [{id:8,windowId:1}]})
    Object.assign(chrome.windows, {get:async () => ({focused:true})})
    Object.assign(chrome.webNavigation, {getFrame:async () => frame})
    Object.assign(chrome, {
      tabCapture:{getMediaStreamId:async () => "stream-id"},
      offscreen:{createDocument:async () => {}, closeDocument:async () => {}},
    })
    Object.assign(chrome.runtime, {sendMessage:async () => ({image:"frame"})})
    context.crypto = {randomUUID:() => "preview-key"}

    expect(await context.panel({type:"capture"})).toEqual({ok:true})
    const capturedPage = "https://accounts.acme.test/create"
    expect(await context.panel({type:"state"})).toMatchObject({preview:{key:"preview-key", image:"frame", page:capturedPage}})

    const confirmation = jobUrl + "/confirmation"
    frame = {...frame, url:confirmation + "?tracking=private", documentId:"confirmation"}
    await context.navigate({...frame, frameId:0, tabId:8, transitionQualifiers:["server_redirect"]})
    expect(await context.panel({type:"state"})).toMatchObject({preview:{key:"preview-key", page:capturedPage}})
    chrome.tabs.sendMessage.mockResolvedValueOnce({decision:"pending", completed:false})
    expect(await context.panel({type:"upload", key:"preview-key"})).toEqual({decision:"pending"})
    expect(chrome.tabs.sendMessage).toHaveBeenLastCalledWith(2, expect.objectContaining({
      operation:"upload", page:capturedPage,
    }), {documentId:"paired"})
  })
})

it("captures an already available frame on a static application page", async () => {
  const stop = vi.fn()
  const video = {play:vi.fn(), readyState:2, videoWidth:800, videoHeight:600}
  const drawImage = vi.fn()
  const toDataURL = vi.fn(() => "data:image/webp;base64,frame")
  const canvas = {getContext:() => ({drawImage}), toDataURL}
  let listener: (message: object, sender: object, respond: (result: unknown) => void) => void = () => {}
  runInContext(frameSource, createContext({
    chrome:{runtime:{onMessage:{addListener: (callback: typeof listener) => {listener = callback}}}},
    navigator:{mediaDevices:{getUserMedia:async () => ({getTracks:() => [{stop}]})}},
    document:{createElement:(tag: string) => tag === "video" ? video : canvas},
    HTMLMediaElement:{HAVE_CURRENT_DATA:2},
  }))
  const result = await new Promise(resolve => listener({target:"offerpath-frame", streamId:"capture"}, {}, resolve))
  expect(result).toEqual({image:"frame", mime:"image/webp"})
  expect(toDataURL).toHaveBeenCalledWith("image/webp", .90)
  expect(drawImage).toHaveBeenCalledWith(video, 0, 0, 800, 600)
  expect(stop).toHaveBeenCalledOnce()
})
