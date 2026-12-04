import { useQuery } from "@tanstack/react-query"
import { request } from "@/lib/api"
import { countryName } from "@/components/bidder-visits"
import "./bidder-location-timeline.css"

export type Segment = { start: string; end: string; country: string; vpn: "yes" | "no" | ""; city: string; ip: string }
type Report = { day: string; start: string; end: string; history_since: string | null; bidders: { bidder_id: number; segments: Segment[] }[] }
export type Tone = "us" | "outside" | "vpn" | "unknown"
type Confirmation = { at: string; counts: Record<string, number> }

export const tone = (segment: Pick<Segment, "country" | "vpn">): Tone =>
  segment.country && segment.country !== "US" ? "outside" : segment.vpn === "yes" ? "vpn" : segment.country === "US" ? "us" : "unknown"

export function duration(milliseconds: number) {
  const minutes = Math.round(milliseconds / 60000), hours = Math.floor(minutes / 60)
  return hours ? `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}` : `${minutes}m`
}

const clock = (value: number) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" }).format(new Date(value))
const place = (segment: Segment) => !segment.country ? "Location unknown" : segment.country === "US" ? "US" : countryName(segment.country)
const describe = (segment: Segment) => `${place(segment)}${segment.city ? ` (${segment.city})` : ""}${segment.vpn === "yes" ? " via VPN" : ""}, ${clock(Date.parse(segment.start))} – ${clock(Date.parse(segment.end))}`
const LEGEND: [Tone | "off" | "bid", string][] = [["us", "United States"], ["outside", "Outside US"], ["vpn", "VPN"], ["unknown", "Unknown"], ["off", "App not open"], ["bid", "Application confirmed"]]

/** One day per bidder on a single 24-hour bar: where they were connected from while the app
 * was open, with a mark wherever an application of theirs was confirmed. Bidders seen
 * outside the United States are listed first. */
export function LocationTimeline({ day, now, bidders, confirmations }: { day: string; now: number; bidders: { id: number; name: string }[]; confirmations: Confirmation[] }) {
  const query = useQuery({ queryKey: ["bidder-timeline", day], refetchInterval: 60_000,
    queryFn: ({ signal }) => request<Report>(`/api/auth/bidder-timeline${day ? `?day=${day}` : ""}`, { signal }) })
  if (query.isPending) return <p className="inline-loading" role="status">Loading locations…</p>
  if (query.error || !query.data || !Array.isArray(query.data.bidders)) return <p className="lt-empty" role="alert">Could not load bidder locations.</p>
  const report = query.data
  const start = Date.parse(report.start), end = Date.parse(report.end), span = end - start
  const at = (value: number) => Math.min(100, Math.max(0, (value - start) / span * 100))
  const live = now >= start && now < end
  const rows = bidders.map(bidder => {
    const segments = report.bidders.find(item => item.bidder_id === bidder.id)?.segments || []
    const time = (kind: Tone) => segments.filter(s => tone(s) === kind).reduce((sum, s) => sum + Date.parse(s.end) - Date.parse(s.start), 0)
    const marks = confirmations.filter(point => point.counts[String(bidder.id)] > 0 && Date.parse(point.at) >= start && Date.parse(point.at) < end)
      .map(point => ({ stamp: Date.parse(point.at), count: point.counts[String(bidder.id)] }))
    const countries = [...new Set(segments.filter(s => tone(s) === "outside").map(s => countryName(s.country)))]
    return { ...bidder, segments, marks, countries, us: time("us"), outside: time("outside"), vpn: time("vpn"), unknown: time("unknown") }
  }).sort((a, b) => b.outside - a.outside || b.vpn - a.vpn || Number(b.segments.length > 0) - Number(a.segments.length > 0) || a.name.localeCompare(b.name))
  const flagged = rows.filter(row => row.outside > 0)
  const hours = Array.from({ length: Math.round(span / 10800000) + 1 }, (_, i) => start + i * 10800000)
  const headline = flagged.length ? `${flagged.length === 1 ? "1 bidder was" : `${flagged.length} bidders were`} connected from outside the US` : rows.some(row => row.segments.length) ? "No connection from outside the US" : "No connections recorded for this day"
  return <div className="lt">
    <div className="lt-head">
      <p className={`lt-headline${flagged.length ? " is-alert" : ""}`} role="status">{headline}</p>
      <ul className="lt-legend" aria-label="Legend">{LEGEND.map(([key, label]) => <li key={key}><i className={`lt-swatch is-${key}`} aria-hidden="true" />{label}</li>)}</ul>
    </div>
    <ul className="lt-rows">{rows.map(row => <li key={row.id} className={`lt-row${row.outside ? " is-flagged" : ""}`} aria-label={row.name}>
      <span className="lt-name" title={row.name}>{row.name}</span>
      <div className="lt-track" role="img" aria-label={row.segments.length ? row.segments.map(describe).join("; ") : "App not opened"}>
        {live && <span className="lt-future" style={{ left: `${at(now)}%` }} />}
        {hours.slice(1, -1).map(hour => <span key={hour} className="lt-grid" style={{ left: `${at(hour)}%` }} />)}
        {row.segments.map(segment => <span key={segment.start} className={`lt-segment is-${tone(segment)}`} title={`${describe(segment)}\nIP ${segment.ip}`}
          style={{ left: `${at(Date.parse(segment.start))}%`, width: `${Math.max(0.35, at(Date.parse(segment.end)) - at(Date.parse(segment.start)))}%` }} />)}
        {row.marks.map(mark => <span key={mark.stamp} className="lt-mark" style={{ left: `${at(mark.stamp)}%` }} title={`${mark.count} confirmed at ${clock(mark.stamp)}`} />)}
        {live && <span className="lt-now" style={{ left: `${at(now)}%` }} />}
      </div>
      <span className="lt-summary">
        {row.outside > 0 && <strong className="is-outside">{row.countries.join(", ")} {duration(row.outside)}</strong>}
        {row.vpn > 0 && <strong className="is-vpn">VPN {duration(row.vpn)}</strong>}
        {row.us > 0 && <span className="is-us">US {duration(row.us)}</span>}
        {row.unknown > 0 && <span>Unknown {duration(row.unknown)}</span>}
        {!row.segments.length && <span>Not opened</span>}
      </span>
    </li>)}</ul>
    <div className="lt-axis" aria-hidden="true"><span />
      <div>{hours.map((hour, i) => <span key={hour} style={{ left: `${at(hour)}%` }} className={i === 0 ? "is-first" : i === hours.length - 1 ? "is-last" : undefined}>{new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric" }).format(new Date(hour))}</span>)}</div><span /></div>
    <p className="lt-note">Colored time is when the bidder’s app was open, to the nearest 10 minutes. Times are America/Chicago.{report.history_since ? ` Location history starts ${new Date(`${report.history_since}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}.` : " Location history starts once bidders use the app after this update."}</p>
  </div>
}
