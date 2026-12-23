import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Check, Download, FileText, LoaderCircle, UserRound } from "lucide-react"
import { ApiError, api, downloadBinaryFile, request } from "@/lib/api"
import { PROFILE_UPDATES_QUERY, profileUpdateSummary, useProfileUpdateAlerts, type ProfileUpdate } from "@/lib/profile-updates"
import { textChanges } from "@/lib/text-changes"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { useToast } from "@/components/common"
import "./account-profile.css"

type Profile = { text: string | null; previous_text?: string | null; resume: { filename: string; size: number } | null; update?: ProfileUpdate | null }

/** The step between an account update and more applications: get the new resume, read what
 * changed, confirm. Confirming names the exact version shown, so a newer one asks again. */
export default function ProfileUpdateStep({ update, onDone, heading = true }: { update: ProfileUpdate; onDone?: () => void; heading?: boolean }) {
  const client = useQueryClient(), toast = useToast()
  const [busy, setBusy] = useState<"" | "download" | "confirm">("")
  const [error, setError] = useState("")
  const url = `/api/accounts/${update.account_id}/profile`
  const profile = useQuery({
    queryKey: ["account-profile", update.account_id, update.version],
    queryFn: ({ signal }) => request<Profile>(url, { signal }),
    staleTime: 0, retry: 1,
  })
  const shown = profile.data?.update
  const downloaded = update.downloaded || (shown?.downloaded ?? false)
  const refresh = () => Promise.all([client.invalidateQueries({ queryKey: [PROFILE_UPDATES_QUERY] }), profile.refetch()])
  const download = async () => {
    if (!profile.data?.resume) return
    setBusy("download"); setError("")
    try { await downloadBinaryFile(`/api/accounts/${update.account_id}/resume`, profile.data.resume.filename); await refresh() }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not download the resume.") }
    finally { setBusy("") }
  }
  const confirm = async () => {
    if (!shown) return
    setBusy("confirm"); setError("")
    try {
      await api.post(url + "/confirm", { version: shown.version })
      client.setQueriesData<{ updates: ProfileUpdate[] }>({ queryKey: [PROFILE_UPDATES_QUERY] }, previous =>
        previous && { updates: previous.updates.filter(item => item.account_id !== update.account_id) })
      toast(`${update.label} is up to date. You can apply now.`, "success")
      void client.invalidateQueries({ queryKey: [PROFILE_UPDATES_QUERY] })
      onDone?.()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save. Try again.")
      if (reason instanceof ApiError && reason.status === 409) await refresh()
    } finally { setBusy("") }
  }
  // Nothing to compare the first time, so nothing is highlighted.
  const lines = shown?.text && profile.data ? textChanges((shown.first ? profile.data.text : profile.data.previous_text) ?? "", profile.data.text ?? "") : []
  const ready = !!shown && downloaded
  return <section className="profile-update" aria-label={`Update for ${update.label}`}>
    {heading && <header><h2>{update.first ? "Before you start on" : "Before you apply again with"} {update.label}</h2>
      <p>{profileUpdateSummary(update)}. Job links open once you confirm.</p></header>}
    {profile.isPending ? <p role="status" className="inline-loading">Loading what changed…</p>
      : profile.isError ? <p role="alert" className="inline-error">{profile.error.message} <button type="button" onClick={() => void profile.refetch()}>Try again</button></p>
      : <>
        {shown?.resume && <div className="profile-update-part" data-done={downloaded}>
          <span className="profile-update-mark" aria-hidden="true">{downloaded ? <Check size={15} /> : <FileText size={15} />}</span>
          <div><h3>{shown.resume === "removed" ? "The resume was removed" : update.first ? "Download the resume" : "Download the new resume"}</h3>
            <p>{shown.resume === "removed" ? "Stop using the old file. Ask your admin if you need one."
              : downloaded ? `${profile.data.resume?.filename} downloaded.${update.first ? "" : " Delete the old one."}`
              : profile.data.resume?.filename}</p></div>
          {shown.resume === "new" && <Button size={downloaded ? "sm" : "default"} variant={downloaded ? "ghost" : "default"} disabled={!!busy} onClick={() => void download()}>
            {busy === "download" ? <LoaderCircle className="spin" size={14} /> : <Download size={14} aria-hidden="true" />}{downloaded ? "Download again" : "Download"}</Button>}
        </div>}
        {shown?.text && <div className="profile-update-part is-text">
          <span className="profile-update-mark" aria-hidden="true"><UserRound size={15} /></span>
          <div><h3>{update.first ? "Read the personal info" : "Personal info changed"}</h3>
            {!profile.data.text ? <p>The personal info was cleared. Ask your admin before you apply.</p>
              : <div className="account-profile-text profile-update-lines" tabIndex={0} role="group" aria-label="Personal info">
                {lines.map((line, index) => line.change === "same" ? <div key={index}>{line.text || " "}</div>
                  : line.change === "added" ? <ins key={index}><span className="sr-only">New: </span>{line.text || " "}</ins>
                  : <del key={index}><span className="sr-only">Old: </span>{line.text || " "}</del>)}
              </div>}</div>
        </div>}
        {!shown && <p>This account is already up to date.</p>}
        {error && <p role="alert" className="inline-error">{error}</p>}
        <footer>
          <span role="status">{ready ? "" : shown ? "Download the resume to continue." : ""}</span>
          <Button variant={ready ? "default" : "outline"} disabled={!ready || !!busy} onClick={() => void confirm()}>
            {busy === "confirm" && <LoaderCircle className="spin" size={14} />}I’m using the new version</Button>
        </footer>
      </>}
  </section>
}

/** App-wide notice for a bidder; it stays until every updated account is confirmed. */
export function ProfileUpdateNotice({ onSourcing }: { onSourcing: boolean }) {
  const toast = useToast()
  const [open, setOpen] = useState<number | null>(null)
  const updates = useProfileUpdateAlerts(fresh => toast(fresh.length === 1
    ? `${fresh[0].label}: ${profileUpdateSummary(fresh[0]).toLowerCase()}.` : `${fresh.length} accounts have a new resume or new info.`, "info",
    { label: "See what changed", run: () => setOpen(fresh[0].account_id) }))
  const current = updates.find(update => update.account_id === open)
  if (!updates.length) return null
  return <>
    {!onSourcing && <div className="profile-update-notice" role="status">
      <FileText size={16} aria-hidden="true" />
      <span><strong>{updates.length === 1 ? updates[0].label : `${updates.length} accounts`}</strong>{updates.length === 1 ? ": " : " "}{updates.length === 1 ? profileUpdateSummary(updates[0]).toLowerCase() : "changed"}. Confirm before you apply.</span>
      <Button size="sm" onClick={() => setOpen(updates[0].account_id)}>See what changed</Button>
    </div>}
    <Dialog open={!!current} onOpenChange={next => { if (!next) setOpen(null) }}>
      {current && <DialogContent className="profile-update-dialog"><DialogTitle>{current.label}</DialogTitle>
        <DialogDescription>{profileUpdateSummary(current)}. Job links open once you confirm.</DialogDescription>
        <ProfileUpdateStep key={current.account_id} update={current} heading={false}
          onDone={() => setOpen(updates.find(update => update.account_id !== current.account_id)?.account_id ?? null)} />
      </DialogContent>}
    </Dialog>
  </>
}
