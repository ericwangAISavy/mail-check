import { useEffect, useState } from "react"
import { Check, Copy, Download, LoaderCircle } from "lucide-react"
import { downloadBinaryFile, request } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { useToast } from "@/components/common"
import "./account-profile.css"

type ResumeMeta = { filename: string; content_type: string; size: number; revision: string; updated_at: string }
type Profile = { text: string | null; resume: ResumeMeta | null }

export default function AccountProfileView({ accountId }: { accountId: number }) {
  const [profile, setProfile] = useState<Profile | null>(null)
  const [error, setError] = useState("")
  const [downloading, setDownloading] = useState(false)
  const [copied, setCopied] = useState(false)
  const toast = useToast()

  useEffect(() => {
    let cancelled = false
    setProfile(null); setError("")
    request<Profile>(`/api/accounts/${accountId}/profile`)
      .then((value) => { if (!cancelled) setProfile(value) })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : "Could not load profile info.") })
    return () => { cancelled = true }
  }, [accountId])

  if (error) return <p role="alert" className="inline-error">{error}</p>
  if (!profile) return <p role="status" className="inline-loading">Loading profile info…</p>

  const download = async () => {
    if (!profile.resume) return
    setDownloading(true)
    try { await downloadBinaryFile(`/api/accounts/${accountId}/resume`, profile.resume.filename) }
    catch (e) { toast(e instanceof Error ? e.message : "Could not download the resume.", "error") }
    finally { setDownloading(false) }
  }

  const copy = async () => {
    if (!profile.text) return
    try {
      await navigator.clipboard.writeText(profile.text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch { toast("Could not copy. Select the text and copy it manually.", "error") }
  }

  if (!profile.text && !profile.resume) return <p className="account-profile-empty">The admin hasn't added profile info for this account yet.</p>

  return <div className="account-profile-view">
    {profile.text && <>
      <pre className="account-profile-text">{profile.text}</pre>
      <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{copied ? "Copied" : "Copy"}
      </Button>
    </>}
    {profile.resume && <Button type="button" variant="outline" size="sm" disabled={downloading} onClick={() => void download()}>
      {downloading ? <LoaderCircle className="spin" size={14} /> : <Download size={14} aria-hidden="true" />}Download resume
    </Button>}
  </div>
}
