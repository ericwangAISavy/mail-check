import { ApiError, request } from "@/lib/api"

/** Job Discovery talks to its own service through the gateway at /api/v1/discovery. */
export const DISCOVERY_API = "/api/v1/discovery"

export type Workplace = "remote" | "hybrid" | "onsite" | "unknown"
export type Employment = "full_time" | "part_time" | "contract" | "internship" | "temporary" | "unknown"
export type Provider = "greenhouse" | "ashby"
export type RangeToken = "24h" | "3d" | "7d" | "14d" | "30d" | "all"
export type SortKey = "newest" | "discovered" | "company" | "title"

export type Filters = {
  include: string[]
  exclude: string[]
  locations: string[]
  workplace: Workplace[]
  employment: Employment[]
  providers: Provider[]
  companies: number[]
  time_field: "published" | "discovered"
  range: RangeToken
  hide_applied: boolean
  hide_dismissed: boolean
  hide_closed: boolean
  only_saved: boolean
  sort: SortKey
}

export const DEFAULT_FILTERS: Filters = {
  include: [], exclude: [], locations: [], workplace: [], employment: [], providers: [], companies: [],
  time_field: "published", range: "all", hide_applied: true, hide_dismissed: true, hide_closed: true, only_saved: false, sort: "newest",
}

export type JobState = { viewed: boolean; saved: boolean; dismissed: boolean; applied: boolean; applied_source: "offerpath" | "marked" | null }
export type Job = {
  id: number; title: string; company: string
  board: { id: number; provider: Provider; board_id: string }
  location: string; workplace: Workplace; employment_type: Employment; department: string; compensation: string
  published_at: number | null; source_updated_at: number | null; first_seen_at: number; last_seen_at: number
  initial_import: boolean; status: "open" | "closed"; closed_at: number | null; reopened_at: number | null
  state: JobState
}
export type JobDetail = Job & { description_html: string; job_url: string; apply_url: string }
export type SearchResult = { items: Job[]; total: number; page: number; page_size: number; as_of: number; server_time: number }
export type BoardHealth = "healthy" | "pending" | "failing" | "stale" | "paused" | "invalid"
export type Board = {
  id: number; provider: Provider; board_id: string; company_name: string; status: string; health: BoardHealth
  source: string; added_at: number; last_success_at: number | null; last_attempt_at: number | null; last_error: string | null
  consecutive_failures: number; next_sync_at: number; interval_seconds: number; open_jobs: number; syncing: boolean
}
export type Coverage = {
  boards: number; health: Partial<Record<BoardHealth, number>>; providers: Record<Provider, number>
  open_jobs: number; new_24h: number; last_sync_at: number | null
  worker: { alive: boolean; last_beat_at: number | null }
  bootstrap: null | { ran_at: number; urls_seen: number; supported_urls: number; unsupported_urls: number; invalid_urls: number; boards_found: number; boards_added: number }
  server_time: number
}
export type ImportReport = {
  seen: number; supported: number; unsupported: number; invalid: number; boards_found: number; added: number
  already_tracked: number; applications_recorded: number; unsupported_hosts: Record<string, number>; invalid_examples: string[]
}
export type SavedSearch = { id: number; name: string; filters: Filters; created_at: number; updated_at: number }
export type Feature = { enabled: boolean; configured: boolean; disabled: boolean }

export const RANGE_LABELS: Record<RangeToken, string> = {
  "24h": "Last 24 hours", "3d": "Last 3 days", "7d": "Last 7 days", "14d": "Last 14 days", "30d": "Last 30 days", all: "Any time",
}
export const WORKPLACE_LABELS: Record<Workplace, string> = { remote: "Remote", hybrid: "Hybrid", onsite: "On-site", unknown: "Not stated" }
export const EMPLOYMENT_LABELS: Record<Employment, string> = {
  full_time: "Full-time", part_time: "Part-time", contract: "Contract", internship: "Internship", temporary: "Temporary", unknown: "Not stated",
}
export const PROVIDER_LABELS: Record<Provider, string> = { greenhouse: "Greenhouse", ashby: "Ashby" }
export const SORT_LABELS: Record<SortKey, string> = { newest: "Newest published", discovered: "Recently discovered", company: "Company", title: "Title" }
export const HEALTH_LABELS: Record<BoardHealth, string> = {
  healthy: "Healthy", pending: "Waiting for first sync", failing: "Failing", stale: "Stale", paused: "Paused", invalid: "Not found",
}

const api = <T,>(path: string, init?: RequestInit) => request<T>(`${DISCOVERY_API}${path}`, init)
const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) })

export const discovery = {
  feature: (signal?: AbortSignal) => api<Feature>("/feature", { signal }),
  coverage: (signal?: AbortSignal) => api<Coverage>("/coverage", { signal }),
  boards: (signal?: AbortSignal) => api<{ items: Board[]; can_manage: boolean }>("/boards", { signal }),
  addBoard: (url: string) => api<{ added: boolean; provider: Provider; board_id: string }>("/boards", json("POST", { url })),
  importBoards: (text: string, format: "text" | "csv") => api<ImportReport>("/boards/import", json("POST", { text, format })),
  bootstrap: (urls: string[]) => api<ImportReport>("/bootstrap", json("POST", { urls })),
  removeBoard: (id: number) => api<{ removed: boolean }>(`/boards/${id}`, { method: "DELETE" }),
  syncBoard: (id: number) => api<{ result: "queued" | "syncing" | "too_soon" }>(`/boards/${id}/sync`, { method: "POST" }),
  search: (filters: Filters, page: number, pageSize: number, asOf: number | null, signal?: AbortSignal) =>
    api<SearchResult>("/jobs/search", { ...json("POST", { ...filters, page, page_size: pageSize, as_of: asOf }), signal }),
  newCount: (filters: Filters, since: number, signal?: AbortSignal) =>
    api<{ count: number }>("/jobs/new-count", { ...json("POST", { ...filters, new_since: since }), signal }),
  job: (id: number, signal?: AbortSignal) => api<JobDetail>(`/jobs/${id}`, { signal }),
  setState: (id: number, changes: Partial<Record<"viewed" | "saved" | "dismissed" | "applied", boolean>>) =>
    api<JobDetail>(`/jobs/${id}/state`, json("PUT", changes)),
  savedSearches: (signal?: AbortSignal) => api<{ items: SavedSearch[] }>("/saved-searches", { signal }),
  saveSearch: (name: string, filters: Filters) => api<SavedSearch>("/saved-searches", json("POST", { name, filters })),
  updateSearch: (id: number, name: string, filters: Filters) => api<SavedSearch>(`/saved-searches/${id}`, json("PUT", { name, filters })),
  deleteSearch: (id: number) => api<{ removed: boolean }>(`/saved-searches/${id}`, { method: "DELETE" }),
}

/** Service down, unreachable or misconfigured: shown as a feature-local state, never a page crash. */
export function isUnavailable(error: unknown) {
  return error instanceof ApiError && (error.status >= 500 || error.status === 0)
}

/** Keep a saved or stored filter object within today's shape, so old entries never break the page. */
export function normalizeFilters(value: Partial<Filters> | null | undefined): Filters {
  const v = value || {}
  const list = <T,>(items: unknown, allowed?: readonly T[]) => Array.isArray(items) ? items.filter(item => !allowed || allowed.includes(item as T)) as T[] : []
  return {
    include: list<string>(v.include).filter(item => typeof item === "string"),
    exclude: list<string>(v.exclude).filter(item => typeof item === "string"),
    locations: list<string>(v.locations).filter(item => typeof item === "string"),
    workplace: list(v.workplace, Object.keys(WORKPLACE_LABELS) as Workplace[]),
    employment: list(v.employment, Object.keys(EMPLOYMENT_LABELS) as Employment[]),
    providers: list(v.providers, Object.keys(PROVIDER_LABELS) as Provider[]),
    companies: list<number>(v.companies).filter(item => Number.isInteger(item)),
    time_field: v.time_field === "discovered" ? "discovered" : "published",
    range: (v.range && v.range in RANGE_LABELS ? v.range : "all") as RangeToken,
    hide_applied: v.hide_applied ?? true,
    hide_dismissed: v.hide_dismissed ?? true,
    hide_closed: v.hide_closed ?? true,
    only_saved: v.only_saved ?? false,
    sort: (v.sort && v.sort in SORT_LABELS ? v.sort : "newest") as SortKey,
  }
}

export function activeFilterCount(filters: Filters) {
  return filters.include.length + filters.exclude.length + filters.locations.length + filters.workplace.length + filters.employment.length
    + filters.providers.length + filters.companies.length + (filters.range !== "all" ? 1 : 0) + (filters.only_saved ? 1 : 0)
    + (!filters.hide_applied ? 1 : 0) + (!filters.hide_dismissed ? 1 : 0) + (!filters.hide_closed ? 1 : 0)
}

export function ago(seconds: number | null | undefined, nowMs: number) {
  if (!seconds) return "—"
  const diff = Math.max(0, nowMs / 1000 - seconds)
  if (diff < 60) return "just now"
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  if (diff < 30 * 86400) return `${Math.floor(diff / 86400)}d ago`
  return new Date(seconds * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
}

export function fullDate(seconds: number | null | undefined) {
  if (!seconds) return "Not provided"
  return new Date(seconds * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

export function until(seconds: number, nowMs: number) {
  const diff = seconds - nowMs / 1000
  if (diff <= 60) return "retrying now"
  if (diff < 3600) return `retry in ${Math.round(diff / 60)} min`
  if (diff < 86400) return `retry in ${Math.round(diff / 3600)} h`
  return `retry ${new Date(seconds * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`
}

export function every(seconds: number) {
  if (seconds < 3600) return `every ${Math.round(seconds / 60)} min`
  const hours = Math.round(seconds / 3600)
  return `every ${hours} ${hours === 1 ? "hour" : "hours"}`
}

const ALLOWED = new Set(["A", "B", "BLOCKQUOTE", "BR", "CODE", "DIV", "EM", "H1", "H2", "H3", "H4", "H5", "H6", "HR", "I", "LI", "OL", "P", "PRE", "SPAN", "STRONG", "SUB", "SUP", "TABLE", "TBODY", "TD", "TH", "THEAD", "TR", "U", "UL"])

/** Second line of defence: the service already sanitises descriptions with nh3. */
export function sanitizeDescription(html: string): string {
  if (!html) return ""
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, "text/html")
  const root = doc.body.firstElementChild
  if (!root) return ""
  const walk = (node: Element) => {
    for (const child of Array.from(node.children)) {
      if (!ALLOWED.has(child.tagName)) {
        if (["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "TEMPLATE", "NOSCRIPT", "SVG", "MATH", "FORM", "INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(child.tagName)) child.remove()
        else { walk(child); child.replaceWith(...Array.from(child.childNodes)) }
        continue
      }
      for (const attribute of Array.from(child.attributes)) {
        const keep = child.tagName === "A" && attribute.name === "href" && /^(https?:|mailto:)/i.test(attribute.value.trim())
          || ((child.tagName === "TD" || child.tagName === "TH") && (attribute.name === "colspan" || attribute.name === "rowspan"))
        if (!keep) child.removeAttribute(attribute.name)
      }
      if (child.tagName === "A") { child.setAttribute("target", "_blank"); child.setAttribute("rel", "noopener noreferrer nofollow") }
      walk(child)
    }
  }
  walk(root)
  return root.innerHTML
}

/** Pull every link from the workspace's existing OfferPath Job links (read-only, through its normal API). */
export async function collectOfferPathLinks(onProgress?: (count: number) => void, maxPages = 40): Promise<string[]> {
  const links: string[] = []
  let cursor = ""
  for (let page = 0; page < maxPages; page++) {
    const params = new URLSearchParams({ q: "", cursor, start_date: "", end_date: "", limit: "500", exclude_my_links: "false", exclude_one_page: "false", only_one_page: "false" })
    const result = await request<{ items: { link: string }[]; next_cursor: string | null }>(`/api/job-links?${params}`)
    for (const item of result.items) if (item.link) links.push(item.link)
    onProgress?.(links.length)
    if (!result.next_cursor) break
    cursor = result.next_cursor
  }
  return links
}
