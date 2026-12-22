import { useMemo } from "react"
import "./team-activity-chart.css"

export type TeamHistory = { week_start: string; daily: number[]; interviews_total: number }
export type TeamMember = { user_id: number; username: string; role: "manager" | "member"; available: boolean; daily: Record<string, number>; applications_total: number; interviews_total: number; history?: TeamHistory[] }

const DAY_LABEL = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" })
export const dayLabel = (iso: string) => DAY_LABEL.format(new Date(`${iso}T12:00:00Z`))

/** A stable color per member, assigned once in a fixed order (by user id) so a
 * membership change never repaints the survivors. */
export function useMemberColors(members: Pick<TeamMember, "user_id">[]) {
  const key = members.map(m => m.user_id).sort((a,b) => a-b).join(",")
  return useMemo(() => {
    const ordered = [...members].sort((a, b) => a.user_id - b.user_id)
    const colors = new Map(ordered.map((m, i) => [m.user_id, `var(--activity-color-${i % 7})`]))
    return (id: number) => colors.get(id) ?? "var(--muted-foreground)"
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
}

/** A teammate's week at a glance: seven thin, rounded bars (Mon..Sun), scaled against
 * the whole team's week so rows stay visually comparable. A native title gives the
 * day and count on hover — this is a glance, not an interactive chart. */
export function ActivitySparkline({ days, daily, max, color, name }: { days: string[]; daily: Record<string, number>; max: number; color: string; name: string }) {
  return <span className="team-spark" role="img" aria-label={`${name}'s applications per day, ${dayLabel(days[0])} through ${dayLabel(days[days.length - 1])}`}>
    {days.map(day => {
      const count = daily[day] ?? 0
      const pct = count === 0 ? 0 : Math.max(14, Math.round((count / max) * 100))
      return <span key={day} className="team-spark-bar" title={`${dayLabel(day)}: ${count.toLocaleString()}`}>
        <span className="team-spark-bar-fill" style={count ? { height: `${pct}%`, background: color } : undefined} />
      </span>
    })}
  </span>
}
