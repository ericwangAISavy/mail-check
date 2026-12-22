import { useId } from "react"
import { Area, Bar, CartesianGrid, Cell, ComposedChart, Customized, LabelList, Line, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipProps } from "recharts"
import { dayLabel, signed, type Bucket } from "@/lib/dashboard-metrics"
import { chartMotion, useReducedMotion } from "@/lib/motion"

export type Series = {
  key: string
  /** Short name drawn beside the line's latest point, and in the bar legend. */
  name: string
  /** Full identity for the tooltip. */
  full: string
  color: string
  /** Sets the account color variables the color refers to. */
  className?: string
  values: (number | null)[]
  /** Numerator and denominator or similar context per bucket. */
  details?: (string | null)[]
}

type End = { cx: number; cy: number }

function ChartTip({ index, buckets, series, grain, format, percentage, note }: {
  index: number; buckets: Bucket[]; series: Series[]; grain: "daily" | "weekly"; format: (v: number) => string; percentage: boolean; note?: (index: number) => string | null
}) {
  const bucket = buckets[index]
  if (!bucket) return null
  const rows = series.filter(s => s.values[index] != null).sort((a, b) => (b.values[index] as number) - (a.values[index] as number))
  const total = rows.length > 1 ? rows.reduce((sum, s) => sum + (s.values[index] as number), 0) : null
  const extra = note?.(index)
  return <div className="od-tip" role="tooltip">
    <div className="od-tip-title">{grain === "weekly" ? `Week of ${dayLabel(bucket.start)}` : dayLabel(bucket.start, true)}{bucket.partial ? " · in progress" : ""}</div>
    {rows.map(s => {
      const value = s.values[index] as number, previous = index > 0 ? s.values[index - 1] : null
      const delta = previous == null || bucket.partial ? null : value - previous
      return <div className={`od-tip-row ${s.className || ""}`} key={s.key}>
        <i style={{ background: s.color }} />
        <span>{s.full}{s.details?.[index] ? <small>{s.details[index]}</small> : null}</span>
        <strong>{format(value)}</strong>
        <em>{delta == null ? "" : percentage ? `${signed(Math.round(delta * 1000) / 10)} pp` : signed(delta)}</em>
      </div>
    })}
    {rows.length === 0 && <p>No records for this period.</p>}
    {total != null && !percentage && <div className="od-tip-row is-total"><i /><span>Total</span><strong>{format(total)}</strong><em /></div>}
    {extra && <p>{extra}</p>}
  </div>
}

/** Names beside each line's latest point, spread apart so they never overlap and joined by a
 * faint connector when moved. Used only for the Workload spline chart. */
function EndLabels({ ends, series, width, top, bottom }: { ends: Record<string, End>; series: Series[]; width: number; top: number; bottom: number }) {
  const items = series.filter(s => ends[s.key]).map(s => ({ ...s, ...ends[s.key] })).sort((a, b) => a.cy - b.cy).map(item => ({ ...item, y: item.cy }))
  const gap = Math.min(18, Math.max(12, (bottom - top) / Math.max(1, items.length)))
  for (let i = 1; i < items.length; i++) items[i].y = Math.max(items[i].y, items[i - 1].y + gap)
  for (let i = items.length - 1; i >= 0; i--) items[i].y = Math.min(items[i].y, i === items.length - 1 ? bottom - 2 : items[i + 1].y - gap)
  for (const item of items) item.y = Math.max(item.y, top + 4)
  const right = items.reduce((max, item) => Math.max(max, item.cx), 0)
  return <g className="od-end-labels">{items.map(item => {
    const x = Math.min(right + 14, width - 40)
    return <g key={item.key} className={`od-end ${item.className || ""}`}>
      <title>{item.full}</title>
      {(Math.abs(item.y - item.cy) > 3 || x - item.cx > 20) && <line x1={item.cx + 5} y1={item.cy} x2={x - 4} y2={item.y} stroke={item.color} strokeOpacity={0.4} strokeWidth={1} />}
      <text x={x} y={item.y + 4} fontSize={12.5} fontWeight={600} fill={item.color}>{item.name}</text>
    </g>
  })}</g>
}

/** A compact, display-only key for a bar chart's series: a tinted chip with a dot and a
 * name, nothing cumulative — the chart itself and its tooltip carry the numbers. */
function BarLegend({ series }: { series: Series[] }) {
  return <ul className="od-bar-legend" aria-label="Series">
    {series.map(s => <li key={s.key} className={s.className} title={s.full} style={{ background: `color-mix(in srgb, ${s.color} 14%, transparent)` }}>
      <i style={{ background: s.color }} aria-hidden="true" />{s.name}
    </li>)}
  </ul>
}

type LabelProps = { x?: string | number; y?: string | number; width?: string | number; height?: string | number; value?: number | string; index?: number }
const num = (v: string | number | undefined) => typeof v === "number" ? v : Number(v ?? 0)

/** The value inside a stacked segment, only where it will actually be readable. */
function SegmentLabel({ x, y, width, height, value }: LabelProps) {
  const w = num(width), h = num(height)
  if (value == null || h < 15 || w < 16) return null
  return <text x={num(x) + w / 2} y={num(y) + h / 2 + 4} textAnchor="middle" className="od-stack-value">{Number(value).toLocaleString("en-US")}</text>
}

/** The combined total above a complete stack — reads the row's precomputed total, not just
 * the topmost segment's own value, and sits at that segment's own top edge. */
function StackTotalLabel({ x, y, width, index, totals }: LabelProps & { totals: (number | null)[] }) {
  const total = index == null ? null : totals[index]
  if (total == null) return null
  return <text x={num(x) + num(width) / 2} y={num(y) - 7} textAnchor="middle" className="od-stack-total">{total.toLocaleString("en-US")}</text>
}

/** Multi-series chart: bars (stacked for additive counts, grouped for rate metrics) for
 * profiles and bidders, monotone trend lines for Workload. Missing records leave gaps, the
 * unfinished final period is dashed (lines) or hatched (bars). */
export function TrendChart({ buckets, series, grain, format, percentage = false, label, note, columns = false, stacked = false }: {
  buckets: Bucket[]; series: Series[]; grain: "daily" | "weekly"; format: (v: number) => string; percentage?: boolean; label: string; note?: (index: number) => string | null
  columns?: boolean; stacked?: boolean
}) {
  const patternBase = useId()
  const patternId = (key: string) => `${patternBase}-pattern-${key}`
  const sheenId = (key: string) => `${patternBase}-sheen-${key}`
  const glowId = (key: string) => `${patternBase}-glow-${key}`
  const motion = chartMotion(useReducedMotion())
  const partialAt = buckets.findIndex(b => b.partial)
  const totals = buckets.map((_, index) => {
    const vals = series.map(s => s.values[index]).filter((v): v is number => v != null)
    return vals.length ? vals.reduce((a, b) => a + b, 0) : null
  })
  const rows = buckets.map((bucket, index) => {
    const row: Record<string, string | number | null> = { start: bucket.start }
    for (const s of series) {
      if (columns) {
        row[s.key] = s.values[index] ?? null
        continue
      }
      row[`s:${s.key}`] = partialAt >= 0 && index >= partialAt ? null : s.values[index] ?? null
      row[`d:${s.key}`] = partialAt >= 0 && index >= partialAt - 1 ? s.values[index] ?? null : null
    }
    return row
  })
  const lastIndex: Record<string, number> = Object.fromEntries(series.map(s => { let i = s.values.length - 1; while (i >= 0 && s.values[i] == null) i--; return [s.key, i] }))
  // Markers register while the lines draw; EndLabels then lays the names out together.
  const ends: Record<string, End> = {}
  const marker = (s: Series, part: "s" | "d") => (props: { cx?: number; cy?: number; index?: number }) => {
    const { cx, cy, index } = props
    const empty = <g key={`${part}-${s.key}-${index}`} />
    if (cx == null || cy == null || index === undefined || s.values[index] == null) return empty
    const last = index === lastIndex[s.key]
    const isolated = s.values[index - 1] == null && s.values[index + 1] == null
    if (!last && !isolated) return empty
    if (last) ends[s.key] = { cx, cy }
    return <circle key={`${part}-${s.key}-${index}`} className={s.className} cx={cx} cy={cy} r={3.5} fill={s.color} stroke="var(--card)" strokeWidth={1.5} />
  }
  if (!series.some(s => s.values.some(v => v != null))) return <p className="od-chart-empty">No records are available for this selection.</p>
  const plot = <ResponsiveContainer width="100%" height="100%">
    <ComposedChart data={rows} accessibilityLayer={columns} barCategoryGap={columns ? (stacked ? "34%" : "26%") : undefined} barGap={stacked ? 0 : undefined} margin={{ top: 20, right: columns ? 8 : 112, bottom: 0, left: -6 }}>
      {columns && <defs>{series.map(s => <g key={s.key}>
        {/* A faint top sheen on every bar — same hue, no new color — for a calmer, glassier read than a flat fill. */}
        <linearGradient id={sheenId(s.key)} className={s.className} x1={0} y1={0} x2={0} y2={1}>
          <stop offset="0%" stopColor={`color-mix(in srgb, ${s.color} 72%, white)`} />
          <stop offset="38%" stopColor={s.color} />
          <stop offset="100%" stopColor={s.color} />
        </linearGradient>
        <pattern id={patternId(s.key)} className={s.className} width={5} height={5} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width={5} height={5} fill={s.color} fillOpacity={0.55} />
          <path d="M 0 0 V 5" stroke={s.color} strokeWidth={2} />
        </pattern>
      </g>)}</defs>}
      {!columns && <defs>{series.map(s =>
        <linearGradient key={s.key} id={glowId(s.key)} className={s.className} x1={0} y1={0} x2={0} y2={1}>
          <stop offset="0%" stopColor={s.color} stopOpacity={0.3} />
          <stop offset="100%" stopColor={s.color} stopOpacity={0} />
        </linearGradient>)}</defs>}
      <CartesianGrid vertical={false} stroke="var(--border)" strokeOpacity={0.45} strokeDasharray="2 5" />
      <XAxis dataKey="start" tickFormatter={(v: string) => dayLabel(v)} tick={{ fontSize: 12, fill: "var(--muted-foreground)" }} tickLine={false} axisLine={{ stroke: "var(--border)" }} minTickGap={20} tickMargin={8} />
      <YAxis allowDecimals={percentage} domain={percentage ? [0, 1] : [0, "auto"]} tickFormatter={(v: number) => percentage ? `${Math.round(v * 100)}%` : v.toLocaleString("en-US")} tick={{ fontSize: 12, fill: "var(--muted-foreground)" }} tickLine={false} axisLine={false} width={52} />
      <Tooltip isAnimationActive={false} cursor={columns ? { fill: "var(--primary)", fillOpacity: 0.08 } : { stroke: "var(--muted-foreground)", strokeOpacity: 0.45, strokeWidth: 1 }}
        content={(props: TooltipProps<number, string>) => props.active ? <ChartTip index={buckets.findIndex(b => b.start === props.label)} buckets={buckets} series={series} grain={grain} format={format} percentage={percentage} note={note} /> : null} />
      {columns ? series.map((s, i) => {
        const isTop = i === series.length - 1
        const radius: [number, number, number, number] = !stacked || isTop ? [6, 6, 0, 0] : [0, 0, 0, 0]
        return <Bar key={s.key} className={s.className} dataKey={s.key} name={s.name} stackId={stacked ? "od-stack" : undefined} fill={s.color} maxBarSize={grain === "weekly" ? 44 : 28} radius={radius}
          activeBar={{ stroke: "var(--foreground)", strokeWidth: 1, style: { filter: "brightness(1.08)" } }} {...motion}>
          {buckets.map(bucket => <Cell key={bucket.start} className={s.className} fill={bucket.partial ? `url(#${patternId(s.key)})` : `url(#${sheenId(s.key)})`} fillOpacity={0.92} />)}
          {stacked && <LabelList dataKey={s.key} content={SegmentLabel} />}
          {stacked && isTop && series.length > 1 && <LabelList dataKey={s.key} content={(props: LabelProps) => <StackTotalLabel {...props} totals={totals} />} />}
        </Bar>
      }) : series.flatMap(s => [
        // A soft gradient glow under each line — same hue, fading to nothing — for depth
        // without adding new colors to an already-calm chart.
        <Area key={`glow:${s.key}`} className={s.className} type={grain === "daily" ? "linear" : "monotone"} dataKey={`s:${s.key}`} name={s.name}
          stroke="none" fill={`url(#${glowId(s.key)})`} fillOpacity={1} legendType="none" activeDot={false} connectNulls={false} {...motion} />,
        ...(["s", "d"] as const).map(part => <Line key={`${part}:${s.key}`} className={s.className} type={grain === "daily" ? "linear" : "monotone"} dataKey={`${part}:${s.key}`} name={s.name}
          stroke={s.color} strokeWidth={2.25} strokeLinecap="round" strokeDasharray={part === "d" ? "5 5" : undefined}
          dot={part === (partialAt >= 0 && lastIndex[s.key] >= partialAt ? "d" : "s") ? marker(s, part) : false}
          activeDot={{ r: 4.5, strokeWidth: 2, stroke: "var(--card)", fill: s.color, className: s.className }} connectNulls={false} {...motion} />),
      ])}
      {!columns && <Customized component={(props: { width?: number; offset?: { top?: number; height?: number } }) => <EndLabels ends={ends} series={series} width={props.width ?? 0} top={props.offset?.top ?? 0} bottom={(props.offset?.top ?? 0) + (props.offset?.height ?? 0)} />} />}
    </ComposedChart>
  </ResponsiveContainer>
  if (!columns) return <div className="od-chart" role="group" aria-label={label}>{plot}</div>
  return <div className="od-chart-row" role="group" aria-label={label}>
    <div className="od-chart od-column-chart">{plot}</div>
    <BarLegend series={series} />
  </div>
}
