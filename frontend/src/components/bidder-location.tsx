import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Link } from "react-router-dom"
import { ArrowRight, MapPin, ShieldAlert, ShieldCheck, TriangleAlert } from "lucide-react"
import { request } from "@/lib/api"
import { countryName } from "@/components/bidder-visits"
import "./bidder-location.css"

export type Vpn = "yes" | "no" | ""
export type BidderPlace = {
  bidder_id: number; ip: string; country: string; region: string; city: string; vpn: Vpn; last_seen: number
  /** Other countries seen in the last 7 days. */
  recent_foreign: string[]
}
export type LocationLevel = "ok" | "warn" | "danger" | "unknown"

/** United States on an ordinary connection is normal; anywhere else is an alert. A VPN, or a
 * recent connection from abroad, makes a United States reading worth a second look. */
export function locationStatus(place: BidderPlace | undefined): { level: LocationLevel; label: string; detail: string } {
  if (!place) return { level: "unknown", label: "—", detail: "No sign-in has been recorded." }
  if (!place.country) return { level: "unknown", label: "Unknown", detail: `The country of ${place.ip} was not received.` }
  const where = [place.city, place.region].filter(Boolean).join(", ")
  const country = place.country === "US" ? "US" : countryName(place.country)
  if (place.country !== "US") return { level: "danger", label: country, detail: `Outside the United States${where ? ` · ${where}` : ""}` }
  if (place.recent_foreign.length) return { level: "warn", label: country, detail: `Also connected from ${place.recent_foreign.map(countryName).join(", ")} in the last 7 days.` }
  if (place.vpn === "yes") return { level: "warn", label: country, detail: "A VPN hides where this person really is." }
  return { level: "ok", label: country, detail: where || "United States" }
}

const VPN: Record<Vpn, { text: string; tone: string; detail: string }> = {
  yes: { text: "VPN", tone: "on", detail: "Connected through a VPN, Tor or a server hosting network." },
  no: { text: "No VPN", tone: "off", detail: "An ordinary internet provider. Residential proxies cannot be detected." },
  "": { text: "VPN ?", tone: "unknown", detail: "VPN could not be checked: Cloudflare did not send the network number." },
}
const when = (seconds: number) => new Date(seconds * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })

const ICONS = { ok: ShieldCheck, warn: TriangleAlert, danger: ShieldAlert, unknown: MapPin }

/** One short chip beside the bidder's name: the country, with color carrying the status.
 * A VPN chip appears only when one is actually detected; details sit in the tooltip. */
export function LocationBadge({ name, place, compact = false }: { name: string; place: BidderPlace | undefined; compact?: boolean }) {
  const status = locationStatus(place)
  const vpn = place?.vpn === "yes" ? VPN.yes : null
  const checked = place ? ` · VPN ${place.vpn === "yes" ? "detected" : place.vpn === "no" ? "not detected" : "not checked"}` : ""
  const title = place ? `${compact && place.country ? `${countryName(place.country)} · ` : ""}${status.detail}${checked}\nIP ${place.ip} · last seen ${when(place.last_seen)}` : status.detail
  const countryCode = compact && /^[A-Z]{2}$/.test(place?.country ?? "") ? place?.country : undefined
  const Icon = ICONS[status.level]
  return <span className="bl-line">
    <span className={`bl-badge is-${status.level}`} title={title} aria-label={`${name} location: ${place ? status.label : "no sign-in yet"}${compact && vpn ? " · VPN detected" : ""}`}>{place && !compact && <Icon size={11} strokeWidth={2.25} aria-hidden="true" />}{countryCode || status.label}</span>
    {vpn && !compact && <span className="bl-vpn is-on" title={vpn.detail} aria-label={`${name} VPN: detected`}>VPN</span>}
  </span>
}

export function useBidderLocations(enabled: boolean) {
  const query = useQuery({ queryKey: ["bidder-locations"], enabled, refetchInterval: 60_000, retry: false,
    queryFn: ({ signal }) => request<{ bidders: BidderPlace[] }>("/api/auth/bidder-locations", { signal }) })
  const list = enabled && Array.isArray(query.data?.bidders) ? query.data.bidders : []
  return { ready: enabled && !!query.data, byId: new Map(list.map(place => [place.bidder_id, place])) }
}

/** One compact security bar: who needs attention, whether the VPN check is working, and how
 * to turn it on when it is not. Hidden when there is nothing to say. */
export function LocationAlert({ bidders, byId }: { bidders: { id: number; name: string }[]; byId: Map<number, BidderPlace> }) {
  const [help, setHelp] = useState(false)
  const seen = bidders.flatMap(bidder => { const place = byId.get(bidder.id); return place ? [{ ...bidder, place }] : [] })
  const outside = seen.filter(b => locationStatus(b.place).level === "danger")
  const vpn = seen.filter(b => b.place.vpn === "yes")
  const unchecked = seen.length > 0 && seen.every(b => !b.place.vpn)
  if (!outside.length && !vpn.length && !unchecked) return null
  const danger = outside.length > 0
  const headline = danger ? `${outside.length === 1 ? "1 bidder is" : `${outside.length} bidders are`} connecting from outside the United States`
    : vpn.length ? `${vpn.length === 1 ? "1 bidder is" : `${vpn.length} bidders are`} using a VPN` : "VPN check is not set up"
  const names = [...outside.map(b => `${b.name} (${countryName(b.place.country)})`), ...vpn.filter(b => !outside.includes(b)).map(b => `${b.name} (VPN)`)]
  const Icon = danger ? ShieldAlert : TriangleAlert
  return <div className={`bl-alert ${danger ? "is-danger" : "is-warn"}`} role="alert">
    <div className="bl-alert-main">
      <Icon size={18} aria-hidden="true" />
      <p><strong>{headline}</strong>{names.length > 0 && <span>{names.join(" · ")}</span>}</p>
      {unchecked && <button type="button" className="bl-vpn is-unknown bl-setup" aria-expanded={help} onClick={() => setHelp(open => !open)}>VPN check off · {help ? "Hide steps" : "Turn on"}</button>}
      <Link to="/accounts#bidder-management">Review sign-ins<ArrowRight size={14} aria-hidden="true" /></Link>
    </div>
    {unchecked && help && <ol className="bl-steps">
      <li>In Cloudflare, open <b>Rules → Transform Rules → Modify Request Header</b>.</li>
      <li>Add a <b>dynamic</b> header named <code>x-visitor-asn</code>.</li>
      <li>Set its value to <code>to_string(ip.src.asnum)</code> and deploy.</li>
      <li>Status appears here the next time each bidder uses the app.</li>
    </ol>}
  </div>
}
