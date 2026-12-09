import { useRef, useState } from "react"
import { ImagePlus, UserRound } from "lucide-react"
import { api, getWorkspaceIdentityRevision } from "@/lib/api"
import { useAuth } from "./auth"
import { AccountAvatar, ACCEPTED_AVATAR_TYPES, avatarPixels, useAccountAvatars } from "./account-avatar"
import { Button } from "./ui/button"
import { Card } from "./ui/card"
import { useToast } from "./common"

const accepted = ACCEPTED_AVATAR_TYPES

export function AvatarSettings() {
  const {session, role} = useAuth()
  const {own, supported, updateOwn} = useAccountAvatars()
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  if (!supported) return null
  const name = (role === "bidder" ? session?.bidder_name : session?.username) || (role === "bidder" ? "Bidder" : "Admin")
  const save = async (file: File | null) => {
    const identity = getWorkspaceIdentityRevision()
    setBusy(true)
    try {
      const pixels = file ? await avatarPixels(file) : null
      if (identity !== getWorkspaceIdentityRevision()) return
      const result = await api.post<{revision: string | null}>("/api/auth/avatars", {pixels})
      if (identity !== getWorkspaceIdentityRevision()) return
      updateOwn(result.revision)
      toast(file ? "Profile photo updated." : "Profile photo removed.", "success")
    } catch (error) {
      if (identity !== getWorkspaceIdentityRevision()) return
      toast(error instanceof Error ? error.message : "Could not update your profile photo.", "error")
    } finally { setBusy(false) }
  }
  return <section id="profile-photo" className="settings-section">
    <div className="settings-section-title"><span className="section-symbol"><UserRound size={17}/></span><div><h2>Profile photo</h2><p>Choose the avatar shown with your account.</p></div></div>
    <Card className="settings-card avatar-settings">
      <AccountAvatar name={name} src={own} size={48}/>
      <div className="avatar-settings-controls">
        <input ref={input} type="file" accept={accepted} hidden disabled={busy} onChange={event => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ""
          if (file) void save(file)
        }}/>
        <div className="avatar-actions">
          <Button variant="outline" size="sm" disabled={busy} onClick={() => input.current?.click()}><ImagePlus size={15}/>{busy ? "Saving photo…" : own ? "Change photo" : "Upload photo"}</Button>
          {own && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void save(null)}>Remove photo</Button>}
        </div>
        <small>JPG, PNG, or WebP, up to 5 MB. Images are cropped to the center.</small>
      </div>
    </Card>
  </section>
}
