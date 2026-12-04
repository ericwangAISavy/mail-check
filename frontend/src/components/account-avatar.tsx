import { useEffect, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { request, type Session } from "@/lib/api"
import "./account-avatar.css"

type AvatarRole = "admin" | "bidder"
type Directory = Record<AvatarRole, Record<string, string>>

export function useAccountAvatars() {
  const client = useQueryClient()
  const session = client.getQueryData<Session>(["auth"])
  const workspace = session?.workspace_id
  const key = ["account-avatars", workspace, session?.role, session?.user_id, session?.bidder_id]
  const query = useQuery({
    queryKey: key,
    queryFn: ({signal}) => request<Directory>("/api/auth/avatars", {signal}),
    enabled: Boolean(workspace && session?.role),
    staleTime: 30_000,
    retry: false,
  })
  const avatar = (role: AvatarRole, id: number | undefined) => {
    const revision = id === undefined ? undefined : query.data?.[role]?.[id]
    return revision ? `/api/auth/avatars/${role}/${id}?${new URLSearchParams({workspace: workspace ?? "", v: revision})}` : undefined
  }
  const own = session?.role ? avatar(session.role, session.role === "admin" ? session.user_id : session.bidder_id) : undefined
  const updateOwn = (revision: string | null) => {
    const role = session?.role
    const id = role === "admin" ? session?.user_id : session?.bidder_id
    if (!role || id === undefined) return
    client.setQueryData<Directory>(key, current => {
      const accounts = {...current?.[role]}
      if (revision) accounts[id] = revision
      else delete accounts[id]
      return {...(current ?? {admin: {}, bidder: {}}), [role]: accounts}
    })
    void client.invalidateQueries({queryKey: key, exact: true})
  }
  return { avatar, own, supported: Boolean(workspace && session?.role), updateOwn }
}

export function AccountAvatar({name, src, size = 28, className = ""}: {name: string; src?: string; size?: number; className?: string}) {
  const [failed, setFailed] = useState<string>()
  useEffect(() => { setFailed(undefined) }, [src])
  const initial = Array.from(name.trim())[0]?.toUpperCase() || "?"
  const letter = Array.from(initial)[0]
  const hue = ((letter.codePointAt(0) ?? 0) * 137.5) % 360
  return <span aria-hidden="true" className={`account-avatar ${className}`} style={{width:size,height:size}}>
    {src && failed !== src
      ? <img src={src} alt="" width={size} height={size} onError={() => setFailed(src)} />
      : <span className="account-avatar-initial" style={{backgroundColor: `color-mix(in oklab, var(--surface-raised) 78%, hsl(${hue} 45% 52%))`}}>{letter}</span>}
  </span>
}
