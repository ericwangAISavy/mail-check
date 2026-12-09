import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { PageStateProvider } from "@/lib/page-state"
import { ToastProvider } from "@/components/common"
import * as apiModule from "@/lib/api"
import TeamChannelPage from "./team-channel"

// The KPI tiles glide to a new number with useCountUp (lib/motion.ts) instead of jumping.
// Forcing reduced motion here makes every number land in the same tick it changes, so these
// behavioral/data assertions aren't racing an in-flight tween — exactly how the component
// already behaves for a user with the OS reduced-motion setting on.
beforeEach(() => { vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true })) })
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function mount(ownUserId?: number, workspaceId?: string) {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  if (ownUserId != null) client.setQueryData(["auth"], { role: "admin", user_id: ownUserId, workspace_id: workspaceId })
  render(<QueryClientProvider client={client}><PageStateProvider scope="test"><ToastProvider><TeamChannelPage /></ToastProvider></PageStateProvider></QueryClientProvider>)
  return client
}

const activity = (teamId: string, members: unknown[]) => ({ team_id: teamId, team_name: "Team", week_start: "2026-01-05", week_end: "2026-01-11", members })

it("lets an owner create a team from eligible admins", async () => {
  let created = false
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return created
      ? { teams: [{ id: "t1", name: "Growth team", created_at: 0, members: [{ id: 1, user_id: 2, username: "manager1", role: "manager", status: "active", user_enabled: true, invited_at: 0, active_since: 0 }], manager: null, my_role: "owner" }], pending_invites: [], is_owner: true }
      : { teams: [], pending_invites: [], is_owner: true }
    if (url === "/api/teams/eligible-admins") return [{ id: 2, username: "manager1", workspace_name: "Manager workspace" }]
    if (url.startsWith("/api/teams/t1/activity")) return activity("t1", [])
    throw new Error(`not mocked: ${url}`)
  })
  vi.spyOn(apiModule.api, "post").mockImplementation(async (url: string) => {
    if (url === "/api/teams") { created = true; return { id: "t1" } }
    throw new Error(`not mocked: ${url}`)
  })
  mount()
  fireEvent.click(await screen.findByRole("button", { name: "Create team" }))
  await screen.findByRole("option", { name: "manager1" })
  fireEvent.change(screen.getByLabelText("Team name"), { target: { value: "Growth team" } })
  fireEvent.change(screen.getByLabelText("Manager"), { target: { value: "2" } })
  fireEvent.click(screen.getByRole("button", { name: "Create team" }))
  await waitFor(() => expect(apiModule.api.post).toHaveBeenCalledWith("/api/teams", { name: "Growth team", manager_user_id: 2, invite_user_ids: [] }))
  await screen.findByText("manager1")
})

it("shows a pending invitation with a plain-language description and lets the admin accept it", async () => {
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return { teams: [], pending_invites: [{ team_id: "t1", team_name: "Growth team", invited_at: 0, manager_name: "manager1" }], is_owner: false }
    throw new Error(`not mocked: ${url}`)
  })
  const post = vi.spyOn(apiModule.api, "post").mockResolvedValue({ accepted: true } as never)
  mount()
  await screen.findByText("Growth team")
  expect(screen.getByText(/never company names, recruiters, links, or mail content/)).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Accept" }))
  await waitFor(() => expect(post).toHaveBeenCalledWith("/api/teams/t1/respond", { accept: true }))
})

it("renders a manager's team activity and opens the restricted interview and application drawers", async () => {
  const members = [
    { id: 1, user_id: 10, username: "manager1", role: "manager", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
    { id: 2, user_id: 11, username: "teammate", role: "member", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
  ]
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return { teams: [{ id: "t1", name: "Growth team", created_at: 0, members, manager: members[0], my_role: "manager" }], pending_invites: [], is_owner: false }
    if (url.startsWith("/api/teams/t1/activity")) return activity("t1", [
      { user_id: 10, username: "manager1", role: "manager", available: true, daily: { "2026-01-05": 2 }, applications_total: 2, interviews_total: 1 },
      { user_id: 11, username: "teammate", role: "member", available: true, daily: { "2026-01-05": 3 }, applications_total: 3, interviews_total: 0 },
    ])
    if (url.startsWith("/api/teams/t1/members/10/interviews")) return { user_id: 10, username: "manager1", week_start: "2026-01-05", interviews: [{ date: "2026-01-06", time: "14:00", duration_minutes: 30 }] }
    if (url.startsWith("/api/teams/t1/members/11/applications")) return { user_id: 11, username: "teammate", week_start: "2026-01-05", applications: [{ date: "2026-01-06", status: "interview" }] }
    throw new Error(`not mocked: ${url}`)
  })
  mount()
  await screen.findByRole("button", { name: /manager1: 2 applications this week/ })
  expect(screen.getByRole("button", { name: /teammate: 3 applications this week/ })).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: /manager1: 1 interview this week/ }))
  await screen.findByText("manager1's interviews")
  expect(screen.getByText("30 min")).toBeTruthy()
  expect(screen.getByText(/no company, role, recruiter, link, or mail content/)).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Close" }))

  fireEvent.click(screen.getByRole("button", { name: /teammate: 3 applications this week/ }))
  await screen.findByText("teammate's applications")
  expect(screen.getByText("Interview")).toBeTruthy()
  expect(screen.getByText(/no company, role, recruiter, link, or mail content/)).toBeTruthy()
})

it("lets a member open their own interview and application drawers but not a teammate's", async () => {
  const members = [
    { id: 1, user_id: 10, username: "manager1", role: "manager", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
    { id: 2, user_id: 11, username: "teammate", role: "member", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
  ]
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return { teams: [{ id: "t1", name: "Growth team", created_at: 0, members, manager: members[0], my_role: "member" }], pending_invites: [], is_owner: false }
    if (url.startsWith("/api/teams/t1/activity")) return activity("t1", [
      { user_id: 10, username: "manager1", role: "manager", available: true, daily: {}, applications_total: 0, interviews_total: 1 },
      { user_id: 11, username: "teammate", role: "member", available: true, daily: {}, applications_total: 0, interviews_total: 2 },
    ])
    if (url.startsWith("/api/teams/t1/members/11/interviews")) return { user_id: 11, username: "teammate", week_start: "2026-01-05", interviews: [] }
    throw new Error(`not mocked: ${url}`)
  })
  mount(11)
  const own = await screen.findByRole("button", { name: /teammate: 2 interviews/ })
  // Not the viewer's own stats: manager1's row is plain, non-interactive text.
  expect(screen.queryByRole("button", { name: /manager1: 1 interview/ })).toBeNull()
  expect(screen.queryByRole("button", { name: /manager1: 0 application/ })).toBeNull()
  expect(document.querySelectorAll(".team-activity-stat-static").length).toBe(2)
  // Their own stats are still clickable.
  fireEvent.click(own)
  await screen.findByText("teammate's interviews")
})

it("shows a teammate's uploaded profile photo, and an edit link only on the viewer's own row", async () => {
  const members = [
    { id: 1, user_id: 10, username: "manager1", role: "manager", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
    { id: 2, user_id: 11, username: "teammate", role: "member", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
  ]
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return { teams: [{ id: "t1", name: "Growth team", created_at: 0, members, manager: members[0], my_role: "member" }], pending_invites: [], is_owner: false }
    if (url.startsWith("/api/teams/t1/activity")) return activity("t1", [
      { user_id: 10, username: "manager1", role: "manager", available: true, daily: {}, applications_total: 0, interviews_total: 0 },
      { user_id: 11, username: "teammate", role: "member", available: true, daily: {}, applications_total: 0, interviews_total: 0 },
    ])
    if (url === "/api/auth/avatars") return { admin: { "10": "rev1" }, bidder: {} }
    throw new Error(`not mocked: ${url}`)
  })
  mount(11, "w1")
  await screen.findByText("teammate (you)")
  const photo = document.querySelector('img[src*="/api/auth/avatars/admin/10"]')
  expect(photo).toBeTruthy()
  // Only the viewer's own row offers an edit link into Settings.
  expect(screen.getAllByRole("button", { name: "Edit your profile photo" })).toHaveLength(1)
})

it("shows a team's photo in the header and lets its manager upload or remove one", async () => {
  const members = [
    { id: 1, user_id: 10, username: "manager1", role: "manager", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
  ]
  let avatarRevision: string | null = "rev1"
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return { teams: [{ id: "t1", name: "Growth team", created_at: 0, members, manager: members[0], my_role: "manager", avatar_revision: avatarRevision }], pending_invites: [], is_owner: false }
    if (url === "/api/teams/eligible-admins") return []
    if (url === "/api/auth/avatars") return { admin: {}, bidder: {} }
    if (url.startsWith("/api/teams/t1/activity")) return activity("t1", [])
    throw new Error(`not mocked: ${url}`)
  })
  const post = vi.spyOn(apiModule.api, "post").mockImplementation(async (url: string, body?: unknown) => {
    if (url === "/api/teams/t1/avatar") { avatarRevision = (body as { pixels: string | null }).pixels === null ? null : "rev2"; return { revision: avatarRevision } }
    throw new Error(`not mocked: ${url}`)
  })
  mount(10, "w1")
  expect(await screen.findByText("Growth team")).toBeTruthy()
  expect(document.querySelector('img[src*="/api/teams/t1/avatar"]')).toBeTruthy()

  fireEvent.click(screen.getByRole("button", { name: "Manage team" }))
  await screen.findByText("Manage Growth team")
  fireEvent.click(screen.getByRole("button", { name: "Remove photo" }))
  await waitFor(() => expect(post).toHaveBeenCalledWith("/api/teams/t1/avatar", { pixels: null }))
})

it("lets a member leave their team after confirming", async () => {
  const members = [
    { id: 1, user_id: 10, username: "manager1", role: "manager", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
    { id: 2, user_id: 11, username: "teammate", role: "member", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
  ]
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return { teams: [{ id: "t1", name: "Growth team", created_at: 0, members, manager: members[0], my_role: "member" }], pending_invites: [], is_owner: false }
    if (url.startsWith("/api/teams/t1/activity")) return activity("t1", [])
    throw new Error(`not mocked: ${url}`)
  })
  const post = vi.spyOn(apiModule.api, "post").mockResolvedValue({ ok: true } as never)
  mount()
  fireEvent.click(await screen.findByRole("button", { name: "Leave team" }))
  fireEvent.click(await screen.findByRole("button", { name: "Leave" }))
  await waitFor(() => expect(post).toHaveBeenCalledWith("/api/teams/t1/leave"))
})

it("lets the owner leave a team they opted into as a tracked member", async () => {
  const members = [
    { id: 1, user_id: 10, username: "manager1", role: "manager", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
    { id: 2, user_id: 99, username: "owner", role: "member", status: "active", user_enabled: true, user_owner: true, invited_at: 0, active_since: 0 },
  ]
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return { teams: [{ id: "t1", name: "Growth team", created_at: 0, members, manager: members[0], my_role: "owner" }], pending_invites: [], is_owner: true }
    if (url.startsWith("/api/teams/t1/activity")) return activity("t1", [])
    throw new Error(`not mocked: ${url}`)
  })
  const post = vi.spyOn(apiModule.api, "post").mockResolvedValue({ ok: true } as never)
  mount(99)
  expect(await screen.findByText("owner (you)")).toBeTruthy()
  expect(screen.getByText("Owner")).toBeTruthy()
  fireEvent.click(await screen.findByRole("button", { name: "Leave team" }))
  fireEvent.click(await screen.findByRole("button", { name: "Leave" }))
  await waitFor(() => expect(post).toHaveBeenCalledWith("/api/teams/t1/leave"))
})

const pairMembers = [
  { id: 1, user_id: 10, username: "manager1", role: "manager", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
  { id: 2, user_id: 11, username: "teammate", role: "member", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
]
const mockPair = (managerApplications: number, previousManagerApplications = managerApplications) => vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
  if (url === "/api/teams") return { teams: [{ id: "t1", name: "Growth team", created_at: 0, members: pairMembers, manager: pairMembers[0], my_role: "manager" }], pending_invites: [], is_owner: false }
  if (url.includes("week=2025-12-29")) return { ...activity("t1", [
    { user_id: 10, username: "manager1", role: "manager", available: true, daily: { "2025-12-29": previousManagerApplications }, applications_total: previousManagerApplications, interviews_total: 2 },
    { user_id: 11, username: "teammate", role: "member", available: true, daily: { "2025-12-29": 3 }, applications_total: 3, interviews_total: 0 },
  ]), week_start: "2025-12-29", week_end: "2026-01-04" }
  if (url.startsWith("/api/teams/t1/activity")) return activity("t1", [
    { user_id: 10, username: "manager1", role: "manager", available: true, daily: managerApplications ? { "2026-01-05": managerApplications } : {}, applications_total: managerApplications, interviews_total: managerApplications ? 1 : 0 },
    { user_id: 11, username: "teammate", role: "member", available: true, daily: { "2026-01-05": 3 }, applications_total: 3, interviews_total: 0 },
  ])
  throw new Error(`not mocked: ${url}`)
})

it("compares the week's totals with the week before, with a sign and an arrow", async () => {
  mockPair(2, 1)
  mount()
  const kpis = await screen.findByLabelText("This week at a glance")
  await waitFor(() => expect(kpis.textContent).toContain("+25%"))
  // 5 applications now against 4 before; 1 interview now against 2 before.
  expect(kpis.textContent).toContain("−50%")
  expect(kpis.textContent).toContain("vs last week")
})

it("filters every number to one teammate from the chart legend and back", async () => {
  mockPair(2)
  mount()
  const kpis = await screen.findByLabelText("This week at a glance")
  await waitFor(() => expect(kpis.textContent).toMatch(/Applications5/))
  const legend = await screen.findByRole("button", { name: "teammate" })
  fireEvent.click(legend)
  await waitFor(() => expect(kpis.textContent).toMatch(/Applications3/))
  expect(legend.getAttribute("aria-pressed")).toBe("true")
  expect((screen.getByLabelText("Show") as HTMLSelectElement).value).toBe("11")
  fireEvent.click(legend)
  await waitFor(() => expect(kpis.textContent).toMatch(/Applications5/))
})

it("leaves a manager with no activity out of the charts but keeps them on the roster", async () => {
  mockPair(0)
  mount()
  await screen.findByRole("button", { name: "teammate" })
  expect(screen.queryByRole("button", { name: "manager1" })).toBeNull()
  expect(screen.getByText("manager1")).toBeTruthy()
  expect(screen.getByText("Manager")).toBeTruthy()
})

it("opens the manage dialog ready to search when Invite member is chosen", async () => {
  mockPair(2)
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return { teams: [{ id: "t1", name: "Growth team", created_at: 0, members: pairMembers, manager: pairMembers[0], my_role: "manager" }], pending_invites: [], is_owner: false }
    if (url === "/api/teams/eligible-admins") return [{ id: 40, username: "newadmin", workspace_name: "w" }]
    if (url.startsWith("/api/teams/t1/activity")) return activity("t1", [])
    throw new Error(`not mocked: ${url}`)
  })
  mount()
  fireEvent.click(await screen.findByRole("button", { name: "Invite member" }))
  await screen.findByText("Manage Growth team")
  await waitFor(() => expect(document.activeElement?.getAttribute("placeholder")).toBe("Search admins…"))
})

it("never prints the database's 0 owner flag beside a teammate's name", async () => {
  const members = pairMembers.map(m => ({ ...m, user_owner: 0 }))
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return { teams: [{ id: "t1", name: "Growth team", created_at: 0, members, manager: members[0], my_role: "manager" }], pending_invites: [], is_owner: false }
    if (url.startsWith("/api/teams/t1/activity")) return activity("t1", [
      { user_id: 10, username: "manager1", role: "manager", available: true, daily: { "2026-01-05": 2 }, applications_total: 2, interviews_total: 1 },
      { user_id: 11, username: "teammate", role: "member", available: true, daily: { "2026-01-05": 3 }, applications_total: 3, interviews_total: 2 },
    ])
    throw new Error(`not mocked: ${url}`)
  })
  mount()
  await screen.findByRole("button", { name: /teammate: 3 applications/ })
  const lines = [...document.querySelectorAll(".tc-member-line")].map(el => el.textContent)
  expect(lines).toHaveLength(2)
  for (const line of lines) expect(line).not.toContain("0")
  expect(screen.queryByText("Owner")).toBeNull()
})

it("compares only finished days while the week is under way, and marks today as still counting", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date(2026, 0, 7, 12, 0, 0)) // Wednesday of the week starting 2026-01-05
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return { teams: [{ id: "t1", name: "Growth team", created_at: 0, members: pairMembers, manager: pairMembers[0], my_role: "manager" }], pending_invites: [], is_owner: false }
    if (url.includes("week=2025-12-29")) return { ...activity("t1", [
      { user_id: 10, username: "manager1", role: "manager", available: true, daily: { "2025-12-29": 1, "2025-12-30": 1 }, applications_total: 2, interviews_total: 1 },
      { user_id: 11, username: "teammate", role: "member", available: true, daily: { "2025-12-29": 3 }, applications_total: 3, interviews_total: 1 },
    ]), week_start: "2025-12-29", week_end: "2026-01-04" }
    if (url.startsWith("/api/teams/t1/activity")) return activity("t1", [
      { user_id: 10, username: "manager1", role: "manager", available: true, daily: { "2026-01-05": 2, "2026-01-06": 2, "2026-01-07": 5 }, applications_total: 9, interviews_total: 1 },
      { user_id: 11, username: "teammate", role: "member", available: true, daily: { "2026-01-05": 3, "2026-01-06": 1 }, applications_total: 4, interviews_total: 1 },
    ])
    throw new Error(`not mocked: ${url}`)
  })
  mount()
  const kpis = await screen.findByLabelText("This week at a glance")
  // Monday and Tuesday are finished: 8 applications now against 5 before. Today's 5 are counted in the total but not compared.
  await waitFor(() => expect(kpis.textContent).toContain("+60%"), { timeout: 3000 })
  expect(kpis.textContent).toContain("vs last Mon–Tue")
  expect(kpis.textContent).toMatch(/Applications13/)
  expect(kpis.textContent).toContain("Over Mon–Tue")
  expect(screen.getByText("Today, so far")).toBeTruthy()
  vi.useRealTimers()
})

it("shows each teammate's roster row as a brief icon count plus an interview bar scaled to the team and colored by identity, with no visible word labels", async () => {
  const members = [
    { id: 1, user_id: 10, username: "manager1", role: "manager", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
    { id: 2, user_id: 11, username: "teammate", role: "member", status: "active", user_enabled: true, invited_at: 0, active_since: 0 },
  ]
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return { teams: [{ id: "t1", name: "Growth team", created_at: 0, members, manager: members[0], my_role: "manager" }], pending_invites: [], is_owner: false }
    if (url.startsWith("/api/teams/t1/activity")) return activity("t1", [
      { user_id: 10, username: "manager1", role: "manager", available: true, daily: { "2026-01-05": 2 }, applications_total: 2, interviews_total: 2 },
      { user_id: 11, username: "teammate", role: "member", available: true, daily: { "2026-01-05": 3 }, applications_total: 3, interviews_total: 8 },
    ])
    throw new Error(`not mocked: ${url}`)
  })
  mount()
  await screen.findByRole("button", { name: /manager1: 2 applications this week/ })

  // The row carries full semantics for assistive tech, but no "applications"/"interviews" word is ever painted on screen.
  const roster = document.querySelector(".tc-roster") as HTMLElement
  expect(roster.textContent).not.toMatch(/applications|interviews/i)

  const fills = [...document.querySelectorAll(".tc-mini-bar-fill")] as HTMLElement[]
  expect(fills).toHaveLength(2)
  // Both rows scale against the same team-wide max (8), so the busier teammate's bar reads visibly longer.
  const [managerWidth, teammateWidth] = fills.map(f => parseFloat(f.style.width))
  expect(teammateWidth).toBeGreaterThan(managerWidth)
  // Each bar is filled in that member's own chart color, never a shared or rank-based hue.
  expect(fills[0].style.background).not.toBe(fills[1].style.background)
  expect(fills[0].style.background).not.toBe("")
})
