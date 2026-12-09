import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Lock, MapPin, RotateCcw, ShieldAlert, ShieldCheck } from "lucide-react"
import { request } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { countryName, visitPlace } from "@/components/bidder-visits"
import "./my-connection.css"

type Place = { country: string; region: string; city: string; local: boolean }

/** The signed-in bidder's own current location, re-checked each minute and on return.
 * `enabled` lets a caller outside the bidder role skip the request entirely. */
function useMyPlace(enabled = true) {
  return useQuery({ queryKey: ["my-location"], retry: false, enabled, refetchInterval: enabled ? 60_000 : false, refetchOnWindowFocus: "always",
    queryFn: ({ signal }) => request<Place>("/api/auth/location", { signal }) })
}
const country = (place: Place | undefined) => typeof place?.country === "string" ? place.country : ""
const isOutsideUS = (place: Place | undefined) => { const code = country(place); return !!place && !!code && code !== "US" }

/** Whether the bidder's connection currently blocks location-sensitive pages (Inbox, Job
 * sourcing), and the place that explains why. One query backs this, the chip and the alarm,
 * so none of them disagree and a bidder is never charged for three separate checks. */
export function useLocationLock(enabled = true) {
  const { data, isLoading } = useMyPlace(enabled)
  return { place: data, locked: isOutsideUS(data), checking: enabled && isLoading }
}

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
 * dismissed: it disappears on its own once the connection is back in the United States. It
 * stays on screen while the page scrolls, so it is never lost sight of. */
export function MyConnectionAlarm() {
  const { place, locked } = useLocationLock()
  if (!locked) return null
  return <div className="mc-alarm" role="alert">
    <span className="mc-alarm-icon" aria-hidden="true"><ShieldAlert size={26} /></span>
    <div>
      <strong>You are connected from outside the United States</strong>
      <span>Current location: <b>{visitPlace(place!)}</b>. <b>Inbox</b> and <b>Job sourcing</b> are locked until this shows United States again.</span>
      <span className="mc-alarm-hint">Turn on your VPN, or switch to a United States network — it unlocks on its own, no need to sign in again. If this looks wrong, tell your admin.</span>
    </div>
  </div>
}

/** Replaces Inbox or Job sourcing outright while the connection is outside the United States,
 * instead of overlaying them: nothing of the page renders underneath, so there is nothing
 * left to click, copy or read. Unlocks on its own once the connection shows United States. */
export function LocationLockout({ area }: { area: string }) {
  const client = useQueryClient()
  const { place } = useLocationLock()
  const [checking, setChecking] = useState(false)
  const recheck = async () => {
    setChecking(true)
    try { await client.invalidateQueries({ queryKey: ["my-location"] }) }
    finally { setChecking(false) }
  }
  return <div className="page-wrap">
    <div className="empty-state mc-lockout" role="status">
      <span className="empty-mark mc-lockout-mark" aria-hidden="true"><Lock size={18} /></span>
      <h2>{area} is locked outside the United States</h2>
      <p>Current location: <b>{place ? visitPlace(place) : "outside the United States"}</b>. {area} unlocks automatically as soon as this shows United States again.</p>
      <p className="mc-lockout-hint">Turn on your VPN, or switch to a United States network, then check again. If this looks wrong, tell your admin.</p>
      <Button variant="outline" onClick={() => void recheck()} disabled={checking}>
        <RotateCcw size={14} aria-hidden="true" className={checking ? "spin" : undefined} />{checking ? "Checking…" : "Check again"}
      </Button>
    </div>
  </div>
}
