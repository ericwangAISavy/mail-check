import { useQuery } from "@tanstack/react-query"
import { MapPin, ShieldAlert, ShieldCheck } from "lucide-react"
import { request } from "@/lib/api"
import { countryName, visitPlace } from "@/components/bidder-visits"
import "./my-connection.css"

type Place = { country: string; region: string; city: string; local: boolean }

/** The signed-in bidder's own current location, re-checked each minute and on return. */
function useMyPlace() {
  return useQuery({ queryKey: ["my-location"], retry: false, refetchInterval: 60_000, refetchOnWindowFocus: "always",
    queryFn: ({ signal }) => request<Place>("/api/auth/location", { signal }) })
}
const country = (place: Place | undefined) => typeof place?.country === "string" ? place.country : ""

/** Always-visible chip beside the bidder's name: calm for the United States, red otherwise. */
export function MyConnectionChip() {
  const { data } = useMyPlace()
  if (!data) return null
  const code = country(data)
  const state = !code ? "unknown" : code === "US" ? "ok" : "danger"
  const label = !code ? "Location unavailable" : code === "US" ? "US" : countryName(code)
  const Icon = state === "ok" ? ShieldCheck : state === "danger" ? ShieldAlert : MapPin
  return <span className={`mc-chip is-${state}`} role="status" aria-label={`Your location: ${label}`} title={`Your location: ${visitPlace(data)}`}>
    <Icon size={13} aria-hidden="true" /><span>{label}</span>
  </span>
}

/** A bar across every page while the connection is outside the United States. It cannot be
 * dismissed: it disappears on its own once the connection is back in the United States. */
export function MyConnectionAlarm() {
  const { data } = useMyPlace()
  const code = country(data)
  if (!data || !code || code === "US") return null
  return <div className="mc-alarm" role="alert">
    <span className="mc-alarm-icon" aria-hidden="true"><ShieldAlert size={26} /></span>
    <div>
      <strong>You are connected from outside the United States</strong>
      <span>Current location: <b>{visitPlace(data)}</b>. Switch to a United States connection. If this looks wrong, tell your admin.</span>
    </div>
  </div>
}
