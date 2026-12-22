import { useRef, useState, type FormEvent } from "react"
import { Link } from "react-router-dom"
import { useMutation } from "@tanstack/react-query"
import { api, ApiError } from "@/lib/api"
import { calendarParts } from "@/lib/calendar-timezone"
import { operationId } from "@/lib/operation-id"
import type { CalendarAccount } from "@/lib/types"
import { Button } from "./ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog"
import OutlookDialog from "./outlook-dialog"

export type SavedCalendarEvent = { id: number; start_at: string; invited: number }

function addMinutes(value: string, minutes: number) {
  return new Date(Date.parse(`${value}Z`) + minutes * 60_000).toISOString().slice(0, 16)
}

function initialTimes(day: string, zone: string) {
  const now = calendarParts(new Date(), zone)
  const date = /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) ? day : now.key
  const minutes = date === now.key ? 15 * Math.ceil((now.minutes + 1) / 15) : 9 * 60
  const start = addMinutes(`${date}T00:00`, minutes)
  return { start, end: addMinutes(start, 30) }
}

export function CalendarCreateDialog({ accounts, account, day, zone, onClose, onSaved }: {
  accounts: CalendarAccount[]; account: string; day: string; zone: string
  onClose: () => void; onSaved: (event: SavedCalendarEvent, account: CalendarAccount) => void
}) {
  const [calendarId, setCalendarId] = useState(() => accounts.find(item => item.label === account)?.id ?? accounts[0]?.id)
  const [times, setTimes] = useState(() => initialTimes(day, zone))
  const [invitees, setInvitees] = useState("")
  const [connect, setConnect] = useState(false)
  const operation = useRef<{ draft: string; id: string } | null>(null)
  const selected = accounts.find(item => item.id === calendarId)
  const save = useMutation({ mutationFn: (body: object) => api.post<SavedCalendarEvent>("/api/interviews/events", body) })
  const needsConsent = save.error instanceof ApiError && save.error.status === 409

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selected || save.isPending || needsConsent) return
    const fields = new FormData(event.currentTarget)
    const body = {
      account_id: selected.id, title: String(fields.get("title")).trim(), ...times, timezone: zone,
      attendees: invitees.split(/[;,\s]+/).filter(Boolean),
      location: String(fields.get("location")).trim(), notes: String(fields.get("notes")).trim(),
    }
    const draft = JSON.stringify(body)
    if (operation.current?.draft !== draft) operation.current = { draft, id: operationId() }
    save.mutate({ ...body, operation: operation.current.id }, { onSuccess: result => onSaved(result, selected) })
  }

  return <Dialog open onOpenChange={open => { if (!open && !save.isPending) onClose() }}>
    <DialogContent className="interview-dialog calendar-create-dialog">
      <DialogHeader>
        <DialogTitle>New event</DialogTitle>
        <DialogDescription>Schedule an event on a connected Outlook calendar.</DialogDescription>
      </DialogHeader>
      {selected ? <form className="form-stack" onSubmit={submit}>
        <fieldset className="calendar-create-fields" disabled={save.isPending || connect}>
          <label>Title<input name="title" autoFocus required maxLength={255} placeholder="Add a title" /></label>
          <label>Calendar<select value={calendarId} onChange={event => { setCalendarId(Number(event.target.value)); save.reset() }}>
            {accounts.map(item => <option key={item.id} value={item.id}>{item.label}{item.email !== item.label ? ` · ${item.email}` : ""}</option>)}
          </select></label>
          <div className="calendar-create-times">
            <label>Start<input required type="datetime-local" value={times.start} onChange={event => {
              const start = event.target.value
              setTimes(previous => ({ start, end: start && start >= previous.end ? addMinutes(start, 30) : previous.end }))
            }} /></label>
            <label>End<input required type="datetime-local" min={times.start || undefined} value={times.end} onChange={event => setTimes(previous => ({ ...previous, end: event.target.value }))} /></label>
          </div>
          <p className="form-hint">{zone.replaceAll("_", " ")}</p>
          <label>Invite attendees<input type="text" autoComplete="off" value={invitees} onChange={event => setInvitees(event.target.value)} placeholder="Email addresses, separated by commas" /></label>
          <label>Location or meeting link<input name="location" maxLength={500} /></label>
          <label>Notes<textarea name="notes" rows={3} maxLength={10000} /></label>
        </fieldset>
        {save.error && <p role="alert" className="inline-error">{save.error.message}</p>}
        <div className="dialog-footer">
          <Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>Cancel</Button>
          {needsConsent ? <Button type="button" onClick={() => setConnect(true)}>Connect Outlook</Button> :
            <Button disabled={save.isPending}>{save.isPending ? "Saving…" : invitees.trim() ? "Send invitations" : "Save event"}</Button>}
        </div>
      </form> : <div className="form-stack"><p>Connect an Outlook account to create events here.</p><div className="dialog-footer"><Button asChild><Link to="/accounts">Open Accounts</Link></Button></div></div>}
      {connect && selected && <OutlookDialog open calendarWrite accountLabel={selected.label} onOpenChange={setConnect} refresh={() => save.reset()} />}
    </DialogContent>
  </Dialog>
}
