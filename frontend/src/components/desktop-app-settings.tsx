import { useQuery } from "@tanstack/react-query"
import { Download, ExternalLink, LoaderCircle, MonitorDown, RefreshCw } from "lucide-react"
import { request } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import "./desktop-app-settings.css"

export type DesktopRelease = {
  version: string
  file: string
  size: number | null
  sha512: string | null
  released: string | null
  url: string
  release_page: string
  platform: string
}

const RELEASES = "https://github.com/lunahaze-ai/mail-check/releases"

/** The desktop app's own version when this page is open inside it ("OfferPath/1.4.0 … Electron/…"), else null. */
export function desktopVersion(userAgent: string = typeof navigator === "undefined" ? "" : navigator.userAgent): string | null {
  if (!/\bElectron\//.test(userAgent)) return null
  return /\bOfferPath\/(\d+\.\d+\.\d+)\b/.exec(userAgent)?.[1] ?? null
}

/** -1, 0 or 1, comparing dotted versions number by number. */
export function compareVersions(a: string, b: string) {
  const x = a.split(".").map(Number), y = b.split(".").map(Number)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`
const day = (iso: string) => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(new Date(iso))

/** Admins download the same installer that installed desktop apps update to. */
export function DesktopAppSettings() {
  const latest = useQuery({
    queryKey: ["desktop-latest"],
    queryFn: ({ signal }) => request<DesktopRelease>("/api/desktop/latest", { signal }),
    staleTime: 10 * 60_000,
    retry: 1,
  })
  const running = desktopVersion()
  const release = latest.data
  const behind = Boolean(running && release && compareVersions(running, release.version) < 0)
  const facts = release ? [`Version ${release.version}`, release.size ? megabytes(release.size) : "", release.released ? `Released ${day(release.released)}` : ""].filter(Boolean).join(" · ") : ""

  return <section id="desktop-app" className="settings-section">
    <div className="settings-section-title">
      <span className="section-symbol"><MonitorDown size={17} /></span>
      <div><h2>Desktop app</h2><p>OfferPath in its own window, with OfferPath Mini. It keeps itself up to date.</p></div>
      {running && <Badge variant={behind ? "muted" : "default"}><span className="status-dot" />{behind ? `Using ${running}` : "You're using it"}</Badge>}
    </div>
    <Card className="settings-card desktop-app-card">
      <div className="desktop-app-head">
        <div className="desktop-app-what">
          <strong>OfferPath for Windows</strong>
          <small aria-live="polite">{latest.isPending ? "Checking the latest version…" : release ? `${facts} · ${release.platform}` : "The latest version could not be checked."}</small>
        </div>
        {release
          ? <Button asChild><a href={release.url} rel="noopener noreferrer" aria-label={`Download OfferPath ${release.version} for Windows`}><Download size={15} />Download for Windows</a></Button>
          : latest.isPending
            ? <Button disabled><LoaderCircle className="spin" size={15} />Download for Windows</Button>
            : <Button variant="outline" onClick={() => void latest.refetch()} disabled={latest.isFetching}><RefreshCw size={15} />Try again</Button>}
      </div>

      {latest.isError && <p className="form-hint desktop-app-error" role="alert">
        {latest.error instanceof Error ? latest.error.message : "Could not reach the release server."}{" "}
        <a href={RELEASES} target="_blank" rel="noopener noreferrer">Open the releases page <ExternalLink size={12} /></a>
      </p>}

      {running && release && <p className="form-hint">{behind
        ? `This app is on ${running}. It downloads ${release.version} by itself; its progress shows at the top of the window. Choose Restart to update when it appears there.`
        : `This app is already on the latest version (${running}).`}</p>}

      <ol className="desktop-app-steps">
        <li><span>1</span><div><strong>Run the installer</strong><small>The installer is not code-signed yet, so Windows may say “Windows protected your PC”. Choose <b>More info</b>, then <b>Run anyway</b>.</small></div></li>
        <li><span>2</span><div><strong>Sign in</strong><small>Use the same OfferPath account you use here.</small></div></li>
        <li><span>3</span><div><strong>Turn on OfferPath Mini</strong><small>In the menu at the top left, choose <b>OfferPath → Turn on OfferPath Mini</b>, for a small status capsule docked to the screen edge.</small></div></li>
      </ol>

      {release && <div className="desktop-app-foot">
        <a href={release.release_page} target="_blank" rel="noopener noreferrer">What’s new in {release.version} <ExternalLink size={12} /></a>
        {release.sha512 && <details><summary>Checksum</summary><code>SHA-512 (base64) {release.sha512}</code></details>}
      </div>}
    </Card>
  </section>
}
