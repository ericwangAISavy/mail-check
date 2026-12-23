import { useEffect, useRef, useState, type FormEvent } from "react"
import { CircleCheck, Clock, FileText, LoaderCircle, Paperclip } from "lucide-react"
import { api, request } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { useToast } from "@/components/common"
import "./account-profile.css"

const ACCEPTED_RESUME_TYPES = "application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
const MAX_RESUME_BYTES = 8 * 1024 * 1024

type ResumeMeta = { filename: string; content_type: string; size: number; revision: string; updated_at: string }
type Reader = { bidder_id: number; name: string; confirmed: boolean; read_at: string | null }
type Profile = { text: string | null; resume: ResumeMeta | null; readers?: Reader[] }
const EMPTY: Profile = { text: "", resume: null }

async function resumeBase64(file: File) {
  if (!ACCEPTED_RESUME_TYPES.split(",").includes(file.type)) throw new Error("Choose a PDF, DOC, or DOCX file.")
  if (file.size > MAX_RESUME_BYTES) throw new Error("Choose a resume file up to 8 MB.")
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(new Error("This file could not be read. Choose another file."))
    reader.readAsDataURL(file)
  })
  const comma = dataUrl.indexOf(",")
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl
}

function formatSize(bytes: number) {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

export default function AccountProfileDialog({ open, onOpenChange, accountId, accountLabel, onSaved }:
  { open: boolean; onOpenChange: (open: boolean) => void; accountId: number; accountLabel: string; onSaved: () => void }) {
  const [values, setValues] = useState<Profile>(EMPTY)
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState(false)
  const [resumeBusy, setResumeBusy] = useState(false)
  const [error, setError] = useState("")
  const input = useRef<HTMLInputElement>(null)
  const toast = useToast()

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true); setError("")
    request<Profile>(`/api/accounts/${accountId}/profile`)
      .then((value) => { if (!cancelled) setValues(value) })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : "Could not load profile info.") })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [open, accountId])

  const save = async (e: FormEvent) => {
    e.preventDefault()
    setPending(true); setError("")
    try {
      await api.post(`/api/accounts/${accountId}/profile`, { text: values.text })
      toast("Profile info saved.", "success")
      onSaved(); onOpenChange(false)
    } catch (e) { setError(e instanceof Error ? e.message : "Could not save profile info.") }
    finally { setPending(false) }
  }

  const uploadResume = async (file: File) => {
    setResumeBusy(true); setError("")
    try {
      const data = await resumeBase64(file)
      const result = await api.post<{ revision: string }>(`/api/accounts/${accountId}/resume`, { filename: file.name, content_type: file.type, data })
      setValues((v) => ({ ...v, resume: { filename: file.name, content_type: file.type, size: file.size, revision: result.revision, updated_at: new Date().toISOString() } }))
      toast("Resume uploaded. Assigned bidders must download it before their next job.", "success")
      onSaved(); void refreshReaders()
    } catch (e) { setError(e instanceof Error ? e.message : "Could not upload the resume.") }
    finally { setResumeBusy(false) }
  }

  const removeResume = async () => {
    setResumeBusy(true); setError("")
    try {
      await api.post(`/api/accounts/${accountId}/resume/remove`)
      setValues((v) => ({ ...v, resume: null }))
      toast("Resume removed.", "success")
      onSaved(); void refreshReaders()
    } catch (e) { setError(e instanceof Error ? e.message : "Could not remove the resume.") }
    finally { setResumeBusy(false) }
  }

  // An upload changes who is up to date; unsaved text in the box is left alone.
  const refreshReaders = () => request<Profile>(`/api/accounts/${accountId}/profile`)
    .then(({ readers }) => setValues((v) => ({ ...v, readers }))).catch(() => undefined)

  const busy = pending || resumeBusy
  return <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next) }}>
    <DialogContent className="account-profile-dialog">
      <DialogHeader><DialogTitle>Profile &amp; resume · {accountLabel}</DialogTitle><DialogDescription>Shown to bidders assigned to this account, in place of sharing it externally.</DialogDescription></DialogHeader>
      {loading ? <p role="status" className="inline-loading">Loading profile info…</p> : <form onSubmit={save} className="form-stack">
        <label>Profile info
          <textarea rows={10} placeholder="Paste or type anything a bidder needs to apply: name, email, phone, address, links, work authorization, notes…"
            value={values.text ?? ""} onChange={(e) => setValues((v) => ({ ...v, text: e.target.value }))} />
        </label>

        <div className="account-resume-section">
          <h3><FileText size={15} aria-hidden="true" />Resume</h3>
          <input ref={input} type="file" accept={ACCEPTED_RESUME_TYPES} hidden disabled={busy} onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ""
            if (file) void uploadResume(file)
          }} />
          {values.resume
            ? <p className="account-resume-current"><Paperclip size={14} aria-hidden="true" />{values.resume.filename} · {formatSize(values.resume.size)}</p>
            : <p className="account-resume-empty">No resume uploaded yet.</p>}
          <div className="account-resume-actions">
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => input.current?.click()}>
              {resumeBusy ? <LoaderCircle className="spin" size={14} /> : null}{values.resume ? "Replace resume" : "Upload resume"}
            </Button>
            {values.resume && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void removeResume()}>Remove</Button>}
          </div>
          <small>PDF, DOC, or DOCX, up to 8 MB.</small>
        </div>

        {!!values.readers?.length && (values.text || values.resume) && <div className="account-resume-section">
          <h3>Who has this version</h3>
          <ul className="account-profile-readers">{values.readers.map((reader) => <li key={reader.bidder_id} data-confirmed={reader.confirmed}>
            {reader.confirmed ? <CircleCheck size={14} aria-hidden="true" /> : <Clock size={14} aria-hidden="true" />}{reader.name}
            <small>{reader.confirmed && reader.read_at ? `Confirmed ${new Date(reader.read_at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "Not confirmed yet"}</small>
          </li>)}</ul>
          <small>Bidders are told right away when you change the info or resume, and job links stay locked until they confirm.</small>
        </div>}

        {error && <p role="alert" className="inline-error">{error}</p>}
        <div className="dialog-footer">
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>Close</Button>
          <Button disabled={busy}>{pending && <LoaderCircle className="spin" size={15} />}Save</Button>
        </div>
      </form>}
    </DialogContent>
  </Dialog>
}
