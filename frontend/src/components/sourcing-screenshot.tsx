import {useEffect, useRef, useState, type CSSProperties} from "react"
import {useQueryClient} from "@tanstack/react-query"
import {Camera, Image as ImageIcon, ZoomIn, ZoomOut} from "lucide-react"
import {getWorkspaceIdentity, request} from "@/lib/api"
import type {ScreenshotEvidence} from "@/lib/sourcing"
import {Button} from "./ui/button"
import {Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger} from "./ui/dialog"

export const screenshotLabels = {
  pending: "Screenshot submitted · Pending review",
  accepted: "Screenshot verified",
  rejected: "Evidence needs attention",
  on_file: "Screenshot on file",
}

export async function loadScreenshot(tabId: number, evidenceId: string, signal?: AbortSignal) {
  const workspace = getWorkspaceIdentity()
  const response = await fetch(`/api/browser-confirmation/tabs/${tabId}/evidence/${evidenceId}?image=true`, {signal,
    headers: workspace ? {"X-OfferPath-Workspace":workspace} : {}})
  if (response.status === 410) throw new Error("This screenshot has expired.")
  const mime = response.headers.get("content-type")
  if (!response.ok || (mime !== "image/webp" && mime !== "image/png")) throw new Error("Could not load the screenshot.")
  return response.blob()
}

export function ScreenshotLaunch({tabId, rowId, created}: {tabId: number; rowId: string; created: number}) {
  const [message, setMessage] = useState("")
  const timeout = useRef<number>(undefined)
  const operation = useRef("")
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== location.origin || event.data?.type !== "offerpath:screenshot-launch-result" ||
          event.data.operation !== operation.current) return
      window.clearTimeout(timeout.current)
      setMessage(event.data.error || "")
    }
    window.addEventListener("message", receive)
    return () => {
      window.removeEventListener("message", receive)
      window.clearTimeout(timeout.current)
    }
  }, [])
  const launch = () => {
    window.clearTimeout(timeout.current)
    operation.current = crypto.randomUUID()
    setMessage("")
    window.postMessage({type:"offerpath:screenshot-launch", operation:operation.current, tabId, rowId, created}, location.origin)
    timeout.current = window.setTimeout(() => setMessage("Click the OfferPath extension on this tab to connect."), 3000)
  }
  return <span className="sourcing-screenshot-actions"><Button size="sm" variant="outline" onClick={launch}>
    <Camera size={14}/>Open for confirmation</Button>{message && <span role="status">{message}</span>}</span>
}

export function ScreenshotReview({tabId, evidence, onReviewed}: {
  tabId: number; evidence: ScreenshotEvidence; onReviewed?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [viewed, setViewed] = useState(false)
  const [zoomed, setZoomed] = useState(false)
  const [aspectRatio, setAspectRatio] = useState(1)
  const imageArea = useRef<HTMLDivElement>(null)
  const client = useQueryClient()
  const path = `/api/browser-confirmation/tabs/${tabId}/evidence/${evidence.id}`
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    let objectUrl = ""
    setPreview("")
    setViewed(false)
    setZoomed(false)
    setError("")
    const load = async () => {
      const blob = await loadScreenshot(tabId, evidence.id, controller.signal)
      if (controller.signal.aborted) return
      objectUrl = URL.createObjectURL(blob)
      setPreview(objectUrl)
    }
    void load().catch(reason => {if (!controller.signal.aborted) setError(reason.message)})
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [open, tabId, evidence.id])
  const review = async (decision: "accept" | "reject") => {
    setError("")
    setBusy(true)
    try {
      await request(path + "/" + decision, {method:"POST"})
      setOpen(false)
      onReviewed?.()
      void client.invalidateQueries()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save the screenshot review.")
    } finally {setBusy(false)}
  }
  return <span className="sourcing-screenshot-actions" onClick={event => event.stopPropagation()}>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline" className="sourcing-screenshot-view" aria-label="View screenshot" title="View screenshot">
          <ImageIcon size={14} aria-hidden="true"/>View
        </Button>
      </DialogTrigger>
      <DialogContent className="sourcing-screenshot-dialog" onOpenAutoFocus={event => {
        event.preventDefault()
        imageArea.current?.focus()
      }}>
        <DialogTitle className="sr-only">Application screenshot</DialogTitle>
        <DialogDescription className="sr-only">{screenshotLabels[evidence.decision]}</DialogDescription>
        <div className="sourcing-screenshot-toolbar">
          {preview && <Button size="icon" variant="ghost" type="button"
            aria-label={zoomed ? "Fit screenshot" : "Zoom in"}
            title={zoomed ? "Fit screenshot" : "Zoom in"}
            onClick={() => {
              imageArea.current?.scrollTo(0, 0)
              setZoomed(!zoomed)
            }}>
            {zoomed ? <ZoomOut aria-hidden="true"/> : <ZoomIn aria-hidden="true"/>}
          </Button>}
          {evidence.decision === "pending" && <>
            <Button size="sm" variant="outline" onClick={() => void review("reject")} disabled={busy}>Reject screenshot</Button>
            <Button size="sm" onClick={() => void review("accept")} disabled={busy || !viewed}>Approve screenshot</Button>
          </>}
        </div>
        <div ref={imageArea} className="sourcing-screenshot-image" role="region" aria-label="Screenshot preview"
          tabIndex={zoomed ? 0 : -1} data-zoomed={zoomed}
          style={{"--screenshot-aspect":aspectRatio} as CSSProperties}>
          {error && <p className="sourcing-screenshot-feedback" role="alert">{error}</p>}
          {preview ? <img src={preview} alt="Bidder’s application screenshot" onError={() => {
            setPreview("")
            setViewed(false)
            setError("Could not display the screenshot.")
          }} onLoad={({currentTarget}) => {
            if (currentTarget.naturalHeight) setAspectRatio(currentTarget.naturalWidth / currentTarget.naturalHeight)
            setViewed(true)
          }}/> : !error && <p className="sourcing-screenshot-feedback" role="status">Loading screenshot…</p>}
        </div>
      </DialogContent>
    </Dialog>
  </span>
}
