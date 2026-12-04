import { useQuery } from "@tanstack/react-query"
import { request } from "@/lib/api"

type Vpn = "yes" | "no" | ""
type Visit = { ip: string; browser: string; country: string; region: string; city: string; local: boolean; vpn: Vpn; first_seen: number; last_seen: number; sign_ins: number }

const VPN_BADGE: Record<Vpn, [string, string]> = {
  yes: ["VPN", "This address belongs to a VPN, Tor or server hosting network."],
  no: ["Non-VPN", "This address belongs to an ordinary internet provider. Residential proxies cannot be detected."],
  "": ["VPN not checked", "The network number was not received from Cloudflare, so this could not be checked."],
}

export function countryName(code: string) {
  if (code === "T1") return "Tor network"
  try { if (/^[A-Z]{2}$/.test(code)) return new Intl.DisplayNames(["en"], { type: "region" }).of(code) || code } catch { /* keep the code */ }
  return code
}
export function visitPlace(visit: Pick<Visit, "country" | "region" | "city" | "local">) {
  const place = [visit.city, visit.region === visit.city ? "" : visit.region, countryName(visit.country)].filter(Boolean).join(", ")
  return place || (visit.local ? "Local network" : "Location unavailable")
}
const when = (seconds: number) => new Date(seconds * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })

/** Admin-only security view: where a bidder has connected from, newest first. */
export function BidderVisits({ bidderId, name }: { bidderId: number; name: string }) {
  const query = useQuery({ queryKey: ["bidder-visits", bidderId], queryFn: ({ signal }) => request<{ visits: Visit[] }>(`/api/auth/bidders/${bidderId}/visits`, { signal }) })
  const visits = Array.isArray(query.data?.visits) ? query.data.visits : []
  const countries = [...new Set(visits.map(visit => visit.country).filter(Boolean))]
  const vpns = visits.filter(visit => visit.vpn === "yes").length
  const alerts = [
    countries.length > 1 ? `Connected from ${countries.length} countries: ${countries.map(countryName).join(", ")}.` : "",
    vpns ? `VPN or hosting network used on ${vpns} ${vpns === 1 ? "address" : "addresses"}.` : "",
  ].filter(Boolean)
  return <section className="bidder-visits bs-section" aria-label={`Sign-in locations for ${name}`}>
    <div className="bs-intro"><h3>IP and location</h3><p>Security check: where this bidder connected from in the last 90 days. Location is approximate; a VPN shows the VPN’s location.</p></div>
    <div className="bs-body">
    {query.isPending ? <p className="bs-empty" role="status">Loading…</p>
      : query.error ? <p className="bs-empty" role="alert">Could not load sign-in locations.</p>
      : !visits.length ? <p className="bs-empty">Nothing recorded yet. Addresses appear after this bidder next uses the app.</p>
      : <>
        {alerts.length > 0 && <p className="bv-alert" role="status">{alerts.join(" ")}</p>}
        <ul>{visits.map((visit, index) => {
          const vpn: Vpn = visit.vpn === "yes" || visit.vpn === "no" ? visit.vpn : ""
          return <li key={`${visit.ip}-${visit.browser}`} className={vpn ? `is-vpn-${vpn}` : undefined}>
            <div className="bv-top"><span className="bv-place">{visitPlace(visit)}</span>
              <span className="bv-badges">{index === 0 && <span className="bv-badge is-latest">Latest</span>}<span className={`bv-badge${vpn ? ` is-vpn-${vpn}` : ""}`} title={VPN_BADGE[vpn][1]}>{VPN_BADGE[vpn][0]}</span></span></div>
            <code className="bv-ip">{visit.ip}</code>
            <span className="bv-meta">{visit.browser} · first seen {when(visit.first_seen)} · last seen {when(visit.last_seen)}{visit.sign_ins ? ` · ${visit.sign_ins} sign-in${visit.sign_ins === 1 ? "" : "s"}` : ""}</span>
          </li>
        })}</ul>
      </>}
    </div>
  </section>
}
