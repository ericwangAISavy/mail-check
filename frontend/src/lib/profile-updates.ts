import { useEffect, useRef } from "react"
import { useQuery } from "@tanstack/react-query"
import { useAuth } from "@/components/auth"
import { request } from "./api"
import { bidderAlertScope, notifyBidder, useBidderAlertPreferences } from "./bidder-mail-alerts"
import { readBrowserPreference, writeBrowserPreference } from "./browser-preferences"

export const PROFILE_UPDATES_QUERY = "profile-updates"

/** An account whose resume or info changed since this bidder last confirmed it. */
export type ProfileUpdate = {
  account_id: number; label: string; version: string; first: boolean
  text: boolean; resume: "new" | "removed" | null; downloaded: boolean; updated_at: string | null
}

const NONE: ProfileUpdate[] = []

export function useProfileUpdates(poll = false) {
  const { role, session } = useAuth()
  return useQuery({
    queryKey: [PROFILE_UPDATES_QUERY, session?.workspace_id, session?.bidder_id],
    queryFn: ({ signal }) => request<{ updates: ProfileUpdate[] }>("/api/profile-updates", { signal }),
    enabled: role === "bidder",
    staleTime: 5_000,
    refetchInterval: role === "bidder" && poll ? 12_000 : false,
    refetchIntervalInBackground: poll,
    retry: false,
  }).data?.updates ?? NONE
}

export function profileUpdateSummary(update: ProfileUpdate) {
  if (update.first) return "Resume and personal info to read before you start"
  const parts = [update.resume === "new" && "new resume", update.resume === "removed" && "resume removed", update.text && "personal info changed"].filter(Boolean).join(" and ")
  return parts.charAt(0).toUpperCase() + parts.slice(1)
}

/** Runs at the app shell: tells the bidder the moment an account changes, on any page. */
export function useProfileUpdateAlerts(onNew: (updates: ProfileUpdate[]) => void) {
  const { session } = useAuth()
  const scope = bidderAlertScope(session)
  const preferences = useBidderAlertPreferences(scope)
  const updates = useProfileUpdates(true)
  const announce = useRef(onNew)
  announce.current = onNew
  useEffect(() => {
    if (!scope || !updates.length) return
    // Tabs and reloads share this marker, so one change sounds once.
    const key = `offerpath.profile-updates:${scope}`
    const heard = readBrowserPreference(key).split(" ")
    const marks = updates.map(update => `${update.account_id}:${update.version}`)
    const fresh = updates.filter((_, index) => !heard.includes(marks[index]))
    if (!fresh.length) return
    writeBrowserPreference(key, marks.join(" "))
    announce.current(fresh)
    notifyBidder(preferences, { title: "Account updated in OfferPath",
      body: "Get the new resume or info before you apply to more jobs.", tag: `offerpath-profile:${scope}`, path: "/sourcing" })
  }, [updates, scope, preferences])
  return updates
}
