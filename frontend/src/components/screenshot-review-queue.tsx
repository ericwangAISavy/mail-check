import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowDown, ArrowUp, Check, CircleCheck, ExternalLink, LoaderCircle, MailCheck, TriangleAlert, X, ZoomIn, ZoomOut } from "lucide-react"
import { getWorkspaceIdentity, request, serverNow } from "@/lib/api"
import { shortAgo, timeAgo } from "@/lib/relative-time"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { useToast } from "@/components/common"
import { screenshotReviewCountsKey } from "./sourcing-review-counts"
import { loadScreenshot } from "./sourcing-screenshot"
import "./screenshot-review-queue.css"

type Item = {
  id: string; tab_id: number; row_id: string; bidder_id: number; received_at: number
  account: string; company: string; role: string; job_url: string | null; job_host: string; page_host: string; email: boolean
}
type Person = { id: number; name: string; removed: boolean; waiting: number; oldest: number | null; approved_today: number; rejected_today: number }
type Queue = { total: number; items: Item[]; bidders: Person[] }

const image = (item: Item) => ({
  queryKey: ["screenshot-image", getWorkspaceIdentity(), item.id],
  queryFn: ({ signal }: { signal: AbortSignal }) => loadScreenshot(item.tab_id, item.id, signal),
  staleTime: Infinity, gcTime: 60_000, retry: 1,
})

/** Every screenshot waiting for a decision, across all bidders and accounts, in one window. */
export default function ScreenshotReviewQueue({ bidder = 0, onClose, onOpenJob }: {
  bidder?: number; onClose: () => void; onOpenJob?: (tabId: number, rowId: string) => void
}) {
  const client = useQueryClient(), toast = useToast()
  const queryKey = useMemo(() => ["screenshot-reviews", getWorkspaceIdentity()], [])
  const queue = useQuery({
    queryKey, queryFn: ({ signal }) => request<Queue>("/api/browser-confirmation/reviews", { signal }),
    refetchInterval: 15_000, staleTime: 0,
  })
  const [person, setPerson] = useState(bidder)
  const [selected, setSelected] = useState("")
  // Decisions leave the list at once; one that fails to save comes back.
  const [decided, setDecided] = useState<ReadonlyMap<string, "accept" | "reject">>(new Map())
  const waiting = useMemo(() => (queue.data?.items ?? []).filter(item => !decided.has(item.id)), [queue.data, decided])
  const items = useMemo(() => person ? waiting.filter(item => item.bidder_id === person) : waiting, [waiting, person])
  const found = items.findIndex(item => item.id === selected)
  const position = Math.max(0, found)
  const current: Item | undefined = items[position]
  const [seen, setSeen] = useState("")
  const [zoomed, setZoomed] = useState(false)
  const list = useRef<HTMLUListElement>(null)

  // Hold on to the current item if new screenshots arrive ahead of it.
  useEffect(() => { if (current && current.id !== selected) setSelected(current.id) }, [current, selected])
  useEffect(() => { setZoomed(false) }, [current?.id])
  useEffect(() => { list.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: "nearest" }) }, [current?.id])
  useEffect(() => { for (const next of items.slice(position + 1, position + 3)) void client.prefetchQuery(image(next)) }, [client, items, position])

  const move = useCallback((step: number) => {
    const next = items[position + step]
    if (next) setSelected(next.id)
  }, [items, position])
  const decide = useCallback(async (decision: "accept" | "reject") => {
    if (!current || (decision === "accept" && seen !== current.id)) return
    const item = current
    const next = items[position + 1] ?? items[position - 1]
    setDecided(previous => new Map(previous).set(item.id, decision))
    setSelected(next?.id ?? "")
    try {
      await request(`/api/browser-confirmation/tabs/${item.tab_id}/evidence/${item.id}/${decision}`, { method: "POST" })
    } catch (reason) {
      setDecided(previous => { const kept = new Map(previous); kept.delete(item.id); return kept })
      toast(`${item.company || "This screenshot"} was not saved. ${reason instanceof Error ? reason.message : "Try again."}`, "error")
    }
    void client.invalidateQueries({ queryKey })
    void client.invalidateQueries({ queryKey: screenshotReviewCountsKey })
  }, [current, items, position, seen, client, queryKey, toast])

  useEffect(() => {
    const press = (event: KeyboardEvent) => {
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey || (event.target as HTMLElement)?.closest?.("input,textarea,select")) return
      const key = event.key.toLowerCase()
      const run = key === "a" ? () => void decide("accept") : key === "r" ? () => void decide("reject") : key === "z" ? () => setZoomed(value => !value)
        : key === "j" || (key === "arrowdown" && !zoomed) ? () => move(1) : key === "k" || (key === "arrowup" && !zoomed) ? () => move(-1) : null
      if (run) { event.preventDefault(); run() }
    }
    window.addEventListener("keydown", press)
    return () => window.removeEventListener("keydown", press)
  }, [decide, move, zoomed])

  const now = serverNow()
  const left = Math.max(0, (queue.data?.total ?? 0) - (queue.data?.items.filter(item => decided.has(item.id)).length ?? 0))
  const people = (queue.data?.bidders ?? []).map(entry => ({ ...entry,
    waiting: Math.max(0, entry.waiting - (queue.data?.items.filter(item => item.bidder_id === entry.id && decided.has(item.id)).length ?? 0)) }))
    .sort((a, b) => b.waiting - a.waiting || a.name.localeCompare(b.name))
  const names = new Map(people.map(entry => [entry.id, entry.name]))
  const chosen = people.find(entry => entry.id === person)
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="review-queue" onOpenAutoFocus={event => event.preventDefault()}>
      <header className="review-queue-head">
        <DialogTitle>Review screenshots</DialogTitle>
        <DialogDescription>{queue.data ? left ? `${left.toLocaleString()} waiting, oldest first` : "Nothing waiting" : "Loading…"}</DialogDescription>
      </header>
      <aside className="review-queue-side">
        <div className="review-people" role="group" aria-label="Bidder">
          <button type="button" aria-pressed={!person} onClick={() => setPerson(0)}><span>All bidders</span><b>{left}</b></button>
          {people.map(entry => <button type="button" key={entry.id} aria-pressed={person === entry.id} onClick={() => setPerson(entry.id)}
            title={`${entry.name}: ${entry.waiting} waiting, ${entry.approved_today} approved and ${entry.rejected_today} rejected today`}>
            <span>{entry.name}{entry.removed ? " (removed)" : ""}</span>
            <small>{entry.waiting && entry.oldest ? shortAgo(new Date(entry.oldest * 1000), now) : entry.approved_today + entry.rejected_today ? `${entry.approved_today + entry.rejected_today} done today` : "None waiting"}</small>
            {entry.waiting ? <b>{entry.waiting}</b> : <Check size={14} aria-hidden="true" />}
          </button>)}
        </div>
        <ul className="review-items" ref={list} aria-label="Waiting screenshots">
          {items.map(item => <li key={item.id}><button type="button" aria-current={item === current} onClick={() => setSelected(item.id)}>
            <span>{item.company || item.job_host || "Unnamed job"}</span><time dateTime={new Date(item.received_at * 1000).toISOString()}>{shortAgo(new Date(item.received_at * 1000), now)}</time>
            <small>{[item.role, person ? item.account : names.get(item.bidder_id)].filter(Boolean).join(" · ")}</small>
          </button></li>)}
          {queue.data && queue.data.total > queue.data.items.length && <li className="review-more">More load as you finish these.</li>}
        </ul>
      </aside>
      <section className="review-stage" aria-label="Screenshot">
        {queue.isPending ? <p className="review-empty" role="status"><LoaderCircle className="spin" size={18} aria-hidden="true" />Loading screenshots…</p>
          : queue.isError && !queue.data ? <div className="review-empty" role="alert"><TriangleAlert size={20} aria-hidden="true" /><p>{queue.error.message}</p><Button variant="outline" onClick={() => void queue.refetch()}>Try again</Button></div>
          : !current ? <div className="review-empty"><CircleCheck size={26} aria-hidden="true" /><h3>{chosen ? `${chosen.name} is all reviewed` : "Everything is reviewed"}</h3>
              <p>{chosen && left ? `${left} still waiting from other bidders.` : "New screenshots appear here as bidders send them."}</p>
              {chosen && left ? <Button onClick={() => setPerson(0)}>Review the rest</Button> : <Button variant="outline" onClick={onClose}>Done</Button>}</div>
          : <>
            <div className="review-job">
              <div><h3>{current.company || "Unnamed job"}</h3><p>{current.role || "No role"}</p></div>
              <dl><div><dt>Bidder</dt><dd>{names.get(current.bidder_id)}</dd></div><div><dt>Account</dt><dd>{current.account}</dd></div>
                <div><dt>Sent</dt><dd>{timeAgo(new Date(current.received_at * 1000), now)}</dd></div></dl>
              <div className="review-facts">
                {current.email && <span data-tone="good"><MailCheck size={14} aria-hidden="true" />Confirmation email received</span>}
                {current.page_host && current.job_host && current.page_host !== current.job_host && <span data-tone="check"><TriangleAlert size={14} aria-hidden="true" />Taken on {current.page_host}, job is on {current.job_host}</span>}
                {current.job_url && <a href={current.job_url} target="_blank" rel="noopener noreferrer"><ExternalLink size={14} aria-hidden="true" />Open job</a>}
                {onOpenJob && <button type="button" onClick={() => onOpenJob(current.tab_id, current.row_id)}>Show in sheet</button>}
              </div>
            </div>
            <Preview key={current.id} item={current} zoomed={zoomed} onZoom={setZoomed} onSeen={() => setSeen(current.id)} />
            <footer className="review-actions">
              <Button variant="ghost" size="icon" aria-label="Previous screenshot" title="Previous (K)" disabled={!position} onClick={() => move(-1)}><ArrowUp size={16} /></Button>
              <Button variant="ghost" size="icon" aria-label="Next screenshot" title="Next (J)" disabled={position >= items.length - 1} onClick={() => move(1)}><ArrowDown size={16} /></Button>
              <span className="review-place">{position + 1} of {items.length}</span>
              <Button variant="ghost" size="icon" aria-label={zoomed ? "Fit screenshot" : "Zoom in"} title={`${zoomed ? "Fit" : "Zoom in"} (Z)`} aria-pressed={zoomed} onClick={() => setZoomed(!zoomed)}>{zoomed ? <ZoomOut size={16} /> : <ZoomIn size={16} />}</Button>
              <Button variant="outline" onClick={() => void decide("reject")}><X size={15} aria-hidden="true" />Reject<kbd aria-hidden="true">R</kbd></Button>
              <Button disabled={seen !== current.id} onClick={() => void decide("accept")}><Check size={15} aria-hidden="true" />Approve<kbd aria-hidden="true">A</kbd></Button>
            </footer>
          </>}
      </section>
    </DialogContent>
  </Dialog>
}

function Preview({ item, zoomed, onZoom, onSeen }: { item: Item; zoomed: boolean; onZoom: (zoomed: boolean) => void; onSeen: () => void }) {
  const { data, error, refetch } = useQuery(image(item))
  const [url, setUrl] = useState("")
  const [aspect, setAspect] = useState(1)
  const [broken, setBroken] = useState(false)
  const area = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!data) return
    const next = URL.createObjectURL(data)
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [data])
  // Zoom in on the point that was clicked, so small text is one click away.
  const zoom = (event: { clientX: number; clientY: number; currentTarget: HTMLElement }) => {
    const box = event.currentTarget.getBoundingClientRect(), x = (event.clientX - box.left) / box.width, y = (event.clientY - box.top) / box.height
    onZoom(!zoomed)
    if (!zoomed) requestAnimationFrame(() => { const view = area.current; view?.scrollTo?.(x * view.scrollWidth - view.clientWidth / 2, y * view.scrollHeight - view.clientHeight / 2) })
  }
  const failed = broken ? "Could not display the screenshot." : error?.message
  return <div ref={area} className="sourcing-screenshot-image review-image" role="region" aria-label="Screenshot preview" tabIndex={0} data-zoomed={zoomed} style={{ "--screenshot-aspect": aspect } as CSSProperties}>
    {failed ? <div className="review-empty" role="alert"><p>{failed}</p><Button variant="outline" size="sm" onClick={() => { setBroken(false); void refetch() }}>Try again</Button></div>
      : url ? <img src={url} alt={`Application screenshot for ${item.company || "this job"}`} onClick={zoom} onError={() => setBroken(true)} onLoad={({ currentTarget }) => {
        if (currentTarget.naturalHeight) setAspect(currentTarget.naturalWidth / currentTarget.naturalHeight)
        onSeen()
      }} /> : <p className="review-empty" role="status"><LoaderCircle className="spin" size={18} aria-hidden="true" />Loading screenshot…</p>}
  </div>
}
