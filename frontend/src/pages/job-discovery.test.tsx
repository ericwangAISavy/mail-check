import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import { ToastProvider } from "@/components/common"
import JobDiscoveryPage from "./job-discovery"
import { sanitizeDescription, normalizeFilters } from "@/lib/job-discovery"

const NOW = Date.now() / 1000
const clients: QueryClient[] = []

const job = (id: number, title: string, extra: Record<string, unknown> = {}) => ({
  id, title, company: "Acme", board: { id: 1, provider: "greenhouse", board_id: "acme" }, location: "Remote - US", workplace: "remote",
  employment_type: "full_time", department: "Engineering", compensation: "", published_at: NOW - 3600, source_updated_at: NOW - 60,
  first_seen_at: NOW - 600, last_seen_at: NOW - 60, initial_import: false, status: "open", closed_at: null, reopened_at: null,
  state: { viewed: false, saved: false, dismissed: false, applied: false, applied_source: null }, ...extra,
})
const coverage = { boards: 12, health: { healthy: 10, failing: 2 }, providers: { greenhouse: 8, ashby: 4 }, open_jobs: 345, new_24h: 7,
  last_sync_at: NOW - 120, worker: { alive: true, last_beat_at: NOW }, bootstrap: null, server_time: NOW }

type Handler = (url: string, init: RequestInit) => unknown
function serve(overrides: Record<string, Handler> = {}) {
  const calls: { url: string; body: any; method: string }[] = []
  const routes: Record<string, Handler> = {
    "/coverage": () => coverage,
    "/boards": () => ({ items: [{ id: 1, provider: "greenhouse", board_id: "acme", company_name: "Acme", status: "active", health: "healthy", source: "manual", added_at: NOW, last_success_at: NOW - 120, last_attempt_at: NOW - 120, last_error: null, consecutive_failures: 0, next_sync_at: NOW + 3600, interval_seconds: 3600, open_jobs: 2, syncing: false }], can_manage: true }),
    "/jobs/search": () => ({ items: [job(1, "Backend Engineer"), job(2, "Frontend Engineer")], total: 2, page: 1, page_size: 50, as_of: NOW, server_time: NOW }),
    "/jobs/new-count": () => ({ count: 0 }),
    "/jobs/1": () => ({ ...job(1, "Backend Engineer"), description_html: '<p>Build APIs</p><img src=x onerror="alert(1)"><a href="javascript:alert(1)">bad</a>', job_url: "https://job-boards.greenhouse.io/acme/jobs/1", apply_url: "https://job-boards.greenhouse.io/acme/jobs/1" }),
    "/jobs/1/state": (_url, init) => ({ ...job(1, "Backend Engineer", { state: { viewed: true, saved: JSON.parse(String(init.body)).saved ?? false, dismissed: false, applied: false, applied_source: null } }), description_html: "<p>Build APIs</p>", job_url: "https://job-boards.greenhouse.io/acme/jobs/1", apply_url: "https://job-boards.greenhouse.io/acme/jobs/1" }),
    "/saved-searches": () => ({ items: [] }),
    ...overrides,
  }
  const fetch = vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = String(input)
    const path = url.replace("/api/v1/discovery", "").split("?")[0]
    calls.push({ url, method: init.method || "GET", body: init.body ? JSON.parse(String(init.body)) : null })
    const handler = routes[path]
    if (!handler) return new Response(JSON.stringify({ error: "missing" }), { status: 404, headers: { "content-type": "application/json" } })
    const value = handler(url, init)
    if (value instanceof Response) return value
    return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } })
  })
  vi.stubGlobal("fetch", fetch)
  return calls
}

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/job-discovery"]}><ToastProvider><JobDiscoveryPage /></ToastProvider></MemoryRouter></QueryClientProvider>)
}

beforeEach(() => {
  localStorage.clear()
  Element.prototype.scrollTo = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { cleanup(); clients.forEach(client => client.clear()); clients.length = 0; vi.restoreAllMocks(); vi.unstubAllGlobals() })

it("shows real coverage numbers and a dense results table", async () => {
  serve()
  mount()
  expect(await screen.findByText("Backend Engineer")).toBeTruthy()
  const heading = screen.getByRole("heading", { name: "Job Discovery" }).parentElement!
  expect(within(heading).getByText("12")).toBeTruthy()
  expect(within(heading).getByText("345")).toBeTruthy()
  expect(within(heading).getByText("7")).toBeTruthy()
  expect(screen.getByRole("button", { name: "2 failing" })).toBeTruthy()
  expect(screen.getByText("2 jobs")).toBeTruthy()
  expect(screen.getAllByText("New").length).toBe(2)
})

it("keyword chips drive server-side filters, exclusions included", async () => {
  const calls = serve()
  mount()
  await screen.findByText("Backend Engineer")
  const include = screen.getByLabelText("Include")
  fireEvent.change(include, { target: { value: "backend" } })
  fireEvent.keyDown(include, { key: "Enter" })
  const exclude = screen.getByLabelText("Exclude")
  fireEvent.change(exclude, { target: { value: "senior, intern," } })
  await waitFor(() => {
    const last = calls.filter(call => call.url.endsWith("/jobs/search")).at(-1)!
    expect(last.body.include).toEqual(["backend"])
    expect(last.body.exclude).toEqual(["senior", "intern"])
    expect(last.body.page).toBe(1)
  })
  fireEvent.click(screen.getByRole("button", { name: "Remove include backend" }))
  await waitFor(() => expect(calls.filter(call => call.url.endsWith("/jobs/search")).at(-1)!.body.include).toEqual([]))
  expect(JSON.parse(localStorage.getItem("offerpath.job-discovery.filters") || "{}").exclude).toEqual(["senior", "intern"])
})

it("announces new jobs without reordering the visible rows", async () => {
  let searches = 0
  serve({
    "/jobs/search": (_url, init) => {
      searches++
      const body = JSON.parse(String(init.body))
      const items = body.as_of ? [job(1, "Backend Engineer"), job(2, "Frontend Engineer")] : searches > 1
        ? [job(3, "Brand New Role"), job(1, "Backend Engineer"), job(2, "Frontend Engineer")] : [job(1, "Backend Engineer"), job(2, "Frontend Engineer")]
      return { items, total: items.length, page: 1, page_size: 50, as_of: NOW + searches, server_time: NOW }
    },
    "/jobs/new-count": () => ({ count: 1 }),
  })
  mount()
  const pill = await screen.findByRole("button", { name: /1 new job available/ })
  const rows = () => screen.getAllByRole("row").slice(1).map(row => row.querySelector(".jd-title-text")!.textContent)
  expect(rows()).toEqual(["Backend Engineer", "Frontend Engineer"])
  fireEvent.click(pill)
  await waitFor(() => expect(rows()[0]).toBe("Brand New Role"))
})

it("opens a split details panel with sanitised HTML and a new-tab application link", async () => {
  const calls = serve()
  mount()
  fireEvent.click(await screen.findByRole("button", { name: /^Backend Engineer/ }))
  const panel = await screen.findByRole("complementary", { name: "Job details" })
  await within(panel).findByText("Build APIs")
  expect(panel.querySelector("img")).toBeNull()
  expect(panel.innerHTML).not.toContain("javascript:")
  expect(panel.innerHTML).not.toContain("onerror")
  const apply = within(panel).getByRole("link", { name: /Open application/ })
  expect(apply.getAttribute("target")).toBe("_blank")
  expect(apply.getAttribute("rel")).toContain("noopener")
  await waitFor(() => expect(calls.some(call => call.url.endsWith("/jobs/1/state") && call.body.viewed === true)).toBe(true))
  fireEvent.click(within(panel).getByRole("button", { name: "Save" }))
  await waitFor(() => expect(calls.some(call => call.url.endsWith("/jobs/1/state") && call.body.saved === true)).toBe(true))
})

it("shows a feature-local unavailable state when the service is down", async () => {
  const down = () => new Response(JSON.stringify({ error: "Job Discovery is unavailable right now.", discovery_unavailable: true }), { status: 503, headers: { "content-type": "application/json" } })
  serve({ "/coverage": down, "/jobs/search": down, "/boards": down })
  mount()
  expect(await screen.findByRole("heading", { name: "Job Discovery is unavailable right now" })).toBeTruthy()
  expect(screen.getByText(/Everything else in OfferPath keeps working/)).toBeTruthy()
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy()
})

it("guides an empty workspace to add sources", async () => {
  serve({ "/coverage": () => ({ ...coverage, boards: 0, open_jobs: 0, new_24h: 0, health: {} }), "/jobs/search": () => ({ items: [], total: 0, page: 1, page_size: 50, as_of: NOW, server_time: NOW }) })
  mount()
  expect(await screen.findByRole("heading", { name: "Start by adding job boards" })).toBeTruthy()
  fireEvent.click(screen.getAllByRole("button", { name: /Manage sources/ }).at(-1)!)
  expect(await screen.findByRole("dialog", { name: "Manage sources" })).toBeTruthy()
  expect(screen.getByRole("tab", { name: "From OfferPath" })).toBeTruthy()
})

it("sanitizer and stored filters are defensive", () => {
  const html = sanitizeDescription('<p style="x" onclick="y">Hi <a href="https://e.test">link</a><script>bad()</script><iframe></iframe><custom>kept text</custom></p>')
  expect(html).toBe('<p>Hi <a href="https://e.test" target="_blank" rel="noopener noreferrer nofollow">link</a>kept text</p>')
  const filters = normalizeFilters({ range: "bogus" as never, workplace: ["remote", "moon"] as never, include: ["x"] })
  expect(filters.range).toBe("all")
  expect(filters.workplace).toEqual(["remote"])
  expect(filters.hide_closed).toBe(true)
})

it("the sidebar lists Job Discovery only for the owner while the gateway enables it", async () => {
  const { default: WorkspaceSidebar } = await import("@/components/workspace-sidebar")
  const props = { panelRef: { current: null }, canViewJobLinks: false, drawer: false, open: false, collapsed: false, pendingPath: null,
    actionable: 0, fresh: 0, onNavigate: () => undefined, onPreload: () => undefined, onToggle: () => undefined, onClose: () => undefined }
  const view = (admin: boolean, owner: boolean, discoveryEnabled: boolean) => {
    cleanup()
    render(<MemoryRouter><WorkspaceSidebar {...props} admin={admin} owner={owner} discoveryEnabled={discoveryEnabled} /></MemoryRouter>)
    return screen.queryByRole("link", { name: "Job Discovery" })
  }
  expect(view(true, true, true)?.getAttribute("href")).toBe("/job-discovery")
  expect(view(true, false, true)).toBeNull()
  expect(view(true, true, false)).toBeNull()
  expect(view(false, false, true)).toBeNull()
})
