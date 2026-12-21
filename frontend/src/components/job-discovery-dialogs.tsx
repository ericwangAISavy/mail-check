import { useRef, useState, type FormEvent } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Bookmark, Database, FileUp, Link2, LoaderCircle, RefreshCw, Trash2 } from "lucide-react"
import { ApiError } from "@/lib/api"
import {
  ago, collectOfferPathLinks, discovery, every, until, HEALTH_LABELS, PROVIDER_LABELS, RANGE_LABELS, type Board, type Filters, type ImportReport,
} from "@/lib/job-discovery"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { useToast } from "@/components/common"

type Tab = "sources" | "add" | "import" | "offerpath"

function Report({ report }: { report: ImportReport }) {
  const hosts = Object.entries(report.unsupported_hosts)
  return <div className="jd-report" role="status">
    <p><strong>{report.added.toLocaleString()}</strong> new {report.added === 1 ? "board" : "boards"} added
      {report.already_tracked ? `, ${report.already_tracked.toLocaleString()} already tracked` : ""}.</p>
    <dl>
      <div><dt>Links read</dt><dd>{report.seen.toLocaleString()}</dd></div>
      <div><dt>Greenhouse or Ashby</dt><dd>{report.supported.toLocaleString()}</dd></div>
      <div><dt>Other sites (not supported)</dt><dd>{report.unsupported.toLocaleString()}</dd></div>
      <div><dt>Not valid links</dt><dd>{report.invalid.toLocaleString()}</dd></div>
      {report.applications_recorded > 0 && <div><dt>Applied jobs recognised</dt><dd>{report.applications_recorded.toLocaleString()}</dd></div>}
    </dl>
    {hosts.length > 0 && <p className="jd-muted">Most common unsupported sites: {hosts.slice(0, 5).map(([host, count]) => `${host} (${count})`).join(", ")}</p>}
    {report.invalid_examples.length > 0 && <p className="jd-muted">Examples not recognised: {report.invalid_examples.slice(0, 3).join(" · ")}</p>}
  </div>
}

function BoardRow({ board, now }: { board: Board; now: number }) {
  const client = useQueryClient()
  const toast = useToast()
  const refresh = () => { void client.invalidateQueries({ queryKey: ["job-discovery"] }) }
  const sync = useMutation({
    mutationFn: () => discovery.syncBoard(board.id),
    onSuccess: ({ result }) => { toast(result === "queued" ? "Sync queued. The worker picks it up within seconds." : result === "syncing" ? "Already syncing." : "Synced less than a minute ago. Try again shortly.", result === "queued" ? "success" : "info"); refresh() },
    onError: error => toast(error.message, "error"),
  })
  const remove = useMutation({
    mutationFn: () => discovery.removeBoard(board.id),
    onSuccess: () => { toast(`Stopped tracking ${board.company_name}.`, "success"); refresh() },
    onError: error => toast(error.message, "error"),
  })
  const health = board.syncing ? "syncing" : board.health
  return <tr>
    <td><div className="jd-board-name"><strong>{board.company_name}</strong><span>{PROVIDER_LABELS[board.provider]} · {board.board_id}</span></div></td>
    <td><span className="jd-health" data-health={health}>{board.syncing ? "Syncing" : HEALTH_LABELS[board.health]}</span>
      {board.last_error && board.health !== "healthy" && <span className="jd-board-error" title={board.last_error}>{board.last_error}</span>}</td>
    <td className="jd-num">{board.open_jobs.toLocaleString()}</td>
    <td><span title={board.last_success_at ? new Date(board.last_success_at * 1000).toLocaleString() : undefined}>{board.last_success_at ? ago(board.last_success_at, now) : "Never"}</span>
      <span className="jd-muted jd-block">{board.consecutive_failures ? until(board.next_sync_at, now) : every(board.interval_seconds)}</span></td>
    <td className="jd-row-actions">
      <Button size="sm" variant="ghost" aria-label={`Sync ${board.company_name} now`} title="Sync now" disabled={sync.isPending || board.syncing} onClick={() => sync.mutate()}><RefreshCw size={14} /></Button>
      <Button size="sm" variant="ghost" aria-label={`Stop tracking ${board.company_name}`} title="Stop tracking" disabled={remove.isPending}
        onClick={() => { if (window.confirm(`Stop tracking ${board.company_name}? Its jobs leave your Job Discovery results.`)) remove.mutate() }}><Trash2 size={14} /></Button>
    </td>
  </tr>
}

export function ManageSourcesDialog({ open, onOpenChange, canManage }: { open: boolean; onOpenChange: (open: boolean) => void; canManage: boolean }) {
  const [tab, setTab] = useState<Tab>("sources")
  const [url, setUrl] = useState("")
  const [text, setText] = useState("")
  const [format, setFormat] = useState<"text" | "csv">("text")
  const [report, setReport] = useState<ImportReport | null>(null)
  const [filter, setFilter] = useState("")
  const [progress, setProgress] = useState<number | null>(null)
  const file = useRef<HTMLInputElement>(null)
  const client = useQueryClient()
  const toast = useToast()
  const boards = useQuery({ queryKey: ["job-discovery", "boards"], queryFn: ({ signal }) => discovery.boards(signal), enabled: open, refetchInterval: open ? 10_000 : false })
  const refresh = () => { void client.invalidateQueries({ queryKey: ["job-discovery"] }) }
  const add = useMutation({
    mutationFn: () => discovery.addBoard(url.trim()),
    onSuccess: result => { toast(result.added ? `Tracking ${result.board_id}. The first sync starts shortly.` : `${result.board_id} is already tracked.`, "success"); setUrl(""); refresh() },
    onError: error => toast(error.message, "error"),
  })
  const importer = useMutation({
    mutationFn: () => discovery.importBoards(text, format),
    onSuccess: result => { setReport(result); refresh() },
    onError: error => toast(error.message, "error"),
  })
  const bootstrap = useMutation({
    mutationFn: async () => {
      setProgress(0)
      try {
        const links = await collectOfferPathLinks(setProgress)
        return await discovery.bootstrap(links)
      } finally { setProgress(null) }
    },
    onSuccess: result => { setReport(result); refresh() },
    onError: error => toast(error instanceof ApiError && error.status === 403
      ? "Reading OfferPath's Job links needs Job links access. Ask the owner to grant it, then try again." : error.message, "error"),
  })
  const items = boards.data?.items ?? []
  const shown = filter ? items.filter(board => `${board.company_name} ${board.board_id}`.toLowerCase().includes(filter.toLowerCase())) : items
  const now = Date.now()
  const switchTab = (next: Tab) => { setTab(next); setReport(null) }
  const submitUrl = (event: FormEvent) => { event.preventDefault(); if (url.trim()) add.mutate() }
  const readFile = async (picked: File | undefined) => {
    if (!picked) return
    if (picked.size > 1_000_000) { toast("Choose a file under 1 MB.", "error"); return }
    setText(await picked.text())
    setFormat(picked.name.toLowerCase().endsWith(".csv") ? "csv" : "text")
  }
  const tabs: [Tab, string][] = canManage ? [["sources", `Sources (${items.length})`], ["add", "Add board"], ["import", "Bulk import"], ["offerpath", "From OfferPath"]] : [["sources", `Sources (${items.length})`]]

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="jd-dialog jd-dialog-wide">
      <DialogHeader>
        <DialogTitle>Manage sources</DialogTitle>
        <DialogDescription>Job Discovery tracks public Greenhouse and Ashby job boards. Other job sites are not supported.</DialogDescription>
      </DialogHeader>
      <div className="jd-tabs" role="tablist" aria-label="Source tools">
        {tabs.map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={tab === id} className="jd-tab" onClick={() => switchTab(id)}>{label}</button>)}
      </div>

      {tab === "sources" && <div role="tabpanel" className="jd-tabpanel">
        {items.length > 8 && <input className="jd-input" placeholder="Filter boards" aria-label="Filter boards" value={filter} onChange={event => setFilter(event.target.value)} />}
        {boards.isPending ? <p className="jd-muted" role="status"><LoaderCircle className="spin" size={14} /> Loading sources…</p>
          : boards.isError ? <p className="inline-error" role="alert">{boards.error.message}</p>
          : !items.length ? <div className="jd-empty-small"><Database size={18} aria-hidden="true" /><p>No boards tracked yet.</p>{canManage && <Button size="sm" onClick={() => switchTab("offerpath")}>Find boards in OfferPath links</Button>}</div>
          : <div className="jd-sources-scroll"><table className="jd-sources">
            <thead><tr><th scope="col">Company</th><th scope="col">Status</th><th scope="col" className="jd-num">Open jobs</th><th scope="col">Last sync</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{shown.map(board => canManage ? <BoardRow key={board.id} board={board} now={now} /> : <tr key={board.id}>
              <td><div className="jd-board-name"><strong>{board.company_name}</strong><span>{PROVIDER_LABELS[board.provider]} · {board.board_id}</span></div></td>
              <td><span className="jd-health" data-health={board.health}>{HEALTH_LABELS[board.health]}</span></td>
              <td className="jd-num">{board.open_jobs}</td><td>{ago(board.last_success_at, now)}</td><td /></tr>)}</tbody>
          </table></div>}
      </div>}

      {tab === "add" && <form role="tabpanel" className="jd-tabpanel" onSubmit={submitUrl}>
        <label className="jd-field"><span>Board or job URL</span>
          <input className="jd-input" value={url} onChange={event => setUrl(event.target.value)} maxLength={2000} autoFocus
            placeholder="https://job-boards.greenhouse.io/acme or https://jobs.ashbyhq.com/acme" />
        </label>
        <p className="jd-muted">Accepts boards.greenhouse.io, job-boards.greenhouse.io and jobs.ashbyhq.com links, or shorthand such as <code>greenhouse:acme</code>. Board names keep their exact capitalisation.</p>
        <div className="jd-dialog-actions"><Button type="submit" disabled={!url.trim() || add.isPending}><Link2 size={14} />{add.isPending ? "Adding…" : "Add board"}</Button></div>
      </form>}

      {tab === "import" && <div role="tabpanel" className="jd-tabpanel">
        <label className="jd-field"><span>Paste links, one per line, or CSV content</span>
          <textarea className="jd-input jd-textarea" value={text} onChange={event => setText(event.target.value)} rows={8} maxLength={1_000_000}
            placeholder={"https://boards.greenhouse.io/acme\nhttps://jobs.ashbyhq.com/example\nashby:another"} />
        </label>
        <div className="jd-import-row">
          <div className="jd-segmented" role="radiogroup" aria-label="Import format">
            {(["text", "csv"] as const).map(value => <button key={value} type="button" role="radio" aria-checked={format === value} onClick={() => setFormat(value)}>{value === "text" ? "Text / URLs" : "CSV"}</button>)}
          </div>
          <input ref={file} type="file" accept=".csv,.txt,text/csv,text/plain" hidden onChange={event => { void readFile(event.target.files?.[0]); event.target.value = "" }} />
          <Button type="button" variant="outline" size="sm" onClick={() => file.current?.click()}><FileUp size={14} />Choose file</Button>
          <Button type="button" className="jd-push" disabled={!text.trim() || importer.isPending} onClick={() => importer.mutate()}>{importer.isPending ? "Importing…" : "Import boards"}</Button>
        </div>
        {report && <Report report={report} />}
      </div>}

      {tab === "offerpath" && <div role="tabpanel" className="jd-tabpanel">
        <p>Reads this workspace's existing Job links (read-only, through OfferPath's own Job links API) and starts tracking every Greenhouse and Ashby board they point to. Jobs you already applied to through those links are recognised and hidden as applied.</p>
        <p className="jd-muted">Links to other job sites are counted but cannot be tracked. Nothing in OfferPath is changed.</p>
        <div className="jd-dialog-actions">
          <Button disabled={bootstrap.isPending} onClick={() => bootstrap.mutate()}>
            {bootstrap.isPending ? <><LoaderCircle className="spin" size={14} />{progress ? `Reading links… ${progress.toLocaleString()}` : "Reading links…"}</> : "Find boards in OfferPath links"}
          </Button>
        </div>
        {report && <Report report={report} />}
      </div>}
    </DialogContent>
  </Dialog>
}

export function SavedSearchesDialog({ open, onOpenChange, filters, onApply, activeId }: {
  open: boolean; onOpenChange: (open: boolean) => void; filters: Filters; onApply: (id: number, filters: Filters) => void; activeId: number | null
}) {
  const [name, setName] = useState("")
  const client = useQueryClient()
  const toast = useToast()
  const saved = useQuery({ queryKey: ["job-discovery", "saved"], queryFn: ({ signal }) => discovery.savedSearches(signal), enabled: open })
  const refresh = () => { void client.invalidateQueries({ queryKey: ["job-discovery", "saved"] }) }
  const create = useMutation({
    mutationFn: () => discovery.saveSearch(name.trim(), filters),
    onSuccess: search => { toast(`Saved “${search.name}”.`, "success"); setName(""); refresh(); onApply(search.id, search.filters) },
    onError: error => toast(error.message, "error"),
  })
  const update = useMutation({
    mutationFn: (search: { id: number; name: string }) => discovery.updateSearch(search.id, search.name, filters),
    onSuccess: search => { toast(`Updated “${search.name}”.`, "success"); refresh() },
    onError: error => toast(error.message, "error"),
  })
  const remove = useMutation({
    mutationFn: (id: number) => discovery.deleteSearch(id),
    onSuccess: () => refresh(),
    onError: error => toast(error.message, "error"),
  })
  const describe = (f: Filters) => [
    f.include.length ? `+ ${f.include.join(", ")}` : "", f.exclude.length ? `− ${f.exclude.join(", ")}` : "",
    f.range !== "all" ? `${RANGE_LABELS[f.range]} (${f.time_field})` : "", f.locations.join(", "),
  ].filter(Boolean).join(" · ") || "All jobs"
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="jd-dialog">
      <DialogHeader>
        <DialogTitle>Saved searches</DialogTitle>
        <DialogDescription>Only you see your saved searches. Time ranges stay relative: “Last 7 days” always means the last 7 days.</DialogDescription>
      </DialogHeader>
      <form className="jd-save-row" onSubmit={event => { event.preventDefault(); if (name.trim()) create.mutate() }}>
        <input className="jd-input" aria-label="Saved search name" placeholder="Name this search" value={name} maxLength={80} onChange={event => setName(event.target.value)} />
        <Button type="submit" disabled={!name.trim() || create.isPending}><Bookmark size={14} />Save current</Button>
      </form>
      {saved.isPending ? <p className="jd-muted" role="status">Loading…</p> : saved.isError ? <p className="inline-error" role="alert">{saved.error.message}</p>
        : !saved.data.items.length ? <p className="jd-muted">No saved searches yet.</p>
        : <ul className="jd-saved-list">{saved.data.items.map(search => <li key={search.id} data-active={search.id === activeId}>
          <button type="button" className="jd-saved-apply" onClick={() => { onApply(search.id, search.filters); onOpenChange(false) }}>
            <strong>{search.name}</strong><span>{describe(search.filters)}</span>
          </button>
          <Button size="sm" variant="ghost" title="Replace with the current filters" disabled={update.isPending} onClick={() => update.mutate(search)}>Update</Button>
          <Button size="sm" variant="ghost" aria-label={`Delete ${search.name}`} disabled={remove.isPending} onClick={() => remove.mutate(search.id)}><Trash2 size={14} /></Button>
        </li>)}</ul>}
    </DialogContent>
  </Dialog>
}
