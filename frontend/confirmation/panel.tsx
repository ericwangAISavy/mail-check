import {useCallback, useEffect, useRef, useState} from "react"
import {createRoot} from "react-dom/client"
import {ArrowLeft, Camera, CircleCheck, Clock3, ExternalLink, Link2, MapPin, Puzzle, RefreshCw, Send, ShieldAlert, ShieldCheck} from "lucide-react"
import "@fontsource-variable/geist/wght.css"
import "@/index.css"
import "@/theme-accessibility.css"
import "@/professional.css"
import "@/design/foundation.css"
import "@/design/components.css"
import "@/design/themes.css"
import {DEFAULT_THEME, isThemeId} from "@/lib/appearance"
import {Button} from "@/components/ui/button"
import "./panel.css"

type Status = {
  connected?: boolean
  origin?: string
  candidate?: string
  title?: string
  company?: string
  url?: string
  theme?: "light" | "dark"
  palette?: string
  notice?: string
  decision?: "ready" | "pending" | "accepted" | "rejected"
  completed?: boolean
  focused?: boolean
  invalid?: boolean
  invalidReason?: "navigation" | "tab" | "expired" | "posting"
  unverified?: boolean
  waitingForPage?: boolean
  queue_attempt?: boolean
  local_only?: boolean
  browserTabId?: number
  openJobs?: {tabId: number; rowId: string}[]
  current?: {tabId: number; rowId: string}
  preview?: {key: string; image: string; mime?: "image/webp" | "image/png"}
  location?: ConnectionLocation
  error?: string
  code?: "toolbar-capture-required"
}
type Job = {row_id: string; created: number; version: number; company: string; title: string; host: string; display_link?: string;
  opened: boolean; can_open: boolean; decision?: "pending" | "accepted" | "rejected"}
type Cursor = {before: number; position: number}
type ConnectionLocation = {country: string; vpn: "" | "yes" | "no"}
type Queue = {accounts: {tab_id: number; label: string}[]; jobs: Job[]; tab_id?: number; next?: Cursor}

type Diagnostic = {at: string; tab: number; from: string; to: string; type: string; qualifiers: string[]; verdict: string; reason: string}
type Message = {type: string; local?: boolean; key?: string; origin?: string; tabId?: number; rowId?: string; created?: number; version?: number; cursor?: Cursor; operationId?: string; limit?: number; browserTabId?: number; windowId?: number}
type ActivationListener = (info: {tabId: number; windowId: number}) => void
type StorageListener = (changes: Record<string, unknown>, area: string) => void
const extension = (globalThis as typeof globalThis & {chrome?: {
  runtime?: {sendMessage: (message: Message) => Promise<Status & Queue & {entries?: Diagnostic[]}>; getManifest?: () => {version:string; action?: {default_icon?: string}}}
  windows?: {getCurrent: () => Promise<{id?: number}>}
  tabs?: {onActivated: {addListener: (listener: ActivationListener) => void; removeListener: (listener: ActivationListener) => void}}
  storage?: {onChanged: {addListener: (listener: StorageListener) => void; removeListener: (listener: StorageListener) => void}}
}}).chrome
const browser = extension?.runtime
const manifest = browser?.getManifest?.()
const version = manifest?.version
const toolbarIcon = manifest?.action?.default_icon ?? "offerpath-icon.png"
const states = {
  ready: "Ready to capture",
  pending: "Pending review",
  accepted: "Screenshot verified",
  rejected: "Evidence needs attention",
}
const unknownLocation: ConnectionLocation = {country:"", vpn:""}
const regionNames = new Intl.DisplayNames(["en"], {type:"region"})

function countryLabel(code: string) {
  if (code === "T1") return "Tor network"
  return /^[A-Z]{2}$/.test(code) ? regionNames.of(code) : code
}

function diagnosticLine(entry: Diagnostic) {
  const time = entry.at.slice(11, 19)
  const how = [entry.type, ...entry.qualifiers].filter(Boolean).join("+")
  return `${time} tab ${entry.tab} ${entry.verdict}${entry.reason ? ` (${entry.reason})` : ""}: ${entry.from || "start"} → ${entry.to}${how ? ` [${how}]` : ""}`
}

function ToolbarGuide({capture = false}: {capture?: boolean}) {
  return <div className="confirmation-toolbar-guide" role={capture ? "alert" : undefined}>
    {!capture && <p>Sign in as a bidder and open <strong>Job sourcing</strong>.</p>}
    <p>Click <strong className="confirmation-toolbar-target"><img src={toolbarIcon} alt="" width={20} height={20}/>OfferPath</strong> next to Chrome’s address bar {capture ? "to capture this tab." : "to connect."}</p>
    <p className="confirmation-toolbar-fallback">Can’t see it? Open <span className="confirmation-toolbar-target"><Puzzle size={14} aria-hidden="true"/>Extensions</span> and select OfferPath.</p>
  </div>
}

export function Panel() {
  const [status, setStatus] = useState<Status>({})
  const [busy, setBusy] = useState(false)
  const [switchingTabs, setSwitchingTabs] = useState(false)
  const [error, setError] = useState("")
  const [pollError, setPollError] = useState("")
  const [captureHint, setCaptureHint] = useState<{message: string; code?: Status["code"]}>()
  const [address, setAddress] = useState("")
  const [editingAddress, setEditingAddress] = useState(false)
  const [queue, setQueue] = useState<Queue>({accounts:[], jobs:[]})
  const [queueBusy, setQueueBusy] = useState(false)
  const [selected, setSelected] = useState<number>()
  const [showQueue, setShowQueue] = useState(false)
  const [queueError, setQueueError] = useState("")
  const [location, setLocation] = useState<ConnectionLocation | null>(null)
  const [locationChecking, setLocationChecking] = useState(false)
  const [locationFeedback, setLocationFeedback] = useState<"checking" | "checked" | "failed" | "unavailable">()
  const [locationRestored, setLocationRestored] = useState(false)
  const [diagnostics, setDiagnostics] = useState<string[]>()
  const [diagnosticsCopied, setDiagnosticsCopied] = useState(false)
  const pendingLaunches = useRef(new Map<string,string>())
  const queueLoading = useRef(false)
  const queueSequence = useRef(0)
  const statusSequence = useRef(0)
  const lastNetwork = useRef(0)
  const latestStatus = useRef<Status>({})
  const locationSequence = useRef(0)
  const lastLocation = useRef<ConnectionLocation | null>(null)
  const previewKey = useRef<string | undefined>(undefined)
  const panelWindowId = useRef<number | undefined>(undefined)
  const activeTabId = useRef<number | undefined>(undefined)
  const send = (message: Message) => browser?.sendMessage(panelWindowId.current == null ? message
    : {...message, windowId:panelWindowId.current})
  const outsideUS = !!location?.country && location.country !== "US"
  const queueRequested = !!status.connected && (!status.url || showQueue)
  const queueVisible = queueRequested && !!location && !outsideUS
  const publishLocation = useCallback((value: ConnectionLocation) => {
    const previous = lastLocation.current?.country
    if (previous && previous !== "US" && value.country === "US") setLocationRestored(true)
    else if (value.country !== "US") setLocationRestored(false)
    lastLocation.current = value
    setLocation(value)
  }, [])
  const recheckLocation = useCallback(async (immediate = false) => {
    if (!browser) return
    const sequence = ++locationSequence.current
    setLocationChecking(true)
    if (immediate) setLocationFeedback("checking")
    const progress = immediate ? undefined : window.setTimeout(() => {
      if (sequence === locationSequence.current) setLocationFeedback("checking")
    }, 350)
    try {
      const result = await browser.sendMessage({type:"location"})
      if (sequence !== locationSequence.current) return
      if (result.error) throw new Error(result.error)
      const value = result.location ?? unknownLocation
      const previous = lastLocation.current?.country
      if (!value.country && previous && previous !== "US") {
        setLocationFeedback("unavailable")
        return
      }
      publishLocation(value)
      setLocationFeedback(immediate ? "checked" : undefined)
    } catch {
      if (sequence === locationSequence.current) {
        if (!lastLocation.current) publishLocation(unknownLocation)
        setLocationFeedback("failed")
      }
    } finally {
      window.clearTimeout(progress)
      if (sequence === locationSequence.current) setLocationChecking(false)
    }
  }, [publishLocation])
  useEffect(() => {
    if (locationFeedback !== "checked") return
    const timer = window.setTimeout(() => setLocationFeedback(undefined), 3_000)
    return () => window.clearTimeout(timer)
  }, [locationFeedback])
  useEffect(() => {
    if (!locationRestored) return
    const timer = window.setTimeout(() => setLocationRestored(false), 8_000)
    return () => window.clearTimeout(timer)
  }, [locationRestored])
  useEffect(() => {
    if (!status.connected) {
      lastLocation.current = null
      setLocation(null)
      setLocationChecking(false)
      setLocationFeedback(undefined)
      setLocationRestored(false)
      return
    }
    const check = () => { if (document.visibilityState === "visible") void recheckLocation() }
    check()
    const timer = window.setInterval(check, 45_000)
    window.addEventListener("focus", check)
    window.addEventListener("online", check)
    return () => {
      locationSequence.current++
      window.clearInterval(timer)
      window.removeEventListener("focus", check)
      window.removeEventListener("online", check)
    }
  }, [status.connected, status.origin, recheckLocation])
  const applyLocationBlock = (value: ConnectionLocation) => {
    locationSequence.current++
    setLocationChecking(false)
    setLocationFeedback(undefined)
    publishLocation(value)
  }
  const loadQueue = async (tabId?: number, cursor?: Cursor, retain = 0, background = false) => {
    if (queueLoading.current && (background || cursor && queueBusy)) return
    const request = ++queueSequence.current
    queueLoading.current = true
    if (!background) {
      setQueueBusy(true)
      setQueueError("")
    }
    try {
      let result: Queue
      let next = cursor
      const rows: Job[] = []
      do {
        const limit = retain > 50 ? Math.min(250, Math.max(50, retain - rows.length)) : undefined
        const page = await browser?.sendMessage({type:"todo", tabId, cursor:next, limit})
        if (request !== queueSequence.current) return
        if (page?.error && page.location) { applyLocationBlock(page.location); return }
        if (!page || page.error) throw new Error(page?.error || "OfferPath To do is unavailable.")
        result = page
        rows.push(...page.jobs)
        next = page.next
      } while (!cursor && next && rows.length < retain)
      setQueue(previous => {
        const jobs = cursor && previous.tab_id === result.tab_id ? [...previous.jobs, ...rows] : rows
        return {...result, jobs:[...new Map(jobs.map(job => [job.row_id, job])).values()]}
      })
      setQueueError("")
    } catch (reason) {
      if (!background && request === queueSequence.current) {
        setQueueError(reason instanceof Error ? reason.message : "Could not load To do.")
      }
    } finally {
      if (request === queueSequence.current) {
        queueLoading.current = false
        setQueueBusy(false)
      }
    }
  }
  useEffect(() => {
    if (queueVisible) void loadQueue(selected)
  }, [queueVisible, selected])
  useEffect(() => {
    if (!outsideUS) return
    queueSequence.current++
    queueLoading.current = false
    setQueue({accounts:[], jobs:[]})
    setQueueBusy(false)
  }, [outsideUS])
  useEffect(() => {
    if (!queueVisible) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadQueue(queue.tab_id ?? selected, undefined, queue.jobs.length, true)
    }, 15000)
    return () => window.clearInterval(timer)
  }, [queueVisible, queue.jobs.length, queue.tab_id, selected])
  const openJob = async (job: Job) => {
    if (queueBusy || !queueVisible) return
    queueSequence.current++
    queueLoading.current = false
    setQueueBusy(true)
    setQueueError("")
    statusSequence.current++
    try {
      const id = pendingLaunches.current.get(job.row_id) ?? crypto.randomUUID()
      pendingLaunches.current.set(job.row_id, id)
      const result = await send({type:"open-job", tabId:queue.tab_id, rowId:job.row_id,
        created:job.created, version:job.version, operationId:id})
      if (result?.error && result.location) { applyLocationBlock(result.location); return }
      if (!result || result.error) throw new Error(result?.error || "Could not open the job.")
      pendingLaunches.current.delete(job.row_id)
      if (!result.focused) {
        setQueue(previous => ({...previous, jobs:previous.jobs.map(row => row.row_id === job.row_id ? {...row, opened:true} : row)}))
      }
      setShowQueue(false)
      await refresh()
    } catch (reason) {
      setQueueError(reason instanceof Error ? reason.message : "Could not open the job.")
    } finally {setQueueBusy(false)}
  }
  // Most refreshes read only what the extension already holds; OfferPath is asked now and then.
  const refresh = async (network = false) => {
    if (!browser) return
    const request = ++statusSequence.current
    if (network) lastNetwork.current = Date.now()
    const result = await send({type:"state", local:!network})?.catch((reason: unknown) => {
      if (request === statusSequence.current) throw reason
    })
    if (!result || request !== statusSequence.current) return
    if (result.error) throw new Error(result.error)
    setPollError("")
    if (result.browserTabId !== activeTabId.current) {
      activeTabId.current = result.browserTabId
      setShowQueue(false)
      setError("")
      setCaptureHint(undefined)
    }
    setSwitchingTabs(false)
    if (!result.connected) {
      queueSequence.current++
      queueLoading.current = false
      pendingLaunches.current.clear()
      setQueue({accounts:[], jobs:[]})
      setQueueBusy(false)
      setSelected(undefined)
      setShowQueue(false)
    }
    setStatus(result)
    latestStatus.current = result
    if (result.preview?.key && result.preview.key !== previewKey.current ||
        result.invalid || result.decision === "pending" || result.decision === "accepted") setCaptureHint(undefined)
    previewKey.current = result.preview?.key
    const root = document.documentElement
    root.dataset.theme = result.theme || "dark"
    root.classList.toggle("dark", root.dataset.theme === "dark")
    root.style.colorScheme = root.dataset.theme
    const palette = isThemeId(result.palette) ? result.palette : DEFAULT_THEME
    if (palette === "classic") delete root.dataset.palette
    else root.dataset.palette = palette
  }
  useEffect(() => {
    let pending = false
    let stopped = false
    const update = (network = false) => refresh(network).catch(() => setPollError("OfferPath is unavailable. Refresh to retry."))
    const poll = async () => {
      if (pending || document.visibilityState !== "visible") return
      pending = true
      try {
        // A screenshot waiting for review is checked often; otherwise a minute-ish is plenty.
        const wait = latestStatus.current.decision === "pending" ? 8_000 : 30_000
        await update(Date.now() - lastNetwork.current >= wait)
      }
      finally {pending = false}
    }
    if (extension?.windows) {
      void extension.windows.getCurrent().then(window => {
        if (!stopped) panelWindowId.current = window.id
      }).catch(() => {}).finally(() => {if (!stopped) void poll()})
    } else void poll()
    const activate: ActivationListener = ({windowId, tabId}) => {
      if (panelWindowId.current != null && windowId !== panelWindowId.current) return
      setSwitchingTabs(activeTabId.current !== tabId)
      // Show the new tab at once from local state, then confirm with OfferPath in the background.
      void update().then(() => update(true))
    }
    const onStorageChange: StorageListener = (changes, area) => {
      const tabId = activeTabId.current
      if (area === "session" && ("pair" in changes || `preview:${tabId}` in changes || `notice:${tabId}` in changes)) {
        void update()
      }
    }
    extension?.tabs?.onActivated.addListener(activate)
    extension?.storage?.onChanged.addListener(onStorageChange)
    const timer = window.setInterval(() => void poll(), 2500)
    window.addEventListener("focus", poll)
    return () => {
      stopped = true
      window.clearInterval(timer)
      window.removeEventListener("focus", poll)
      extension?.tabs?.onActivated.removeListener(activate)
      extension?.storage?.onChanged.removeListener(onStorageChange)
    }
  }, [])
  const loadDiagnostics = async () => {
    try {
      const result = await send({type:"diagnostics"})
      setDiagnostics((result?.entries ?? []).slice(-15).map(diagnosticLine))
    } catch { setDiagnostics(["Could not read navigation diagnostics."]) }
  }
  const copyDiagnostics = async () => {
    try {
      await navigator.clipboard.writeText((diagnostics ?? []).join("\n"))
      setDiagnosticsCopied(true)
      window.setTimeout(() => setDiagnosticsCopied(false), 2_000)
    } catch { setError("Could not copy. Select the text and copy it manually.") }
  }
  const act = async (type: "capture" | "upload" | "discard" | "return-job" | "focus-current" | "relink") => {
    if (switchingTabs) return
    if (type === "capture" || type === "upload" || type === "focus-current") setShowQueue(false)
    statusSequence.current++
    setBusy(true)
    setError("")
    setCaptureHint(undefined)
    try {
      const browserTabId = status.browserTabId
      const result = await send({type, key:status.preview?.key, ...(browserTabId == null ? {} : {browserTabId})})
      if (result?.error) {
        if (type === "capture") {
          if (status.browserTabId === activeTabId.current) setCaptureHint({message:result.error, code:result.code})
          return
        }
        throw new Error(result.error)
      }
      if (type === "upload" && result?.completed) {
        setStatus(previous => previous.browserTabId === browserTabId
          ? {...previous, completed:true, preview:undefined} : previous)
      }
      await refresh()
    } catch (reason) {
      if (status.browserTabId !== activeTabId.current) return
      const message = reason instanceof Error ? reason.message : "OfferPath could not complete the request."
      if (type === "capture") setCaptureHint({message})
      else setError(message)
    } finally {setBusy(false)}
  }
  const sourceHost = status.url ? new URL(status.url).hostname : ""
  const Icon = status.completed || status.decision === "accepted" ? CircleCheck : status.decision === "pending" ? Clock3 : Camera
  const showScreenshotActions = !!status.connected && !!status.current && !!status.url &&
    !status.local_only && !status.invalid && !switchingTabs
  const captureAvailable = showScreenshotActions && !status.waitingForPage &&
    !status.completed && status.decision !== "pending" && status.decision !== "accepted"
  const sendAvailable = captureAvailable && !!status.preview
  const showCaptureGuide = !error && captureHint?.code === "toolbar-capture-required"
  const alertMessage = error || captureHint?.message || pollError || status.notice
  const previewMime = status.preview?.mime === "image/webp" ? "image/webp" : "image/png"
  const previewUrl = status.preview && `data:${previewMime};base64,${status.preview.image}`
  const detectedCountry = location?.country ? countryLabel(location.country) : undefined
  const vpnLabel = location?.vpn === "yes" ? "VPN detected" : location?.vpn === "no" ? "VPN not detected" : "VPN status unavailable"
  const LocationIcon = !location || locationFeedback === "checking" ? RefreshCw
    : outsideUS ? ShieldAlert : detectedCountry ? ShieldCheck : MapPin
  const locationDetail = locationFeedback === "checking" ? "Checking connection…"
    : locationFeedback === "failed" ? "Location check failed"
    : locationFeedback === "unavailable" ? "Location unconfirmed"
    : locationFeedback === "checked" ? "Checked just now" : vpnLabel
  return <div className="confirmation-shell">
    <div className="confirmation-top">
      <header className="confirmation-header">
        {status.connected && <div className="confirmation-location" data-tone={outsideUS ? "danger" : detectedCountry ? "ok" : "unknown"}
          role="status" aria-label="Connection location">
          <LocationIcon size={14} aria-hidden="true" className={LocationIcon === RefreshCw ? "confirmation-location-spin" : undefined}/>
          <strong>{detectedCountry || (location ? "Location unavailable" : "Checking location…")}</strong>
          {location && <span data-feedback={locationFeedback}>{locationDetail}</span>}
        </div>}
        {version && <span className="confirmation-version" title="Installed extension version">v{version}</span>}
        <Button size="icon" variant="ghost" aria-label="Refresh confirmation status" onClick={() => {
          setError("")
          if (status.connected) void recheckLocation(true)
          if (queueVisible) void loadQueue(queue.tab_id ?? selected, undefined, queue.jobs.length)
          void refresh().catch(() => setError("Could not refresh OfferPath."))
        }}><RefreshCw size={16}/></Button>
      </header>
      {showScreenshotActions && <div className="confirmation-capture-bar" role="group" aria-label="Screenshot actions">
        <Button type="button" size="sm" variant={sendAvailable ? "outline" : "default"} disabled={busy || !captureAvailable}
          onClick={() => void act("capture")}>
          <Camera size={14} aria-hidden="true"/>{status.preview ? "Retake screenshot" : "Capture screenshot"}
        </Button>
        <Button type="button" size="sm" variant={sendAvailable ? "default" : "outline"} disabled={busy || !sendAvailable}
          onClick={() => void act("upload")}><Send size={14} aria-hidden="true"/>Send screenshot</Button>
      </div>}
      {showCaptureGuide && <ToolbarGuide capture/>}
      {status.connected && <div className="confirmation-location-updates" role="status" aria-atomic="true">
        {locationRestored && <div className="confirmation-location-restored">
          <CircleCheck size={15} aria-hidden="true"/> <span>US connection restored. <strong>To do is available.</strong></span>
        </div>}
      </div>}
    </div>
    <main className="confirmation-content" data-view={queueVisible ? "todo" : "application"}>
      {!queueVisible && <h1 className="sr-only">Application confirmation</h1>}
      {outsideUS && <section className="confirmation-location-alert" role="alert">
        <span className="confirmation-location-alert-icon"><ShieldAlert size={23} aria-hidden="true"/></span>
        <div>
          <h2>To do is paused</h2>
          <p>Switch to a US connection to continue.</p>
          <Button type="button" size="sm" variant="outline" disabled={locationChecking}
            onClick={() => void recheckLocation(true)}>{locationChecking ? "Checking…" : "Check again"}</Button>
        </div>
      </section>}
      {queueVisible ? <section className="confirmation-queue">
        <div className="confirmation-queue-controls">
          <div className="confirmation-queue-heading">
            <h1>To do</h1>
            {status.url && <Button size="sm" variant="ghost" disabled={busy || switchingTabs} onClick={() => void act("focus-current")}>
              Current application
            </Button>}
          </div>
          {queue.accounts.length > 0 && <label className="confirmation-connection confirmation-candidate">Candidate
            <select value={selected ?? queue.tab_id ?? ""} disabled={queueBusy}
              onChange={event => setSelected(Number(event.target.value))}>
              {queue.accounts.map(account => <option key={account.tab_id} value={account.tab_id}>{account.label}</option>)}
            </select>
          </label>}
          {queueError && <p className="confirmation-error" role="alert">{queueError}</p>}
        </div>
        <div key={queue.tab_id} className="confirmation-jobs-scroll" role="region" aria-label="To do job list" tabIndex={0}>
          {!queue.jobs.length && <p role="status">{queueBusy ? "Loading jobs…" : "No jobs to do."}</p>}
          <ul className="confirmation-jobs">
            {queue.jobs.map(job => {
              const current = status.current?.tabId === queue.tab_id && status.current?.rowId === job.row_id
              const showsCurrent = current && !!status.url
              const open = status.openJobs?.some(tab => tab.tabId === queue.tab_id && tab.rowId === job.row_id)
              const source = job.display_link || job.host || "Job link"
              const title = [job.title, job.company !== job.title ? job.company : ""].filter(Boolean).join(" · ")
              const badge = job.decision ? states[job.decision] : open && !current ? "In progress" : !job.can_open ? "Unavailable"
                : job.opened ? "Opened" : "Unopened"
              return <li key={job.row_id} data-current={current} data-opened={job.opened} data-decision={job.decision}>
                <button type="button" aria-current={current ? "true" : undefined} disabled={queueBusy || (!job.can_open && !showsCurrent && !open)}
                  onClick={() => showsCurrent ? void act("focus-current") : void openJob(job)}>
                  {!job.opened && <span className="sourcing-unread-dot" aria-hidden="true" />}
                  <span className="confirmation-job-summary">
                    <span className="confirmation-job-link" title={source}>
                      <ExternalLink size={13} aria-hidden="true"/><span className="confirmation-job-url">{source}</span>
                    </span>
                    {title && <small className="confirmation-job-title" title={title}>{title}</small>}
                  </span>
                  <span className="confirmation-job-states">
                    {current && <small className="confirmation-current-label">Current application</small>}
                    <small className="confirmation-job-status">{badge}</small>
                  </span>
                </button>
              </li>
            })}
          </ul>
          {queue.next && <Button size="sm" variant="outline" disabled={queueBusy}
            onClick={() => void loadQueue(queue.tab_id, queue.next)}>Load more</Button>}
        </div>
      </section> : queueRequested ? null : status.url ? <>
        <section className="confirmation-card confirmation-job-details">
          {status.connected && <Button className="confirmation-back" size="sm" variant="ghost" onClick={() => setShowQueue(true)}>
            <ArrowLeft size={14} aria-hidden="true"/>Back to To do
          </Button>}
          <h2>{status.title || sourceHost}</h2>
          {status.title && <p>{status.company || sourceHost}</p>}
          {status.candidate && <p className="confirmation-source"><Link2 size={15}/><span>Candidate · {status.candidate}</span></p>}
          <button type="button" className="confirmation-link" disabled={busy || switchingTabs || status.invalid}
            onClick={() => void act("focus-current")}>Go to job tab <ExternalLink size={14}/></button>
          {status.queue_attempt && <Button size="sm" variant="outline" disabled={busy || switchingTabs} onClick={() => {
            if (window.confirm("Close the job tab and return this job to the queue? Confirm only if you never submitted the application.")) {
              void act("return-job")
            }
          }}>Return to queue</Button>}
        </section>
        <section className="confirmation-card">
          {status.unverified && !status.invalid && <p className="confirmation-note" role="note">This page is on a different site than the job link, or you got here by an unusual route. Check it is the right application before you send.</p>}
          <div className="confirmation-status" data-state={status.decision} role="status">
            <Icon size={16}/>{previewUrl ? "Screenshot captured" : status.completed && status.decision !== "accepted" ? "Completed in OfferPath" : status.decision && status.decision !== "ready"
              ? states[status.decision] : status.invalid
              ? status.invalidReason === "expired" ? "Application session expired"
                : status.invalidReason === "tab" ? "Application tab is unavailable"
                : status.invalidReason === "posting" ? "A different job posting is open" : "Application tab changed"
              : status.waitingForPage ? "Waiting for job page" : status.local_only ? "Screenshot review unavailable" : states.ready}
          </div>
          {previewUrl && captureAvailable ? <>
            <img className="confirmation-preview" src={previewUrl} alt="Application screenshot preview"/>
            <p>Review the preview for private information before sending it to the admin.</p>
            <div className="confirmation-actions">
              <Button size="sm" variant="outline" disabled={busy || switchingTabs} onClick={() => void act("discard")}>Discard</Button>
            </div>
          </> : status.decision === "pending" ? <p>OfferPath will update this status after an admin reviews the screenshot.</p>
            : !status.completed && status.decision !== "accepted" && (status.invalid
              ? status.invalidReason === "posting"
                ? <><p>This tab is showing a different job. Go back to the job’s page and OfferPath picks it up again, or link this tab to the job.</p>
                  <Button size="sm" variant="outline" disabled={busy || switchingTabs} onClick={() => void act("relink")}>Use this tab for this job</Button></>
                : <p>Reopen the job from To do to capture and send a screenshot.</p>
              : status.waitingForPage ? <p>Capture is available once the job page loads.</p>
              : status.local_only ? <p>Follow this job’s existing completion workflow.</p>
              : <p>Capture and send a screenshot from any step of this application.</p>)}
          <details className="confirmation-diagnostics" onToggle={event => { if (event.currentTarget.open) void loadDiagnostics() }}>
            <summary>Navigation diagnostics</summary>
            <p>If this tab lost its job, copy this and send it to your admin.</p>
            <pre aria-label="Recent navigation">{diagnostics?.length ? diagnostics.join("\n") : diagnostics ? "Nothing recorded yet." : "Loading…"}</pre>
            <Button size="sm" variant="outline" disabled={!diagnostics?.length} onClick={() => void copyDiagnostics()}>{diagnosticsCopied ? "Copied" : "Copy"}</Button>
          </details>
        </section>
      </> : <section className="confirmation-card">
        <div className="confirmation-status"><Link2 size={16}/>{status.connected ? "Connected to OfferPath" : "Connect to OfferPath"}</div>
        {status.origin && !editingAddress ? <>
          {status.connected ? <p>Open a supported job for confirmation from Sourcing → To do.</p> : <ToolbarGuide/>}
          <button className="confirmation-link" type="button" onClick={() => {
            setAddress(status.origin ?? "")
            setEditingAddress(true)
          }}>{status.origin}</button>
        </> : <form className="confirmation-connection" onSubmit={async event => {
          event.preventDefault()
          setError("")
          try {
            const result = await browser?.sendMessage({type:"configure", origin:address.trim()})
            if (result?.error) throw new Error(result.error)
            setEditingAddress(false)
            await refresh()
          } catch (reason) {setError(reason instanceof Error ? reason.message : "Could not save the address.")}
        }}>
          <label htmlFor="offerpath-origin">OfferPath web address</label>
          <input id="offerpath-origin" type="url" required placeholder="https://" value={address}
            onChange={event => setAddress(event.target.value)} />
          <Button size="sm" type="submit">Save address</Button>
        </form>}
      </section>}
      {!showCaptureGuide && alertMessage && <p className="confirmation-error" role="alert">{alertMessage}</p>}
    </main>
  </div>
}

const root = document.getElementById("root")
if (root) createRoot(root).render(<Panel/>)
