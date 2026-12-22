import { useReadRecovery } from "@/lib/use-read-recovery"
import { usePageState } from "@/lib/page-state"
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type Ref } from "react"
import { Link } from "react-router-dom"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowLeft, ArrowUpRight, CalendarClock, Check, ChevronDown, Clock3, Filter, LoaderCircle, MessagesSquare, RefreshCw, Reply, RotateCcw, Sparkles } from "lucide-react"
import { InboxRefreshStatus } from "@/components/inbox-refresh-status"
import { MailConversation } from "@/components/mail-conversation"
import { EmailContent } from "@/components/email-content"
import { ApiError, api, triageParams } from "@/lib/api"
import { operationId } from "@/lib/operation-id"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Badge } from "@/components/ui/badge"
import { CategoryBadge, EmptyState, Loading, PageHeading, modKey, useDoneMutation, useToast, useUndoShortcut } from "@/components/common"
import type { Bootstrap, Message, TriageData } from "@/lib/types"
import { CountUp } from "@/components/count-up"
import { Highlight, MailSearch, searchTerms } from "@/components/mail-search"

const ReplyComposer = lazy(() => import("@/components/reply-composer"))

function PersonLine({ message }: { message: Message }) {
  const sender = message.from_name || message.from_addr || "Unknown sender"
  return <div className="sender-line"><span className="sender-avatar">{sender.slice(0, 1).toUpperCase()}</span><span className="sender-copy"><strong>{sender}</strong><span>{message.from_addr}</span></span><span className="sender-date">{message.date_display}{message.date_estimated && <Badge variant="muted">estimated</Badge>}</span></div>
}

export function Reader({ message, mobile, onBack, onDone, busy, canRetry = false, readOnly = false, allowDone = false, readerRef, autoReply = false }: { autoReply?:boolean; message: Message | null; mobile: boolean; onBack: () => void; onDone: () => void; busy: boolean; canRetry?: boolean; readOnly?: boolean; allowDone?:boolean; readerRef?: Ref<HTMLElement> }) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const [compose, setCompose] = useState<{pk:number;mode:"reply"|"reply_all"}|null>(null)
  const [retrying, setRetrying] = useState(false)
  useEffect(()=>{if(autoReply && message && !readOnly)setCompose({pk:message.pk,mode:"reply"})},[autoReply,message?.pk,readOnly])
  const { data, isPending, error, refetch, isFetching } = useQuery({ queryKey: ["reader", message?.pk], queryFn: ({ signal }) => api.reader(message!.pk, signal), enabled: Boolean(message), staleTime: readOnly?0:60_000,refetchInterval:readOnly?10000:false })
  if (readOnly && error instanceof ApiError && [401,403,404].includes(error.status)) return <section className={`reader-empty ${mobile ? "mobile-visible" : ""}`} role="alert"><p>This message is unavailable.</p><Button variant="outline" size="sm" onClick={onBack}><ArrowLeft size={16}/>All messages</Button></section>
  message = data?.message || message
  if (!message) return <section className={`reader-empty ${mobile ? "mobile-visible" : ""}`}><span className="reader-empty-icon"><Sparkles size={18} /></span><h2>Choose a message</h2><p>Select a message from your queue and its full story will appear here.</p><p className="shortcut-hint"><kbd>↑</kbd><kbd>↓</kbd> to move <span>·</span> <kbd>E</kbd> to mark done</p></section>
  const retryClassification = async () => {
    if (retrying) return
    setRetrying(true)
    try {
      await api.post("/api/reclassify", { pks: [message.pk] })
      toast("Classification retry started for this message.", "success")
      queryClient.invalidateQueries({ queryKey: ["status"] })
    } catch (error) { toast(error instanceof Error ? error.message : "Could not retry classification.", "error") }
    finally { setRetrying(false) }
  }
  return <article ref={readerRef} tabIndex={-1} className={`reader-pane ${mobile ? "mobile-visible" : ""}`}>
    <div className="reader-toolbar"><Button className="reader-back" variant="ghost" size="sm" onClick={onBack}><ArrowLeft size={16} /> All messages</Button><span className="reader-account">{message.account_label}</span><div className="reader-actions">{!readOnly && ["outlook","imap"].includes(message.provider) && <Button variant="outline" size="sm" onClick={()=>setCompose({pk:message.pk,mode:"reply"})}><Reply size={15}/>Reply</Button>}{message.category === "unclassified" && canRetry && !readOnly && <Button variant="outline" size="sm" onClick={retryClassification} disabled={retrying}>{retrying ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}Try classification again</Button>}{!readOnly && message.open_url && <Button variant="outline" size="sm" asChild><a href={message.open_url} target="_blank" rel="noopener">{message.open_label}<ArrowUpRight size={14} /></a></Button>}{(!readOnly || allowDone) && <Button size="sm" onClick={onDone} disabled={busy}><Check size={15} />{message.handled_at ? "Restore" : "Done"}</Button>}</div></div>
    <div className="reader-content" key={message.pk}>
      <div className="reader-category"><CategoryBadge message={message} />{message.deadline_display && <span className="deadline-line"><CalendarClock size={15} />{message.deadline_display}</span>}</div>
      <h2 className="reader-subject">{message.subject || "(no subject)"}</h2>
      <PersonLine message={message} />
      {message.summary && <div className="insight-card"><span className="insight-icon"><Sparkles size={15} /></span><p>{message.summary}</p></div>}
      <dl className="message-meta">{message.company && <div><dt>Company</dt><dd>{message.company}</dd></div>}{message.role && <div><dt>Role</dt><dd>{message.role}</dd></div>}<div><dt>Inbox</dt><dd>{message.account_label}</dd></div>{message.confidence > 0 && message.confidence < .5 && <div><dt>Confidence</dt><dd>Low ({Math.round(message.confidence * 100)}%)</dd></div>}{message.source === "prefilter" && <div><dt>Classified by</dt><dd>Local rule</dd></div>}</dl>
      <div className="reader-divider" />
      {error && <div className="inline-error" role="alert">Could not update this message. {data ? "Showing the last loaded copy." : "Please try again."}<Button variant="outline" size="sm" disabled={isFetching} onClick={()=>void refetch()}>Retry message</Button></div>}
      {isPending ? <Loading label="Opening message…" /> : !data && error ? null : data?.original_html ? <EmailContent html={data.original_html} /> : <div className="email-body" dangerouslySetInnerHTML={{ __html: data?.body_html || "<p>No message body was stored.</p>" }} />}
      {!readOnly && ["outlook","imap"].includes(message.provider) && <Suspense fallback={<p role="status" className="inline-loading">Loading reply tools…</p>}><ReplyComposer key={`${message.account_label}:${message.message_id}`} messageId={message.message_id} pk={message.pk} accountLabel={message.account_label} provider={message.provider} mode={compose?.pk === message.pk ? compose.mode : null} onModeChange={mode=>setCompose(current=>mode?{pk:message.pk,mode}:current?.pk===message.pk?null:current)} replies={data?.replies || []} showSentHistory={!data?.conversation?.sent.length}/></Suspense>}
      {data?.conversation && <MailConversation conversation={data.conversation} current={message.pk} />}
    </div>
  </article>
}

/** Sits above the mail explorer while mail is stuck as "unclassified".
 *
 * The retry runs on the server as a background job, so the banner follows that
 * job instead of only toasting: it shows live progress and keeps the button
 * disabled until the run ends. The triage list itself is refreshed by the
 * app-wide status poll when the job completes, which is what drops the count. */
function ReclassifyBanner({ count }: { count: number }) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const [starting, setStarting] = useState(false)
  const [pollUntil, setPollUntil] = useState(0)
  // A just-started job may not have flipped `running` yet; keep polling briefly so the banner does not miss it.
  const status = useQuery({ queryKey: ["status"], queryFn: ({ signal }) => api.status(signal), refetchInterval: (query) => query.state.data?.running || Date.now() < pollUntil ? 1500 : false })
  const running = Boolean(status.data?.running)
  const busy = starting || running
  const retry = async () => {
    if (busy) return
    setStarting(true)
    try {
      await api.post("/api/reclassify", {})
      setPollUntil(Date.now() + 8000)
      await queryClient.invalidateQueries({ queryKey: ["status"] })
    } catch (error) { toast(error instanceof Error ? error.message : "Could not start retry.", "error") }
    finally { setStarting(false) }
  }
  const noun = count === 1 ? "message" : "messages"
  // A small header chip, not a banner: waiting mail may well be ordinary, and the list must not move.
  return <span className={`triage-waiting${busy ? " is-busy" : ""}`} role="status" aria-live="polite"
    title={busy && status.data?.running && status.data.message ? status.data.message : `${count.toLocaleString()} ${noun} not classified yet. They are not counted in your queue.`}>
    {busy ? <LoaderCircle className="spin" size={13} aria-hidden="true" /> : <Sparkles size={13} aria-hidden="true" />}
    <span>{busy ? status.data?.running && status.data.message ? status.data.message : "Classifying…" : `${count.toLocaleString()} awaiting classification`}</span>
    <button type="button" onClick={retry} disabled={busy} aria-label={busy ? "Retrying…" : "Try classification again"} title="Try classification again"><RefreshCw size={13} aria-hidden="true" /></button>
  </span>
}

export default function TriagePage({ bootstrap, canManageSettings=true, bidderInbox=false }: { bootstrap: Bootstrap; canManageSettings?: boolean; bidderInbox?:boolean }) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const [params, setParams] = useState(() => new URLSearchParams(window.location.search))
  const [selected, setSelected] = useState<number | null>(null)
  const [readerOpen, setReaderOpen] = useState(false)
  const [filtersOpen, setFiltersOpen] = usePageState(bidderInbox ? "/inbox" : "/", "filters-open", false)
  const listRef = useRef<HTMLDivElement>(null)
  const readerRef = useRef<HTMLElement>(null)
  useEffect(() => { if (readerRef.current) readerRef.current.scrollTop = 0 }, [selected])
  useEffect(() => {
    const sync = () => setParams(new URLSearchParams(window.location.search))
    window.addEventListener("popstate", sync)
    return () => window.removeEventListener("popstate", sync)
  }, [])
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === "visible")
  const normalized = useMemo(() => {const next=triageParams(params.toString());if(bidderInbox)next.set("live","1");return next}, [params,bidderInbox])
  const searchQuery = normalized.get("q") || ""
  const searchRef = useRef<HTMLInputElement>(null)
  const hitTerms = useMemo(() => searchTerms(searchQuery), [searchQuery])
  // Outlook's shortcut for jumping to the search box.
  useEffect(() => {
    const focusSearch = (event: globalThis.KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "e") { event.preventDefault(); searchRef.current?.focus(); searchRef.current?.select() }
    }
    window.addEventListener("keydown", focusSearch)
    return () => window.removeEventListener("keydown", focusSearch)
  }, [])
  const query = useQuery({ queryKey: ["triage", normalized.toString(), bidderInbox ? "bidder" : "admin"], queryFn: ({ signal }) => api.triage(normalized, signal), placeholderData: (previous) => previous, enabled:!bidderInbox || pageVisible, refetchInterval:bidderInbox ? () => document.visibilityState === "visible" ? 12_000 : false : false, refetchOnWindowFocus:!bidderInbox })
  const updatingResults = query.isPlaceholderData && query.isFetching
  const recovery = useReadRecovery({scope:normalized.toString(),error:query.error,errorUpdatedAt:query.errorUpdatedAt,isFetching:query.isFetching,isSuccess:query.isSuccess,retry:query.refetch,enabled:!bidderInbox})
  useEffect(() => {
    if (!bidderInbox) return
    const refreshVisibleInbox = () => {
      setPageVisible(document.visibilityState === "visible")
      if (document.visibilityState === "visible") void queryClient.invalidateQueries({ queryKey: ["triage", normalized.toString(), "bidder"] })
    }
    document.addEventListener("visibilitychange", refreshVisibleInbox)
    window.addEventListener("focus", refreshVisibleInbox)
    return () => {
      document.removeEventListener("visibilitychange", refreshVisibleInbox)
      window.removeEventListener("focus", refreshVisibleInbox)
    }
  }, [bidderInbox, normalized, queryClient])
  const data = query.data as TriageData | undefined
  const messages = data?.groups.flatMap((group) => group.items) || []
  const targetPk=Number(params.get("message")) || null
  const target=useQuery({queryKey:["reader",targetPk],queryFn:({ signal }) =>api.reader(targetPk!, signal),enabled:Boolean(targetPk),staleTime:60_000})
  const selectedMessage = messages.find((message) => message.pk === selected) || (selected===targetPk?target.data?.message:null) || null
  const view = normalized.get("view") as TriageData["view"]
  const queued = Math.max(0, (data?.summary.actionable ?? 0) - (view === "queue" ? data?.counts.unclassified ?? 0 : 0))
  const title = searchQuery ? "Search results" : view === "queue" ? queued ? `${queued} to handle` : "All clear" : view === "all" ? "Inbox" : "Completed"
  const updateFilters = (changes: Record<string, string>, replace = false) => {
    const next = new URLSearchParams(params)
    for (const key of ["live", "message", "reply"]) next.delete(key)
    for (const [name, value] of Object.entries(changes)) {
      if (!value) next.delete(name); else next.set(name, value)
    }
    setReaderOpen(false)
    const search = next.toString()
    history[replace ? "replaceState" : "pushState"](null, "", `${window.location.pathname}${search ? `?${search}` : ""}`)
    setParams(next)
    window.dispatchEvent(new Event("offerpath:page-query-changed"))
  }
  const setFilter = (name: string, value: string) => updateFilters({[name]: value})
  const clearSearch = () => {
    if (searchQuery) setFilter("q", "")
    searchRef.current?.focus()
  }
  // Results follow typing: the first query opens the search (Back returns to the list), later edits replace it.
  const runSearch = (value: string, options?: { replace?: boolean }) => {
    if (value !== searchQuery) updateFilters(value && !searchQuery ? { q: value, view: "all" } : { q: value }, options?.replace)
  }
  const focusSelection = useCallback((pk: number | null, readerVisible = readerOpen) => {
    requestAnimationFrame(() => {
      const compact = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 1023px)").matches
      if (compact && readerVisible) {
        readerRef.current?.focus({ preventScroll: true })
        return
      }
      const target = pk === null ? listRef.current : listRef.current?.querySelector<HTMLElement>(`[data-pk="${pk}"]`)
      target?.focus({ preventScroll: true })
      target?.scrollIntoView({ block: "nearest" })
    })
  }, [readerOpen])
  const selectMessage = useCallback((pk: number) => {
    setParams(current=>{const next=new URLSearchParams(current);next.delete("message");next.delete("reply");return next})
    setSelected(pk)
    setReaderOpen(true)
    focusSelection(pk, true)
  }, [focusSelection])
  useEffect(() => {
    if(targetPk){setSelected(targetPk);setReaderOpen(true);return}
    if (messages.length && !messages.some((message) => message.pk === selected)) setSelected(messages[0].pk)
    if (!messages.length) setSelected(null)
  }, [messages, selected, targetPk])
  const done = useDoneMutation(undefined,bidderInbox)
  const [clearOpen, setClearOpen] = useState(false)
  const clearOperation = useRef<string | null>(null)
  const [queueBusy, setQueueBusy] = useState(false)
  const queueLock = useRef(false)
  const [clearError, setClearError] = useState("")
  const refreshMail = useCallback(() => Promise.all(["triage", "bootstrap", "dashboard", "reader"].map(key => queryClient.invalidateQueries({ queryKey: [key] }))), [queryClient])
  const undoClear = async (operation: string) => {
    if (queueLock.current || done.isPending) return
    queueLock.current = true
    setQueueBusy(true)
    try {
      const response = await api.post<{message:string;count:number}>(`/api/messages/clear-queue/${encodeURIComponent(operation)}/undo`)
      await refreshMail()
      toast(response.message || `Restored ${response.count} messages.`, "success")
    } catch (error) { toast(error instanceof Error ? error.message : "Could not undo.", "error") }
    finally { queueLock.current = false; setQueueBusy(false) }
  }
  const clearQueue = async () => {
    if (bidderInbox || view !== "queue" || !clearOperation.current || queueLock.current || done.isPending) return
    queueLock.current = true
    setQueueBusy(true)
    setClearError("")
    try {
      const response = await api.post<{message:string;count:number;operation:string|null}>("/api/messages/clear-queue", { operation: clearOperation.current })
      await refreshMail()
      setClearOpen(false)
      toast(response.message || `Moved ${response.count} messages to Completed.`, "success", response.operation ? {label:"Undo",run:()=>void undoClear(response.operation!)} : undefined)
    } catch (error) { setClearError(error instanceof Error ? error.message : "Could not clear the queue.") }
    finally { queueLock.current = false; setQueueBusy(false) }
  }
  const undo = useCallback(async () => {
    if (queueLock.current || done.isPending || clearOpen) return
    queueLock.current = true
    setQueueBusy(true)
    try {
      const response = await api.post<{ message: string }>("/api/messages/undo-last")
      await refreshMail()
      toast(response.message || "Restored to the queue.", "success")
    } catch (error) { toast(error instanceof Error ? error.message : "Nothing to undo.", "error") }
    finally { queueLock.current = false; setQueueBusy(false) }
  }, [refreshMail, toast, done.isPending, clearOpen])
  useUndoShortcut(() => { if(!bidderInbox)void undo() })
  const setDone = (message: Message) => {
    if (done.isPending || queueLock.current || clearOpen) return
    const target = !message.handled_at
    const index = messages.findIndex((item) => item.pk === message.pk)
    const wasSelected = message.pk === selected
    const next = messages[index + 1] || messages[index - 1]
    if (wasSelected) setSelected(next?.pk ?? null)
    done.mutate({ message, done: target }, {
      onSuccess: () => { if (wasSelected) focusSelection(next?.pk ?? null) },
      onError: () => { if (wasSelected) { setSelected(message.pk); focusSelection(message.pk) } },
    })
  }

  const actKey = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLElement && event.target.closest("input, select, textarea, [contenteditable=true]")) return
    if (clearOpen || queueBusy) return
    if (!messages.length || (event.ctrlKey || event.metaKey || event.altKey)) return
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      const index = messages.findIndex((message) => message.pk === selected)
      const next = index < 0 ? (event.key === "ArrowDown" ? 0 : messages.length - 1) : Math.max(0, Math.min(messages.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))
      selectMessage(messages[next].pk)
    } else if (event.key.toLowerCase() === "e" && selectedMessage && !done.isPending) setDone(selectedMessage)
  }, [messages, selected, selectedMessage, done.isPending, selectMessage, clearOpen, queueBusy])

  if (query.isPending) return <div className="page-wrap"><Loading /></div>
  if (query.error && (!data || bidderInbox && query.error instanceof ApiError && [401,403,404].includes(query.error.status))) return <div className="page-wrap"><div className="inline-error">{searchQuery ? "Could not load search results." : "Could not load triage."} {query.error.message}<Button variant="outline" size="sm" onClick={() => void recovery.retryNow()} disabled={query.isFetching}><RefreshCw size={14} />Try again</Button>{searchQuery && <Button variant="ghost" size="sm" onClick={clearSearch}>Clear search</Button>}{recovery.scheduled && <p role="status" className="inline-loading">Reconnecting automatically shortly…</p>}</div></div>
  const waitingSetup = !bidderInbox && (!bootstrap.readiness.model || !bootstrap.readiness.accounts)
  const categories=bootstrap.taxonomy
  const noMessages = !messages.length
  const activeFilters = Number(normalized.has("account")) + Number(normalized.has("category")) +
    Number(normalized.get("days") !== (searchQuery ? "-1" : "30"))
  const unclassifiedCount = data?.counts.unclassified ?? 0
  return <div className={`page-wrap triage-page${bidderInbox ? " bidder-inbox-page" : ""}`} onKeyDown={actKey}>
    {!bidderInbox && query.error && <div role="status" className="inline-error">Mail updates are temporarily unavailable. Your saved mail is still visible. {query.error.message} <Button variant="outline" size="sm" disabled={query.isFetching} onClick={()=>void recovery.retryNow()}>Retry connection</Button>{recovery.scheduled && <p>Reconnecting automatically shortly…</p>}</div>}
    {!bidderInbox && params.get("followup")==="1" && <Button asChild variant="outline" size="sm"><Link to="/interview-processes"><ArrowLeft size={15}/>Back to interview processes</Link></Button>}
    <div className="triage-heading-row">
    <PageHeading title={bidderInbox ? "Inbox" : title || "Your triage"} description={bidderInbox ? "All mail for your assigned accounts." : data?.last_run || bootstrap.last_run || undefined} />
    <div className="triage-bar"><div className="view-tabs" role="tablist" aria-label="Mail views">{(["queue", "all", "completed"] as const).map((key) => <button type="button" role="tab" tabIndex={view===key?0:-1} onKeyDown={event=>{
        const offset=event.key==='ArrowRight'?1:event.key==='ArrowLeft'?-1:0
        if(!offset&&event.key!=='Home'&&event.key!=='End')return
        event.preventDefault();event.stopPropagation()
        const buttons=Array.from(event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
        const index=buttons.indexOf(event.currentTarget)
        const next=event.key==='Home'?0:event.key==='End'?buttons.length-1:(index+offset+buttons.length)%buttons.length
        buttons[next]?.click();buttons[next]?.focus()
      }} aria-selected={view === key} className={view === key ? "selected" : ""} key={key} onClick={() => setFilter("view", key)}>{key === "queue" ? "Queue" : key === "all" ? "Inbox" : "Completed"}{key === "queue" && queued && !searchQuery ? <span className="tab-count">{queued}</span> : null}</button>)}</div>
      <MailSearch value={searchQuery} busy={updatingResults} onSearch={runSearch} inputRef={searchRef} />
      <div className="triage-tools">{!bidderInbox && (view === "queue" || view === "all") && unclassifiedCount > 0 && bootstrap.readiness.model && <ReclassifyBanner count={unclassifiedCount} />}{!bidderInbox && view === "queue" && <Button variant="outline" size="sm" disabled={done.isPending || queueBusy} onClick={() => { clearOperation.current = operationId(); setClearError(""); setClearOpen(true) }}><Check size={14} />Mark all as done</Button>}{bidderInbox && <Button variant="outline" size="sm" onClick={() => void query.refetch()} disabled={query.isFetching}><RefreshCw size={14} className={query.isFetching ? "spin" : undefined} />Refresh Inbox</Button>}<Button variant="outline" size="sm" className={filtersOpen ? "tool-active" : ""} aria-expanded={filtersOpen} aria-controls="triage-filters" onClick={() => setFiltersOpen((current) => !current)}><Filter size={14} />Filters{activeFilters > 0 && <span className="tab-count" aria-label={`${activeFilters} active`}>{activeFilters}</span>}<ChevronDown size={13} /></Button><span className="list-count" role="status">{updatingResults ? <><LoaderCircle size={13} className="spin" /> Updating results…</> : data?.total == null ? "– messages" : <>{searchQuery && data.total > messages.length ? `${messages.length.toLocaleString()} of ` : ""}<CountUp value={data.total} /> {searchQuery ? "results" : "messages"}</>}</span></div></div>
    {!bidderInbox && <Button className="triage-undo" variant="ghost" size="sm" onClick={undo} disabled={done.isPending || queueBusy || clearOpen} title="Undo the most recent Done action"><RotateCcw size={15} />Undo <kbd>{modKey}+Z</kbd></Button>}
    </div>
    {bidderInbox && <InboxRefreshStatus schedule={data?.check_schedule} unavailable={Boolean(query.error)}/> }
    {bidderInbox && query.error && <div className="inline-error inbox-update-error" role="alert">Inbox updates are temporarily unavailable.<Button variant="outline" size="sm" onClick={()=>void query.refetch()} disabled={query.isFetching}>Retry Inbox updates</Button></div>}
    {filtersOpen && <div id="triage-filters" className="filter-panel"><label>Mailbox<select value={normalized.get("account") || ""} onChange={(e) => setFilter("account", e.target.value)}><option value="">All mailboxes</option>{data?.accounts.map((account) => <option key={account.label} value={account.label}>{account.label}</option>)}</select></label><label>Category<select value={normalized.get("category") || ""} onChange={(e) => setFilter("category", e.target.value)}><option value="">All categories</option>{categories.filter((category) => data?.counts[category.name]).map((category) => <option key={category.name} value={category.name}>{category.label} · {data?.counts[category.name]}</option>)}</select></label><label>Time range<select value={normalized.get("days") || "30"} onChange={(e) => setFilter("days", e.target.value)}><option value="-1">All time</option><option value="0">Today</option><option value="1">Last 24 hours</option>{[2, 3, 7, 14, 30, 90].map((days) => <option key={days} value={days}>Last {days} days</option>)}</select></label>{(activeFilters > 0) && <Button variant="ghost" size="sm" onClick={() => updateFilters({account: "", category: "", days: ""})}>Clear filters</Button>}</div>}
    {waitingSetup && noMessages ? <EmptyState title="A thoughtful inbox starts here" description={!bootstrap.readiness.model ? canManageSettings ? "Connect your model in Settings." : "Ask the owner to set up the model." : "Connect a mail account to get started."} action={<Button onClick={() => window.location.assign(!bootstrap.readiness.model && canManageSettings ? "/settings" : "/accounts")}>Continue setup</Button>} /> : noMessages ? <EmptyState title={searchQuery ? "No matching emails" : view === "completed" ? "No completed messages yet" : view === "queue" ? "Your queue is clear" : "No mail in this range"} description={searchQuery ? "Try different keywords or broaden your filters." : view === "queue" ? "Nothing needs your attention right now." : "Try another date range or filter."} action={!searchQuery && view === "queue" && data?.summary.informational ? <Button variant="outline" onClick={() => setFilter("view", "all")}>Open Inbox</Button> : undefined} /> : <div className={`triage-split ${readerOpen ? "reader-is-open" : ""}`}>
      <div className="message-list" ref={listRef} role="listbox" aria-label="Triage messages" tabIndex={-1}>{data?.groups.map((group) => <section key={group.tier} className="tier-section" data-tier={group.tier}>{!bidderInbox && !searchQuery && <div className={`tier-label tier-${group.tier}`}><span className="tier-dot" /><span>{group.label}</span><span className="tier-rule" /><span className="tier-total">{group.items.length}</span></div>}{group.items.map((message) => <button role="option" aria-selected={selected === message.pk} tabIndex={selected === message.pk ? 0 : -1} key={message.pk} data-pk={message.pk} className={`mail-row ${selected === message.pk ? "mail-selected" : ""} ${message.handled_at ? "mail-done" : ""}`} onClick={() => selectMessage(message.pk)} onDoubleClick={() => setDone(message)}>
        <span className="mail-row-top"><CategoryBadge message={message} />{message.has_conversation && <span className="mail-thread-indicator" title="Part of a conversation"><MessagesSquare size={14} aria-hidden="true" /><span className="sr-only">Part of a conversation</span></span>}{message.deadline_display && <span className={`row-deadline ${/overdue|today/i.test(message.deadline_display) ? "deadline-urgent" : ""}`}><Clock3 size={12} />{message.deadline_display}</span>}<span className="row-date">{message.date_display}</span></span>
        <span className="mail-row-title">{searchQuery ? <Highlight text={message.subject || "(No subject)"} terms={hitTerms} /> : message.company && message.role ? `${message.company} · ${message.role}` : message.company || message.role || message.from_name || message.from_addr}</span><span className="mail-account">{searchQuery && (message.from_name || message.from_addr) ? <Highlight text={`${message.from_name || message.from_addr} · ${message.account_label}`} terms={hitTerms} /> : message.account_label}</span><span className="mail-row-summary">{searchQuery ? <Highlight text={message.summary || message.snippet || message.subject || ""} terms={hitTerms} /> : message.summary || message.snippet || message.subject}</span>
      </button>)}</section>)}</div>
      <Reader readOnly={bidderInbox} allowDone={bidderInbox} autoReply={Boolean(targetPk===selected&&params.get("reply")==="1")} message={selectedMessage} mobile={readerOpen} readerRef={readerRef} onBack={() => { setReaderOpen(false); focusSelection(selectedMessage?.pk ?? null, false) }} onDone={() => selectedMessage && setDone(selectedMessage)} busy={done.isPending || queueBusy || clearOpen} canRetry={bootstrap.readiness.model} />
    </div>}
    <Dialog open={clearOpen} onOpenChange={open => { if (!queueLock.current) setClearOpen(open) }}><DialogContent><DialogHeader><DialogTitle>Mark all Queue messages as done?</DialogTitle><DialogDescription>Every message in the Queue will be marked done, including ones outside your filters. Nothing is deleted.</DialogDescription></DialogHeader>{clearError && <p className="inline-error" role="alert">{clearError}</p>}<div className="dialog-footer"><Button variant="outline" disabled={queueBusy} onClick={() => setClearOpen(false)}>Cancel</Button><Button aria-label="Confirm mark all as done" disabled={queueBusy || done.isPending} onClick={() => void clearQueue()}>{queueBusy && <LoaderCircle size={14} className="spin" />}{queueBusy ? "Marking all as done…" : "Mark all as done"}</Button></div></DialogContent></Dialog>
    <div className="keyboard-note"><span><kbd>↑</kbd><kbd>↓</kbd> navigate</span><span><kbd>E</kbd> done</span>{!bidderInbox && <span><kbd>{modKey}</kbd><kbd>Z</kbd> undo</span>}</div>
  </div>
}
