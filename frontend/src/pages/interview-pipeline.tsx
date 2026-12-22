import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Link } from "react-router-dom"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { AlertTriangle, CalendarDays, Check, CircleDot, ClipboardCheck, Clock3, Code2, ExternalLink, Flag, Inbox, Layers, Mail, PanelRightClose, Phone, Search, Sparkles, Trophy, UserRound, Users, X, Zap, type LucideIcon } from "lucide-react"
import { request } from "@/lib/api"
import { usePageState } from "@/lib/page-state"
import { savedCalendarTimezone, browserTimezone } from "@/lib/calendar-timezone"
import { accountAliases } from "@/lib/dashboard-metrics"
import { Button } from "@/components/ui/button"
import { Dialog } from "@/components/ui/dialog"
import { MessageDetails } from "@/components/message-details"
import { Loading, useToast } from "@/components/common"
import "./interview-pipeline.css"
import "./interview-pipeline-board.css"

type Action = { id: string; type: string; title: string; owner: string; suggested: boolean; reason: string; trigger_source_id: number; trigger_kind: string; due_at: string | null; due_basis: string | null; timing: "overdue" | "due_soon" | "later" | null; state: string; snoozed_until?: string }
type Meeting = { id: number; company: string; role: string; stage: string; stage_known: boolean; start_at: string | null; end_at: string | null; state: string; meeting_url: string | null; location: string }
type Entry = { key: string; kind: string; label: string; at: string | null; discovered_at: string | null; title: string; summary: string; source_id: number; source: string }
export type Opportunity = {
  id: string; account_id: number; candidate: string; candidate_email: string; company: string; role: string
  stage: string; stage_label: string; stage_source: string; outcome: string | null; outcome_label: string | null; outcome_source: string | null; reopened: boolean
  condition: "active" | "inactive" | "closed"; tracked: boolean; started_at: string | null; last_activity_at: string | null
  next_interview: Meeting | null; interviews: Meeting[]; actions: Action[]; all_actions: Action[]; suppressed_actions: number; next_action: Action | null
  timeline: Entry[]; evidence_count: number; conflict: string | null; views: string[]
  company_source?: string; merged_from?: { id: string; company: string; role: string }[]
  awaiting_reply_until?: string | null; awaiting_after_final?: boolean
}
type Exception_ = { key: string; reason: string; candidates: string[]; kind: string; source_id: number; candidate: string; company: string; role: string; title: string; at: string | null }
type Board = { opportunities: Opportunity[]; counts: Record<string, number>; company_counts: Record<string, number>; exceptions: Exception_[]; accounts: { id: number; label: string; email: string }[]; system: { kind: string; text: string }[] }

const VIEWS: [string, string, typeof Zap][] = [["needs_action", "Needs action", Zap], ["upcoming", "Upcoming", CalendarDays], ["in_progress", "In progress", CircleDot], ["offers", "Offers", Trophy], ["closed", "Closed", Inbox], ["all", "All", Layers]]
const MODES: [string, string][] = [["tracked", "Tracked"], ["excluded", "Excluded"], ["all", "All"]]
const STAGES: [string, string][] = [["", "From evidence"], ["screening", "Screen"], ["assessment", "Assessment"], ["technical", "Technical"], ["hiring_manager", "Hiring manager"], ["final", "Final round"], ["offer", "Offer"]]
const OUTCOMES: [string, string][] = [["", "From evidence"], ["open", "Still open"], ["rejected", "Rejected"], ["no_response", "No response"], ["withdrawn", "Withdrawn"], ["accepted", "Offer accepted"], ["hired", "Hired"], ["closed", "Closed"]]

const zone = () => { const saved = savedCalendarTimezone(); return saved === "local" ? browserTimezone() : saved }
function when(value: string | null, options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) {
  if (!value) return ""
  try { return new Intl.DateTimeFormat("en-US", { ...options, timeZone: zone() }).format(new Date(value)) } catch { return new Date(value).toLocaleString() }
}
function relativeDay(value: string | null) {
  if (!value) return ""
  const day = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: zone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(d)
  const target = day(new Date(value)), today = day(new Date()), tomorrow = day(new Date(Date.now() + 86400000))
  const time = when(value, { hour: "numeric", minute: "2-digit" })
  // A date-only employer deadline ends the day; its 11:59 PM is not a real time.
  const dayOnly = time === "11:59 PM"
  const label = target === today ? "Today" : target === tomorrow ? "Tomorrow" : when(value, { weekday: "short", month: "short", day: "numeric" })
  return dayOnly ? label : `${label}, ${time}`
}
/** One calm visual language for "where is this process": tone, icon, short name and how far along it is. */
const STAGE_STEPS = 5
const STAGE_INFO: Record<string, { label: string; step: number; tone: string; icon: LucideIcon; help: string }> = {
  screening: { label: "Screen", step: 1, tone: "is-screen", icon: Phone, help: "First conversation with a recruiter" },
  assessment: { label: "Assessment", step: 2, tone: "is-assess", icon: ClipboardCheck, help: "Take-home or online assessment" },
  technical: { label: "Technical", step: 3, tone: "is-tech", icon: Code2, help: "Technical, coding or system design interview" },
  hiring_manager: { label: "Manager", step: 3, tone: "is-tech", icon: Users, help: "Interview with the hiring manager" },
  final: { label: "Final", step: 4, tone: "is-final", icon: Flag, help: "Final round or onsite" },
  offer: { label: "Offer", step: 5, tone: "is-offer", icon: Trophy, help: "An offer was made" },
}
const STAGE_BY_LABEL: Record<string, string> = { Screening: "screening", Assessment: "assessment", Technical: "technical", "Hiring manager": "hiring_manager", "Final round": "final", Offer: "offer", Interview: "interview", Engaged: "engaged" }
function StageBadge({ stage, compact = false, manual = false }: { stage: string; compact?: boolean; manual?: boolean }) {
  // Every track starts with a screen; there is no separate "interview" stage.
  const info = STAGE_INFO[stage] || STAGE_INFO.screening
  const Icon = info.icon
  const where = `step ${info.step} of ${STAGE_STEPS}`
  return <span className={`pb-stage ${info.tone}${compact ? " is-compact" : ""}`} title={`${info.help}${manual ? " · set by you" : ""}`} aria-label={`Stage: ${info.label}, ${where}`}>
    <Icon size={12} aria-hidden="true" /><span className="pb-stage-name">{info.label}</span>
    {!compact && <span className="pb-stage-track" aria-hidden="true">{Array.from({ length: STAGE_STEPS }, (_, i) => <i key={i} className={i < info.step ? "is-on" : ""} />)}</span>}
  </span>
}

const dayKey = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: zone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(d)
/** How close a meeting is: drives the strongest badge on the row. */
function meetingUrgency(meeting: Meeting | null | undefined): "now" | "today" | "tomorrow" | null {
  if (!meeting?.start_at || meeting.state === "cancelled") return null
  if (meeting.state === "in_progress") return "now"
  const start = new Date(meeting.start_at)
  if (start.getTime() - Date.now() <= 15 * 60_000 && start.getTime() > Date.now()) return "now"
  const key = dayKey(start)
  return key === dayKey(new Date()) ? "today" : key === dayKey(new Date(Date.now() + 86400000)) ? "tomorrow" : null
}
const daysLeft = (value: string) => Math.max(0, Math.ceil((new Date(value).getTime() - Date.now()) / 86400000))
const meetingTime = (value: string | null) => when(value, { hour: "numeric", minute: "2-digit" })
/** Where the meeting happens, without dumping a raw link or invitation text into the row. */
function meetingPlace(meeting: Meeting) {
  const text = (meeting.location || "").trim()
  const link = meeting.meeting_url || (/^https?:\/\//i.test(text) ? text : "")
  if (link) {
    const host = (() => { try { return new URL(link).hostname } catch { return "" } })()
    return /zoom\./.test(host) ? "Zoom" : /teams\.(microsoft|live)/.test(host) ? "Microsoft Teams" : /meet\.google/.test(host) ? "Google Meet" : /webex/.test(host) ? "Webex" : "Online meeting"
  }
  if (text && text.length <= 48 && !/click|join|link/i.test(text)) return text
  return text ? "Online meeting" : "On the calendar"
}
const meetingTitle = (meeting: Meeting) => meeting.stage === "Interview" ? "Interview" : `${meeting.stage} interview`

function Timing({ action, meeting: shown, opp }: { action: Action | null; meeting?: Meeting | null; opp?: Opportunity }) {
  // A Join action is about the interview itself: show how close it is, not a "due" time.
  const meeting = action?.type === "join" ? opp?.next_interview : shown
  if (action?.type === "join") action = null
  if (action?.timing === "overdue") return <span className="pb-badge is-danger"><Clock3 size={12} aria-hidden="true" />Overdue · {when(action.due_at, { month: "short", day: "numeric" })}</span>
  if (action?.timing === "due_soon") return <span className="pb-badge is-warning"><Clock3 size={12} aria-hidden="true" />Due {relativeDay(action.due_at)}</span>
  const urgency = meetingUrgency(meeting)
  if (urgency === "now") return <span className="pb-badge is-live"><span className="pb-pulse" aria-hidden="true" />{meeting?.state === "in_progress" ? "Happening now" : `Starts ${meetingTime(meeting!.start_at)}`}</span>
  if (urgency === "today") return <span className="pb-badge is-today"><CalendarDays size={12} aria-hidden="true" />Today · {meetingTime(meeting!.start_at)}</span>
  if (urgency === "tomorrow") return <span className="pb-badge is-tomorrow"><CalendarDays size={12} aria-hidden="true" />Tomorrow · {meetingTime(meeting!.start_at)}</span>
  if (action?.timing === "later") return <span className="pb-timing"><Clock3 size={13} aria-hidden="true" />Due {when(action.due_at, { month: "short", day: "numeric" })}</span>
  if (meeting?.start_at) return <span className="pb-timing"><CalendarDays size={13} aria-hidden="true" />{relativeDay(meeting.start_at)}</span>
  if (opp?.outcome === "no_response") return <span className="pb-badge is-closed">No response</span>
  if (opp?.outcome === "rejected") return <span className="pb-badge is-closed">Rejected</span>
  if (opp?.outcome_label) return <span className="pb-badge is-closed">{opp.outcome_label}</span>
  if (opp?.awaiting_reply_until && !action) {
    const left = daysLeft(opp.awaiting_reply_until)
    return <span className={`pb-badge ${left <= 3 ? "is-warning" : "is-waiting"}`} title={`With no reply by ${when(opp.awaiting_reply_until, { month: "short", day: "numeric" })}, this track ends as No response${opp.awaiting_after_final ? " (final rounds wait 30 days)" : ""}.`}>
      <Clock3 size={12} aria-hidden="true" />{left === 0 ? "Reply due today" : `Reply due in ${left}d`}</span>
  }
  if (action?.suggested) return <span className="pb-timing is-quiet">Suggested</span>
  return <span className="pb-timing is-quiet">No deadline</span>
}

/** The one contextual action a row offers: open the source email, or join a valid meeting. */
function ActionButton({ action, opp, onOpenMessage, onInspect }: { action: Action | null; opp: Opportunity; onOpenMessage: (id: number) => void; onInspect: () => void }) {
  const meeting = opp.next_interview
  const hot = meetingUrgency(meeting) === "now" || meetingUrgency(meeting) === "today"
  if (action?.type === "join" && meeting?.meeting_url) return <Button asChild size="sm" variant={hot ? "default" : "outline"}><a href={meeting.meeting_url} target="_blank" rel="noopener noreferrer" onClick={event => event.stopPropagation()}>Join<ExternalLink size={13} aria-hidden="true" /></a></Button>
  if (action && action.trigger_kind !== "event") {
    const label = action.type === "schedule" ? "Schedule" : action.type === "assessment" ? "Open" : action.type === "reply" ? "Reply" : action.type === "review_offer" ? "Review" : "Open"
    return <Button size="sm" variant="outline" onClick={event => { event.stopPropagation(); onOpenMessage(action.trigger_source_id) }} title="Open the email this action comes from">{label}</Button>
  }
  if (!action && meeting?.meeting_url) return <Button asChild size="sm" variant={hot ? "default" : "outline"}><a href={meeting.meeting_url} target="_blank" rel="noopener noreferrer" onClick={event => event.stopPropagation()}>Join<ExternalLink size={13} aria-hidden="true" /></a></Button>
  return <Button size="sm" variant="ghost" onClick={event => { event.stopPropagation(); onInspect() }}>Details</Button>
}

function Row({ opp, alias, selected, onSelect, onOpenMessage, mode }: { opp: Opportunity; alias: string; selected: boolean; onSelect: () => void; onOpenMessage: (id: number) => void; mode: "action" | "interview" | "status" }) {
  const action = mode === "interview" ? null : opp.next_action
  const meeting = opp.next_interview
  const headline = mode === "interview" && meeting ? meetingTitle(meeting) : action ? action.title : opp.outcome === "no_response" ? "No reply after the last interview" : opp.outcome_label || (opp.condition === "inactive" ? "No recent activity" : meeting ? meetingTitle(meeting) : opp.awaiting_reply_until ? "Waiting for a reply" : "Waiting on the employer")
  const detail = mode === "interview" && meeting ? meetingPlace(meeting) : action ? action.reason : opp.awaiting_reply_until && !opp.outcome ? `Ends as No response ${when(opp.awaiting_reply_until, { month: "short", day: "numeric" })}${opp.awaiting_after_final ? " · final round" : ""}` : opp.outcome_label ? `Since ${when(opp.last_activity_at, { month: "short", day: "numeric" })}` : `Last activity ${when(opp.last_activity_at, { month: "short", day: "numeric" })}`
  return <li className={`pb-row${selected ? " is-selected" : ""}${opp.tracked ? "" : " is-excluded"}${meetingUrgency(meeting) === "now" ? " is-live" : meetingUrgency(meeting) === "today" ? " is-today" : action?.timing === "overdue" ? " is-overdue" : ""}`}>
    <button type="button" className="pb-row-main" aria-current={selected ? "true" : undefined} onClick={onSelect} aria-label={`${opp.company}${opp.role ? `, ${opp.role}` : ""}, ${opp.candidate}`}>
      <span className="pb-mark" aria-hidden="true">{(opp.company || "?").charAt(0).toUpperCase()}</span>
      <span className="pb-identity"><strong>{opp.company}</strong><small><span className="pb-stage-mini"><StageBadge stage={opp.stage} compact /></span><span className="pb-role">{opp.role || "Role not stated"}</span></small></span>
      <span className="pb-candidate" title={opp.candidate_email}><UserRound size={13} aria-hidden="true" />{alias}</span>
      <StageBadge stage={opp.stage} manual={opp.stage_source === "manual"} />
      <span className="pb-next"><strong>{headline}</strong><small>{detail}</small></span>
      <Timing action={action} meeting={mode === "action" ? null : meeting} opp={opp} />
    </button>
    <span className="pb-row-action"><ActionButton action={action} opp={opp} onOpenMessage={onOpenMessage} onInspect={onSelect} /></span>
  </li>
}

function Section({ icon, title, note, count, children, tone }: { icon: ReactNode; title: string; note: string; count: number; children: ReactNode; tone?: string }) {
  return <section className={`pb-section${tone ? ` ${tone}` : ""}`} aria-label={title}>
    <header><span className="pb-section-icon" aria-hidden="true">{icon}</span><h2>{title}</h2><span className="pb-count">{count}</span><p>{note}</p></header>
    <ul>{children}</ul>
  </section>
}

export default function InterviewPipelinePage() {
  const client = useQueryClient()
  const toast = useToast()
  const [view, setView] = usePageState("interview-pipeline-board", "view", "needs_action", v => VIEWS.some(([id]) => id === v))
  const [mode, setMode] = usePageState("interview-pipeline-board", "companies", "tracked", v => MODES.some(([id]) => id === v))
  const [account, setAccount] = usePageState("interview-pipeline-board", "account", "")
  const [q, setQ] = usePageState("interview-pipeline-board", "q", "")
  const [selected, setSelected] = useState<string | null>(null)
  const [messageId, setMessageId] = useState<number | null>(null)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [search, setSearch] = useState(q)
  useEffect(() => { const timer = setTimeout(() => setQ(search.trim()), 250); return () => clearTimeout(timer) }, [search])
  const params = new URLSearchParams({ companies: mode, ...(account ? { account_id: account } : {}), ...(q ? { q } : {}) })
  const query = useQuery({ queryKey: ["pipeline-board", params.toString()], queryFn: ({ signal }) => request<Board>(`/api/pipeline-board?${params}`, { signal }), refetchInterval: 60_000, placeholderData: previous => previous })
  const data = query.data
  const aliases = useMemo(() => accountAliases(data?.accounts || []), [data?.accounts])
  const listRef = useRef<HTMLDivElement>(null)
  const rows = (data?.opportunities || []).filter(o => o.views.includes(view))
  const current = data?.opportunities.find(o => o.id === selected) || null
  const refresh = () => client.invalidateQueries({ queryKey: ["pipeline-board"] })
  const searchRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") { event.preventDefault(); searchRef.current?.focus() } }
    window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey)
  }, [])

  const upcomingRows = view === "needs_action" ? (data?.opportunities || []).filter(o => o.views.includes("upcoming") && !o.views.includes("needs_action")) : []
  const emptyText = !data ? "" : q || account ? "No opportunities match these filters." : mode === "excluded" ? "No opportunities at excluded companies." : view === "needs_action" ? "You're caught up. Nothing needs your attention right now." : view === "upcoming" ? "No interviews are scheduled." : view === "in_progress" ? "No active technical or final rounds." : view === "offers" ? "No offers to review." : "No opportunities in this view."
  const [, viewLabel, ViewIcon] = VIEWS.find(([id]) => id === view) || VIEWS[0]
  const rowMode = (v: string) => v === "upcoming" ? "interview" : v === "needs_action" ? "action" : "status"

  return <div className="page-wrap pb-page">
    <header className="pb-head">
      <div><h1>Interview pipeline</h1><p>Recruitment processes built from your emails and interview calendar.</p></div>
      {data && data.exceptions.length > 0 && <Button variant="outline" size="sm" onClick={() => setReviewOpen(true)}><Sparkles size={15} aria-hidden="true" />Review evidence<span className="pb-count">{data.exceptions.length}</span></Button>}
    </header>
    <div className="pb-toolbar">
      <div className="pb-tabs" role="tablist" aria-label="Pipeline views">{VIEWS.map(([id, label, Icon]) => <button key={id} type="button" role="tab" aria-selected={view === id} onClick={() => setView(id)}><Icon size={15} aria-hidden="true" />{label}<span className="pb-count">{data?.counts[id] ?? "–"}</span></button>)}</div>
      <div className="pb-modes" role="group" aria-label="Company feedback"><span className="pb-modes-label" title="Companies with warning feedback from any admin are excluded. Change feedback from an interview's details on the Interview calendar.">Company feedback</span>
        {MODES.map(([id, label]) => <button key={id} type="button" aria-pressed={mode === id} onClick={() => setMode(id)}>{label} ({data?.company_counts[id] ?? "–"})</button>)}</div>
    </div>
    <div className="pb-filters">
      <label className="pb-search"><Search size={15} aria-hidden="true" /><input ref={searchRef} type="search" aria-label="Search company, role or candidate" placeholder="Search company, role or candidate…" value={search} onChange={e => setSearch(e.target.value)} /><kbd>Ctrl K</kbd></label>
      <span className="od-select"><select aria-label="Profile" value={account} onChange={e => setAccount(e.target.value)}><option value="">All profiles</option>{data?.accounts.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}</select></span>
      {query.isFetching && data && <span className="pb-updating" role="status">Updating…</span>}
    </div>
    {data?.system.map(note => <p key={note.kind} className="pb-system" role="status"><AlertTriangle size={14} aria-hidden="true" />{note.text}</p>)}
    {query.error && !data ? <div className="pb-empty" role="alert"><strong>Could not load the pipeline.</strong><span>{query.error.message}</span><Button size="sm" variant="outline" onClick={() => void query.refetch()}>Try again</Button></div>
      : !data ? <Loading label="Building the pipeline from your evidence…" />
      : <div className={`pb-body${current ? " has-inspector" : ""}`}>
        <div className="pb-list" ref={listRef}>
          {rows.length === 0 && upcomingRows.length === 0 ? <div className="pb-empty"><Check size={20} aria-hidden="true" /><strong>{emptyText}</strong>{view === "needs_action" && !q && !account && mode === "tracked" && <span>{data.counts.in_progress} opportunities are in progress. <button type="button" className="pb-link" onClick={() => setView("in_progress")}>View them</button></span>}</div> : <>
            {rows.length > 0 && <Section icon={<ViewIcon size={16} />} title={viewLabel} count={rows.length} tone={view === "needs_action" ? "is-attention" : undefined}
              note={view === "needs_action" ? "Items that need your attention, most urgent first." : view === "upcoming" ? "Scheduled interviews, soonest first." : view === "closed" ? "Processes with a final outcome." : view === "offers" ? "Offers that are still open." : view === "in_progress" ? "Active processes at the technical or final round." : "Every recruitment process in these filters."}>
              {(view === "upcoming" ? [...rows].sort((a, b) => (a.next_interview?.start_at || "").localeCompare(b.next_interview?.start_at || "")) : rows).map(o => <Row key={o.id} opp={o} alias={aliases[o.account_id] || o.candidate} selected={o.id === selected} onSelect={() => setSelected(o.id === selected ? null : o.id)} onOpenMessage={setMessageId} mode={rowMode(view)} />)}
            </Section>}
            {upcomingRows.length > 0 && <Section icon={<CalendarDays size={16} />} title="Upcoming interviews" count={upcomingRows.length} note="Scheduled interviews with nothing for you to do yet.">
              {[...upcomingRows].sort((a, b) => (a.next_interview?.start_at || "").localeCompare(b.next_interview?.start_at || "")).map(o => <Row key={o.id} opp={o} alias={aliases[o.account_id] || o.candidate} selected={o.id === selected} onSelect={() => setSelected(o.id === selected ? null : o.id)} onOpenMessage={setMessageId} mode="interview" />)}
            </Section>}
          </>}
          <p className="pb-foot">Showing {rows.length + upcomingRows.length} of {data.counts.all} opportunities · <Link to="/interview-processes/manual">Manual opportunities</Link></p>
        </div>
        {current && <Inspector opp={current} siblings={(data?.opportunities || []).filter(o => o.account_id === current.account_id && o.id !== current.id)} alias={aliases[current.account_id] || current.candidate} onClose={() => setSelected(null)} onOpenMessage={setMessageId} onChanged={refresh} toast={toast} />}
      </div>}
    <Dialog open={messageId !== null} onOpenChange={open => { if (!open) setMessageId(null) }}>{messageId !== null && <MessageDetails id={messageId} />}</Dialog>
    {reviewOpen && data && <ReviewEvidence items={data.exceptions} opportunities={data.opportunities} onClose={() => setReviewOpen(false)} onChanged={refresh} onOpenMessage={setMessageId} />}
  </div>
}

const HISTORY_FIELDS: Record<string, string> = { stage: "Stage", outcome: "Outcome", company: "Company name", merged_into: "Merge" }
function historyText(h: { kind: string; data: Record<string, string> }) {
  const d = h.data
  if (h.kind === "action") return `Action ${d.state === "open" ? "restored" : d.state}`
  if (h.kind === "merge") return "Another opportunity was merged into this one"
  if (h.kind === "evidence") return d.decision === "link" ? "Evidence linked" : "Evidence marked not relevant"
  if (h.kind === "correction") {
    const field = HISTORY_FIELDS[d.field] || d.field
    if (d.field === "merged_into") return d.value ? "Merged into another opportunity" : "Merge undone"
    return d.value ? `${field} set to “${STAGES.find(s => s[0] === d.value)?.[1] || OUTCOMES.find(s => s[0] === d.value)?.[1] || d.value}”` : `${field} returned to the evidence`
  }
  return h.kind
}

function Inspector({ opp, siblings, alias, onClose, onOpenMessage, onChanged, toast }: { opp: Opportunity; siblings: Opportunity[]; alias: string; onClose: () => void; onOpenMessage: (id: number) => void; onChanged: () => void; toast: ReturnType<typeof useToast> }) {
  const [tab, setTab] = useState<"timeline" | "interviews" | "notes" | "history">("timeline")
  const [note, setNote] = useState("")
  const renamed = opp.company_source === "manual" ? opp.company : ""
  const [name, setName] = useState(renamed)
  const [mergeTarget, setMergeTarget] = useState("")
  useEffect(() => { setName(opp.company_source === "manual" ? opp.company : ""); setMergeTarget("") }, [opp.id, opp.company, opp.company_source])
  const extras = useQuery({ queryKey: ["pipeline-extras", opp.id], queryFn: ({ signal }) => request<{ notes: { id: number; text: string; at: string }[]; history: { at: string; kind: string; data: Record<string, string> }[] }>(`/api/pipeline-board/${opp.id}/extras`, { signal }) })
  const post = useMutation({
    mutationFn: ({ url, body }: { url: string; body: unknown }) => request(url, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => { onChanged(); void extras.refetch() },
    onError: (error: Error) => toast(error.message, "error"),
  })
  const act = (action: Action, state: string, until?: string) => post.mutate({ url: `/api/pipeline-board/actions/${action.id}`, body: { opportunity_id: opp.id, state, until } })
  const fix = (field: "stage" | "outcome" | "company" | "merged_into", value: string, current: string, target = opp.id) => post.mutate({ url: `/api/pipeline-board/${target}/correction`, body: { field, value, expected: current } })
  const primary = opp.next_action
  const others = opp.all_actions.filter(a => a.id !== primary?.id)
  const stageFix = opp.stage_source === "manual" ? opp.stage : ""
  const outcomeFix = opp.outcome_source === "manual" ? opp.outcome || "open" : ""
  const [confirmReject, setConfirmReject] = useState(false)
  useEffect(() => { setConfirmReject(false) }, [opp.id])
  useEffect(() => { if (!confirmReject) return; const t = window.setTimeout(() => setConfirmReject(false), 5000); return () => window.clearTimeout(t) }, [confirmReject])
  const closed = opp.condition === "closed"
  // Rejecting is the admin's decision; reopening returns to the evidence (or overrides an evidence-based ending).
  const reject = () => { if (!confirmReject) { setConfirmReject(true); return } setConfirmReject(false); fix("outcome", "rejected", outcomeFix) }
  const reopen = () => fix("outcome", opp.outcome_source === "manual" ? "" : "open", outcomeFix)
  useEffect(() => { setTab("timeline") }, [opp.id])
  return <aside className="pb-inspector" aria-label={`${opp.company} details`}>
    <header className="pb-insp-head">
      <span className="pb-mark is-large" aria-hidden="true">{opp.company.charAt(0).toUpperCase()}</span>
      <div><h2>{opp.company}</h2><p>{opp.role || "Role not stated"}</p></div>
      <Button variant="ghost" size="icon" aria-label="Close details" onClick={onClose}><PanelRightClose size={17} /></Button>
    </header>
    {opp.conflict && <p className="pb-system"><AlertTriangle size={14} aria-hidden="true" />{opp.conflict}</p>}
    {primary ? <div className={`pb-next-card${primary.timing === "overdue" ? " is-overdue" : ""}`}>
      <span className="pb-eyebrow"><Zap size={13} aria-hidden="true" />Next action{primary.suggested ? " · suggested" : ""}</span>
      <strong>{primary.title}</strong><p>{primary.reason}</p>
      <div className="pb-next-actions"><ActionButton action={primary} opp={opp} onOpenMessage={onOpenMessage} onInspect={() => {}} />
        <Button size="sm" variant="ghost" disabled={post.isPending} onClick={() => act(primary, "done")}>Mark done</Button>
        <Button size="sm" variant="ghost" disabled={post.isPending} onClick={() => act(primary, "snoozed", new Date(Date.now() + 86400000).toISOString())}>Snooze 1 day</Button>
        <Button size="sm" variant="ghost" disabled={post.isPending} onClick={() => act(primary, "dismissed")}>Dismiss</Button></div>
      <Timing action={primary} />
    </div> : <div className="pb-next-card is-quiet"><span className="pb-eyebrow">Next action</span><strong>{!opp.tracked ? "Not tracked: warning feedback for this company" : opp.outcome === "no_response" ? "Ended: no reply after the last interview" : opp.outcome_label || (opp.condition === "inactive" ? "No recent activity" : opp.awaiting_reply_until ? "Waiting for a reply" : "Waiting on the employer")}</strong>
      {opp.awaiting_reply_until && !opp.outcome && <Timing action={null} opp={opp} />}
      <p>{!opp.tracked ? `${opp.suppressed_actions} action${opp.suppressed_actions === 1 ? " is" : "s are"} suppressed. Interviews and history are kept.`
        : opp.outcome === "no_response" ? "No email or interview followed for 14 days (30 after a final round). A new interview reopens it; you can also set the outcome below."
        : opp.awaiting_reply_until ? `With no reply by ${when(opp.awaiting_reply_until, { weekday: "short", month: "short", day: "numeric" })}, this ends as No response${opp.awaiting_after_final ? ". Final rounds get 30 days" : ""}.`
        : "Nothing for you to do right now."}</p></div>}
    <div className="pb-outcome-bar">
      {closed ? <>
        <span>Ended: <strong>{opp.outcome_label}</strong>{opp.outcome_source === "manual" ? " · set by you" : ""}</span>
        <Button size="sm" variant="outline" disabled={post.isPending} onClick={reopen}>Reopen track</Button>
      </> : <>
        <span>{confirmReject ? "Close this track as rejected? Its actions stop." : "Heard back with a no?"}</span>
        {confirmReject && <Button size="sm" variant="ghost" onClick={() => setConfirmReject(false)}>Cancel</Button>}
        <Button size="sm" variant="outline" className={`pb-reject${confirmReject ? " is-confirm" : ""}`} disabled={post.isPending} onClick={reject}>
          <X size={14} aria-hidden="true" />{confirmReject ? "Confirm rejected" : "Mark rejected"}</Button>
      </>}
    </div>
    <dl className="pb-facts">
      <div><dt>Candidate</dt><dd title={opp.candidate}>{alias}</dd></div>
      <div><dt>Account</dt><dd title={opp.candidate_email}>{opp.candidate_email}</dd></div>
      <div><dt>Stage</dt><dd className="pb-stage-dd"><StageBadge stage={opp.stage} manual={opp.stage_source === "manual"} />{opp.stage_source === "manual" ? <small>set by you</small> : null}</dd></div>
      <div><dt>Outcome</dt><dd>{opp.outcome_label || "Open"}{opp.outcome_source === "manual" ? " · set by you" : ""}{opp.reopened ? " · reopened by new activity" : ""}</dd></div>
      <div><dt>Tracking</dt><dd><span className={`pb-chip ${opp.tracked ? "is-on" : "is-off"}`}>{opp.tracked ? "Tracked" : "Excluded"}</span></dd></div>
      <div><dt>Last activity</dt><dd>{when(opp.last_activity_at)}</dd></div>
    </dl>
    {others.length > 0 && <div className="pb-other-actions"><h3>Other actions</h3><ul>{others.map(a => <li key={a.id}><span>{a.title}{a.state !== "open" ? ` · ${a.state}` : ""}</span>{a.state === "open" ? <Button size="sm" variant="ghost" onClick={() => act(a, "done")}>Mark done</Button> : <Button size="sm" variant="ghost" onClick={() => act(a, "open")}>Restore</Button>}</li>)}</ul></div>}
    <div className="pb-insp-tabs" role="tablist" aria-label="Opportunity details">
      {([["timeline", `Timeline (${opp.timeline.length})`], ["interviews", `Interviews (${opp.interviews.length})`], ["notes", `Notes (${extras.data?.notes.length ?? 0})`], ["history", "History"]] as const).map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>{label}</button>)}
    </div>
    <div className="pb-insp-panel" role="tabpanel">
      {tab === "timeline" && <ol className="pb-timeline">{opp.timeline.map(e => <li key={e.key}>
        <span className="pb-tl-icon" aria-hidden="true">{e.source === "calendar" ? <CalendarDays size={14} /> : <Mail size={14} />}</span>
        <div><strong>{e.label}</strong><small>{e.source === "email" ? <button type="button" className="pb-link" onClick={() => onOpenMessage(e.source_id)}>{e.title}</button> : e.title}</small></div>
        <time dateTime={e.at || undefined}>{when(e.at)}</time></li>)}</ol>}
      {tab === "interviews" && (opp.interviews.length ? <ul className="pb-meetings">{opp.interviews.map(m => <li key={m.id}><div><strong><StageBadge stage={STAGE_BY_LABEL[m.stage] || "screening"} compact /></strong><small>{when(m.start_at, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</small></div>
          <span className={`pb-chip is-${m.state}`}>{m.state === "elapsed" ? "Took place?" : m.state === "in_progress" ? "Now" : m.state === "cancelled" ? "Cancelled" : "Scheduled"}</span>
          {m.meeting_url && m.state !== "cancelled" && m.state !== "elapsed" && <a className="pb-link" href={m.meeting_url} target="_blank" rel="noopener noreferrer">Join<ExternalLink size={12} aria-hidden="true" /></a>}</li>)}</ul>
        : <p className="pb-muted">No interviews on the calendar yet.</p>)}
      {tab === "notes" && <div className="pb-notes">
        <form onSubmit={e => { e.preventDefault(); if (note.trim()) post.mutate({ url: `/api/pipeline-board/${opp.id}/notes`, body: { text: note } }, { onSuccess: () => setNote("") }) }}>
          <textarea aria-label="Add a note" rows={2} maxLength={4000} value={note} onChange={e => setNote(e.target.value)} placeholder="Add a note for this opportunity" />
          <Button size="sm" disabled={!note.trim() || post.isPending}>Save note</Button></form>
        <ul>{extras.data?.notes.map(n => <li key={n.id}><p>{n.text}</p><time>{when(n.at)}</time></li>)}</ul>
      </div>}
      {tab === "history" && (extras.data?.history.length ? <ul className="pb-history">{extras.data.history.map((h, i) => <li key={i}><span>{historyText(h)}</span><time>{when(h.at)}</time></li>)}</ul>
        : <p className="pb-muted">No decisions recorded yet. Corrections, merges and action changes appear here.</p>)}
    </div>
    <details className="pb-corrections"><summary>Correct this opportunity</summary>
      <label>Stage<span className="od-select"><select value={stageFix} disabled={post.isPending} onChange={e => fix("stage", e.target.value, stageFix)}>{STAGES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></span></label>
      <label>Outcome<span className="od-select"><select value={outcomeFix} disabled={post.isPending} onChange={e => fix("outcome", e.target.value, outcomeFix)}>{OUTCOMES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></span></label>
      <form className="pb-fix-row" onSubmit={e => { e.preventDefault(); if (name.trim() !== renamed) fix("company", name.trim(), renamed) }}>
        <label htmlFor={`pb-name-${opp.id}`}>Company name</label>
        <input id={`pb-name-${opp.id}`} value={name} maxLength={120} placeholder={opp.company} onChange={e => setName(e.target.value)} />
        <Button size="sm" variant="outline" disabled={post.isPending || name.trim() === renamed}>{name.trim() || !renamed ? "Rename" : "Use calendar name"}</Button>
      </form>
      {siblings.length > 0 && <div className="pb-fix-row">
        <label htmlFor={`pb-merge-${opp.id}`}>Same process as</label>
        <span className="od-select"><select id={`pb-merge-${opp.id}`} value={mergeTarget} onChange={e => setMergeTarget(e.target.value)}><option value="">Choose opportunity…</option>{siblings.map(o => <option key={o.id} value={o.id}>{o.company} · {o.role || "role not stated"}</option>)}</select></span>
        <Button size="sm" variant="outline" disabled={!mergeTarget || post.isPending} onClick={() => fix("merged_into", mergeTarget, "")}>Merge</Button>
      </div>}
      {opp.merged_from?.length ? <ul className="pb-merged">{opp.merged_from.map(m => <li key={m.id}><span>Merged in: {m.company}{m.role ? ` · ${m.role}` : ""}</span>
        <Button size="sm" variant="ghost" disabled={post.isPending} onClick={() => fix("merged_into", "", opp.id, m.id)}>Undo merge</Button></li>)}</ul> : null}
      <p className="pb-muted">Your correction holds until newer evidence arrives. To stop tracking this company, give it warning feedback on the Interview calendar.</p>
    </details>
  </aside>
}

function ReviewEvidence({ items, opportunities, onClose, onChanged, onOpenMessage }: { items: Exception_[]; opportunities: Opportunity[]; onClose: () => void; onChanged: () => void; onOpenMessage: (id: number) => void }) {
  const toast = useToast()
  const [choice, setChoice] = useState<Record<string, string>>({})
  const decide = useMutation({
    mutationFn: ({ key, decision, opportunity_id }: { key: string; decision: string; opportunity_id?: string }) => request(`/api/pipeline-board/evidence/${encodeURIComponent(key)}`, { method: "POST", body: JSON.stringify({ decision, opportunity_id }) }),
    onSuccess: onChanged, onError: (error: Error) => toast(error.message, "error"),
  })
  const name = (id: string) => { const o = opportunities.find(x => x.id === id); return o ? `${o.company} · ${o.role || "role not stated"}` : id }
  return <div className="pb-review" role="dialog" aria-modal="false" aria-label="Review evidence">
    <header><div><h2>Review evidence</h2><p>These couldn't be matched to one opportunity automatically. Nothing was guessed.</p></div><Button variant="ghost" size="icon" aria-label="Close review" onClick={onClose}><X size={17} /></Button></header>
    <ul>{items.map(x => <li key={x.key}>
      <div><strong>{x.company}{x.role ? ` · ${x.role}` : ""}</strong><small>{x.reason} · {x.candidate} · {when(x.at)}</small>
        {x.kind !== "event" && <button type="button" className="pb-link" onClick={() => onOpenMessage(x.source_id)}>{x.title}</button>}</div>
      <div className="pb-review-actions">
        {x.candidates.length > 0 && <span className="od-select"><select aria-label={`Opportunity for ${x.title}`} value={choice[x.key] || ""} onChange={e => setChoice(c => ({ ...c, [x.key]: e.target.value }))}><option value="">Choose opportunity…</option>{x.candidates.map(id => <option key={id} value={id}>{name(id)}</option>)}</select></span>}
        {x.candidates.length > 0 && <Button size="sm" variant="outline" disabled={!choice[x.key] || decide.isPending} onClick={() => decide.mutate({ key: x.key, decision: "link", opportunity_id: choice[x.key] })}>Link</Button>}
        <Button size="sm" variant="ghost" disabled={decide.isPending} onClick={() => decide.mutate({ key: x.key, decision: "dismiss" })}>Not relevant</Button>
      </div></li>)}</ul>
  </div>
}
