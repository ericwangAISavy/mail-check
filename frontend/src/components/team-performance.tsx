import { useRef, useState, type CSSProperties, type ReactNode } from "react"
import { CalendarDays, List } from "lucide-react"
import { BidderChartTooltip } from "./bidder-chart-tooltip"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog"
import { dayLabel, type TeamHistory } from "./team-activity-chart"
import "./team-performance.css"

export type PerformanceRow = {
  id: number; name: string; identity: ReactNode; available: boolean
  daily: number[]; interviews: number; history: TeamHistory[]; color: string
  openInterviews?: (trigger: HTMLButtonElement) => void
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
const format = (value: number) => value.toLocaleString("en-US", {maximumFractionDigits:1})
const dateLabel = new Intl.DateTimeFormat("en-US", {weekday:"long", month:"short", day:"numeric", year:"numeric", timeZone:"UTC"})

function benchmarks(row: PerformanceRow, completedDays: number, interviews = false) {
  const observed = interviews ? row.interviews : sum(row.daily.slice(0, completedDays))
  const counts = row.history.slice(0,4).map(week =>
    interviews ? week.interviews_total : sum(week.daily.slice(0, completedDays)))
  return {observed, last:interviews || completedDays ? counts[0] : undefined,
    average:(interviews || completedDays) && counts.length === 4 ? sum(counts) / 4 : undefined}
}

function signedChange(current: number, baseline: number | undefined) {
  if (baseline == null || baseline === 0) return "—"
  const delta = Math.round((current - baseline) / baseline * 100)
  return `${delta > 0 ? "+" : delta < 0 ? "−" : ""}${format(Math.abs(delta))}%`
}

export function TeamPerformance({rows, scaleRows, days, today}: {
  rows: PerformanceRow[]; scaleRows: PerformanceRow[]; days: string[]; today: string
}) {
  const chart = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<{key:string; x:number; y:number} | null>(null)
  const [focus, setFocus] = useState<typeof hover>(null)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [breakdownFor, setBreakdownFor] = useState<number | null>(null)
  const breakdownTrigger = useRef<HTMLButtonElement>(null)
  const active = hover ?? focus
  let tooltip: {title:string; payload:{name:string;value:number}[]} | undefined
  const todayIndex = days.indexOf(today)
  const showToday = todayIndex >= 0
  const completedDays = days.filter(day => day < today).length
  const comparable = rows.filter(row => row.available)
  const peak = Math.max(0,...scaleRows.filter(row => row.available).map(row => sum(row.daily)))
  const targetStep = Math.max(1, peak / 5)
  const intervalBase = 10 ** Math.floor(Math.log10(targetStep))
  const step = Math.ceil(([1, 2, 2.5, 5, 10].find(value => value * intervalBase >= targetStep) ?? 10) * intervalBase)
  const end = Math.max(1, Math.ceil(peak / step)) * step
  const total: PerformanceRow = {
    id:-1, name:"Team total", identity:null,
    color:"var(--primary)", available:comparable.length > 0,
    daily:days.map((_, index) => sum(comparable.map(row => row.daily[index]))),
    interviews:sum(comparable.map(row => row.interviews)),
    history:(comparable[0]?.history ?? []).flatMap((week, index) => {
      const period = comparable.map(row => row.history[index])
      if (!period.every(other => other?.week_start === week.week_start)) return []
      return [{week_start:week.week_start, daily:days.map((_, day) => sum(period.map(other => other.daily[day]))),
        interviews_total:sum(period.map(other => other.interviews_total))}]
    }),
  }

  const anchor = (key: string, target: HTMLElement) => {
    const frame = chart.current?.getBoundingClientRect()
    const rect = target.getBoundingClientRect()
    return frame ? {key, x:rect.left - frame.left + rect.width / 2, y:rect.bottom - frame.top} : null
  }
  const breakdown = rows.find(row => row.id === breakdownFor && row.available)
  function detail(key: string, title: string, payload: {name:string;value:number}[], focusable = true) {
    if (active?.key === key && dismissed !== key) tooltip = {title, payload}
    return {
      tabIndex: focusable ? 0 : undefined,
      onPointerEnter:(event: React.PointerEvent<HTMLElement>) => {
        if (event.pointerType !== "touch") {setDismissed(null); setHover(anchor(key,event.currentTarget))}
      },
      onPointerLeave:() => setHover(null),
      onFocus:(event: React.FocusEvent<HTMLElement>) => {setDismissed(null); setFocus(anchor(key,event.currentTarget))},
      onBlur:() => setFocus(null),
      onKeyDown:(event: React.KeyboardEvent<HTMLElement>) => {if (event.key === "Escape") {setDismissed(key); setHover(null)}},
    }
  }
  function comparison(row: PerformanceRow, interviews = false) {
    if (!row.available) return null
    const {observed, last, average} = benchmarks(row, completedDays, interviews)
    const periods = interviews ? "Full calendar weeks" : completedDays === 7 ? "Full reporting weeks"
      : completedDays === 0 ? "Comparisons start after the first completed day" : "Same completed weekdays in each period"
    const describe = (value: number | undefined) => value == null ? "unavailable"
      : value === 0 ? "zero baseline" : format(value)
    const label = `${periods}. Last week: ${describe(last)}, ${signedChange(observed,last)}. Four-week average: ${describe(average)}, ${signedChange(observed,average)}.`
    const payload = [{name:"Selected period", value:observed},
      ...(last == null ? [] : [{name:"Last week", value:last}]),
      ...(average == null ? [] : [{name:"Four-week average", value:average}])]
    return <span className="tc-performance-comparison" aria-label={label}
      {...detail(`${row.id}:${interviews ? "interviews" : "applications"}`, periods, payload)}>
      {signedChange(observed,last)} <span aria-hidden="true">/</span> {signedChange(observed,average)}
    </span>
  }
  function renderRow(row: PerformanceRow, aggregate = false) {
    const weekly = sum(row.daily)
    const nonZero = row.daily.flatMap((value, index) => value ? [index] : [])
    const interviews = row.available ? format(row.interviews) : "—"
    return <div className="tc-performance-row" data-aggregate={aggregate || undefined} key={row.id} role="row"
      style={{"--tc-member-color":row.color} as CSSProperties}>
      <div className="tc-performance-person" role="rowheader">{aggregate ? <>
        <strong>{row.name}</strong>{comparable.length < rows.length && <small>{comparable.length} of {rows.length} reporting</small>}
      </> : row.identity}</div>
      {showToday && <div className="tc-performance-today" role="cell">
        <strong>{row.available ? format(row.daily[todayIndex]) : "—"}</strong>
      </div>}
      <div className="tc-performance-week" role="cell" aria-label={row.available ? `${row.name}: ${format(weekly)} applications this week.` : undefined}>
        <strong>{row.available ? format(weekly) : "—"}</strong>{comparison(row)}
      </div>
      <div className="tc-performance-interviews" role="cell">
        {row.available && row.openInterviews ? <button type="button" onClick={event => row.openInterviews?.(event.currentTarget)} aria-haspopup="dialog" title="View interview calendar"
          aria-label={`${row.name}: ${format(row.interviews)} ${row.interviews === 1 ? "interview" : "interviews"} this week. View interview calendar.`}>
          <strong>{interviews}</strong><CalendarDays size={13} aria-hidden="true"/>
        </button> : <strong>{interviews}</strong>}
        {comparison(row,true)}
      </div>
      <div className="tc-performance-distribution" role="cell" aria-label={`Daily applications for ${row.name}`}>
        {!row.available ? <span className="tc-performance-empty">Activity unavailable</span>
          : aggregate ? <div className="tc-performance-days">{days.map((day,index) => <div key={day} data-today={index === todayIndex || undefined}>
            <small>{dayLabel(day)}</small><strong>{day > today ? "—" : format(row.daily[index])}</strong>
          </div>)}</div>
          : <div className="tc-performance-daily">
            <div className="tc-performance-bar">{weekly === 0 && <span className="tc-performance-empty">{completedDays === 0 && !showToday ? "Upcoming week" : "No applications"}</span>}{row.daily.map((value,index) => {
            const day = days[index]
            const label = dateLabel.format(new Date(`${day}T12:00:00Z`))
            return <span key={day} className="tc-performance-segment" data-today={index === todayIndex || undefined}
              data-first={index === nonZero[0] || undefined} data-last={index === nonZero.at(-1) || undefined}
              style={{width:`${value / end * 100}%`}} role="img" aria-hidden={!value || undefined}
              aria-label={`${row.name}, ${label}: ${format(value)} applications`}
              {...(value ? detail(`${row.id}:${day}`, `${row.name} · ${label}`, [
                {name:"Applications", value}, {name:"Week to this day", value:sum(row.daily.slice(0,index + 1))},
              ], false) : {})}><span aria-hidden="true">{format(value)}</span></span>
            })}</div>
            <button type="button" className="tc-performance-detail" aria-label={`Daily breakdown for ${row.name}`}
              aria-haspopup="dialog" title="Daily breakdown" onClick={event => {
                breakdownTrigger.current = event.currentTarget
                setHover(null)
                setBreakdownFor(row.id)
              }}><List size={15} aria-hidden="true"/></button>
          </div>}
      </div>
    </div>
  }
  return <div ref={chart} className="tc-performance" data-current={showToday}>
    <div role="table" aria-label="Weekly team performance">
      <div className="tc-performance-row tc-performance-head" role="row">
        <span role="columnheader">Member</span>{showToday && <span role="columnheader">Today</span>}
        <span role="columnheader">Applications</span>
        <span role="columnheader">Interviews</span>
        <span role="columnheader" className="tc-performance-axis" aria-label="Daily applications scale">
          {Array.from({length:Math.round(end/step)+1},(_,index) => <span key={index}
            style={{left:`${index*step/end*100}%`}}>{format(index*step)}</span>)}
        </span>
      </div>
      {rows.map(row => renderRow(row))}
      {rows.length > 1 && renderRow(total,true)}
    </div>
    <footer className="tc-performance-key">
      <span><i/>{todayIndex >= 0 ? "Earlier in week" : "Daily applications"} {todayIndex >= 0 && <><i data-today/>Today</>}</span>
      <span>vs prior week / 4-week average <span aria-hidden="true">·</span> Chicago time</span>
    </footer>
    {tooltip && active && <BidderChartTooltip chart={chart} active passive coordinate={{x:active.x,y:active.y}}
      title={tooltip.title} payload={tooltip.payload}/>}
    {breakdown && <Dialog open onOpenChange={open => {if (!open) setBreakdownFor(null)}}>
      <DialogContent className="team-dialog" onCloseAutoFocus={event => {
        if (breakdownTrigger.current?.isConnected) {
          event.preventDefault()
          breakdownTrigger.current.focus()
        }
      }}>
        <DialogHeader>
          <DialogTitle>{breakdown.name} · Daily applications</DialogTitle>
          <DialogDescription>{format(sum(breakdown.daily))} applications this week · Chicago time</DialogDescription>
        </DialogHeader>
        <dl className="tc-breakdown-list">{days.map((day, index) => <div key={day} data-today={day === today || undefined}>
          <dt>{dateLabel.format(new Date(`${day}T12:00:00Z`))}{day === today && <small>Today</small>}</dt>
          <dd>{day > today ? "Upcoming" : format(breakdown.daily[index])}</dd>
        </div>)}</dl>
      </DialogContent>
    </Dialog>}
  </div>
}
