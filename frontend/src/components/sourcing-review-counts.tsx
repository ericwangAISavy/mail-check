import {useQuery} from "@tanstack/react-query"
import {useAuth} from "@/components/auth"
import {request} from "@/lib/api"

export const screenshotReviewCountsKey = ["screenshot-review-counts"] as const

type ReviewCounts = {total: number; books: Record<number, number>; tabs: Record<number, number>}

export function useScreenshotReviewCounts(poll = false) {
  const {role, session} = useAuth()
  return useQuery({
    queryKey: [...screenshotReviewCountsKey, session?.workspace_id],
    queryFn: ({signal}) => request<ReviewCounts>("/api/browser-confirmation/review-counts", {signal}),
    enabled: role === "admin",
    staleTime: 12_000,
    refetchInterval: role === "admin" && poll ? 15_000 : false,
    retry: false,
  }).data
}

export function screenshotReviewLabel(count: number) {
  return `${count.toLocaleString()} screenshot${count === 1 ? "" : "s"} awaiting review`
}

export function ScreenshotReviewCount({count}: {count: number}) {
  if (!count) return null
  const label = screenshotReviewLabel(count)
  return <span className="screenshot-review-count" title={label}>
    <span aria-hidden="true">{count > 999 ? "999+" : count.toLocaleString()}</span>
    <span className="sr-only">{label}</span>
  </span>
}
