import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { api, request } from "@/lib/api"

type Limits = { completed_period: "30_days" | "permanent" }
const PERIODS = [
  ["30_days", "For 30 days", "Counts links added in the last 30 days, so a company opens up again by itself."],
  ["permanent", "Permanently", "Counts every completed link, so the company stays closed for that profile."],
] as const

export default function SourcingCompanyLimits() {
  const client = useQueryClient(), key = ["sourcing-company-limits"]
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => request<Limits>("/api/sourcing/company-limits", { signal }) })
  const save = useMutation({
    mutationFn: (completed_period: Limits["completed_period"]) => api.post<Limits>("/api/sourcing/company-limits", { completed_period }),
    onSuccess: async data => { await client.cancelQueries({ queryKey: key }); client.setQueryData(key, data) },
  })
  const value = save.isPending ? save.variables : query.data?.completed_period
  const error = query.error || save.error
  return <div className="company-limits-view">
    <p className="form-hint">Applies to every profile, across all its bidders.</p>
    <fieldset className="company-limits" disabled={!query.data || save.isPending}>
      <legend>After more than 2 completed links for a company, stop new links</legend>
      {PERIODS.map(([period, label, hint]) => <label key={period}>
        <input type="radio" name="completed-period" value={period} checked={value === period} onChange={() => save.mutate(period)} />
        <span><strong>{label}</strong><small>{hint}</small></span>
      </label>)}
    </fieldset>
    <p className="form-hint">New links are also left out while a profile is interviewing with a company, and for 30 days after the last interview.</p>
    {error && <p role="alert" className="inline-error">{error.message}</p>}
    <p role="status" className="form-hint">{save.isPending ? "Saving…" : save.isSuccess ? "Saved. New links follow this from now on." : ""}</p>
  </div>
}
