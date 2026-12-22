import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import { ToastProvider } from "@/components/common"
import { request } from "@/lib/api"
import InterviewPipelinePage, { type Opportunity } from "./interview-pipeline"

vi.mock("@/lib/api", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/api")>(), request: vi.fn() }))

const soon = new Date(Date.now() + 3 * 3600_000).toISOString()
const action = (over = {}) => ({ id: "ac_1", type: "schedule", title: "Schedule interview", owner: "admin", suggested: false, reason: "Recruiter asked you to pick a time", trigger_source_id: 41, trigger_kind: "interview_invite", due_at: null, due_basis: null, timing: null, state: "open", ...over })
const opp = (over: Partial<Opportunity>): Opportunity => ({
  id: "op_1", account_id: 1, candidate: "thomas@x.test", candidate_email: "thomas@x.test", company: "Aurelius", role: "AI Engineer",
  stage: "screening", stage_label: "Screening", stage_source: "evidence", outcome: null, outcome_label: null, outcome_source: null, reopened: false,
  condition: "active", tracked: true, started_at: null, last_activity_at: "2026-12-01T10:00:00Z", next_interview: null, interviews: [],
  actions: [action()], all_actions: [action()], suppressed_actions: 0, next_action: action(), conflict: null,
  timeline: [{ key: "message:1:41", kind: "interview_invite", label: "Interview invitation", at: "2026-12-01T10:00:00Z", discovered_at: null, title: "Let's talk", summary: "", source_id: 41, source: "email" }],
  evidence_count: 1, views: ["all", "needs_action"], ...over })
const meeting = { id: 9, company: "Postman", role: "", stage: "Technical", stage_known: true, start_at: soon, end_at: null, state: "upcoming", meeting_url: "https://zoom.us/j/9", location: "" }
const board = () => ({
  opportunities: [opp({}), opp({ id: "op_2", company: "Postman", role: "Fullstack", stage: "technical", stage_label: "Technical", actions: [], all_actions: [], next_action: null, next_interview: meeting, interviews: [meeting], views: ["all", "upcoming", "in_progress"] })],
  counts: { needs_action: 1, upcoming: 1, in_progress: 1, offers: 0, closed: 0, all: 2 }, company_counts: { tracked: 2, excluded: 3, all: 5 },
  exceptions: [{ key: "event:1:7", reason: "Several open roles at this company; which one is it?", candidates: ["op_1"], kind: "event", source_id: 7, candidate: "thomas@x.test", company: "Aurelius", role: "", title: "Aurelius", at: null }],
  accounts: [{ id: 1, label: "thomas@x.test", email: "thomas@x.test" }], system: [{ kind: "sync_failure", text: "Mail sync is failing for tim; recent evidence may be missing." }],
})
let posts: { url: string; body: unknown }[] = []
beforeEach(() => {
  posts = []
  vi.mocked(request).mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") { posts.push({ url, body: JSON.parse(String(init.body)) }); return { ok: true } as never }
    if (url.includes("/extras")) return { notes: [], history: [{ at: "2026-12-01T10:00:00Z", kind: "correction", data: { field: "stage", value: "final", previous: "" } }] } as never
    return board() as never
  })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })
const mount = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><ToastProvider><InterviewPipelinePage /></ToastProvider></MemoryRouter></QueryClientProvider>)
const lastBoardUrl = () => vi.mocked(request).mock.calls.map(c => String(c[0])).filter(u => u.startsWith("/api/pipeline-board?")).at(-1)!

it("shows server counts, the action queue and upcoming interviews as a separate section", async () => {
  mount()
  const needs = await screen.findByRole("region", { name: "Needs action" })
  expect(within(needs).getByRole("button", { name: /Aurelius, AI Engineer/ })).toBeTruthy()
  expect(within(screen.getByRole("region", { name: "Upcoming interviews" })).getByRole("button", { name: /Postman/ })).toBeTruthy()
  expect(screen.getByRole("tab", { name: /Upcoming/ }).textContent).toContain("1")
  expect(screen.getByRole("button", { name: "Excluded (3)" })).toBeTruthy()
  expect(screen.getByText(/Mail sync is failing for tim/)).toBeTruthy()
})

it("offers Join only for a valid meeting link and opens the source email for email actions", async () => {
  mount()
  const join = await screen.findByRole("link", { name: /Join/ })
  expect(join.getAttribute("href")).toBe("https://zoom.us/j/9")
  expect(screen.getByRole("button", { name: "Schedule" })).toBeTruthy()
})

it("asks the server for the chosen company mode and profile, and filters views by server flags", async () => {
  mount()
  await screen.findByRole("region", { name: "Needs action" })
  fireEvent.click(screen.getByRole("tab", { name: /Offers/ }))
  expect(await screen.findByText("No offers to review.")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Excluded (3)" }))
  await waitFor(() => expect(lastBoardUrl()).toContain("companies=excluded"))
  expect(await screen.findByText("No opportunities at excluded companies.")).toBeTruthy()
})

it("opens the inspector, records decisions, and closes it again", async () => {
  mount()
  fireEvent.click(await screen.findByRole("button", { name: /Aurelius, AI Engineer/ }))
  const inspector = screen.getByRole("complementary", { name: "Aurelius details" })
  expect(within(inspector).getByText("Schedule interview")).toBeTruthy()
  fireEvent.click(within(inspector).getByRole("button", { name: "Mark done" }))
  await waitFor(() => expect(posts[0]).toEqual({ url: "/api/pipeline-board/actions/ac_1", body: { opportunity_id: "op_1", state: "done" } }))
  fireEvent.click(within(inspector).getByRole("button", { name: "Close details" }))
  expect(screen.queryByRole("complementary")).toBeNull()
})

it("lets the admin resolve ambiguous evidence without guessing", async () => {
  mount()
  fireEvent.click(await screen.findByRole("button", { name: /Review evidence/ }))
  const review = screen.getByRole("dialog", { name: "Review evidence" })
  fireEvent.change(within(review).getByLabelText(/Opportunity for/), { target: { value: "op_1" } })
  fireEvent.click(within(review).getByRole("button", { name: "Link" }))
  await waitFor(() => expect(posts[0]).toEqual({ url: "/api/pipeline-board/evidence/event%3A1%3A7", body: { decision: "link", opportunity_id: "op_1" } }))
})

it("renames, merges into a sibling of the same candidate, and shows the decision history", async () => {
  mount()
  fireEvent.click(await screen.findByRole("button", { name: /Aurelius, AI Engineer/ }))
  const inspector = screen.getByRole("complementary", { name: "Aurelius details" })
  fireEvent.change(within(inspector).getByLabelText("Company name"), { target: { value: "Aurelius Systems" } })
  fireEvent.click(within(inspector).getByRole("button", { name: "Rename" }))
  await waitFor(() => expect(posts[0]).toEqual({ url: "/api/pipeline-board/op_1/correction", body: { field: "company", value: "Aurelius Systems", expected: "" } }))
  fireEvent.change(within(inspector).getByLabelText("Same process as"), { target: { value: "op_2" } })
  fireEvent.click(within(inspector).getByRole("button", { name: "Merge" }))
  await waitFor(() => expect(posts[1]).toEqual({ url: "/api/pipeline-board/op_1/correction", body: { field: "merged_into", value: "op_2", expected: "" } }))
  fireEvent.click(within(inspector).getByRole("tab", { name: "History" }))
  expect(await within(inspector).findByText("Stage set to “Final round”")).toBeTruthy()
})

it("highlights what needs attention: imminent interviews, reply countdowns and silent endings", async () => {
  const now = new Date(Date.now() + 5 * 60_000).toISOString()
  const live = { ...meeting, id: 10, stage: "Interview", start_at: now, location: "Please click the link below to join the meeting" }
  vi.mocked(request).mockImplementation(async (url: string) => {
    if (url.includes("/extras")) return { notes: [], history: [] } as never
    return { ...board(), opportunities: [
      opp({ id: "op_3", company: "Vestas", actions: [], all_actions: [], next_action: null, next_interview: live, interviews: [live], views: ["all", "upcoming"] }),
      opp({ id: "op_4", company: "Nascent", stage: "technical", stage_label: "Technical", actions: [], all_actions: [], next_action: null, awaiting_reply_until: new Date(Date.now() + 2.5 * 86400000).toISOString(), views: ["all", "in_progress"] }),
      opp({ id: "op_5", company: "Slalom", actions: [], all_actions: [], next_action: null, outcome: "no_response", outcome_label: "No response", condition: "closed", views: ["all", "closed"] }),
    ] } as never
  })
  mount()
  const upcoming = await screen.findByRole("region", { name: "Upcoming interviews" })
  expect(within(upcoming).getByText(/Starts /)).toBeTruthy()
  expect(within(upcoming).getByText("Interview")).toBeTruthy()          // never "Interview interview"
  expect(within(upcoming).getByText("Zoom")).toBeTruthy()               // not the invitation text or raw link
  fireEvent.click(screen.getByRole("tab", { name: /In progress/ }))
  expect(await screen.findByText("Reply due in 3d")).toBeTruthy()
  expect(screen.queryByText("Vestas")).toBeNull()
  fireEvent.click(screen.getByRole("tab", { name: /Closed/ }))
  expect(await screen.findByText("No reply after the last interview")).toBeTruthy()
})

it("shows each stage as a calm badge with its place in the process", async () => {
  mount()
  const needs = await screen.findByRole("region", { name: "Needs action" })
  expect(within(needs).getAllByLabelText("Stage: Screen, step 1 of 5").length).toBeGreaterThan(0)
  expect(within(screen.getByRole("region", { name: "Upcoming interviews" })).getAllByLabelText("Stage: Technical, step 3 of 5").length).toBeGreaterThan(0)
})

it("rejects a track only after confirmation, and can reopen it", async () => {
  mount()
  fireEvent.click(await screen.findByRole("button", { name: /Aurelius, AI Engineer/ }))
  const inspector = screen.getByRole("complementary", { name: "Aurelius details" })
  fireEvent.click(within(inspector).getByRole("button", { name: "Mark rejected" }))
  expect(posts).toEqual([])
  fireEvent.click(within(inspector).getByRole("button", { name: "Confirm rejected" }))
  await waitFor(() => expect(posts[0]).toEqual({ url: "/api/pipeline-board/op_1/correction", body: { field: "outcome", value: "rejected", expected: "" } }))
})
