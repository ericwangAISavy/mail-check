import { Fragment, useRef, useState, type ReactNode } from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import { AccountAvatar } from "@/components/account-avatar"
import { BidderChartTooltip } from "@/components/bidder-chart-tooltip"
import { CountUp } from "@/components/count-up"
import { maskAccountLabel } from "@/lib/account-label"
import "./weekly-work-progress.css"

type Workload = { verified_daily?: number[]; checked_daily?: number[]; workload_checked_daily?: number[]; workload_todo?: number | null }
type Account = Workload & { account_id: number | null; account_label: string }
type Bidder = Workload & { id: number; name: string; account_breakdown?: Account[] }
type Segment = { key: string; kind: "previous" | "today" | "todo"; count: number; cumulative: number; title: string }

const dateLabel = new Intl.DateTimeFormat("en-US", {
  weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
})

function series(row: Workload, dates: string[], today: string) {
  const current = dates.includes(today)
  const todo = current ? row.workload_todo ?? null : null
  const daily = row.verified_daily ?? row.workload_checked_daily ?? row.checked_daily
  const segments: Segment[] = []
  const observedDays = dates.filter(day => day <= today).length
  const available = !!daily && dates.every((day, index) => day > today ||
    Number.isSafeInteger(daily[index]) && daily[index] >= 0)
  let total = 0
  dates.forEach((date, index) => {
    if (!available || date > today) return
    const count = daily![index]
    total += count
    segments.push({ key: date, kind: date === today ? "today" : "previous", count, cumulative: total,
      title: dateLabel.format(new Date(date + "T12:00:00Z")) })
  })
  if (todo != null) segments.push({key:"todo", kind:"todo", count:todo, cumulative:total, title:"To do · includes carried-over links"})
  return {segments, total: available || !observedDays ? total : null, todo,
    today: current && available ? daily[dates.indexOf(today)] : null}
}

const scaleEnd = 500
const ticks = [0, 100, 200, 300, 400, scaleEnd]
const workloadCount = ({total, todo}: ReturnType<typeof series>) => (total ?? 0) + (todo ?? 0)

type Props = {
  bidders: Bidder[]; dates: string[]; today: string; controls: ReactNode
  avatar: (id: number) => string | undefined
  location: (bidder: Bidder) => ReactNode
  expanded: ReadonlySet<number>; toggle: (id: number) => void
}

export default function WeeklyWorkProgress({bidders, dates, today, controls, avatar, location, expanded, toggle}: Props) {
  const chart = useRef<HTMLElement>(null)
  const [active, setActive] = useState<{id:string; x:number; y:number} | null>(null)
  const current = dates.includes(today)
  const rows = bidders.map(bidder => ({
    bidder, work:series(bidder, dates, today),
    accounts:(bidder.account_breakdown ?? []).map(account => ({account, work:series(account, dates, today)})),
  }))
  const hasOverflow = rows.some(row => workloadCount(row.work) > scaleEnd ||
    row.accounts.length > 2 && row.accounts.some(({work}) => workloadCount(work) > scaleEnd))
  let tooltip: {title: string; values: {name:string; value:number}[]; x:number; y:number} | undefined
  const show = (id: string, target: HTMLElement) => {
    const chartRect = chart.current?.getBoundingClientRect()
    if (!chartRect) return
    const rect = target.getBoundingClientRect()
    setActive({id, x:rect.left - chartRect.left + rect.width / 2, y:rect.bottom - chartRect.top})
  }

  const drawRow = (id: string, name: string, identity: ReactNode, work: ReturnType<typeof series>, account = false) => {
    const total = workloadCount(work)
    const overflow = Math.max(0, total - scaleEnd)
    const overflowLabel = `${total.toLocaleString()} links total. Bar capped at 500.`
    if (active?.id === `${id}:total` && overflow > 0) {
      tooltip = {title:"Workload total · bar capped at 500", x:active.x, y:active.y, values:[
        ...(work.total == null ? [] : [{name:"Checked this week", value:work.total}]),
        ...(work.today == null ? [] : [{name:"Checked today", value:work.today}]),
        ...(work.todo == null ? [] : [{name:"To do", value:work.todo}]),
        {name:"Total links", value:total},
      ]}
    }
    // Reserve today's proportional width before earlier work can fill the scale.
    const todayWidth = Math.min(work.today ?? 0, scaleEnd)
    let remaining = scaleEnd - todayWidth
    const clipped = work.segments.map(segment => {
      if (segment.kind === "today") return {...segment, width:todayWidth}
      const width = Math.min(remaining, segment.count)
      remaining -= width
      return {...segment, width}
    })
    const shown = clipped.filter(segment => segment.width > 0)
    const details = work.segments.map(segment => segment.kind === "todo"
      ? `${segment.count.toLocaleString()} To do, including carried-over links`
      : `${segment.title}: ${segment.count.toLocaleString()} checked`)
    if (current && work.todo == null) details.push("To do unavailable")
    if (work.total == null) details.push("Checked counts unavailable")
    return <div className="weekly-work-row" data-account={account || undefined}>
      <div className="weekly-work-person">{identity}</div>
      <div className="weekly-work-totals">
        <strong aria-label={work.total == null ? "Weekly checked count unavailable" : `${work.total.toLocaleString()} checked this week`}>
          <span aria-hidden="true">{work.total == null ? "—" : <CountUp value={work.total}/>}</span>
        </strong>
        {current && <small title="Checked today"
          aria-label={work.today == null ? "Today's checked count unavailable" : `${work.today.toLocaleString()} checked today`}>
          {work.today == null ? "—" : "+" + work.today.toLocaleString()}
        </small>}
      </div>
      <div className="weekly-work-plot" data-capped={overflow > 0 || undefined} role="group" aria-label={`${name} workload`}>
        {work.total == null && !shown.length && <span className="weekly-work-unavailable">Unavailable</span>}
        <span className="sr-only">{details.join(". ")}</span>
        <div className="weekly-work-track">{clipped.map(segment => {
          const key = `${id}:${segment.key}`
          const totalLabel = segment.kind === "today" ? "This week" : "Week through this day"
          if (active?.id === key && segment.width) tooltip = {
            title:segment.title, x:active.x, y:active.y,
            values:segment.kind === "todo" ? [{name:"Current To do", value:segment.count}]
              : [{name:"Checked links", value:segment.count}, {name:totalLabel, value:segment.cumulative}],
          }
          return <span key={segment.key} role="img" className="weekly-work-segment" data-kind={segment.kind}
            data-first={shown[0] === segment || undefined} data-last={shown.at(-1) === segment || undefined}
            style={{width:`${segment.width / scaleEnd * 100}%`}} tabIndex={segment.width ? 0 : undefined}
            aria-hidden={!segment.width || undefined}
            aria-label={segment.kind === "todo" ? `${segment.title}: ${segment.count.toLocaleString()}`
              : `${segment.title}: ${segment.count.toLocaleString()} checked. ${totalLabel}: ${segment.cumulative.toLocaleString()}`}
            onPointerEnter={event => show(key, event.currentTarget)} onPointerLeave={() => setActive(null)}
            onFocus={event => show(key, event.currentTarget)} onBlur={() => setActive(null)}
            onKeyDown={event => {if (event.key === "Escape") setActive(null)}}>
            {segment.kind !== "todo" && segment.width === segment.count && <span aria-hidden="true">{segment.count.toLocaleString()}</span>}
          </span>
        })}</div>
        {overflow > 0 && <span className="weekly-work-overflow" tabIndex={0} aria-label={overflowLabel}
          onPointerEnter={event => show(`${id}:total`, event.currentTarget)} onPointerLeave={() => setActive(null)}
          onFocus={event => show(`${id}:total`, event.currentTarget)} onBlur={() => setActive(null)}
          onKeyDown={event => {if (event.key === "Escape") setActive(null)}}>{total.toLocaleString()}</span>}
      </div>
    </div>
  }

  return <section className="weekly-work" data-overflow={hasOverflow || undefined} ref={chart} aria-labelledby="weekly-work-title">
    <header className="weekly-work-heading">
      <h2 id="weekly-work-title">Weekly work progress</h2>
      <ul className="weekly-work-legend" aria-label="Workload legend">
        <li data-kind="previous">{current ? "Previous days" : "Checked links"}</li>
        {current && <><li data-kind="today">Today</li><li data-kind="todo">To do</li></>}
      </ul>
      {controls}
    </header>
    {rows.length > 0 && <>
      <div className="weekly-work-row weekly-work-axis" aria-hidden="true">
        <span>Bidder</span><span title="Checked links this week">Checked</span>
        <div className="weekly-work-scale">
          <div className="weekly-work-ticks">{ticks.map(tick =>
            <span key={tick} style={{left:`${tick / scaleEnd * 100}%`}}>{tick}</span>)}</div>
          {hasOverflow && <span className="weekly-work-scale-total">All links</span>}
        </div>
      </div>
      {rows.map(({bidder, work, accounts}) => {
        const canExpand = accounts.length > 2
        const open = expanded.has(bidder.id)
        const identity = <><AccountAvatar name={bidder.name} src={avatar(bidder.id)} size={20}/>
          <span className="weekly-work-bidder-label" title={bidder.name}>{bidder.name}</span>{location(bidder)}</>
        const containerId = `work-accounts-${bidder.id}`
        return <Fragment key={bidder.id}>
          {drawRow(`bidder-${bidder.id}`, bidder.name, canExpand ? <button type="button"
            aria-label={`${open ? "Hide" : "Show"} workload accounts for ${bidder.name}`} aria-expanded={open}
            aria-controls={containerId} onClick={() => toggle(bidder.id)}>
            {open ? <ChevronDown size={13} aria-hidden="true"/> : <ChevronRight size={13} aria-hidden="true"/>}{identity}
          </button> : <span className="weekly-work-name">{identity}</span>, work)}
          {canExpand && <div id={containerId} hidden={!open}>
            {open && accounts.map(({account, work: accountWork}) => {
              const label = maskAccountLabel(account.account_label)
              return <Fragment key={account.account_id ?? "removed"}>{drawRow(`${bidder.id}:${account.account_id}`, label,
                <span className="weekly-work-account" title={label}>{label}</span>, accountWork, true)}</Fragment>
            })}
          </div>}
        </Fragment>
      })}
    </>}
    {tooltip && <BidderChartTooltip chart={chart} active passive coordinate={{x:tooltip.x, y:tooltip.y}}
      title={tooltip.title} payload={tooltip.values}/>}
  </section>
}
