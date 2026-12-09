import { useEffect, useRef, useState, type ReactNode } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowDownRight, ArrowUpRight, BarChart3, CalendarDays, ChevronLeft, ChevronRight, FileText, ImagePlus, Lock, Mail, Plus, Settings2, UserPlus, Users, X } from "lucide-react"
import { Area, Bar, BarChart, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"
import { api, getWorkspaceIdentityRevision, request, type Session } from "@/lib/api"
import { isPageDate, usePageState } from "@/lib/page-state"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { EmptyState, Loading, PageHeading, useToast } from "@/components/common"
import { AccountAvatar, ACCEPTED_AVATAR_TYPES, avatarPixels, useAccountAvatars } from "@/components/account-avatar"
import { CountUp } from "@/components/count-up"
import { chartMotion, useReducedMotion } from "@/lib/motion"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import { dayLabel, useMemberColors, type TeamMember } from "@/components/team-activity-chart"
import "./team-channel.css"

type Member = { id: number; user_id: number; username: string; role: "manager" | "member"; status: "invited" | "active" | "declined" | "removed" | "cancelled"; user_enabled: boolean; user_owner?: boolean; invited_at: number; active_since: number | null }
type Team = { id: string; name: string; created_at: number; members: Member[]; manager: Member | null; my_role: "owner" | "manager" | "member" | null; avatar_revision?: string | null }
type PendingInvite = { team_id: string; team_name: string; invited_at: number; manager_name: string | null }
type TeamsResponse = { teams: Team[]; pending_invites: PendingInvite[]; is_owner: boolean }
type Eligible = { id: number; username: string; owner?: boolean; workspace_name: string }
type ActivityResponse = { team_id: string; team_name: string; week_start: string; week_end: string; members: TeamMember[] }
type InterviewDetail = { user_id: number; username: string; week_start: string; interviews: { date: string; time: string; duration_minutes: number | null }[] }
type ApplicationStatus = "applied" | "interview" | "rejected"
type ApplicationDetail = { user_id: number; username: string; week_start: string; applications: { date: string; status: ApplicationStatus }[] }

const STATUS_LABEL: Record<ApplicationStatus, string> = { applied: "Applied", interview: "Interview", rejected: "Rejected" }

const moveWeek = (iso: string, delta: number) => { const date = new Date(`${iso}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + delta); return date.toISOString().slice(0, 10) }
const weekDays = (weekStart: string) => Array.from({ length: 7 }, (_, i) => moveWeek(weekStart, i))
const shortDate = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
const longDate = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" })
const rangeLabel = (start: string, end: string) => `${shortDate(start)} – ${shortDate(end)}, ${end.slice(0, 4)}`
const localIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` }
const mondayOf = (iso: string) => moveWeek(iso, -((new Date(`${iso}T12:00:00Z`).getUTCDay() + 6) % 7))
/** How many of the week's seven days have started: 0 for a future week, 7 for a finished one. */
const elapsedDays = (weekStart: string, today: string) => today < weekStart ? 0 : today > moveWeek(weekStart, 6) ? 7 : Math.round((Date.parse(today) - Date.parse(weekStart)) / 86_400_000) + 1
const teamAvatarSrc = (team: Pick<Team, "id" | "avatar_revision">, workspaceId: string | undefined) =>
  team.avatar_revision ? `/api/teams/${team.id}/avatar?${new URLSearchParams({ workspace: workspaceId ?? "", v: team.avatar_revision })}` : undefined

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
const dayTotals = (members: TeamMember[], days: string[]) => days.map(day => sum(members.map(m => m.daily[day] ?? 0)))
/** Percent change, or null when there is nothing to compare against. */
const change = (current: number, previous: number) => previous > 0 ? Math.round(((current - previous) / previous) * 100) : null
/** Room for the widest y-axis label, so four-digit totals are never cut off. */
const axisWidth = (max: number) => Math.ceil(max * 1.2).toLocaleString("en-US").length * 7 + 12
const oneDecimal = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 1, minimumFractionDigits: value % 1 ? 1 : 0 })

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
  const [applicationsFor, setApplicationsFor] = useState<number | null>(null)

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
  const previousWeek = activity.data ? moveWeek(activity.data.week_start, -7) : ""
  const lastWeek = useQuery({
    queryKey: ["teams", activeSelected, "activity", previousWeek],
    queryFn: ({ signal }) => request<ActivityResponse>(`/api/teams/${activeSelected}/activity?week=${previousWeek}`, { signal }),
    enabled: !!activeSelected && !!previousWeek,
    placeholderData: (previous, previousQuery) => previousQuery?.queryKey[1] === activeSelected ? previous : undefined,
  })
  const colorFor = useMemberColors(activity.data?.members ?? [])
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

  // Everything below the filter row is scoped to the chosen teammate(s), so the numbers always agree.
  // A manager with no activity at all this week isn't one of the people applying, so they stay out of the charts and averages.
  const reporting = allMembers.filter(m => m.available && !(m.role === "manager" && m.applications_total === 0 && m.interviews_total === 0))
  const unavailable = allMembers.filter(m => !m.available).length
  const scope = memberFilter === "all" ? reporting : reporting.filter(m => String(m.user_id) === memberFilter)
  const scopeIds = new Set(scope.map(m => m.user_id))
  const lastScope = (lastWeek.data?.members ?? []).filter(m => m.available && scopeIds.has(m.user_id))
  const elapsed = weekStart ? elapsedDays(weekStart, localIso()) : 0
  // Today is still being counted, so comparisons use finished days only; a partial day would always look like a drop.
  const partial = elapsed > 0 && elapsed < 7
  const complete = partial ? elapsed - 1 : elapsed
  const span = !days.length || complete < 1 ? "" : complete >= 7 ? "the week" : complete === 1 ? dayLabel(days[0]) : `${dayLabel(days[0])}–${dayLabel(days[complete - 1])}`
  const compareLabel = complete >= 7 ? "vs last week" : `vs last ${span}`
  const thisDaily = dayTotals(scope, days)
  const lastDaily = weekStart ? dayTotals(lastScope, weekDays(moveWeek(weekStart, -7))) : []
  const applications = sum(thisDaily)
  const applicationsDone = sum(thisDaily.slice(0, complete))
  const applicationsThen = sum(lastDaily.slice(0, complete))
  const interviews = sum(scope.map(m => m.interviews_total))
  const interviewsThen = sum(lastScope.map(m => m.interviews_total))
  const average = complete > 0 && scope.length > 0 ? applicationsDone / complete / scope.length : null
  const compared = !lastWeek.isLoading && !lastWeek.isError && !!lastWeek.data
  const activeCount = selected?.members.filter(m => m.status === "active").length ?? 0
  const invitedCount = selected?.members.filter(m => m.status === "invited").length ?? 0
  const bestDay = thisDaily.slice(0, elapsed).reduce<{ index: number; count: number } | null>((best, count, index) => count > (best?.count ?? 0) ? { index, count } : best, null)
  const isCurrentWeek = !!weekStart && weekStart === mondayOf(localIso())
  const colors = (id: number) => colorFor(id)
  // The per-member interview bar below is scaled against the whole reporting team, not
  // the current filter, so a row's length stays comparable whichever teammate is picked.
  const maxInterviews = Math.max(1, ...reporting.map(m => m.interviews_total))
  const orderedMembers = selected ? [...selected.members].filter(m => m.status === "active" || m.status === "invited")
    .sort((a, b) => Number(b.status === "active") - Number(a.status === "active") || Number(b.role === "manager") - Number(a.role === "manager") || a.username.localeCompare(b.username)) : []
  const filterValue = memberFilter === "all" || scopeIds.has(Number(memberFilter)) || !allMembers.length ? memberFilter : "all"

  const controls = <div className="team-channel-controls">
    {myTeams.length > 1 && <select className="team-select" aria-label="Team" value={activeSelected ?? ""} onChange={event => { setTeamId(event.target.value); setMemberFilter("all") }}>
      {myTeams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
    </select>}
    <div className="tc-week" role="group" aria-label="Week">
      <Button variant="ghost" size="icon" aria-label="Previous week" disabled={!weekStart} onClick={() => weekStart && setWeek(moveWeek(weekStart, -7))}><ChevronLeft size={16} /></Button>
      <span className="tc-week-label"><CalendarDays size={15} aria-hidden="true" />
        {weekStart ? <>{isCurrentWeek && <strong>This week</strong>}<span>{rangeLabel(weekStart, activity.data!.week_end)}</span></> : "Loading…"}
      </span>
      <Button variant="ghost" size="icon" aria-label="Next week" disabled={!weekStart} onClick={() => weekStart && setWeek(moveWeek(weekStart, 7))}><ChevronRight size={16} /></Button>
    </div>
    {week && !isCurrentWeek && <Button variant="outline" size="sm" onClick={() => setWeek("")}>This week</Button>}
    {reporting.length > 1 && <label className="tc-filter"><Users size={15} aria-hidden="true" /><span className="sr-only">Show</span>
      <select aria-label="Show" value={filterValue} onChange={event => setMemberFilter(event.target.value)}>
        <option value="all">All members ({reporting.length})</option>
        {reporting.map(m => <option key={m.user_id} value={m.user_id}>{m.username}</option>)}
      </select>
    </label>}
    {isOwner && myTeams.length > 0 && <Button size="sm" onClick={() => setCreating(true)}><Plus size={15} aria-hidden="true" />Create team</Button>}
  </div>

  return <div className="page-wrap team-channel-page">
    <PageHeading title={selected?.name ?? "Team Channel"} description={selected ? `${canManage ? "Manager view" : "Member view"} · Weekly overview` : undefined} action={controls}
      icon={selected && <AccountAvatar name={selected.name} src={teamAvatarSrc(selected, session?.workspace_id)} size={32} />} />

    {pending.length > 0 && <section className="team-pending-invites" aria-label="Pending team invitations">
      {pending.map(invite => <Card key={invite.team_id} className="team-pending-card">
        <div><Mail size={17} aria-hidden="true" /><div>
          <strong>{invite.team_name}</strong>
          <p>Managed by {invite.manager_name || "an admin"}. If you accept, your daily application counts and weekly interview counts become visible to this team's manager and members — never company names, recruiters, links, or mail content.</p>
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

    {selected && <div className="tc-layout">
      <div className={`tc-main${activity.isPlaceholderData ? " is-refreshing" : ""}`}>
        <section className="tc-kpis" aria-label="This week at a glance">
          <Kpi icon={<FileText size={16} />} label="Applications" value={<CountUp value={applications} />} loading={activity.isLoading}
            delta={complete > 0 ? (compared ? <Delta pct={change(applicationsDone, applicationsThen)} label={compareLabel} /> : null) : partial ? <span className="tc-delta-label">Comparison starts tomorrow</span> : null} />
          <Kpi icon={<CalendarDays size={16} />} label="Interviews" value={<CountUp value={interviews} />} loading={activity.isLoading}
            delta={compared ? <Delta pct={change(interviews, interviewsThen)} label="vs last week" /> : null} />
          <Kpi icon={<BarChart3 size={16} />} label="Daily avg / member" value={average == null ? "–" : <CountUp value={average} format={oneDecimal} />} loading={activity.isLoading}
            delta={average == null ? null : <span className="tc-delta-label">Over {span}, {scope.length} {scope.length === 1 ? "member" : "members"}</span>} />
          <Kpi icon={<Users size={16} />} label="Active members" value={<><CountUp value={activeCount} /><small> / {activeCount + invitedCount}</small></>} loading={false}
            delta={<span className="tc-delta-label">{unavailable ? `${unavailable} unavailable` : invitedCount ? `${invitedCount} invited, not yet joined` : "Everyone is reporting"}</span>} />
        </section>

        <Card className="tc-card">
          <header className="tc-card-head">
            <div><h2>Applications per member</h2><p>{partial ? `Daily, ${dayLabel(days[0])} to ${dayLabel(days[elapsed - 1])} so far` : "Daily, Monday to Sunday"}</p></div>
            <ul className="tc-legend" aria-label="Members">
              {reporting.map(m => <li key={m.user_id}>
                <button type="button" className={`tc-legend-item${filterValue !== "all" && !scopeIds.has(m.user_id) ? " is-dim" : ""}`} aria-pressed={filterValue === String(m.user_id)}
                  title={filterValue === String(m.user_id) ? "Show everyone" : `Show only ${m.username}`}
                  onClick={() => setMemberFilter(filterValue === String(m.user_id) ? "all" : String(m.user_id))}>
                  <i style={{ background: colors(m.user_id) }} aria-hidden="true" />{m.username}</button>
              </li>)}
            </ul>
          </header>
          {activity.isLoading ? <Loading label="Loading activity…" />
            : activity.error ? <p role="alert" className="inline-error">{(activity.error as Error).message}</p>
            : scope.length === 0 ? <p className="team-activity-empty">No teammate is reporting activity yet.</p>
            : applications === 0 ? <p className="team-activity-empty">No applications recorded {isCurrentWeek ? "yet this week" : "this week"}.</p>
            : <MemberDayChart members={scope} days={days} colors={colors} />}
          <ChartTable caption="Applications per member per day" days={days} members={scope} />
        </Card>

        <Card className="tc-card">
          <header className="tc-card-head">
            <div><h2>Team applications</h2><p>Daily total against the week before</p></div>
            <ul className="tc-legend" aria-label="Lines">
              <li><i className="is-line" style={{ background: "var(--primary)" }} aria-hidden="true" />{isCurrentWeek ? "This week" : "This period"}</li>
              {partial && <li><i className="is-line is-dotted" aria-hidden="true" />Today, so far</li>}
              <li><i className="is-line is-dashed" aria-hidden="true" />{isCurrentWeek ? "Last week" : "Week before"}</li>
            </ul>
          </header>
          {activity.isLoading ? <Loading label="Loading activity…" /> : scope.length === 0 ? <p className="team-activity-empty">Nothing to compare yet.</p>
            : <TeamLineChart days={days} current={thisDaily} previous={lastDaily} elapsed={elapsed} complete={complete} />}
          {bestDay && <p className="tc-insight">Best day: <strong>{longDate(days[bestDay.index])}</strong> with {bestDay.count.toLocaleString()} {bestDay.count === 1 ? "application" : "applications"}.</p>}
        </Card>


        <p className="tc-privacy"><Lock size={13} aria-hidden="true" />Status only — no company names, recruiters, links, or mail content.</p>
      </div>

      <aside className="tc-side" aria-label="Team">
        <Card className="tc-card tc-roster">
          <header className="tc-card-head">
            <div><h2>Team</h2></div>
          </header>
          {canManage && <div className="tc-roster-actions">
            <Button size="sm" onClick={() => setManaging("invite")}><UserPlus size={15} aria-hidden="true" />Invite member</Button>
            <Button variant="outline" size="sm" onClick={() => setManaging("manage")}><Settings2 size={15} aria-hidden="true" />Manage team</Button>
          </div>}
          {orderedMembers.length === 0
            ? <p className="team-activity-empty">No teammates yet.</p>
            : <ul className="tc-members">
              {orderedMembers.map(m => {
                const isSelf = m.user_id === session?.user_id
                const stats = statsByUser.get(m.user_id)
                const able = canOpen(m.user_id)
                return <li key={m.id} className={`tc-member${m.status !== "active" ? " is-invited" : ""}`}>
                  <AccountAvatar name={m.username} src={avatar("admin", m.user_id)} size={34} />
                  <div className="tc-member-body">
                    <div className="tc-member-line">
                      <span className={`team-activity-name${m.status !== "active" ? " team-activity-name-muted" : ""}`}>{m.username}{isSelf ? " (you)" : ""}</span>
                      <span className="team-activity-tags">
                        {m.status === "invited" && <span className="team-roster-tag">Invited</span>}
                        {m.role === "manager" && <span className="team-roster-tag is-manager">Manager</span>}
                        {m.user_owner ? <span className="team-roster-tag">Owner</span> : null}
                        {stats && !stats.available && <span className="team-roster-tag team-roster-tag-warn">Unavailable</span>}
                        {isSelf && <button type="button" className="team-avatar-edit" aria-label="Edit your profile photo" title="Edit your profile photo"
                          onClick={() => { window.location.href = "/settings#profile-photo" }}><ImagePlus size={13} aria-hidden="true" /></button>}
                      </span>
                    </div>
                    {m.status === "active" && (stats?.available && m.role === "manager" && stats.applications_total === 0 && stats.interviews_total === 0
                      ? <span className="team-activity-unavailable">No activity this week</span>
                      : stats?.available
                      ? <div className="tc-member-stats">
                        <StatButton icon={<FileText size={13} aria-hidden="true" />} count={stats.applications_total} noun="application" username={m.username} detail="View application status."
                          can={able} onOpen={() => setApplicationsFor(m.user_id)} />
                        <InterviewStat count={stats.interviews_total} max={maxInterviews} color={colors(m.user_id)} username={m.username}
                          can={able} onOpen={() => setInterviewFor(m.user_id)} />
                      </div>
                      : <span className="team-activity-unavailable">{stats ? "Activity isn't available right now" : "–"}</span>)}
                  </div>
                </li>
              })}
            </ul>}
          {(selected.my_role === "member" || (selected.my_role === "owner" && myMembership?.status === "active" && myMembership.role === "member")) && <LeaveTeamButton teamId={selected.id} />}
        </Card>
      </aside>
    </div>}

    {creating && <CreateTeamDialog onClose={() => setCreating(false)} />}
    {managing && selected && <ManageTeamDialog team={selected} focusInvite={managing === "invite"} onClose={() => setManaging(false)} />}
    {interviewFor != null && selected && weekStart && <InterviewDrawer teamId={selected.id} userId={interviewFor} week={weekStart} onClose={() => setInterviewFor(null)} />}
    {applicationsFor != null && selected && weekStart && <ApplicationDrawer teamId={selected.id} userId={applicationsFor} week={weekStart} onClose={() => setApplicationsFor(null)} />}
  </div>
}

function Kpi({ icon, label, value, delta, loading }: { icon: ReactNode; label: string; value: ReactNode; delta: ReactNode; loading: boolean }) {
  return <div className="tc-kpi">
    <div className="tc-kpi-top"><span className="tc-kpi-icon" aria-hidden="true">{icon}</span><span className="tc-kpi-label">{label}</span></div>
    <strong className={`tc-kpi-value${loading ? " is-loading" : ""}`}>{loading ? "–" : value}</strong>
    <span className="tc-kpi-delta">{delta}</span>
  </div>
}

/** A signed change with an arrow and a sign, so direction never depends on color alone. */
function Delta({ pct, label }: { pct: number | null; label: string }) {
  if (pct == null) return <span className="tc-delta-label">{label}: no data</span>
  const tone = pct > 0 ? "up" : pct < 0 ? "down" : "flat"
  return <>
    <span className={`tc-delta is-${tone}`}>
      {tone === "up" && <ArrowUpRight size={13} aria-hidden="true" />}{tone === "down" && <ArrowDownRight size={13} aria-hidden="true" />}
      {tone === "up" ? "+" : tone === "down" ? "−" : ""}{Math.abs(pct)}%
    </span>
    <span className="tc-delta-label">{label}</span>
  </>
}

type TickProps = { x?: number; y?: number; payload?: { value: string } }
function DayTick({ x = 0, y = 0, payload }: TickProps) {
  const day = payload?.value ?? ""
  return <g transform={`translate(${x},${y})`}>
    <text textAnchor="middle" dy={16} className="tc-tick tc-tick-day">{dayLabel(day)}</text>
    <text textAnchor="middle" dy={31} className="tc-tick tc-tick-date">{shortDate(day)}</text>
  </g>
}

type TipProps = { active?: boolean; label?: string; payload?: { dataKey?: string | number; value?: number | null }[] }

function MemberDayChart({ members, days, colors }: { members: TeamMember[]; days: string[]; colors: (id: number) => string }) {
  const motion = chartMotion(useReducedMotion())
  const rows = days.map(day => ({ day, ...Object.fromEntries(members.map(m => [`u${m.user_id}`, m.daily[day] ?? 0])) }))
  const names = new Map(members.map(m => [`u${m.user_id}`, m]))
  const Tip = ({ active, label, payload }: TipProps) => {
    if (!active || !payload?.length || !label) return null
    const lines = payload.map(p => ({ member: names.get(String(p.dataKey)), value: p.value ?? 0 })).filter(l => l.member).sort((a, b) => b.value - a.value)
    return <div className="tc-tip" role="tooltip">
      <div className="tc-tip-title">{longDate(label)}</div>
      {lines.map(l => <div key={l.member!.user_id} className="tc-tip-row"><i style={{ background: colors(l.member!.user_id) }} aria-hidden="true" /><span>{l.member!.username}</span><strong>{l.value.toLocaleString()}</strong></div>)}
      <div className="tc-tip-row is-total"><span>Total</span><strong>{sum(lines.map(l => l.value)).toLocaleString()}</strong></div>
    </div>
  }
  return <div className="tc-chart" aria-hidden="true">
    <ResponsiveContainer width="100%" height={270}>
      <BarChart data={rows} barGap={2} barCategoryGap="20%" margin={{ top: 8, right: 8, left: 0, bottom: 4 }}>
        <CartesianGrid vertical={false} stroke="var(--ui-hairline)" />
        <XAxis dataKey="day" tickLine={false} axisLine={false} interval={0} height={42} tick={<DayTick />} />
        <YAxis tickLine={false} axisLine={false} allowDecimals={false} width={axisWidth(Math.max(1, ...rows.flatMap(r => members.map(m => m.daily[r.day] ?? 0))))} tick={{ className: "tc-tick" }} />
        <Tooltip cursor={{ fill: "var(--nav-hover)", fillOpacity: .55 }} content={<Tip />} isAnimationActive={false} />
        {members.map(m => <Bar key={m.user_id} dataKey={`u${m.user_id}`} fill={colors(m.user_id)} radius={[4, 4, 0, 0]} maxBarSize={20} {...motion} />)}
      </BarChart>
    </ResponsiveContainer>
  </div>
}

function TeamLineChart({ days, current, previous, elapsed, complete }: { days: string[]; current: number[]; previous: number[]; elapsed: number; complete: number }) {
  const motion = chartMotion(useReducedMotion())
  const partial = elapsed > complete
  // Finished days are a solid line; today, still being counted, is a dotted run that ends in an open marker.
  const rows = days.map((day, i) => ({
    day,
    done: i < complete ? current[i] : null,
    today: partial && (i === complete - 1 || i === complete) && i < elapsed ? current[i] : null,
    wash: i < elapsed ? current[i] : null,
    previous: previous[i] ?? null,
  }))
  const Tip = ({ active, label, payload }: TipProps) => {
    if (!active || !payload?.length || !label) return null
    const value = (key: string) => payload.find(p => p.dataKey === key)?.value
    const doneValue = value("done"), todayValue = value("today"), then = value("previous")
    return <div className="tc-tip" role="tooltip">
      <div className="tc-tip-title">{longDate(label)}</div>
      {doneValue != null && <div className="tc-tip-row"><i className="is-line" style={{ background: "var(--primary)" }} aria-hidden="true" /><span>This week</span><strong>{doneValue.toLocaleString()}</strong></div>}
      {doneValue == null && todayValue != null && <div className="tc-tip-row"><i className="is-line is-dotted" aria-hidden="true" /><span>Today, so far</span><strong>{todayValue.toLocaleString()}</strong></div>}
      {then != null && <div className="tc-tip-row"><i className="is-line is-dashed" aria-hidden="true" /><span>Last week</span><strong>{then.toLocaleString()}</strong></div>}
    </div>
  }
  const marker = (open: boolean) => ({ cx, cy, index }: { cx?: number; cy?: number; index?: number }) =>
    index === elapsed - 1 && cx != null && cy != null
      ? (open ? <circle cx={cx} cy={cy} r={5} fill="var(--card)" stroke="var(--primary)" strokeWidth={2.5} /> : <circle cx={cx} cy={cy} r={5} fill="var(--primary)" stroke="var(--card)" strokeWidth={2} />)
      : <g />
  const peak = Math.max(1, ...rows.flatMap(r => [r.wash ?? 0, r.previous ?? 0]))
  return <div className="tc-chart" aria-hidden="true">
    <ResponsiveContainer width="100%" height={200}>
      <ComposedChart data={rows} margin={{ top: 12, right: 12, left: 0, bottom: 4 }}>
        <CartesianGrid vertical={false} stroke="var(--ui-hairline)" />
        <XAxis dataKey="day" tickLine={false} axisLine={false} interval={0} height={24} tick={({ x, y, payload }: TickProps) => <text x={x} y={(y ?? 0) + 14} textAnchor="middle" className="tc-tick">{dayLabel(payload?.value ?? "")}</text>} />
        <YAxis tickLine={false} axisLine={false} allowDecimals={false} width={axisWidth(peak)} tick={{ className: "tc-tick" }} />
        <Tooltip cursor={{ stroke: "var(--border)", strokeWidth: 1 }} content={<Tip />} isAnimationActive={false} />
        <Area dataKey="wash" stroke="none" fill="var(--primary)" fillOpacity={.1} connectNulls={false} activeDot={false} {...motion} />
        <Line dataKey="previous" stroke="var(--muted-foreground)" strokeWidth={2} strokeDasharray="5 4" dot={false} activeDot={false} {...motion} />
        <Line dataKey="done" stroke="var(--primary)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" dot={marker(false)} activeDot={{ r: 5, fill: "var(--primary)", stroke: "var(--card)", strokeWidth: 2 }} connectNulls={false} {...motion} />
        <Line dataKey="today" stroke="var(--primary)" strokeWidth={2} strokeLinecap="round" strokeDasharray="1 6" dot={marker(true)} activeDot={false} connectNulls={false} {...motion} />
      </ComposedChart>
    </ResponsiveContainer>
  </div>
}

/** The same numbers as the bar chart, for screen readers and anyone who prefers a table. */
function ChartTable({ caption, days, members }: { caption: string; days: string[]; members: TeamMember[] }) {
  if (members.length === 0) return null
  return <table className="sr-only">
    <caption>{caption}</caption>
    <thead><tr><th scope="col">Member</th>{days.map(day => <th key={day} scope="col">{shortDate(day)}</th>)}</tr></thead>
    <tbody>{members.map(m => <tr key={m.user_id}><th scope="row">{m.username}</th>{days.map(day => <td key={day}>{m.daily[day] ?? 0}</td>)}</tr>)}</tbody>
  </table>
}

/** A compact stat for the narrow team panel: an icon stands in for the word ("applications",
 * "interviews"), so the row stays brief without losing meaning — the full sentence still
 * reaches assistive tech through aria-label. */
function StatButton({ icon, count, noun, username, detail, can, onOpen }: { icon: ReactNode; count: number; noun: string; username: string; detail: string; can: boolean; onOpen: () => void }) {
  const plural = count === 1 ? noun : `${noun}s`
  const label = `${username}: ${count.toLocaleString()} ${plural} this week. ${detail}`
  const content = <><span className="tc-stat-icon">{icon}</span><strong>{count.toLocaleString()}</strong></>
  if (!can) return <div className="team-activity-stat team-activity-stat-static" aria-label={label}>{content}</div>
  return <button type="button" className="team-activity-stat" aria-label={label} onClick={onOpen}>{content}</button>
}

/** The team panel's interview count, as a miniature version of the "Interviews this week"
 * bars: a short fill in the member's own color (the same identity as the big chart and
 * legend), scaled against the team's week so rows stay comparable, ending in the count.
 * No axis or word label — the row is already named by the teammate beside it. */
function InterviewStat({ count, max, color, username, can, onOpen }: { count: number; max: number; color: string; username: string; can: boolean; onOpen: () => void }) {
  const pct = count === 0 ? 0 : Math.max(10, Math.round((count / max) * 100))
  const label = `${username}: ${count.toLocaleString()} ${count === 1 ? "interview" : "interviews"} this week. View interview calendar.`
  const content = <>
    <span className="tc-mini-bar" aria-hidden="true"><span className="tc-mini-bar-fill" style={count ? { width: `${pct}%`, background: color } : undefined} /></span>
    <strong>{count.toLocaleString()}</strong>
  </>
  if (!can) return <div className="team-activity-stat team-activity-stat-static tc-stat-interviews" aria-label={label}>{content}</div>
  return <button type="button" className="team-activity-stat tc-stat-interviews" aria-label={label} onClick={onOpen}>{content}</button>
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
    onSuccess: async () => { await invalidate(); setInvite(new Set()); toast("Invitation(s) sent.", "success") },
    onError: (error: Error) => toast(error.message, "error"),
  })
  const cancelInvite = useMutation({
    mutationFn: (userId: number) => api.post(`/api/teams/${team.id}/cancel-invite`, { user_id: userId }),
    onSuccess: async () => { await invalidate(); toast("Invitation cancelled.", "success") },
    onError: (error: Error) => toast(error.message, "error"),
  })
  const removeMember = useMutation({
    mutationFn: (userId: number) => api.post(`/api/teams/${team.id}/remove`, { user_id: userId }),
    onSuccess: async () => { await invalidate(); toast("Removed from the team.", "success") },
    onError: (error: Error) => toast(error.message, "error"),
  })
  const changeManager = useMutation({
    mutationFn: (userId: number) => api.post(`/api/teams/${team.id}/manager`, { user_id: userId }),
    onSuccess: async () => { await invalidate(); toast("Manager changed.", "success") },
    onError: (error: Error) => toast(error.message, "error"),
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
              <select aria-label={`Change manager to ${m.username}`} className="team-manage-select" defaultValue="" onChange={event => { if (event.target.value) { changeManager.mutate(m.user_id); event.target.value = "" } }}>
                <option value="">Actions…</option>
                <option value="promote">Make manager</option>
              </select>
              <Button variant="ghost" size="icon" aria-label={`Remove ${m.username}`} disabled={removeMember.isPending} onClick={() => removeMember.mutate(m.user_id)}><X size={15} /></Button>
            </>}
          </li>)}
        </ul>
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

function InterviewDrawer({ teamId, userId, week, onClose }: { teamId: string; userId: number; week: string; onClose: () => void }) {
  const detail = useQuery({ queryKey: ["teams", teamId, "interviews", userId, week], queryFn: ({ signal }) => request<InterviewDetail>(`/api/teams/${teamId}/members/${userId}/interviews?week=${week}`, { signal }) })
  return <Dialog open onOpenChange={open => !open && onClose()}>
    <DialogContent className="team-dialog team-interview-drawer">
      <DialogHeader>
        <DialogTitle>{detail.data ? `${detail.data.username}'s interviews` : "Interviews"}</DialogTitle>
        <DialogDescription>Dates, times, and durations only — no company, role, recruiter, link, or mail content.</DialogDescription>
      </DialogHeader>
      {detail.isLoading && <Loading label="Loading interviews…" />}
      {detail.error && <p role="alert" className="inline-error">{(detail.error as Error).message}</p>}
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

function ApplicationDrawer({ teamId, userId, week, onClose }: { teamId: string; userId: number; week: string; onClose: () => void }) {
  const detail = useQuery({ queryKey: ["teams", teamId, "applications", userId, week], queryFn: ({ signal }) => request<ApplicationDetail>(`/api/teams/${teamId}/members/${userId}/applications?week=${week}`, { signal }) })
  return <Dialog open onOpenChange={open => !open && onClose()}>
    <DialogContent className="team-dialog team-interview-drawer">
      <DialogHeader>
        <DialogTitle>{detail.data ? `${detail.data.username}'s applications` : "Applications"}</DialogTitle>
        <DialogDescription>Status only — no company, role, recruiter, link, or mail content.</DialogDescription>
      </DialogHeader>
      {detail.isLoading && <Loading label="Loading applications…" />}
      {detail.error && <p role="alert" className="inline-error">{(detail.error as Error).message}</p>}
      {detail.data && (detail.data.applications.length === 0
        ? <p className="team-activity-empty">No applications this week.</p>
        : <ul className="team-application-list">
          {detail.data.applications.map((item, i) => <li key={i}>
            <span className="team-interview-list-date">{shortDate(item.date)}</span>
            <span className={`team-status-badge status-${item.status}`}><span className="team-status-dot" aria-hidden="true" />{STATUS_LABEL[item.status] ?? item.status}</span>
          </li>)}
        </ul>)}
    </DialogContent>
  </Dialog>
}
