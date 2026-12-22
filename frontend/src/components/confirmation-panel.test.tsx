import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react"
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from "vitest"

const sendMessage = vi.fn()
let Panel: typeof import("../../confirmation/panel").Panel
const application = {
  connected: true,
  current: {tabId: 4, rowId: "active"},
  url: "https://job-boards.greenhouse.io/acme/jobs/12345",
  title: "Current job",
  decision: "ready",
}
const job = {created: 1, version: 1, company: "Acme", host: "greenhouse.io", opened: true, can_open: true}
const toolbarIcon = "offerpath-icon.png"

beforeAll(async () => {
  vi.stubGlobal("chrome", {runtime:{sendMessage,getManifest:() => ({version:"9.8.7",action:{default_icon:toolbarIcon}})}})
  Panel = (await import("../../confirmation/panel")).Panel
})

beforeEach(() => {
  sendMessage.mockReset()
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("bidder extension current application", () => {
  it("shows a capture failure once when both the toolbar and panel report it", async () => {
    const failure = "The tab or page changed during capture."
    sendMessage.mockImplementation(async ({type}) => {
      if (type === "capture") return {error:failure}
      if (type === "location") return {location:{country:"US"}}
      return {...application, notice:failure}
    })
    render(<Panel/>)
    fireEvent.click(await screen.findByRole("button", {name:"Capture screenshot"}))
    await waitFor(() => expect(sendMessage).toHaveBeenCalledWith({type:"capture", key:undefined}))
    expect(screen.getAllByText(failure)).toHaveLength(1)
  })

  it("updates the current application and Send target when the bidder switches browser tabs", async () => {
    type Listener = (info: {tabId: number; windowId: number}) => void
    let activate: Listener = () => {}
    const chromeMock = Reflect.get(globalThis, "chrome")
    chromeMock.tabs = {onActivated:{addListener:(listener: Listener) => {activate = listener}, removeListener:vi.fn()}}
    let tab = 8
    sendMessage.mockImplementation(async ({type}) => {
      if (type === "location") return {location:{country:"US"}}
      if (type === "upload") return {decision:"pending"}
      if (type === "todo") return {tab_id:4,accounts:[],jobs:[]}
      if (tab === 10) return {connected:true, browserTabId:tab}
      return {...application, browserTabId:tab, title:tab === 8 ? "First job" : "Second job",
        preview:{key:`preview-${tab}`, image:`image-${tab}`}}
    })
    try {
      render(<Panel/>)
      await screen.findByRole("heading", {name:"First job"})
      tab = 9
      act(() => activate({tabId:9, windowId:1}))
      await screen.findByRole("heading", {name:"Second job"})
      fireEvent.click(screen.getByRole("button", {name:"Send screenshot"}))
      await waitFor(() => expect(sendMessage).toHaveBeenCalledWith({type:"upload", browserTabId:9, key:"preview-9"}))
      tab = 10
      act(() => activate({tabId:10, windowId:1}))
      await screen.findByRole("heading", {name:"To do"})
      expect(screen.queryByRole("group", {name:"Screenshot actions"})).toBeNull()
    } finally {
      cleanup()
      delete chromeMock.tabs
    }
  })

  it("reconciles all loaded To do pages when a job completes", async () => {
    const timers = vi.spyOn(window, "setInterval")
    const rows = Array.from({length:60}, (_, i) => ({...job, row_id:String(i), title:`Job listing ${i}`}))
    let active = rows
    sendMessage.mockImplementation(({type, cursor}) => {
      if (type === "state") return Promise.resolve({connected:true})
      if (type === "location") return Promise.resolve({location:{country:"US", vpn:""}})
      if (type === "todo") return Promise.resolve({tab_id:4, accounts:[], jobs:cursor ? active.slice(50) : active.slice(0, 50),
        next:cursor ? undefined : {before:1, position:50}})
      return Promise.resolve({})
    })
    render(<Panel />)
    fireEvent.click(await screen.findByRole("button", {name:"Load more"}))
    await screen.findByRole("button", {name:/Job listing 59/})
    const list = screen.getByRole("region", {name:"To do job list"})
    list.scrollTop = 100
    active = rows.filter(row => row.row_id !== "53")
    const timer = timers.mock.calls.filter(([, delay]) => delay === 15000).at(-1)?.[0]
    if (typeof timer !== "function") throw new Error("The paginated queue has no refresh timer.")
    await act(async () => timer())
    await waitFor(() => expect(screen.queryByRole("button", {name:/Job listing 53/})).toBeNull())
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({type:"todo", limit:60}))
    expect(screen.getByRole("button", {name:/Job listing 59/})).toBeTruthy()
    expect(screen.getByRole("region", {name:"To do job list"})).toBe(list)
    expect(list.scrollTop).toBe(100)
  })

  it("pauses To do outside the United States and restores it after recheck", async () => {
    let country = "CA"
    sendMessage.mockImplementation(({type}) => {
      if (type === "location") return Promise.resolve({location:{country, vpn:"yes"}})
      if (type === "todo") return Promise.resolve({accounts:[], tab_id:4, jobs:[{...job, row_id:"active", title:"Current job"}]})
      return Promise.resolve({connected:true})
    })
    render(<Panel />)
    expect((await screen.findByRole("alert")).textContent).toContain("To do is paused")
    expect(screen.getByRole("status", {name:"Connection location"}).textContent).toContain("Canada")
    expect(screen.getByText("VPN detected")).toBeTruthy()
    expect(screen.queryByRole("region", {name:"To do job list"})).toBeNull()
    expect(sendMessage.mock.calls.some(([message]) => message.type === "todo")).toBe(false)

    country = "US"
    fireEvent.click(screen.getByRole("button", {name:"Check again"}))
    expect(await screen.findByRole("button", {name:/Current job/})).toBeTruthy()
    expect(screen.getByText("United States")).toBeTruthy()
    expect(screen.getByText("US connection restored.", {exact:false})).toBeTruthy()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("shows progress without unlocking the queue and keeps the lock if the location check fails", async () => {
    let finish: (value: unknown) => void = () => {}
    const location = vi.fn().mockResolvedValueOnce({location:{country:"GB", vpn:"no"}})
      .mockImplementationOnce(() => new Promise(resolve => {finish = resolve}))
      .mockResolvedValueOnce({location:{country:"", vpn:""}})
      .mockResolvedValue({location:{country:"US", vpn:"yes"}})
    sendMessage.mockImplementation(({type}) => type === "location" ? location() :
      Promise.resolve(type === "todo" ? {accounts:[], tab_id:4, jobs:[]} : {connected:true}))
    render(<Panel />)
    fireEvent.click(await screen.findByRole("button", {name:"Check again"}))
    expect(screen.getByRole("status", {name:"Connection location"}).textContent).toContain("United Kingdom")
    expect(screen.getByText("Checking connection…")).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>("button", {name:"Checking…"}).disabled).toBe(true)
    await act(async () => finish({error:"Offline"}))
    expect(screen.getByText("Location check failed")).toBeTruthy()
    expect(screen.getByRole("alert").textContent).toContain("To do is paused")
    expect(screen.queryByRole("region", {name:"To do job list"})).toBeNull()
    fireEvent.click(screen.getByRole("button", {name:"Check again"}))
    expect(await screen.findByText("Location unconfirmed")).toBeTruthy()
    expect(screen.queryByRole("region", {name:"To do job list"})).toBeNull()
    fireEvent(window, new Event("online"))
    expect(await screen.findByText("US connection restored.", {exact:false})).toBeTruthy()
    expect(await screen.findByRole("region", {name:"To do job list"})).toBeTruthy()
  })

  it("focuses the existing job tab from application details", async () => {
    sendMessage.mockResolvedValue(application)
    render(<Panel />)
    fireEvent.click(await screen.findByRole("button", {name:"Go to job tab"}))
    expect(sendMessage).toHaveBeenCalledWith({type:"focus-current", key:undefined})
    expect(screen.queryByRole("link", {name:/job source/i})).toBeNull()
  })

  it("does not revert the review status when an older refresh finishes last", async () => {
    let finishOld = (value: unknown) => {void value}
    const state = vi.fn().mockResolvedValueOnce(application)
      .mockImplementationOnce(() => new Promise(resolve => {finishOld = resolve}))
      .mockResolvedValue({...application, decision:"pending"})
    sendMessage.mockImplementation(({type}) => type === "state" ? state() :
      Promise.resolve({location:{country:"US", vpn:""}}))
    render(<Panel />)
    await screen.findByRole("button", {name:"Go to job tab"})
    const refresh = screen.getByRole("button", {name:"Refresh confirmation status"})
    fireEvent.click(refresh)
    fireEvent.click(refresh)
    expect(await screen.findByText("Pending review")).toBeTruthy()
    await act(async () => finishOld(application))
    expect(screen.getByText("Pending review")).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>("button", {name:"Capture screenshot"}).disabled).toBe(true)
  })

  it("marks one exact row current and returns to that application without relaunching", async () => {
    sendMessage.mockImplementation(({type}) => Promise.resolve(type === "todo" ? {
      tab_id: 4,
      accounts: [{tab_id:4, label:"Candidate"}],
      jobs: [{...job, row_id:"other", title:"Opened job", decision:"pending", can_open:false},
        {...job, row_id:"active", title:"Current job", display_link:"greenhouse.io/acme/jobs/12345"}],
      next: {before:1, position:2},
    } : application))
    render(<Panel />)
    fireEvent.click(await screen.findByRole("button", {name:"Back to To do"}))
    const current = await screen.findByRole("button", {name:/Current job.*Current application/i})
    const jobList = screen.getByRole("region", {name:"To do job list"})
    expect(jobList.contains(current)).toBe(true)
    expect(jobList.contains(screen.getByRole("button", {name:"Load more"}))).toBe(true)
    expect(jobList.contains(screen.getByRole("combobox", {name:"Candidate"}))).toBe(false)
    expect(jobList.contains(screen.getByRole("button", {name:"Capture screenshot"}))).toBe(false)
    expect(current.getAttribute("aria-current")).toBe("true")
    expect(current.querySelector(".confirmation-job-link")?.textContent).toBe("greenhouse.io/acme/jobs/12345")
    expect(current.querySelector(".confirmation-job-title")?.textContent).toBe("Current job · Acme")
    expect(screen.getByText("Pending review").closest(".confirmation-job-states")).toBeTruthy()
    expect(current.closest("li")?.getAttribute("data-current")).toBe("true")
    expect(screen.getByRole("button", {name:/Opened job/i}).getAttribute("aria-current")).toBeNull()
    fireEvent.click(current)
    await screen.findByRole("button", {name:"Capture screenshot"})
    expect(sendMessage.mock.calls.some(([message]) => message.type === "focus-current")).toBe(true)
    expect(sendMessage.mock.calls.some(([message]) => message.type === "open-job")).toBe(false)
  })

  it("captures a preview, then sends only when the bidder clicks Send screenshot", async () => {
    let state: Record<string, unknown> = application
    sendMessage.mockImplementation(({type}) => {
      if (type === "capture") state = {...application, preview:{key:"exact-preview", image:"aW1hZ2U="}}
      if (type === "upload") state = {...application, decision:"pending"}
      return Promise.resolve(state)
    })
    render(<Panel />)
    await screen.findByRole("button", {name:"Go to job tab"})
    expect(screen.getByRole<HTMLButtonElement>("button", {name:"Send screenshot"}).disabled).toBe(true)
    fireEvent.click(screen.getByRole("button", {name:"Capture screenshot"}))
    expect(await screen.findByAltText("Application screenshot preview")).toBeTruthy()
    expect(screen.getByRole("button", {name:"Retake screenshot"})).toBeTruthy()
    expect(sendMessage.mock.calls.some(([message]) => message.type === "upload")).toBe(false)
    fireEvent.click(screen.getByRole("button", {name:"Send screenshot"}))
    await waitFor(() => expect(sendMessage).toHaveBeenCalledWith({type:"upload", key:"exact-preview"}))
    expect(await screen.findByText("Pending review")).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>("button", {name:"Capture screenshot"}).disabled).toBe(true)
  })

  it.each([false, true])("hides screenshot controls on To do and for jobs without review (managed queue: %s)", async queueAttempt => {
    let state: Record<string, unknown> = {connected:true}
    sendMessage.mockImplementation(({type}) => {
      if (type === "todo") return Promise.resolve({tab_id:4, accounts:[], jobs:[{...job, row_id:"active", title:"Current job"}]})
      if (type === "open-job") state = {...application, local_only:true, queue_attempt:queueAttempt}
      return Promise.resolve(state)
    })
    render(<Panel />)
    const row = await screen.findByRole("button", {name:/Current job/})
    expect(screen.queryByRole("group", {name:"Screenshot actions"})).toBeNull()
    expect(screen.getAllByRole("heading", {level:1}).map(heading => heading.textContent)).toEqual(["To do"])
    expect(row.closest(".confirmation-card")).toBeNull()
    fireEvent.click(row)
    await screen.findByRole("button", {name:"Go to job tab"})
    expect(screen.queryByRole("group", {name:"Screenshot actions"})).toBeNull()
    expect(!!screen.queryByRole("button", {name:"Return to queue"})).toBe(queueAttempt)
    expect(screen.getByText("Screenshot review unavailable")).toBeTruthy()
  })

  it("enables Send screenshot for a captured account-creation page", async () => {
    sendMessage.mockResolvedValue({...application,
      preview:{key:"account-page", image:"aW1hZ2U=", page:"https://accounts.example.test/create"}})
    render(<Panel />)
    expect(await screen.findByAltText("Application screenshot preview")).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>("button", {name:"Retake screenshot"}).disabled).toBe(false)
    const send = screen.getByRole<HTMLButtonElement>("button", {name:"Send screenshot"})
    expect(send.disabled).toBe(false)
    fireEvent.click(send)
    expect(sendMessage).toHaveBeenCalledWith({type:"upload", key:"account-page"})
  })

  it("keeps capture available in To do while confirmation status is unknown", async () => {
    let state: Record<string, unknown> = {...application, decision:undefined}
    sendMessage.mockImplementation(({type}) => {
      if (type === "todo") return Promise.resolve({tab_id:4, accounts:[], jobs:[]})
      if (type === "capture") state = {...state, preview:{key:"from-queue", image:"aW1hZ2U="}}
      return Promise.resolve(state)
    })
    render(<Panel />)
    fireEvent.click(await screen.findByRole("button", {name:"Back to To do"}))
    expect(await screen.findByRole("heading", {name:"To do"})).toBeTruthy()
    const capture = screen.getByRole<HTMLButtonElement>("button", {name:"Capture screenshot"})
    expect(capture.disabled).toBe(false)
    fireEvent.click(capture)
    expect(await screen.findByRole("button", {name:"Send screenshot"})).toBeTruthy()
    expect(screen.queryByRole("heading", {name:"To do"})).toBeNull()
  })

  it("clears browser permission guidance when a toolbar capture becomes available", async () => {
    let state: Record<string, unknown> = application
    sendMessage.mockImplementation(({type}) => Promise.resolve(type === "capture"
      ? {code:"toolbar-capture-required", error:"Click OfferPath in Chrome’s toolbar to capture this tab."}
      : state))
    render(<Panel />)
    await screen.findByRole("button", {name:"Go to job tab"})
    fireEvent.click(screen.getByRole("button", {name:"Capture screenshot"}))
    const guide = await screen.findByRole("alert")
    expect(guide.textContent).toContain("next to Chrome’s address bar to capture this tab.")
    expect(guide.textContent).toContain("Open Extensions and select OfferPath.")
    expect(guide.querySelector("img")?.getAttribute("src")).toBe(toolbarIcon)
    state = {...application, preview:{key:"toolbar-preview", image:"aW1hZ2U="}}
    fireEvent.click(screen.getByRole("button", {name:"Refresh confirmation status"}))
    expect(await screen.findByRole("button", {name:"Send screenshot"})).toBeTruthy()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("shows the toolbar icon when connecting to OfferPath", async () => {
    sendMessage.mockResolvedValue({connected:false, origin:"https://offerpath.test"})
    const {container} = render(<Panel/>)
    await screen.findByText("Job sourcing")
    expect(screen.getByText(/next to Chrome’s address bar to connect/)).toBeTruthy()
    expect(container.querySelector(".confirmation-toolbar-guide img")?.getAttribute("src")).toBe(toolbarIcon)
  })

  it("keeps the installed version and connection in one header and follows platform appearance", async () => {
    let state = {...application, theme:"light", palette:"forest"}
    sendMessage.mockImplementation(() => Promise.resolve(state))
    const {container} = render(<Panel />)
    expect(screen.getByText("v9.8.7")).toBeTruthy()
    expect(container.querySelector("header .offerpath-mark")).toBeNull()
    expect((await screen.findByRole("status", {name:"Connection location"})).closest("header")).toBeTruthy()
    await waitFor(() => expect(document.documentElement.dataset.palette).toBe("forest"))
    expect(document.documentElement.style.colorScheme).toBe("light")
    state = {...state, theme:"dark", palette:"classic"}
    fireEvent.click(screen.getByRole("button", {name:"Refresh confirmation status"}))
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"))
    expect(document.documentElement.dataset.palette).toBeUndefined()
    expect(document.documentElement.classList.contains("dark")).toBe(true)
  })
})
