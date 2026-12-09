import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react"
import { Check, CircleAlert, Inbox, LoaderCircle, RotateCcw, Search, X } from "lucide-react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { api, request, getWorkspaceIdentityRevision, subscribeWorkspaceIdentity } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import type { Message } from "@/lib/types"

type Toast = { id: number; revision: number; text: string; kind: "success" | "error" | "info"; action?: { label: string; run: () => void } }
const ToastContext = createContext<(text: string, kind?: Toast["kind"], action?: Toast["action"]) => void>(() => undefined)

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([])
  const revision = useSyncExternalStore(subscribeWorkspaceIdentity, getWorkspaceIdentityRevision)
  useEffect(() => { setItems((current) => current.filter((item) => item.revision === revision)) }, [revision])
  const toast = useCallback((text: string, kind: Toast["kind"] = "info", action?: Toast["action"]) => {
    const revision = getWorkspaceIdentityRevision()
    const id = Date.now() + Math.random()
    const guardedAction = action && { ...action, run: () => {
      if (revision === getWorkspaceIdentityRevision()) action.run()
    } }
    setItems((current) => [...current, { id, revision, text, kind, action: guardedAction }])
  }, [])
  const dismiss = useCallback((id: number) => setItems((current) => current.filter((item) => item.id !== id)), [])
  return <ToastContext.Provider value={toast}>{children}<div className="toast-stack" aria-live="polite">{items.filter((item) => item.revision === revision).map((item) => <ToastView key={item.id} item={item} onDismiss={dismiss} />)}</div></ToastContext.Provider>
}

/** One toast. The timer pauses while it is hovered or focused so it cannot vanish
 * mid-read, errors stay up longer than confirmations, and any toast can be dismissed. */
function ToastView({ item, onDismiss }: { item: Toast; onDismiss: (id: number) => void }) {
  const [paused, setPaused] = useState(false)
  useEffect(() => {
    if (paused) return
    const timer = window.setTimeout(() => onDismiss(item.id), item.kind === "error" ? 12000 : 6500)
    return () => window.clearTimeout(timer)
  }, [paused, item.id, item.kind, onDismiss])
  return <div className={`toast toast-${item.kind}`} role={item.kind === "error" ? "alert" : "status"}
    onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)} onFocus={() => setPaused(true)} onBlur={() => setPaused(false)}>
    {item.kind === "success" ? <Check size={15} /> : item.kind === "error" ? <CircleAlert size={15} /> : null}<span>{item.text}</span>
    {item.action && <Button variant="ghost" size="sm" onClick={item.action.run}>{item.action.label}</Button>}
    <button type="button" className="toast-dismiss" aria-label="Dismiss notification" onClick={() => onDismiss(item.id)}><X size={14} /></button>
  </div>
}
export function useToast() {
  const toast = useContext(ToastContext)
  const revision = useSyncExternalStore(subscribeWorkspaceIdentity, getWorkspaceIdentityRevision)
  // Capture the caller's identity so delayed mutation callbacks cannot publish
  // notifications (or actions) into a later session, even in the same workspace.
  return useCallback((...args: Parameters<typeof toast>) => {
    if (revision === getWorkspaceIdentityRevision()) toast(...args)
  }, [toast, revision])
}

/** The platform's shortcut modifier, so hints match the keys that work. */
export const modKey = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || "") ? "⌘" : "Ctrl"

export function PageHeading({ title, description, action, icon }: { title: string; description?: string; action?: ReactNode; icon?: ReactNode }) {
  return <div className="page-heading"><div><h1>{icon && <span className="page-heading-icon">{icon}</span>}{title}</h1>{description && <p className="page-description">{description}</p>}</div>{action && <div className="heading-action">{action}</div>}</div>
}

export function Loading({ label = "Loading your workspace…" }: { label?: string }) {
  return <div className="loading-state" role="status" aria-label={label}><LoaderCircle className="spin" size={19} aria-hidden="true" /><span>{label}</span></div>
}

export function EmptyState({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return <div className="empty-state"><span className="empty-mark"><Inbox size={19} aria-hidden="true" /></span><h2>{title}</h2><p>{description}</p>{action}</div>
}

export function CategoryBadge({ message }: { message: Pick<Message, "category" | "category_label" | "tier" | "deadline_display" | "application_matched"> }) {
  const urgent = message.tier === "act" || Boolean(message.deadline_display && /due today|overdue/i.test(message.deadline_display))
  return <><Badge variant={urgent ? "urgent" : message.tier === "reply" ? "default" : "muted"}>{message.category_label}</Badge>{message.category === "application_ack" && message.application_matched && <Badge variant="outline" className="border-emerald-500/25 bg-emerald-500/10 px-1.5 text-emerald-700 dark:text-emerald-300" title="Matched to a checked job link"><Check size={12} aria-hidden="true"/><span className="sr-only">Matched</span></Badge>}</>
}

export function useDoneMutation(onSuccess?: (message: Message) => void, scopedUndo=false) {
  const client = useQueryClient()
  const toast = useToast()
  return useMutation({
    mutationFn: ({ message, done }: { message: Message; done: boolean }) => request<{ ok: boolean; message: string; summary: Record<string, number> }>(`/api/messages/${message.pk}/handled?done=${done ? "true" : "false"}`, { method: "POST" }),
    onSuccess: (_data, variables) => {
      client.invalidateQueries({ queryKey: ["triage"] })
      client.invalidateQueries({ queryKey: ["dashboard"] })
      client.invalidateQueries({ queryKey: ["bootstrap"] })
      client.invalidateQueries({ queryKey: ["reader", variables.message.pk] })
      onSuccess?.(variables.message)
      const message = variables.message
      const toastText = variables.done ? "Moved to Completed." : "Restored to your queue."
      toast(toastText, "success", variables.done ? { label: "Undo", run: async () => {
        try {
          await api.post(scopedUndo ? `/api/messages/${message.pk}/handled?done=false` : "/api/messages/undo-last")
          client.invalidateQueries({ queryKey: ["triage"] })
          client.invalidateQueries({ queryKey: ["dashboard"] })
          client.invalidateQueries({ queryKey: ["bootstrap"] })
          client.invalidateQueries({ queryKey: ["reader", message.pk] })
          toast(`Restored ${message.company || message.subject}.`, "success")
        } catch (error) { toast(error instanceof Error ? error.message : "Could not undo.", "error") }
      } } : undefined)
    },
    onError: (error) => toast(error instanceof Error ? error.message : "Could not update this message.", "error"),
  })
}

export function SearchInput({ value, onChange, placeholder = "Search" }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return <label className="search-field"><span className="sr-only">{placeholder}</span><Search size={18} /><input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} /></label>
}

export function Switch({ checked, onChange, label, disabled = false }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)} className={`switch ${checked ? "switch-on" : ""}`}><span /></button>
}

export function useUndoShortcut(undo: () => void) {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const target = event.target
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z" && !(target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable=true]"))) {
        event.preventDefault(); undo()
      }
    }
    document.addEventListener("keydown", handler)
    return () => document.removeEventListener("keydown", handler)
  }, [undo])
}

export function QuietButton({ children, busy, ...props }: ComponentProps<typeof Button> & { busy?: boolean }) {
  return <Button {...props} disabled={props.disabled || busy}>{busy && <LoaderCircle className="spin" size={15} />}{children}</Button>
}

export { RotateCcw }
