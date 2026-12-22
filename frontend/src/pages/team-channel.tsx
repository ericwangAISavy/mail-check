import { useEffect, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { CalendarDays, ChevronLeft, ChevronRight, ImagePlus, Mail, Plus, RefreshCw, Settings2, UserPlus, Users, X } from "lucide-react"
import { api, getWorkspaceIdentityRevision, request, type Session } from "@/lib/api"
import { isPageDate, usePageState } from "@/lib/page-state"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { EmptyState, Loading, PageHeading, useToast } from "@/components/common"
import { AccountAvatar, ACCEPTED_AVATAR_TYPES, avatarPixels, useAccountAvatars } from "@/components/account-avatar"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import { useMemberColors, type TeamMember } from "@/components/team-activity-chart"
import { TeamPerformance } from "@/components/team-performance"
import "./team-channel.css"

type Member = { id: number; user_id: number; username: string; role: "manager" | "member"; status: "invited" | "active" | "declined" | "removed" | "cancelled"; user_enabled: boolean; user_owner?: boolean; invited_at: number; active_since: number | null }
type Team = { id: string; name: string; created_at: number; members: Member[]; manager: Member | null; my_role: "owner" | "manager" | "member" | null; avatar_revision?: string | null }
type PendingInvite = { team_id: string; team_name: string; invited_at: number; manager_name: string | null }
type TeamsResponse = { teams: Team[]; pending_invites: PendingInvite[]; is_owner: boolean }
type Eligible = { id: number; username: string; owner?: boolean; workspace_name: string }
type ActivityResponse = { team_id: string; team_name: string; week_start: string; week_end: string; today?: string; members: TeamMember[] }
type InterviewDetail = { user_id: number; username: string; week_start: string; interviews: { date: string; time: string; duration_minutes: number | null }[] }

const moveWeek = (iso: string, delta: number) => { const date = new Date(`${iso}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + delta); return date.toISOString().slice(0, 10) }
const weekDays = (weekStart: string) => Array.from({ length: 7 }, (_, i) => moveWeek(weekStart, i))
const shortDate = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
const rangeLabel = (start: string, end: string) => {
  const startYear = start.slice(0, 4)
  const endYear = end.slice(0, 4)
  const first = startYear === endYear ? shortDate(start) : `${shortDate(start)}, ${startYear}`
  const last = start.slice(0, 7) === end.slice(0, 7) ? Number(end.slice(8)) : shortDate(end)
  return `${first} – ${last}, ${endYear}`
}
const chicagoDate = new Intl.DateTimeFormat("sv-SE", {timeZone:"America/Chicago", year:"numeric", month:"2-digit", day:"2-digit"})
const mondayOf = (iso: string) => moveWeek(iso, -((new Date(`${iso}T12:00:00Z`).getUTCDay() + 6) % 7))
const teamAvatarSrc = (team: Pick<Team, "id" | "avatar_revision">, workspaceId: string | undefined) =>
  team.avatar_revision ? `/api/teams/${team.id}/avatar?${new URLSearchParams({ workspace: workspaceId ?? "", v: team.avatar_revision })}` : undefined

export default function TeamChannelPage() {
  const toast = useToast()
  const client = useQueryClient()
  const session = client.getQueryData<Session>(["auth"])
  const [week, setWeek] = usePageState("/team-channel", "week", "", value => value === "" || isPageDate(value))
  const [teamId, setTeamId] = usePageState("/team-channel", "team", "", () => true)
  const [memberFilter, setMemberFilter] = useState("all")
  const [creating, setCreating] = useState(false)
  const [managing, setManaging] = useState<false | "manage" | "invite">(false)
  const [interviewFor, setInterviewFor] = useState<number | null>(null)
  const interviewTrigger = useRef<HTMLButtonElement>(null)

  const teams = useQuery({ queryKey: ["teams"], queryFn: ({ signal }) => request<TeamsResponse>("/api/teams", { signal }) })
  const myTeams = teams.data?.teams ?? []
  const selected = myTeams.find(t => t.id === teamId) ?? myTeams[0]
  const activeSelected = selected?.id

  // Holding the previous week on screen while the next one loads keeps the page from jumping.
  const activity = useQuery({
    queryKey: ["teams", activeSelected, "activity", week],
    queryFn: ({ signal }) => request<ActivityResponse>(`/api/teams/${activeSelected}/activity${week ? `?week=${week}` : ""}`, { signal }),
    enabled: !!activeSelected,
    refetchInterval: 60_000,
    placeholderData: (previous, previousQuery) => previousQuery?.queryKey[1] === activeSelected ? previous : undefined,
  })
  const colorFor = useMemberColors(selected?.members.filter(member => member.status === "active") ?? [])
  const { avatar } = useAccountAvatars()

  const respond = useMutation({
    mutationFn: ({ team_id, accept }: { team_id: string; accept: boolean }) => api.post(`/api/teams/${team_id}/respond`, { accept }),
    onSuccess: async (_r, vars) => {
      await client.invalidateQueries({ queryKey: ["teams"] })
      toast(vars.accept ? "You joined the team." : "Invitation declined.", "success")
    },
    onError: (error: Error) => toast(error.message, "error"),
  })

  if (teams.isLoading) return <div className="page-wrap"><Loading label="Loading your team…" /></div>
  if (teams.error) return <div className="page-wrap"><PageHeading title="Team Channel" /><p role="alert" className="inline-error">{(teams.error as Error).message}</p><Button onClick={() => void teams.refetch()}>Try again</Button></div>

  const isOwner = !!teams.data?.is_owner
  const pending = teams.data?.pending_invites ?? []
  const canManage = selected?.my_role === "owner" || selected?.my_role === "manager"
  const myMembership = selected?.members.find(m => m.user_id === session?.user_id)
  const weekStart = activity.data?.week_start
  const days = weekStart ? weekDays(weekStart) : []
  const allMembers = activity.data?.members ?? []
  const statsByUser = new Map(allMembers.map(m => [m.user_id, m]))
  const canOpen = (userId: number) => canManage || session?.user_id === userId

  const today = activity.data?.today ?? chicagoDate.format(new Date())
  const currentMonday = mondayOf(today)
  const requestedMonday = week ? mondayOf(week) : currentMonday
  const isCurrentWeek = requestedMonday === currentMonday
  const requestedRange = rangeLabel(requestedMonday, moveWeek(requestedMonday, 6))
  const selectWeek = (start: string) => setWeek(start === currentMonday ? "" : start)
  const activeCount = selected?.members.filter(member => member.status === "active").length ?? 0
  const orderedMembers = (selected?.members ?? []).filter(member => member.status === "active" || member.status === "invited")
    .sort((a,b) => a.username.localeCompare(b.username, undefined, {sensitivity:"base"}) || a.user_id - b.user_id)
  const filterValue = orderedMembers.some(member => member.status === "active" && String(member.user_id) === memberFilter) ? memberFilter : "all"
  const reporting = orderedMembers.filter(member => member.status === "active").map(member => {
    const stats = statsByUser.get(member.user_id)
    const isSelf = member.user_id === session?.user_id
    return {
      id:member.user_id, name:member.username, available:stats?.available === true,
      daily:days.map(day => stats?.daily[day] ?? 0), interviews:stats?.interviews_total ?? 0,
      history:stats?.history ?? [], color:colorFor(member.user_id),
      openInterviews:canOpen(member.user_id) ? (trigger: HTMLButtonElement) => {
        interviewTrigger.current = trigger
        setInterviewFor(member.user_id)
      } : undefined,
      identity:<div className="tc-member-line">
        <AccountAvatar name={member.username} src={avatar("admin", member.user_id)} size={26}/>
        <span className="tc-identity-name" title={member.username}>{member.username}{isSelf ? " (you)" : ""}</span>
        {member.user_owner ? <span className="team-roster-tag">Owner</span> :
          member.role === "manager" ? <span className="team-roster-tag is-manager">Manager</span> : null}
        {isSelf && <button type="button" className="team-avatar-edit" aria-label="Edit your profile photo" title="Edit your profile photo"
          onClick={() => { window.location.href = "/settings#profile-photo" }}><ImagePlus size={13} aria-hidden="true"/></button>}
      </div>,
    }
  })
  const scope = filterValue === "all" ? reporting : reporting.filter(member => String(member.id) === filterValue)
  const pendingMembers = orderedMembers.filter(member => member.status === "invited")

  const controls = selected ? <div className="team-channel-controls">
    {myTeams.length > 1 && <select className="team-select" aria-label="Team" value={activeSelected ?? ""} onChange={event => { setTeamId(event.target.value); setMemberFilter("all") }}>
      {myTeams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
    </select>}
    <div className="tc-week" role="group" aria-label="Week">
      <Button variant="ghost" size="icon" aria-label="Previous week" onClick={() => selectWeek(moveWeek(requestedMonday, -7))}><ChevronLeft size={16} /></Button>
      <span className="tc-week-label" aria-live="polite"><CalendarDays size={15} aria-hidden="true" />
        {isCurrentWeek && <strong>This week</strong>}<span>{requestedRange}</span>
      </span>
      <Button variant="ghost" size="icon" aria-label="Next week" onClick={() => selectWeek(moveWeek(requestedMonday, 7))}><ChevronRight size={16} /></Button>
    </div>
    {week && !isCurrentWeek && <Button variant="outline" size="sm" onClick={() => setWeek("")}>This week</Button>}
    {reporting.length > 1 && <label className="tc-filter"><Users size={15} aria-hidden="true" />
      <select aria-label="Show" value={filterValue} onChange={event => setMemberFilter(event.target.value)}>
        <option value="all">All members</option>
        {reporting.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
      </select>
    </label>}
    {isOwner && <Button size="sm" variant="outline" onClick={() => setCreating(true)}><Plus size={15} aria-hidden="true" />Create team</Button>}
  </div> : isOwner && pending.length > 0 ? <Button size="sm" onClick={() => setCreating(true)}>Create team</Button> : undefined

  return <div className="page-wrap team-channel-page">
    <PageHeading title={selected?.name ?? "Team Channel"} description={selected ? `${activeCount} ${activeCount === 1 ? "member" : "members"}` : undefined} action={controls}
      icon={selected && <AccountAvatar name={selected.name} src={teamAvatarSrc(selected, session?.workspace_id)} size={32} />} />

    {pending.length > 0 && <section className="team-pending-invites" aria-label="Pending team invitations">
      {pending.map(invite => <Card key={invite.team_id} className="team-pending-card">
        <div><Mail size={17} aria-hidden="true" /><div>
          <strong>{invite.team_name}</strong>
          <p>Managed by {invite.manager_name || "an admin"}. If you accept, this team’s manager and members can see your daily application counts and weekly interview counts. Company names, recruiters, links, and mail content stay private.</p>
        </div></div>
        <div className="team-pending-actions">
          <Button size="sm" variant="outline" disabled={respond.isPending} onClick={() => respond.mutate({ team_id: invite.team_id, accept: false })}>Decline</Button>
          <Button size="sm" disabled={respond.isPending} onClick={() => respond.mutate({ team_id: invite.team_id, accept: true })}>Accept</Button>
        </div>
      </Card>)}
    </section>}

    {!selected && !pending.length && (
      isOwner
        ? <EmptyState title="No teams yet" description="Create a team and pick a manager from your existing admins to start seeing their activity here." action={<Button onClick={() => setCreating(true)}><Plus size={15} aria-hidden="true" />Create team</Button>} />
        : <EmptyState title="You're not part of a team yet" description="Ask the workspace owner to add you to a team." />
    )}

    {selected && <Card className="tc-card tc-performance-card">
      {activity.isError && <div className="tc-activity-status" role="alert">
        <span>{activity.data ? "Couldn’t refresh activity. Showing the last loaded data." : "Couldn’t load activity for this week."}</span>
        <Button size="sm" variant="outline" onClick={() => void activity.refetch()} disabled={activity.isFetching}>
          <RefreshCw size={14} aria-hidden="true"/>{activity.isFetching ? "Retrying…" : "Try again"}
        </Button>
      </div>}
      {activity.isLoading || activity.isPlaceholderData ? <div className="tc-activity-loading">
        <Loading label={`Loading activity for ${requestedRange}…`} />
      </div>
        : activity.data && !!days.length && (scope.length ? <div>
          <TeamPerformance key={`${activeSelected}:${weekStart}`} rows={scope} scaleRows={reporting} days={days} today={today}/>
        </div> : <p className="team-activity-empty">No active members yet.</p>)}
      <div className="tc-performance-actions">
        {canManage && <>
          <Button size="sm" variant="ghost" onClick={() => setManaging("invite")}><UserPlus size={15} aria-hidden="true"/>Invite member</Button>
          <Button size="sm" variant="outline" onClick={() => setManaging("manage")}><Settings2 size={15} aria-hidden="true"/>Manage team</Button>
        </>}
        {pendingMembers.length > 0 && <span className="tc-pending-members">Invited · {pendingMembers.map(member => member.username).join(", ")}</span>}
        {(selected.my_role === "member" || (selected.my_role === "owner" && myMembership?.status === "active" && myMembership.role === "member")) && <LeaveTeamButton teamId={selected.id}/>}
      </div>
    </Card>}

    {creating && <CreateTeamDialog onClose={() => setCreating(false)} />}
    {managing && selected && <ManageTeamDialog team={selected} focusInvite={managing === "invite"} onClose={() => setManaging(false)} />}
    {interviewFor != null && selected && weekStart && <InterviewDrawer teamId={selected.id} userId={interviewFor} week={weekStart}
      trigger={interviewTrigger} onClose={() => setInterviewFor(null)} />}
  </div>
}

function LeaveTeamButton({ teamId }: { teamId: string }) {
  const toast = useToast()
  const client = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const leave = useMutation({
    mutationFn: () => api.post(`/api/teams/${teamId}/leave`),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ["teams"] }); toast("You left the team.", "success") },
    onError: (error: Error) => toast(error.message, "error"),
  })
  if (!confirming) return <Button variant="outline" size="sm" className="team-leave-button" onClick={() => setConfirming(true)}>Leave team</Button>
  return <div className="team-leave-confirm">
    <span>Leave this team? The manager will no longer see your activity.</span>
    <Button variant="outline" size="sm" disabled={leave.isPending} onClick={() => setConfirming(false)}>Cancel</Button>
    <Button variant="destructive" size="sm" disabled={leave.isPending} onClick={() => leave.mutate()}>{leave.isPending ? "Leaving…" : "Leave"}</Button>
  </div>
}

function CreateTeamDialog({ onClose }: { onClose: () => void }) {
  const toast = useToast()
  const client = useQueryClient()
  const { avatar } = useAccountAvatars()
  const eligible = useQuery({ queryKey: ["teams", "eligible"], queryFn: ({ signal }) => request<Eligible[]>("/api/teams/eligible-admins", { signal }) })
  const [name, setName] = useState("")
  const [manager, setManager] = useState<number | null>(null)
  const [invite, setInvite] = useState<Set<number>>(new Set())
  const [query, setQuery] = useState("")
  const create = useMutation({
    mutationFn: () => api.post<{ id: string }>("/api/teams", { name, manager_user_id: manager, invite_user_ids: [...invite] }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ["teams"] }); toast("Team created.", "success"); onClose() },
    onError: (error: Error) => toast(error.message, "error"),
  })
  const candidates = (eligible.data ?? []).filter(a => a.id !== manager)
  const filtered = candidates.filter(a => a.username.toLowerCase().includes(query.toLowerCase()))
  const toggle = (id: number) => setInvite(current => { const next = new Set(current); next.has(id) ? next.delete(id) : next.add(id); return next })
  return <Dialog open onOpenChange={open => !open && onClose()}>
    <DialogContent className="team-dialog">
      <DialogHeader><DialogTitle>Create a team</DialogTitle><DialogDescription>Pick an existing admin as manager. You can invite other admins now, or later from Manage team.</DialogDescription></DialogHeader>
      <form onSubmit={event => { event.preventDefault(); if (name.trim() && manager != null && !create.isPending) create.mutate() }}>
        <label className="team-field">Team name<input value={name} maxLength={100} required onChange={event => setName(event.target.value)} placeholder="e.g. Growth team" /></label>
        <label className="team-field">Manager
          <select required value={manager ?? ""} onChange={event => setManager(event.target.value ? Number(event.target.value) : null)}>
            <option value="" disabled>Choose an admin…</option>
            {(eligible.data ?? []).map(a => <option key={a.id} value={a.id}>{a.username}{a.owner ? " (owner)" : ""}</option>)}
          </select>
        </label>
        {manager != null && <div className="team-field">
          <span>Invite others (optional)</span>
          <input type="search" placeholder="Search admins…" value={query} onChange={event => setQuery(event.target.value)} />
          <ul className="team-invite-picker">
            {filtered.length === 0 && <li className="team-invite-empty">No eligible admins found.</li>}
            {filtered.map(a => <li key={a.id}>
              <label><input type="checkbox" checked={invite.has(a.id)} onChange={() => toggle(a.id)} /><AccountAvatar name={a.username} src={avatar("admin", a.id)} size={22} />{a.username}{a.owner ? " (owner)" : ""}</label>
            </li>)}
          </ul>
        </div>}
        {create.error && <p role="alert" className="inline-error">{(create.error as Error).message}</p>}
        <div className="team-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button type="submit" disabled={create.isPending || !name.trim() || manager == null}>{create.isPending ? "Creating…" : "Create team"}</Button></div>
      </form>
    </DialogContent>
  </Dialog>
}

function ManageTeamDialog({ team, focusInvite = false, onClose }: { team: Team; focusInvite?: boolean; onClose: () => void }) {
  const toast = useToast()
  const client = useQueryClient()
  const session = client.getQueryData<Session>(["auth"])
  const { avatar } = useAccountAvatars()
  const [query, setQuery] = useState("")
  const [invite, setInvite] = useState<Set<number>>(new Set())
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [memberChange, setMemberChange] = useState<{member: Member; action: "remove" | "manager"} | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const inviteSearch = useRef<HTMLInputElement>(null)
  // "Invite member" opens this dialog ready to search, after the dialog has taken its own initial focus.
  useEffect(() => {
    if (!focusInvite) return
    const frame = requestAnimationFrame(() => { inviteSearch.current?.scrollIntoView?.({ block: "center" }); inviteSearch.current?.focus() })
    return () => cancelAnimationFrame(frame)
  }, [focusInvite])
  const eligible = useQuery({ queryKey: ["teams", "eligible"], queryFn: ({ signal }) => request<Eligible[]>("/api/teams/eligible-admins", { signal }) })
  const invalidate = () => client.invalidateQueries({ queryKey: ["teams"] })
  const saveAvatar = async (file: File | null) => {
    const identity = getWorkspaceIdentityRevision()
    setAvatarBusy(true)
    try {
      const pixels = file ? await avatarPixels(file) : null
      if (identity !== getWorkspaceIdentityRevision()) return
      await api.post(`/api/teams/${team.id}/avatar`, { pixels })
      if (identity !== getWorkspaceIdentityRevision()) return
      await invalidate()
      toast(file ? "Team photo updated." : "Team photo removed.", "success")
    } catch (error) {
      if (identity !== getWorkspaceIdentityRevision()) return
      toast(error instanceof Error ? error.message : "Could not update the team photo.", "error")
    } finally { setAvatarBusy(false) }
  }
  const sendInvites = useMutation({
    mutationFn: () => api.post<{ invited: number[] }>(`/api/teams/${team.id}/invite`, { user_ids: [...invite] }),
    onSuccess: async ({ invited }) => {
      await invalidate()
      setInvite(new Set())
      toast(invited.length ? `${invited.length} ${invited.length === 1 ? "invitation" : "invitations"} sent.` : "Those admins are no longer available to invite.", invited.length ? "success" : "error")
    },
    onError: (error: Error) => toast(error.message, "error"),
  })
  const cancelInvite = useMutation({
    mutationFn: (userId: number) => api.post(`/api/teams/${team.id}/cancel-invite`, { user_id: userId }),
    onSuccess: async () => { await invalidate(); toast("Invitation cancelled.", "success") },
    onError: (error: Error) => toast(error.message, "error"),
  })
  const updateMember = useMutation({
    mutationFn: (change: NonNullable<typeof memberChange>) => api.post(`/api/teams/${team.id}/${change.action}`, { user_id: change.member.user_id }),
    onSuccess: async (_result, change) => {
      setMemberChange(null)
      await invalidate()
      toast(change.action === "remove" ? "Removed from the team." : "Manager changed.", "success")
    },
  })
  const invited = team.members.filter(m => m.status === "invited")
  const candidates = (eligible.data ?? []).filter(a => a.username.toLowerCase().includes(query.toLowerCase()))
  const toggle = (id: number) => setInvite(current => { const next = new Set(current); next.has(id) ? next.delete(id) : next.add(id); return next })
  return <Dialog open onOpenChange={open => !open && onClose()}>
    <DialogContent className="team-dialog team-manage-dialog">
      <DialogHeader><DialogTitle>Manage {team.name}</DialogTitle><DialogDescription>Invite, remove, or hand off the manager role for this team.</DialogDescription></DialogHeader>

      <section className="team-manage-section">
        <h3>Team photo</h3>
        <div className="team-avatar-row">
          <AccountAvatar name={team.name} src={teamAvatarSrc(team, session?.workspace_id)} size={48} />
          <div className="avatar-settings-controls">
            <input ref={fileInput} type="file" accept={ACCEPTED_AVATAR_TYPES} hidden disabled={avatarBusy} onChange={event => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ""
              if (file) void saveAvatar(file)
            }} />
            <div className="avatar-actions">
              <Button variant="outline" size="sm" disabled={avatarBusy} onClick={() => fileInput.current?.click()}>
                <ImagePlus size={15} aria-hidden="true" />{avatarBusy ? "Saving photo…" : team.avatar_revision ? "Change photo" : "Upload photo"}
              </Button>
              {team.avatar_revision && <Button variant="ghost" size="sm" disabled={avatarBusy} onClick={() => void saveAvatar(null)}>Remove photo</Button>}
            </div>
            <small>JPG, PNG, or WebP, up to 5 MB. Shown to every teammate.</small>
          </div>
        </div>
      </section>

      <section className="team-manage-section">
        <h3>Members</h3>
        <ul className="team-manage-list">
          {team.members.filter(m => m.status === "active").map(m => <li key={m.id}>
            <AccountAvatar name={m.username} src={avatar("admin", m.user_id)} size={24} /><span>{m.username}</span>
            {m.user_owner ? <span className="team-roster-tag">Owner</span> : null}
            {m.role === "manager" ? <span className="team-roster-tag">Manager</span> : <>
              <select aria-label={`Actions for ${m.username}`} className="team-manage-select" value="" disabled={updateMember.isPending} onChange={event => {
                const action = event.target.value
                if (action === "manager" || action === "remove") {
                  updateMember.reset()
                  setMemberChange({member:m, action})
                }
              }}>
                <option value="">Actions…</option>
                {m.user_enabled && <option value="manager">Make manager</option>}
                <option value="remove">Remove member</option>
              </select>
            </>}
          </li>)}
        </ul>
        {memberChange && <div className="tc-member-confirm">
          <strong>{memberChange.action === "remove" ? `Remove ${memberChange.member.username} from this team?`
            : `Make ${memberChange.member.username} the team manager?`}</strong>
          {memberChange.action === "manager" && <span>The current manager will become a member.</span>}
          {updateMember.error && <span role="alert" className="inline-error">{updateMember.error.message}</span>}
          <div className="team-dialog-actions">
            <Button size="sm" variant="outline" autoFocus disabled={updateMember.isPending} onClick={() => setMemberChange(null)}>Cancel</Button>
            <Button size="sm" variant={memberChange.action === "remove" ? "destructive" : "default"} disabled={updateMember.isPending}
              onClick={() => updateMember.mutate(memberChange)}>{updateMember.isPending ? "Saving…" : memberChange.action === "remove" ? "Remove member" : "Make manager"}</Button>
          </div>
        </div>}
      </section>

      {invited.length > 0 && <section className="team-manage-section">
        <h3>Pending invitations</h3>
        <ul className="team-manage-list">
          {invited.map(m => <li key={m.id}>
            <AccountAvatar name={m.username} src={avatar("admin", m.user_id)} size={24} /><span>{m.username}</span><span className="team-roster-status">Invited</span>
            <Button variant="ghost" size="icon" aria-label={`Cancel invitation to ${m.username}`} disabled={cancelInvite.isPending} onClick={() => cancelInvite.mutate(m.user_id)}><X size={15} /></Button>
          </li>)}
        </ul>
      </section>}

      <section className="team-manage-section">
        <h3>Invite more admins</h3>
        <input ref={inviteSearch} type="search" placeholder="Search admins…" value={query} onChange={event => setQuery(event.target.value)} />
        <ul className="team-invite-picker">
          {candidates.length === 0 && <li className="team-invite-empty">No eligible admins found.</li>}
          {candidates.map(a => <li key={a.id}><label><input type="checkbox" checked={invite.has(a.id)} onChange={() => toggle(a.id)} /><AccountAvatar name={a.username} src={avatar("admin", a.id)} size={22} />{a.username}{a.owner ? " (owner)" : ""}</label></li>)}
        </ul>
        <div className="team-dialog-actions">
          <Button size="sm" disabled={invite.size === 0 || sendInvites.isPending} onClick={() => sendInvites.mutate()}>{sendInvites.isPending ? "Sending…" : `Invite ${invite.size || ""}`.trim()}</Button>
        </div>
      </section>
      <div className="team-dialog-actions"><Button type="button" variant="outline" onClick={onClose}>Done</Button></div>
    </DialogContent>
  </Dialog>
}

function InterviewDrawer({ teamId, userId, week, trigger, onClose }: {
  teamId: string; userId: number; week: string; trigger: React.RefObject<HTMLButtonElement | null>; onClose: () => void
}) {
  const detail = useQuery({ queryKey: ["teams", teamId, "interviews", userId, week], queryFn: ({ signal }) => request<InterviewDetail>(`/api/teams/${teamId}/members/${userId}/interviews?week=${week}`, { signal }) })
  return <Dialog open onOpenChange={open => !open && onClose()}>
    <DialogContent className="team-dialog team-interview-drawer" onCloseAutoFocus={event => {
      if (trigger.current?.isConnected) {
        event.preventDefault()
        trigger.current.focus()
      }
    }}>
      <DialogHeader>
        <DialogTitle>{detail.data ? `${detail.data.username}'s interviews` : "Interviews"}</DialogTitle>
        <DialogDescription>{rangeLabel(week, moveWeek(week, 6))} · Chicago time</DialogDescription>
      </DialogHeader>
      {detail.isLoading && <Loading label="Loading interviews…" />}
      {detail.error && <div className="tc-activity-status" role="alert">
        <span>Couldn’t load the interview calendar.</span>
        <Button size="sm" variant="outline" onClick={() => void detail.refetch()} disabled={detail.isFetching}>Try again</Button>
      </div>}
      {detail.data && (detail.data.interviews.length === 0
        ? <p className="team-activity-empty">No interviews this week.</p>
        : <ul className="team-interview-list">
          {detail.data.interviews.map((item, i) => <li key={i}>
            <span className="team-interview-list-date">{shortDate(item.date)}</span>
            <span className="team-interview-list-time">{item.time}</span>
            <span className="team-interview-list-duration">{item.duration_minutes != null ? `${item.duration_minutes} min` : "—"}</span>
          </li>)}
        </ul>)}
    </DialogContent>
  </Dialog>
}
