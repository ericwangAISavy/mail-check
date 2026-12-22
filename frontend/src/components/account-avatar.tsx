import { useEffect, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { request, type Session } from "@/lib/api"
import "./account-avatar.css"

type AvatarRole = "admin" | "bidder"
type Directory = Record<AvatarRole, Record<string, string>>

export const AVATAR_PIXEL_SIZE = 96
export const ACCEPTED_AVATAR_TYPES = "image/jpeg,image/png,image/webp"

/** Crop to a centered square, downscale to a fixed size, and return raw RGB
 * pixels base64-encoded — the format every avatar upload endpoint (personal
 * or team) accepts. Shared so every avatar upload crops and validates alike. */
export async function avatarPixels(file: File) {
  if (!ACCEPTED_AVATAR_TYPES.split(",").includes(file.type) || file.size > 5 * 1024 * 1024)
    throw new Error("Choose a JPG, PNG, or WebP image up to 5 MB.")
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    try { await image.decode() } catch { throw new Error("This image could not be opened. Choose another file.") }
    const square = Math.min(image.naturalWidth, image.naturalHeight)
    if (!square || image.naturalWidth * image.naturalHeight > 25_000_000)
      throw new Error("Choose an image with no more than 25 megapixels.")
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = AVATAR_PIXEL_SIZE
    const ctx = canvas.getContext("2d", { alpha: false })
    if (!ctx) throw new Error("Image processing is unavailable in this browser.")
    ctx.fillStyle = "#ffffff"
    ctx.fillRect(0, 0, AVATAR_PIXEL_SIZE, AVATAR_PIXEL_SIZE)
    ctx.drawImage(image, (image.naturalWidth-square)/2, (image.naturalHeight-square)/2, square, square, 0, 0, AVATAR_PIXEL_SIZE, AVATAR_PIXEL_SIZE)
    const rgba = ctx.getImageData(0, 0, AVATAR_PIXEL_SIZE, AVATAR_PIXEL_SIZE).data
    const pixels = new Uint8Array(AVATAR_PIXEL_SIZE * AVATAR_PIXEL_SIZE * 3)
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) pixels.set(rgba.subarray(i, i+3), j)
    return btoa(String.fromCharCode(...pixels))
  } finally { URL.revokeObjectURL(url) }
}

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
      : <span className="account-avatar-initial" style={{backgroundColor: `var(--avatar-initial-background, color-mix(in oklab, var(--surface-raised) 78%, hsl(${hue} 45% 52%)))`}}>{letter}</span>}
  </span>
}
