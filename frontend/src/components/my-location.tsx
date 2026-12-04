import { useQuery } from "@tanstack/react-query"
import { MapPin } from "lucide-react"
import { request } from "@/lib/api"
import { Card } from "@/components/ui/card"
import { visitPlace } from "@/components/bidder-visits"

type Place = { country: string; region: string; city: string; local: boolean }

/** A bidder's own approximate location for the connection they are using now. */
export function MyLocation() {
  const query = useQuery({ queryKey: ["my-location"], queryFn: ({ signal }) => request<Place>("/api/auth/location", { signal }) })
  return <section id="location" className="settings-section">
    <div className="settings-section-title"><span className="section-symbol"><MapPin size={17} /></span><div><h2>Your location</h2><p>Where your current connection appears to be.</p></div></div>
    <Card className="settings-card">
      {query.isPending ? <p className="form-hint" role="status">Finding your location…</p>
        : query.error ? <p className="form-hint" role="alert">Could not load your location.</p>
        : <><p><strong>{visitPlace(query.data)}</strong></p><p className="form-hint">Approximate. A VPN or proxy shows its own location.</p></>}
    </Card>
  </section>
}
