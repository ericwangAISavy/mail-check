import { lazy, Suspense, useMemo } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { useQuery } from "@tanstack/react-query"
import { ArrowDownRight, ArrowRight, ArrowUpRight, Layers, LoaderCircle, Minus, RefreshCw, RotateCcw, TrendingUp, Users } from "lucide-react"
import { api } from "@/lib/api"
import type { Bootstrap } from "@/lib/types"
import { Button } from "@/components/ui/button"
import { CountUp } from "@/components/count-up"
import { EmptyState, Loading, useToast } from "@/components/common"
import { usePageState } from "@/lib/page-state"
import type { Series } from "@/components/dashboard-charts"
import {
  accountAliases, average, count, dayLabel, money, percent, rangeLabel, signed,
  type BidderPoint, type Bucket, type Change, type DashboardMetrics, type Grain, type ProfileMetric,
} from "@/lib/dashboard-metrics"

const TrendChart = lazy(() => import("@/components/dashboard-charts").then(module => ({ default: module.TrendChart })))
/** Daily preset views show at most this many past days, so each day stays readable. */
const DAILY_DAYS = 28
const RANGES = [4, 8, 12]
const DEFAULT_WEEKS = 8
const bidderColor = (index: number) => `var(--activity-color-${index % 7})`

/** Direction-colored percent change, no filled badge — just an arrow and a number, so the
 * compact metric strip stays a single calm line instead of a row of colored pills. */
function MetricDelta({ change }: { change: Change }) {
  if (!change || change.percent == null) return <span className="od-metric-delta is-none">No comparable history</span>
  const direction = change.absolute > 0 ? "up" : change.absolute < 0 ? "down" : "flat"
  const Icon = direction === "up" ? ArrowUpRight : direction === "down" ? ArrowDownRight : Minus
  return <span className={`od-metric-delta is-${direction}`}><Icon size={14} aria-hidden="true" />{signed(change.percent)}%</span>
}

/** One borderless, single-line-per-metric strip standing in for three separate cards: just
 * the headline number, its change, and where to go for more — the rest (last week's exact
 * total, the rolling average, the full payment breakdown) is one hover or one click away,
 * so the vertical space it used to take goes back to the analytics panel below. */
function MetricStrip({ data }: { data: DashboardMetrics }) {
  const { applications: apps, interviews: meetings } = data.summaries
  const pay = data.payments
  const averageText = (value: number | null, weeks: number) => value == null ? "Weekly average N/A" : `${weeks}-week average ${average(value)}`
  const appsDetail = `Last week ${count(apps.previous_full)} · ${averageText(apps.average, apps.average_weeks)}`
  const meetDetail = `${count(meetings.so_far)} started so far · Last week ${count(meetings.previous_full)} · ${averageText(meetings.average, meetings.average_weeks)}`
  const payDetail = [`Gross ${money(pay.gross_cents, pay.currency)}`, `Deductions ${money(pay.deductions_cents, pay.currency)}`, `Recorded ${money(pay.recorded_cents, pay.currency)}`,
    ...(pay.outstanding_cents != null ? [`Outstanding ${money(pay.outstanding_cents, pay.currency)}`] : []),
    ...(pay.missing_rates.length > 0 ? [`Missing pay rate: ${pay.missing_rates.join(", ")}`] : [])].join(" · ")
  return <div className="od-metric-strip" aria-label="This week at a glance">
    <div className="od-metric" title={appsDetail}>
      <span className="od-metric-label">Applications this week</span>
      <span className="od-metric-row">
        <strong>{apps.current == null ? "N/A" : <CountUp value={apps.current} />}</strong>
        <MetricDelta change={apps.change} />
        <span className="od-metric-versus">vs same time last week</span>
      </span>
    </div>
    <div className="od-metric" title={meetDetail}>
      <span className="od-metric-label">Interviews this week</span>
      <span className="od-metric-row">
        <strong>{meetings.scheduled == null ? "N/A" : <CountUp value={meetings.scheduled} />}</strong>
        <MetricDelta change={meetings.change} />
        <span className="od-metric-versus">vs last week’s full schedule</span>
      </span>
    </div>
    <div className="od-metric" title={payDetail}>
      <span className="od-metric-label">Net payable this week</span>
      <span className="od-metric-row">
        <strong>{money(pay.net_payable_cents, pay.currency)}</strong>
        <Link className="od-link" to="/payments">Breakdown<ArrowRight size={12} aria-hidden="true" /></Link>
      </span>
      <span className="od-metric-sub">{rangeLabel(pay.week_start, pay.week_end)}</span>
    </div>
  </div>
}

type Tab = "profiles" | "bidders" | "workload"
type BidderMetric = "completion_rate" | "checked" | "expired" | "remaining" | "available"
type WorkloadKey = "new" | "checked" | "backlog" | "expired"
const TABS: [Tab, string, typeof TrendingUp][] = [["profiles", "Profile quality", TrendingUp], ["bidders", "Bidder productivity", Users], ["workload", "Workload", Layers]]
const PROFILE_METRICS: [ProfileMetric, string, string, string][] = [
  ["interviews", "Interviews", "interview performance", "Calendar interview events by profile, by when they take place"],
  ["applications", "Applications", "applications", "Deduplicated email confirmations and screenshot approvals by account"],
  ["rejections", "Rejections", "rejections", "Unique rejections by profile, by when the email arrived"],
  ["interview_rate", "Interview conversion", "Application to interview conversion", "Share of eligible email-confirmed applications that reached an interview"],
  ["rejection_rate", "Rejection rate", "Application rejection rate", "Share of eligible email-confirmed applications that were rejected"],
]
const BIDDER_METRICS: [BidderMetric, string, string, string][] = [
  ["completion_rate", "Completion rate", "Bidder completion rate", "Completed ÷ available links (opening backlog plus newly available, each counted once)"],
  ["checked", "Checked", "Checked applications", "Completed sourcing links by bidder"],
  ["expired", "Expired", "Expired links", "Available links that reached the 7-day limit unchecked"],
  ["remaining", "Remaining", "Remaining workload", "Links still open at the end of each period"],
  ["available", "Available", "Available workload", "Opening backlog plus newly available links"],
]
const WORKLOAD: [WorkloadKey, string, string][] = [["new", "New links", "var(--od-new)"], ["checked", "Checked", "var(--od-checked)"], ["backlog", "Backlog", "var(--od-backlog)"], ["expired", "Expired", "var(--od-expired)"]]

function Segment<K extends string>({ label, value, options, onChange }: { label: string; value: K; options: { key: K; text: string; disabled?: string | null }[]; onChange: (key: K) => void }) {
  return <div className="od-segment" role="group" aria-label={label}>{options.map(o => <button key={o.key} type="button" aria-pressed={value === o.key} className={o.disabled ? "is-unavailable" : undefined} title={o.disabled || undefined} onClick={() => onChange(o.key)}>{o.text}</button>)}</div>
}

function Workspace({ data }: { data: DashboardMetrics }) {
  const [tab, setTab] = usePageState<Tab>("dashboard", "tab", "profiles", v => TABS.some(t => t[0] === v))
  const [profileMetric, setProfileMetric] = usePageState<ProfileMetric>("dashboard", "profile-metric", "interviews", v => PROFILE_METRICS.some(m => m[0] === v))
  const [bidderMetric, setBidderMetric] = usePageState<BidderMetric>("dashboard", "bidder-metric", "completion_rate", v => BIDDER_METRICS.some(m => m[0] === v))
  const [grain, setGrain] = usePageState<Grain>("dashboard", "grain", "weekly", v => v === "daily" || v === "weekly")
  const [showNew, setShowNew] = usePageState("dashboard", "new-links", true)
  const [showChecked, setShowChecked] = usePageState("dashboard", "checked", true)
  const [showBacklog, setShowBacklog] = usePageState("dashboard", "backlog", false)
  const [showExpired, setShowExpired] = usePageState("dashboard", "expired", false)
  const [showData, setShowData] = usePageState("dashboard", "data", false)
  const [profilePick, setProfilePick] = usePageState("dashboard", "profile-pick", "")
  const [bidderPick, setBidderPick] = usePageState("dashboard", "bidder-pick", "")
  const visible: Record<WorkloadKey, [boolean, (v: boolean) => void]> = { new: [showNew, setShowNew], checked: [showChecked, setShowChecked], backlog: [showBacklog, setShowBacklog], expired: [showExpired, setShowExpired] }

  const profiles = data.profiles, work = data.bidders[grain]
  const aliases = useMemo(() => accountAliases(profiles.series), [profiles.series])
  const rateMetric = profileMetric === "interview_rate" || profileMetric === "rejection_rate" ? profileMetric : null
  const unavailable = tab === "profiles" && rateMetric && !profiles.rates[rateMetric].available ? profiles.rates[rateMetric].reason : null

  let title: string, subtitle: string, series: Series[], percentage = false, stacked = false, buckets: Bucket[] = work.buckets, note: ((i: number) => string | null) | undefined
  if (tab === "profiles") {
    const meta = PROFILE_METRICS.find(m => m[0] === profileMetric)!
    title = rateMetric ? meta[2] : `${grain === "daily" ? "Daily" : "Weekly"} ${meta[2]}`; subtitle = meta[3]; percentage = !!rateMetric; stacked = !rateMetric; buckets = grain === "daily" ? profiles.days : profiles.weeks
    const values = (raw: (number | null | { value: number; hits: number; base: number })[]) => ({
      values: raw.map(v => v == null ? null : typeof v === "number" ? v : v.value),
      details: raw.map(v => v && typeof v === "object" ? `${v.hits.toLocaleString()} of ${v.base.toLocaleString()} applications` : null),
    })
    series = profiles.series.map((p, index) => {
      // Accounts that share a calendar colour keep its hue; repeats are shaded so lines stay distinct.
      const repeat = profiles.series.slice(0, index).some(other => other.color === p.color)
      return { key: `p${p.id}`, name: aliases[p.id], full: p.label, color: repeat ? "color-mix(in srgb,var(--calendar-accent) 45%,var(--foreground))" : "var(--calendar-accent)", className: `account-color-${p.color}`,
        ...values((grain === "daily" ? p.daily : p.points)[profileMetric]) }
    })
    note = index => {
      const period = (grain === "daily" ? profiles.days : profiles.weeks)[index]
      if (!period) return null
      if (profileMetric === "interviews" && period.partial) return grain === "weekly" ? "Includes interviews still ahead this week." : period.start > data.today ? "Scheduled; this day is still ahead." : "Includes interviews later today."
      if (profileMetric === "rejections" && period.replies_partial && profiles.replies_since) return `Rejection emails are recorded from ${dayLabel(profiles.replies_since)}; this ${grain === "weekly" ? "week" : "day"} is incomplete.`
      if (rateMetric) return `${profiles.cohort_days}-day follow-up; applications confirmed through ${dayLabel(profiles.mature_through)}.`
      return null
    }
  } else if (tab === "bidders") {
    const meta = BIDDER_METRICS.find(m => m[0] === bidderMetric)!
    title = meta[2]; subtitle = meta[3]; percentage = bidderMetric === "completion_rate"; stacked = !percentage
    const values = (points: BidderPoint[]) => ({
      values: points.map(p => p == null ? null : p[bidderMetric]),
      details: points.map(p => p && percentage && p.available ? `${p.completed.toLocaleString()} of ${p.available.toLocaleString()} available links` : null),
    })
    series = work.series.map((b, index) => ({ key: `b${b.id}`, name: b.name, full: b.name, color: bidderColor(index), ...values(b.points) }))
  } else {
    title = "Workload supply and output"; subtitle = "New links added against checked applications; backlog is what remains open at each period’s end"
    series = WORKLOAD.filter(([key]) => visible[key][0]).map(([key, name, color]) => ({ key, name, full: name, color, values: work.workload.map(p => p[key]) }))
    note = () => "Checked can exceed new links when earlier backlog is completed."
  }
  const format = percentage ? (v: number) => percent(v) : (v: number) => v.toLocaleString("en-US")
  // Daily: keep a readable window (the last four weeks) and drop empty days still ahead.
  let trimmed = false, noteAt = note
  if (grain === "daily" && data.range.weeks !== null) {
    const ahead = (i: number) => buckets[i].start > data.today && !series.some(s => s.values[i])
    const keep = buckets.map((_, i) => i).filter(i => !ahead(i))
    const from = Math.max(0, keep.length - DAILY_DAYS - keep.filter(i => buckets[i].start > data.today).length)
    const index = keep.slice(from)
    trimmed = from > 0
    const original = note
    buckets = index.map(i => buckets[i])
    series = series.map(s => ({ ...s, values: index.map(i => s.values[i]), details: s.details && index.map(i => s.details![i]) }))
    noteAt = original && (i => original(index[i]))
  }
  // Profiles and bidders always chart every contributor as bars (stacked when the metric is
  // additive, grouped when it's a rate); only Workload keeps the line/spline view.
  const columns = tab !== "workload"
  const choosing = tab !== "workload"
  const [pick, setPick] = tab === "bidders" ? [bidderPick, setBidderPick] : [profilePick, setProfilePick]
  const chosen = choosing ? series.find(s => s.key === pick) : undefined
  const noun = tab === "bidders" ? "bidders" : "profiles"
  if (chosen) { series = [chosen]; subtitle = `${subtitle.replace(" by profile", "")} · ${chosen.full} only` }
  const since = data.bidders.history_since
  const history = tab !== "profiles" && since && since > data.range.start ? ` Sourcing history starts ${dayLabel(since)}; earlier periods are blank.` : ""

  return <section className="od-card od-workspace" aria-label="Analytics">
    <div className="od-tabbar"><div className="od-tabs" role="tablist" aria-label="Analytics view">{TABS.map(([key, text, Icon]) => <button key={key} type="button" role="tab" id={`od-tab-${key}`} aria-selected={tab === key} aria-controls="od-panel" tabIndex={tab === key ? 0 : -1}
      onClick={() => setTab(key)} onKeyDown={event => {
        const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0
        if (!step) return
        event.preventDefault()
        const next = TABS[(TABS.findIndex(t => t[0] === key) + step + TABS.length) % TABS.length][0]
        setTab(next); document.getElementById(`od-tab-${next}`)?.focus()
      }}><Icon size={16} aria-hidden="true" />{text}</button>)}</div>
      <div className="od-view-tools">
        {choosing && <span className="od-select od-pick"><select aria-label={tab === "bidders" ? "Choose bidder" : "Choose profile"} value={chosen ? chosen.key : ""} onChange={e => setPick(e.target.value)}><option value="">All {noun}</option>{series.map(s => <option key={s.key} value={s.key}>{s.full}</option>)}</select></span>}
        <Segment label="Aggregation" value={grain} onChange={setGrain} options={[{ key: "daily", text: "Daily" }, { key: "weekly", text: "Weekly" }]} />
        <Button variant="ghost" size="sm" aria-expanded={showData} onClick={() => setShowData(value => !value)}>{showData ? "Hide data" : "View data"}</Button>
      </div>
    </div>
    <div role="tabpanel" id="od-panel" aria-labelledby={`od-tab-${tab}`}>
      <header className="od-chart-head">
        <div className="od-chart-title"><h2>{title}</h2><p>{subtitle}</p></div>
        <div className="od-chart-tools">
          {tab === "profiles" && <Segment label="Profile metric" value={profileMetric} onChange={setProfileMetric} options={PROFILE_METRICS.map(m => ({ key: m[0], text: m[1], disabled: m[0] === "interview_rate" || m[0] === "rejection_rate" ? profiles.rates[m[0]].reason : null }))} />}
          {tab === "bidders" && <Segment label="Bidder metric" value={bidderMetric} onChange={setBidderMetric} options={BIDDER_METRICS.map(m => ({ key: m[0], text: m[1] }))} />}
          {tab === "workload" && <div className="od-toggles" role="group" aria-label="Visible series">{WORKLOAD.map(([key, text, color]) => <button key={key} type="button" aria-pressed={visible[key][0]} onClick={() => visible[key][1](!visible[key][0])}><i style={{ background: color }} aria-hidden="true" />{text}</button>)}</div>}
        </div>
      </header>
      <div className="od-plot">
        {unavailable ? <div className="od-unavailable" role="status"><strong>N/A — not reliable enough to chart</strong><p>{unavailable}</p></div>
          : <Suspense fallback={<Loading label="Loading chart…" />}><TrendChart key={`${tab}-${grain}-${chosen?.key ?? ""}`} columns={columns} stacked={stacked} label={title} buckets={buckets} series={series} grain={grain} format={format} percentage={percentage} note={noteAt} /></Suspense>}
      </div>
      {!unavailable && <p className="od-chart-note"><i className={columns ? "od-partial-bar" : undefined} aria-hidden="true" />{trimmed ? `Last ${DAILY_DAYS / 7} weeks shown; use Weekly for longer. ` : ""}{columns ? "Striped bars" : "Dashed"}: {grain === "weekly" ? "current week, still in progress" : tab === "profiles" && profileMetric === "interviews" ? "today and scheduled days ahead" : "today, still in progress"}.{history}</p>}
      {showData && !unavailable && <div className="od-data"><table aria-label={`${title} data`}><thead><tr><th scope="col">{grain === "weekly" ? "Week of" : "Day"}</th>{series.map(s => <th scope="col" key={s.key} title={s.full}>{s.name}</th>)}</tr></thead>
        <tbody>{buckets.map((bucket, i) => <tr key={bucket.start}><th scope="row">{dayLabel(bucket.start)}{bucket.partial ? " (in progress)" : ""}</th>{series.map(s => <td key={s.key} title={s.details?.[i] || undefined}>{s.values[i] == null ? "—" : format(s.values[i] as number)}</td>)}</tr>)}</tbody></table></div>}
    </div>
  </section>
}

export default function DashboardPage({ readOnly = false }: { bootstrap?: Bootstrap; readOnly?: boolean }) {
  const [search, setSearch] = useSearchParams()
  const toast = useToast()
  const custom = search.has("start") || search.has("end")
  const weeks = RANGES.includes(Number(search.get("weeks"))) ? Number(search.get("weeks")) : DEFAULT_WEEKS
  const params = useMemo(() => {
    const value = new URLSearchParams()
    if (custom) { for (const key of ["start", "end"]) if (search.get(key)) value.set(key, search.get(key)!) }
    else value.set("weeks", String(weeks))
    for (const key of ["account", "bidder"]) if (search.get(key) && !(key === "bidder" && readOnly)) value.set(key, search.get(key)!)
    return value
  }, [search, custom, weeks, readOnly])
  const incomplete = custom && (!search.get("start") || !search.get("end"))
  const query = useQuery({ queryKey: ["dashboard-metrics", params.toString()], queryFn: ({ signal }) => api.dashboardMetrics(params, signal), enabled: !incomplete, placeholderData: previous => previous })
  const { data: scope } = useQuery({ queryKey: ["dashboard-accounts"], queryFn: ({ signal }) => api.dashboardAccounts(signal) })
  const update = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(search)
    for (const [key, value] of Object.entries(changes)) { if (value !== null) next.set(key, value); else next.delete(key) }
    setSearch(next)
  }
  const chooseRange = (value: string) => value === "custom"
    ? update({ weeks: null, start: query.data?.range.start || "", end: query.data?.today || "" })
    : update({ weeks: Number(value) === DEFAULT_WEEKS ? null : value, start: null, end: null })
  const filtered = custom || search.has("weeks") || !!search.get("account") || (!readOnly && !!search.get("bidder"))
  const refresh = async () => {
    const result = await query.refetch()
    if (result.error) toast(result.error.message || "Could not refresh the dashboard.", "error")
  }
  const data = query.data
  if (query.error && !data) return <div className="page-wrap"><EmptyState title="Dashboard is unavailable" description={query.error instanceof Error ? query.error.message : "Try loading the dashboard again."} action={<div className="flex flex-wrap justify-center gap-2"><Button onClick={() => void query.refetch()}>Try again</Button>{filtered && <Button variant="outline" onClick={() => setSearch(new URLSearchParams())}>Reset filters</Button>}</div>} /></div>
  const updated = data ? new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: data.timezone }).format(new Date(data.as_of)) : ""
  return <div className="page-wrap od-page">
    <header className="od-head">
      <div className="od-title"><h1>Dashboard</h1>{data && <p>Chicago time · updated {updated}</p>}</div>
      <div className="od-filters" role="group" aria-label="Dashboard filters">
        <span className="od-select"><select aria-label="Account" value={search.get("account") || ""} onChange={e => update({ account: e.target.value || null })}><option value="">All accounts</option>{scope?.accounts.map(a => <option key={a.label} value={a.label}>{a.label}</option>)}</select></span>
        {!readOnly && <span className="od-select"><select aria-label="Bidder" value={search.get("bidder") || ""} onChange={e => update({ bidder: e.target.value || null })}><option value="">All bidders</option>{scope?.bidders?.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select></span>}
        <span className="od-select"><select aria-label="Graph range" title="Range shown in the analytics graph" value={custom ? "custom" : String(weeks)} onChange={e => chooseRange(e.target.value)}>{RANGES.map(n => <option key={n} value={n}>Last {n} weeks</option>)}<option value="custom">Custom range</option></select></span>
        {custom && <>
          <input className="od-date" type="date" aria-label="From" value={search.get("start") || ""} max={search.get("end") || undefined} onChange={e => update({ start: e.target.value })} />
          <input className="od-date" type="date" aria-label="Through" value={search.get("end") || ""} min={search.get("start") || undefined} onChange={e => update({ end: e.target.value })} />
        </>}
        <Button variant="ghost" size="icon" aria-label="Refresh dashboard" title="Refresh" disabled={query.isFetching} onClick={() => void refresh()}>{query.isFetching ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}</Button>
        {filtered && <Button variant="ghost" size="sm" onClick={() => setSearch(new URLSearchParams())}><RotateCcw size={14} />Reset</Button>}
      </div>
    </header>
    {query.error && data && <p role="alert" className="inline-error">Could not update this view: {query.error.message}. Showing the last loaded results.</p>}
    {incomplete ? <p className="od-empty">Choose a start and end date.</p> : !data ? <Loading label="Calculating dashboard metrics…" /> : <>
      <MetricStrip data={data} />
      <Workspace data={data} />
    </>}
  </div>
}
