import type * as React from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { X } from "lucide-react"
import { cn } from "@/lib/utils"

const Dialog = DialogPrimitive.Root
const DialogTrigger = DialogPrimitive.Trigger
const FIRST_FIELD = 'input:not([type="hidden"]):not([disabled]),select:not([disabled]),textarea:not([disabled]),button:not([disabled]):not(.dialog-close),a[href],[tabindex]:not([tabindex="-1"])'
function DialogContent({ className, children, onOpenAutoFocus, ...props }: DialogPrimitive.DialogContentProps) {
  // The close button comes first so it can stay pinned (sticky) while long content scrolls,
  // but opening the dialog still focuses its first real field, as before.
  const focusFirstField = (event: Event) => {
    onOpenAutoFocus?.(event)
    if (event.defaultPrevented) return
    const target = (event.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>(FIRST_FIELD)
    if (target) { event.preventDefault(); target.focus() }
  }
  return <DialogPrimitive.Portal><DialogPrimitive.Overlay className="dialog-overlay" /><DialogPrimitive.Content className={cn("dialog-content", className)} onOpenAutoFocus={focusFirstField} {...props}>
    <DialogPrimitive.Close className="dialog-close" aria-label="Close"><X size={18} /></DialogPrimitive.Close>{children}
  </DialogPrimitive.Content></DialogPrimitive.Portal>
}
function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) { return <div className={cn("dialog-header", className)} {...props} /> }
function DialogTitle(props: DialogPrimitive.DialogTitleProps) { return <DialogPrimitive.Title className="text-lg font-semibold" {...props} /> }
function DialogDescription(props: DialogPrimitive.DialogDescriptionProps) { return <DialogPrimitive.Description className="text-sm text-muted-foreground" {...props} /> }
export { Dialog, DialogTrigger, DialogContent, DialogHeader, DialogTitle, DialogDescription }
