import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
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
  expect(screen.getByText(/daily application counts.*company names, recruiters, links, and mail content stay private/i)).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Accept" }))
  await waitFor(() => expect(post).toHaveBeenCalledWith("/api/teams/t1/respond", { accept: true }))
})

it("renders a manager's team activity, with applications shown but not clickable, and opens the restricted interview drawer", async () => {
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
    throw new Error(`not mocked: ${url}`)
  })
  mount()
  await screen.findByLabelText(/manager1: 2 applications this week\./)
  expect(screen.getByLabelText(/teammate: 3 applications this week\./)).toBeTruthy()
  // Applications are never a click target — no drawer to open.
  expect(screen.queryByRole("button", { name: /applications this week/ })).toBeNull()
  const calendar = screen.getByRole("button", { name: /manager1: 1 interview this week/ })
  fireEvent.click(calendar)
  await screen.findByText("manager1's interviews")
  expect(screen.getByText("30 min")).toBeTruthy()
  expect(screen.getByText("Jan 5 – 11, 2026 · Chicago time")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Close" }))
  await waitFor(() => expect(document.activeElement).toBe(calendar))
})

it("lets a member open their own interview drawer but not a teammate's, while applications stay non-interactive for everyone", async () => {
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
  // Applications are never a click target, for anyone, own row included.
  expect(screen.queryByRole("button", { name: /application/ })).toBeNull()
  // Their own interview stat is still clickable.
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
const priorWeeks = ["2025-12-29", "2025-12-22", "2025-12-15", "2025-12-08"]
const history = (apps: number, interviews: number) => priorWeeks.map(week_start => ({
  week_start, daily:[apps,0,0,0,0,0,0], interviews_total:interviews,
}))
const mockPair = (managerApplications: number, previousManagerApplications = managerApplications) => vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
  if (url === "/api/teams") return { teams: [{ id: "t1", name: "Growth team", created_at: 0, members: pairMembers, manager: pairMembers[0], my_role: "manager" }], pending_invites: [], is_owner: false }
  if (url.startsWith("/api/teams/t1/activity")) return {...activity("t1", [
      { user_id: 10, username: "manager1", role: "manager", available: true, daily: { "2026-01-05": managerApplications }, applications_total: managerApplications, interviews_total: managerApplications ? 1 : 0, history:history(previousManagerApplications,2) },
      { user_id: 11, username: "teammate", role: "member", available: true, daily: { "2026-01-05": 3 }, applications_total: 3, interviews_total: 0, history:history(3,0) },
    ]), today:"2026-01-12"}
  throw new Error(`not mocked: ${url}`)
})

it("compares aggregate counts against the same cohort and four-week baseline", async () => {
  mockPair(2, 1)
  mount()
  await screen.findByRole("table", {name:"Weekly team performance"})
  const aggregate = document.querySelector("[data-aggregate]")!
  expect(aggregate.textContent).toContain("+25% / +25%")
  expect(aggregate.textContent).toContain("−50% / −50%")
})

it("ends the shared axis at the next tick above the busiest member", async () => {
  mockPair(2393)
  mount()
  await screen.findByLabelText("manager1: 2,393 applications this week.")
  const axis = screen.getByRole("columnheader", {name:"Daily applications scale"})
  expect([...axis.children].map(tick => tick.textContent)).toEqual(["0", "500", "1,000", "1,500", "2,000", "2,500"])
  const largest = screen.getByRole("img", {name:/manager1, .*2,393 applications/})
  expect(parseFloat(largest.style.width)).toBeCloseTo(95.72)
  fireEvent.change(screen.getByLabelText("Show"), {target:{value:"11"}})
  expect(axis.lastElementChild?.textContent).toBe("2,500")
})

it("filters the work rows without repeating the selected member as a total", async () => {
  mockPair(2)
  mount()
  expect(await screen.findByLabelText("Team total: 5 applications this week.")).toBeTruthy()
  fireEvent.change(screen.getByLabelText("Show"), {target:{value:"11"}})
  expect(screen.getByLabelText("teammate: 3 applications this week.")).toBeTruthy()
  expect(screen.queryByText("Team total")).toBeNull()
  expect(screen.queryByLabelText("manager1: 2 applications this week.")).toBeNull()
  fireEvent.change(screen.getByLabelText("Show"), {target:{value:"all"}})
  expect(screen.getByLabelText("Team total: 5 applications this week.")).toBeTruthy()
})

it("keeps an active manager with zero applications available as a real zero", async () => {
  mockPair(0)
  mount()
  expect(await screen.findByLabelText("manager1: 0 applications this week.")).toBeTruthy()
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
  await screen.findByLabelText(/teammate: 3 applications/)
  const lines = [...document.querySelectorAll(".tc-member-line")].map(el => el.textContent)
  expect(lines).toHaveLength(2)
  for (const line of lines) expect(line).not.toContain("0")
  expect(screen.queryByText("Owner")).toBeNull()
})

it("uses Chicago today, compares finished weekdays, and keeps Today in the daily bar", async () => {
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return {teams:[{id:"t1",name:"Growth team",members:pairMembers,my_role:"manager"}],pending_invites:[],is_owner:false}
    if (url.startsWith("/api/teams/t1/activity")) return {...activity("t1", [
      {user_id:10,username:"manager1",available:true,daily:{"2026-01-05":2,"2026-01-06":2,"2026-01-07":5},
        interviews_total:1,history:history(2,1)},
      {user_id:11,username:"teammate",available:true,daily:{"2026-01-05":3,"2026-01-06":1},interviews_total:1,history:history(3,1)},
    ]),today:"2026-01-07"}
    throw new Error(`not mocked: ${url}`)
  })
  const client = mount()
  await screen.findByLabelText("Team total: 13 applications this week.")
  const aggregate = document.querySelector("[data-aggregate]")!
  expect(aggregate.querySelector(".tc-performance-today")?.textContent).toBe("5")
  expect(aggregate.textContent).toContain("+60% / +60%")
  const segment = screen.getByRole("img", {name:/manager1, Wednesday, Jan 7, 2026: 5 applications/})
  expect(segment.getAttribute("data-today")).toBe("true")
  fireEvent.click(screen.getByRole("button", {name:"Daily breakdown for manager1"}))
  const breakdown = await screen.findByRole("dialog", {name:"manager1 · Daily applications"})
  expect(breakdown.textContent).toContain("Wednesday, Jan 7, 2026Today5")
  expect(breakdown.textContent).toContain("Thursday, Jan 8, 2026Upcoming")
  fireEvent.keyDown(document.activeElement!, {key:"Escape"})
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  const key = ["teams", "t1", "activity", ""]
  const current = client.getQueryData<{members:{daily:Record<string,number>}[]}>(key)!
  act(() => client.setQueryData(key, {...current, members:[
    {...current.members[0], daily:{...current.members[0].daily, "2026-01-07":7}}, current.members[1],
  ]}))
  await screen.findByLabelText("Team total: 15 applications this week.")
  expect(aggregate.querySelector(".tc-performance-today")?.textContent).toBe("7")
  expect(aggregate.textContent).toContain("+60% / +60%")
})

it("keeps previous results out of the next week's loading state", async () => {
  const member = {user_id:10, username:"manager1", available:true, daily:{"2026-01-05":2} as Record<string,number>, interviews_total:0}
  const current = {...activity("t1", [member]), today:"2026-01-07"}
  let resolveEarlier!: (data: typeof current) => void
  const earlier = new Promise<typeof current>(resolve => {resolveEarlier = resolve})
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return {teams:[{id:"t1",name:"Growth team",members:pairMembers,my_role:"manager"}],pending_invites:[],is_owner:false}
    if (url === "/api/teams/t1/activity") return current
    if (url === "/api/teams/t1/activity?week=2025-12-29") return earlier
    throw new Error(`not mocked: ${url}`)
  })
  mount()
  await screen.findByLabelText("manager1: 2 applications this week.")
  fireEvent.click(screen.getByRole("button", {name:"Previous week"}))
  expect(await screen.findByText("Loading activity for Dec 29, 2025 – Jan 4, 2026…")).toBeTruthy()
  expect(screen.queryByRole("table", {name:"Weekly team performance"})).toBeNull()
  resolveEarlier({...current, week_start:"2025-12-29", week_end:"2026-01-04",
    members:[{...member, daily:{"2025-12-29":4}}]})
  await screen.findByLabelText("manager1: 4 applications this week.")
  expect(screen.queryByRole("columnheader", {name:"Today"})).toBeNull()
  fireEvent.click(screen.getByRole("button", {name:"This week"}))
  await screen.findByRole("columnheader", {name:"Today"})
})

it("requires confirmation before removing a member", async () => {
  vi.spyOn(apiModule, "request").mockImplementation(async (url: string) => {
    if (url === "/api/teams") return {teams:[{id:"t1",name:"Growth team",members:pairMembers,my_role:"manager"}],pending_invites:[],is_owner:false}
    if (url === "/api/teams/eligible-admins") return []
    if (url === "/api/teams/t1/activity") return activity("t1", [])
    throw new Error(`not mocked: ${url}`)
  })
  const post = vi.spyOn(apiModule.api, "post").mockResolvedValue({ok:true})
  mount()
  fireEvent.click(await screen.findByRole("button", {name:"Manage team"}))
  const actions = screen.getByRole("combobox", {name:"Actions for teammate"})
  fireEvent.change(actions, {target:{value:"remove"}})
  expect(screen.getByText("Remove teammate from this team?")).toBeTruthy()
  expect(post).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", {name:"Cancel"}))
  expect(post).not.toHaveBeenCalled()
  fireEvent.change(actions, {target:{value:"remove"}})
  fireEvent.click(screen.getByRole("button", {name:"Remove member"}))
  await waitFor(() => expect(post).toHaveBeenCalledWith("/api/teams/t1/remove", {user_id:11}))
})
