import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeft, ArrowUp, Bookmark, BookmarkCheck, CircleSlash, Compass, ExternalLink, EyeOff, Radar, RefreshCw, RotateCcw, SlidersHorizontal, X,
} from "lucide-react"
import { ApiError } from "@/lib/api"
import { readBrowserPreference, writeBrowserPreference } from "@/lib/browser-preferences"
import {
  activeFilterCount, ago, DEFAULT_FILTERS, discovery, EMPLOYMENT_LABELS, fullDate, isUnavailable, normalizeFilters, PROVIDER_LABELS,
  RANGE_LABELS, sanitizeDescription, SORT_LABELS, WORKPLACE_LABELS, type Filters, type Job, type JobDetail, type RangeToken,
  type SearchResult, type SortKey,
} from "@/lib/job-discovery"
import { ChipInput, MultiSelect } from "@/components/job-discovery-controls"
import { ManageSourcesDialog, SavedSearchesDialog } from "@/components/job-discovery-dialogs"
import { Button } from "@/components/ui/button"
import { useToast } from "@/components/common"
import "./job-discovery.css"

const PAGE_SIZE = 50
const FILTERS_KEY = "offerpath.job-discovery.filters"
const NEW_COUNT_INTERVAL = 60_000
/** One quick retry for blips; a down or disabled service shows its state at once. */
const retry = (count: number, error: Error) => count < 1 && !isUnavailable(error) && !(error instanceof ApiError && error.status < 500)

function storedFilters(): Filters {
  try { return normalizeFilters(JSON.parse(readBrowserPreference(FILTERS_KEY, "null"))) } catch { return DEFAULT_FILTERS }
}

function useNow(interval = 30_000) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), interval); return () => window.clearInterval(timer) }, [interval])
  return now
}

function Unavailable({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const disabled = error instanceof ApiError && error.status === 404
  return <div className="jd-unavailable" role="alert">
    <span className="jd-unavailable-mark" aria-hidden="true"><CircleSlash size={20} /></span>
    <h2>{disabled ? "Job Discovery is turned off" : "Job Discovery is unavailable right now"}</h2>
    <p>{disabled ? "An administrator turned this feature off." : "The Job Discovery service isn't responding. Everything else in OfferPath keeps working, and your saved jobs and searches are safe."}</p>
    {!disabled && <Button variant="outline" size="sm" onClick={onRetry}><RefreshCw size={14} />Try again</Button>}
  </div>
}

function StatusBadges({ job, now }: { job: Job; now: number }) {
  const fresh = !job.initial_import && !job.state.viewed && now / 1000 - job.first_seen_at < 86400
  return <>
    {fresh && <span className="jd-badge" data-kind="new">New</span>}
    {job.status === "closed" && <span className="jd-badge" data-kind="closed">Closed</span>}
    {job.status === "open" && job.reopened_at && <span className="jd-badge" data-kind="reopened">Reopened</span>}
    {job.state.applied && <span className="jd-badge" data-kind="applied" title={job.state.applied_source === "offerpath" ? "Found in your OfferPath links" : "Marked as applied"}>Applied</span>}
    {job.state.dismissed && <span className="jd-badge" data-kind="dismissed">Dismissed</span>}
  </>
}

function Details({ id, onClose, onState }: { id: number; onClose: () => void; onState: (job: JobDetail) => void }) {
  const query = useQuery({ queryKey: ["job-discovery", "job", id], queryFn: ({ signal }) => discovery.job(id, signal) })
  const toast = useToast()
  const client = useQueryClient()
  const change = useMutation({
    mutationFn: (changes: Parameters<typeof discovery.setState>[1]) => discovery.setState(id, changes),
    onSuccess: job => { client.setQueryData(["job-discovery", "job", id], job); onState(job) },
    onError: error => toast(error.message, "error"),
  })
  const description = useMemo(() => sanitizeDescription(query.data?.description_html || ""), [query.data?.description_html])
  const job = query.data
  return <aside className="jd-details" aria-label="Job details">
    <div className="jd-details-bar">
      <Button variant="ghost" size="sm" className="jd-details-back" onClick={onClose}><ArrowLeft size={14} />Results</Button>
      <Button variant="ghost" size="icon" className="jd-details-close" aria-label="Close details" onClick={onClose}><X size={16} /></Button>
    </div>
    {query.isPending ? <div className="jd-details-skeleton" role="status" aria-label="Loading job"><span /><span /><span /></div>
      : query.isError ? <p className="inline-error" role="alert">{query.error.message}</p>
      : job && <div className="jd-details-body">
        <p className="jd-details-company">{job.company}</p>
        <h2>{job.title}</h2>
        <div className="jd-details-meta">
          {job.location && <span>{job.location}</span>}
          <span>{WORKPLACE_LABELS[job.workplace]}</span>
          {job.employment_type !== "unknown" && <span>{EMPLOYMENT_LABELS[job.employment_type]}</span>}
          {job.department && <span>{job.department}</span>}
        </div>
        {job.compensation && <p className="jd-comp">{job.compensation}</p>}
        <div className="jd-details-actions">
          {job.apply_url && <a className="btn jd-apply" href={job.apply_url} target="_blank" rel="noopener noreferrer"><ExternalLink size={14} aria-hidden="true" />Open application</a>}
          <Button variant="outline" size="sm" aria-pressed={job.state.saved} disabled={change.isPending} onClick={() => change.mutate({ saved: !job.state.saved })}>
            {job.state.saved ? <BookmarkCheck size={14} /> : <Bookmark size={14} />}{job.state.saved ? "Saved" : "Save"}</Button>
          <Button variant="outline" size="sm" aria-pressed={job.state.applied} disabled={change.isPending || job.state.applied_source === "offerpath"}
            title={job.state.applied_source === "offerpath" ? "Found in your OfferPath links" : undefined} onClick={() => change.mutate({ applied: !job.state.applied })}>
            {job.state.applied ? "Applied" : "Mark applied"}</Button>
          <Button variant="ghost" size="sm" aria-pressed={job.state.dismissed} disabled={change.isPending} onClick={() => change.mutate({ dismissed: !job.state.dismissed })}>
            {job.state.dismissed ? <><RotateCcw size={14} />Restore</> : <><EyeOff size={14} />Dismiss</>}</Button>
        </div>
        <dl className="jd-dates">
          <div><dt>Published</dt><dd>{fullDate(job.published_at)}</dd></div>
          <div><dt>Discovered</dt><dd>{job.initial_import ? `${fullDate(job.first_seen_at)} (first import)` : fullDate(job.first_seen_at)}</dd></div>
          <div><dt>Last seen</dt><dd>{fullDate(job.last_seen_at)}</dd></div>
          <div><dt>Updated at source</dt><dd>{fullDate(job.source_updated_at)}</dd></div>
          {job.status === "closed" && <div><dt>Closed</dt><dd>{fullDate(job.closed_at)}</dd></div>}
          {job.reopened_at && <div><dt>Reopened</dt><dd>{fullDate(job.reopened_at)}</dd></div>}
          <div><dt>Source</dt><dd>{PROVIDER_LABELS[job.board.provider]} · {job.board.board_id}</dd></div>
        </dl>
        {description ? <div className="jd-description" dangerouslySetInnerHTML={{ __html: description }} />
          : <p className="jd-muted">The board didn't include a description. Open the application to read it.</p>}
      </div>}
  </aside>
}

export default function JobDiscoveryPage() {
  const client = useQueryClient()
  const toast = useToast()
  const now = useNow()
  const [filters, setFiltersState] = useState<Filters>(storedFilters)
  const [activeSearch, setActiveSearch] = useState<number | null>(null)
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<number | null>(null)
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [savedOpen, setSavedOpen] = useState(false)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const anchor = useRef<number | null>(null)
  const tableRef = useRef<HTMLDivElement>(null)

  const setFilters = useCallback((next: Filters, keepSearch = false) => {
    anchor.current = null
    setFiltersState(next)
    setPage(1)
    if (!keepSearch) setActiveSearch(null)
    writeBrowserPreference(FILTERS_KEY, JSON.stringify(next))
  }, [])
  const patch = (changes: Partial<Filters>) => setFilters({ ...filters, ...changes })

  const coverage = useQuery({ queryKey: ["job-discovery", "coverage"], queryFn: ({ signal }) => discovery.coverage(signal), refetchInterval: 60_000, retry })
  const boards = useQuery({ queryKey: ["job-discovery", "boards"], queryFn: ({ signal }) => discovery.boards(signal), retry })
  const searchKey = ["job-discovery", "search", filters, page] as const
  const search = useQuery({
    queryKey: searchKey,
    queryFn: async ({ signal }) => {
      const result = await discovery.search(filters, page, PAGE_SIZE, anchor.current, signal)
      anchor.current ??= result.as_of
      return result
    },
    placeholderData: keepPreviousData, retry,
  })
  const asOf = search.data?.as_of ?? null
  const fresh = useQuery({
    queryKey: ["job-discovery", "new-count", filters, asOf],
    queryFn: ({ signal }) => discovery.newCount(filters, asOf!, signal),
    enabled: asOf !== null && !search.isError, refetchInterval: NEW_COUNT_INTERVAL, refetchIntervalInBackground: false, retry: false,
  })

  const updateRow = useCallback((job: Job) => {
    client.setQueryData<SearchResult>(searchKey, old => old && { ...old, items: old.items.map(item => item.id === job.id ? { ...item, state: job.state } : item) })
  }, [client, filters, page]) // eslint-disable-line react-hooks/exhaustive-deps
  const rowState = useMutation({
    mutationFn: ({ id, changes }: { id: number; changes: Parameters<typeof discovery.setState>[1] }) => discovery.setState(id, changes),
    onSuccess: job => { updateRow(job); client.setQueryData(["job-discovery", "job", job.id], job) },
    onError: error => toast(error.message, "error"),
  })

  const open = (job: Job) => {
    setSelected(job.id)
    if (!job.state.viewed) rowState.mutate({ id: job.id, changes: { viewed: true } })
  }
  const showNew = () => {
    anchor.current = null
    setPage(1)
    void client.invalidateQueries({ queryKey: ["job-discovery", "search"] })
    tableRef.current?.scrollTo({ top: 0 })
  }
  const retryAll = () => { void client.invalidateQueries({ queryKey: ["job-discovery"] }) }
  const items = search.data?.items ?? []
  const total = search.data?.total ?? 0
  const unavailableError = [coverage.error, search.error].find(isUnavailable) ?? [coverage.error, search.error].find(error => error instanceof ApiError && error.status === 404)
  const canManage = boards.data?.can_manage ?? false
  const companyOptions = useMemo(() => (boards.data?.items ?? []).map(board => ({ value: board.id, label: board.company_name, hint: PROVIDER_LABELS[board.provider] })), [boards.data])
  const activeCount = activeFilterCount(filters)
  const cov = coverage.data
  const failing = (cov?.health.failing ?? 0) + (cov?.health.invalid ?? 0)
  const pending = cov?.health.pending ?? 0

  // Keyboard: j/k move through rows, Escape closes details.
  const onTableKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!items.length || (event.target as HTMLElement).closest("input,textarea,select")) return
    const index = items.findIndex(item => item.id === selected)
    if (event.key === "j" || event.key === "ArrowDown") { event.preventDefault(); const next = items[Math.min(items.length - 1, index + 1)]; if (next) open(next) }
    if (event.key === "k" || event.key === "ArrowUp") { event.preventDefault(); const next = items[Math.max(0, index - 1)]; if (next) open(next) }
    if (event.key === "Escape") setSelected(null)
  }
  useEffect(() => {
    if (selected === null) return
    tableRef.current?.querySelector<HTMLElement>(`[data-job="${selected}"]`)?.scrollIntoView({ block: "nearest" })
  }, [selected])

  const coverageLine = cov ? <>
    <span><strong>{cov.boards.toLocaleString()}</strong> {cov.boards === 1 ? "board" : "boards"}</span>
    <span><strong>{cov.open_jobs.toLocaleString()}</strong> open jobs</span>
    <span><strong>{cov.new_24h.toLocaleString()}</strong> new in 24h</span>
    <span>{cov.last_sync_at ? `Synced ${ago(cov.last_sync_at, now)}` : "Not synced yet"}</span>
    {pending > 0 && <span className="jd-cov-note">{pending} waiting for first sync</span>}
    {failing > 0 && <button type="button" className="jd-cov-warn" onClick={() => setSourcesOpen(true)}>{failing} failing</button>}
    {!cov.worker.alive && cov.boards > 0 && <span className="jd-cov-warn" title="Start the Job Discovery worker to keep results fresh.">Sync worker offline</span>}
  </> : coverage.isPending ? <span className="jd-muted">Loading coverage…</span> : null

  return <div className="page-wrap job-discovery-page" data-split={selected !== null}>
    <div className="page-heading jd-heading">
      <div>
        <h1><span className="page-heading-icon"><Radar size={18} aria-hidden="true" /></span>Job Discovery</h1>
        <p className="page-description jd-coverage" aria-live="polite">{coverageLine}</p>
      </div>
      <div className="heading-action jd-heading-actions">
        <Button variant="outline" size="sm" onClick={() => setSavedOpen(true)}><Bookmark size={14} />Saved searches</Button>
        <Button variant="outline" size="sm" onClick={() => setSourcesOpen(true)}><Compass size={14} />Manage sources</Button>
      </div>
    </div>

    {unavailableError ? <Unavailable error={unavailableError} onRetry={retryAll} /> : <>
      <section className="jd-toolbar" aria-label="Filters" data-open={filtersOpen}>
        <div className="jd-toolbar-keywords">
          <ChipInput label="Include" tone="include" values={filters.include} onChange={include => patch({ include })} placeholder="Title keywords, e.g. backend, C++" />
          <ChipInput label="Exclude" tone="exclude" values={filters.exclude} onChange={exclude => patch({ exclude })} placeholder="e.g. senior, intern" />
          <ChipInput label="Location" tone="neutral" max={20} values={filters.locations} onChange={locations => patch({ locations })} placeholder="e.g. New York, Remote US" />
          <Button variant="outline" size="sm" className="jd-filters-toggle" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
            <SlidersHorizontal size={14} />Filters{activeCount ? ` (${activeCount})` : ""}</Button>
        </div>
        <div className="jd-toolbar-filters">
          <div className="jd-time" role="group" aria-label="Time range">
            <select className="jd-select" aria-label="Time range" value={filters.range} onChange={event => patch({ range: event.target.value as RangeToken })}>
              {(Object.keys(RANGE_LABELS) as RangeToken[]).map(range => <option key={range} value={range}>{RANGE_LABELS[range]}</option>)}
            </select>
            <div className="jd-segmented" role="radiogroup" aria-label="Date used for the time range">
              {(["published", "discovered"] as const).map(field => <button key={field} type="button" role="radio" aria-checked={filters.time_field === field}
                title={field === "published" ? "When the employer published the job" : "When Job Discovery first found it"} onClick={() => patch({ time_field: field })}>
                {field === "published" ? "Published" : "Discovered"}</button>)}
            </div>
          </div>
          <MultiSelect label="Workplace" emptyLabel="Any" values={filters.workplace} onChange={workplace => patch({ workplace })}
            options={Object.entries(WORKPLACE_LABELS).map(([value, label]) => ({ value: value as Filters["workplace"][number], label }))} />
          <MultiSelect label="Type" emptyLabel="Any" values={filters.employment} onChange={employment => patch({ employment })}
            options={Object.entries(EMPLOYMENT_LABELS).map(([value, label]) => ({ value: value as Filters["employment"][number], label }))} />
          <MultiSelect label="Source" emptyLabel="All" values={filters.providers} onChange={providers => patch({ providers })}
            options={Object.entries(PROVIDER_LABELS).map(([value, label]) => ({ value: value as Filters["providers"][number], label }))} />
          <MultiSelect label="Companies" emptyLabel="All" searchable values={filters.companies} onChange={companies => patch({ companies })} options={companyOptions} />
          <div className="jd-toggles" role="group" aria-label="Visibility">
            {([["hide_applied", "Hide applied"], ["hide_dismissed", "Hide dismissed"], ["hide_closed", "Hide closed"], ["only_saved", "Saved only"]] as const).map(([key, label]) =>
              <label key={key} className="jd-toggle"><input type="checkbox" checked={filters[key]} onChange={event => patch({ [key]: event.target.checked })} />{label}</label>)}
          </div>
          {activeCount > 0 && <Button variant="ghost" size="sm" onClick={() => setFilters({ ...DEFAULT_FILTERS, sort: filters.sort })}>Clear filters</Button>}
        </div>
      </section>

      <div className="jd-body">
        <section className="jd-results" aria-label="Jobs">
          <div className="jd-results-bar">
            <span className="jd-count" aria-live="polite">{search.isPending ? "Loading jobs…" : `${total.toLocaleString()} ${total === 1 ? "job" : "jobs"}`}
              {search.isFetching && !search.isPending && <RefreshCw size={12} className="spin jd-fetching" aria-label="Updating" />}</span>
            {(fresh.data?.count ?? 0) > 0 && <button type="button" className="jd-new-pill" onClick={showNew}>
              <ArrowUp size={13} aria-hidden="true" />{fresh.data!.count.toLocaleString()} new {fresh.data!.count === 1 ? "job" : "jobs"} available</button>}
            <div className="jd-pager">
              <label className="jd-sort"><span className="sr-only">Sort by</span>
                <select className="jd-select" aria-label="Sort by" value={filters.sort} onChange={event => patch({ sort: event.target.value as SortKey })}>
                  {(Object.keys(SORT_LABELS) as SortKey[]).map(sort => <option key={sort} value={sort}>{SORT_LABELS[sort]}</option>)}
                </select>
              </label>
              {total > PAGE_SIZE && <>
              <span>{((page - 1) * PAGE_SIZE + 1).toLocaleString()}–{Math.min(total, page * PAGE_SIZE).toLocaleString()} of {total.toLocaleString()}</span>
              <Button variant="outline" size="sm" disabled={page === 1 || search.isFetching} onClick={() => { setPage(page - 1); tableRef.current?.scrollTo({ top: 0 }) }}>Previous</Button>
              <Button variant="outline" size="sm" disabled={page * PAGE_SIZE >= total || search.isFetching} onClick={() => { setPage(page + 1); tableRef.current?.scrollTo({ top: 0 }) }}>Next</Button>
              </>}
            </div>
          </div>
          {search.isError ? <p className="inline-error" role="alert">{search.error.message}<Button variant="outline" size="sm" onClick={() => void search.refetch()}>Try again</Button></p>
            : search.isPending ? <div className="jd-skeleton" role="status" aria-label="Loading jobs">{Array.from({ length: 8 }, (_, i) => <span key={i} />)}</div>
            : !items.length ? <div className="jd-empty">
              {cov && cov.boards === 0 ? <><h2>Start by adding job boards</h2><p>Track Greenhouse and Ashby boards, or find them in your existing OfferPath links.</p>
                {canManage && <Button size="sm" onClick={() => setSourcesOpen(true)}><Compass size={14} />Manage sources</Button>}</>
                : cov && cov.open_jobs === 0 ? <><h2>No jobs yet</h2><p>{pending ? `${pending} ${pending === 1 ? "board is" : "boards are"} waiting for their first sync.` : "Your boards have no open jobs right now."}</p></>
                : <><h2>No jobs match these filters</h2><p>Try fewer keywords or a wider time range.</p>
                  {activeCount > 0 && <Button variant="outline" size="sm" onClick={() => setFilters({ ...DEFAULT_FILTERS, sort: filters.sort })}>Clear filters</Button>}</>}
            </div>
            : <div className="jd-table-scroll" ref={tableRef} onKeyDown={onTableKey}>
              <table className="jd-table" aria-rowcount={total}>
                <thead><tr>
                  <th scope="col" className="jd-col-title">Role</th><th scope="col" className="jd-col-company">Company</th>
                  <th scope="col" className="jd-col-location">Location</th><th scope="col" className="jd-col-workplace">Workplace</th>
                  <th scope="col" className="jd-col-date">Published</th><th scope="col" className="jd-col-date">Discovered</th>
                  <th scope="col" className="jd-col-actions"><span className="sr-only">Actions</span></th>
                </tr></thead>
                <tbody>{items.map(job => <tr key={job.id} data-job={job.id} aria-selected={selected === job.id} data-viewed={job.state.viewed}
                  data-dismissed={job.state.dismissed} data-closed={job.status === "closed"} onClick={() => open(job)}>
                  <td className="jd-col-title">
                    <button type="button" className="jd-title-button" onClick={event => { event.stopPropagation(); open(job) }}>
                      {!job.state.viewed && <span className="jd-unread" aria-hidden="true" />}<span className="jd-title-text">{job.title}</span>{!job.state.viewed && <span className="sr-only"> (not viewed)</span>}
                    </button>
                    <span className="jd-row-sub"><span className="jd-sub-company">{job.company}</span>{[job.employment_type !== "unknown" ? EMPLOYMENT_LABELS[job.employment_type] : "", job.department].filter(Boolean).join(" · ")}<StatusBadges job={job} now={now} /></span>
                  </td>
                  <td className="jd-col-company"><span className="jd-ellipsis" title={job.company}>{job.company}</span></td>
                  <td className="jd-col-location"><span className="jd-ellipsis" title={job.location}>{job.location || "—"}</span></td>
                  <td className="jd-col-workplace"><span className="jd-workplace" data-workplace={job.workplace}>{WORKPLACE_LABELS[job.workplace]}</span></td>
                  <td className="jd-col-date" title={job.published_at ? fullDate(job.published_at) : "The board didn't provide a publication date"}>{ago(job.published_at, now)}</td>
                  <td className="jd-col-date" title={job.initial_import ? `First import · ${fullDate(job.first_seen_at)}` : fullDate(job.first_seen_at)}>
                    {job.initial_import ? <span className="jd-muted">First import</span> : ago(job.first_seen_at, now)}</td>
                  <td className="jd-col-actions" onClick={event => event.stopPropagation()}>
                    <button type="button" className="jd-icon-button" aria-pressed={job.state.saved} aria-label={job.state.saved ? `Unsave ${job.title}` : `Save ${job.title}`}
                      title={job.state.saved ? "Saved" : "Save"} onClick={() => rowState.mutate({ id: job.id, changes: { saved: !job.state.saved } })}>
                      {job.state.saved ? <BookmarkCheck size={15} /> : <Bookmark size={15} />}</button>
                    <button type="button" className="jd-icon-button" aria-pressed={job.state.dismissed} aria-label={job.state.dismissed ? `Restore ${job.title}` : `Dismiss ${job.title}`}
                      title={job.state.dismissed ? "Restore" : "Dismiss"} onClick={() => rowState.mutate({ id: job.id, changes: { dismissed: !job.state.dismissed } })}>
                      {job.state.dismissed ? <RotateCcw size={15} /> : <EyeOff size={15} />}</button>
                  </td>
                </tr>)}</tbody>
              </table>
            </div>}
        </section>
        {selected !== null && <div className="jd-scrim" aria-hidden="true" onClick={() => setSelected(null)} />}
        {selected !== null && <Details key={selected} id={selected} onClose={() => setSelected(null)} onState={updateRow} />}
      </div>
    </>}

    <ManageSourcesDialog open={sourcesOpen} onOpenChange={setSourcesOpen} canManage={canManage} />
    <SavedSearchesDialog open={savedOpen} onOpenChange={setSavedOpen} filters={filters} activeId={activeSearch}
      onApply={(id, saved) => { setFilters(normalizeFilters(saved), true); setActiveSearch(id) }} />
  </div>
}
