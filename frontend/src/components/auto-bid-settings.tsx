import {useEffect, useState, type FormEvent} from "react"
import {useQuery, useQueryClient} from "@tanstack/react-query"
import {request} from "@/lib/api"
import {Button} from "@/components/ui/button"
import {Card} from "@/components/ui/card"

type Mode = "disabled" | "pilot" | "draining"
type Scope = {accountId: number; accountLabel: string; bidderId: number; bidderName: string; mode: Mode}
type Device = {deviceId: string; workspaceId: string; accountId: number; bidderId: number; label: string; revoked: boolean; expiresAt: number}
type Grant = Device & {secret: string}
const base = "/api/admin/auto-bid"
const json = (body: unknown) => ({method: "POST", body: JSON.stringify(body)})
const key = (scope: Scope) => `${scope.accountId}:${scope.bidderId}`

export default function AutoBidSettings({workspace}: {workspace: string}) {
  const client = useQueryClient()
  const scopes = useQuery({queryKey: ["auto-bid-scopes",workspace], queryFn: ({signal}) => request<{scopes: Scope[]}>(base+"/scopes",{signal})})
  const devices = useQuery({queryKey: ["auto-bid-devices",workspace], queryFn: ({signal}) => request<{devices: Device[]}>(base+"/devices",{signal})})
  const [selected,setSelected] = useState("")
  const [label,setLabel] = useState("")
  const [grant,setGrant] = useState<Grant>()
  const [confirmed,setConfirmed] = useState(false)
  const [busy,setBusy] = useState(false)
  const [message,setMessage] = useState("")
  const [pairCategory,setPairCategory] = useState<"one-page"|"complex">("one-page")
  const scope = scopes.data?.scopes.find(row => key(row) === selected)
  useEffect(() => {setConfirmed(false)}, [selected])
  async function change(action: () => Promise<Grant | void>) {
    setBusy(true)
    setMessage("")
    setGrant(undefined)
    try {
      const reply = await action()
      if (reply) setGrant(reply)
      await Promise.all([client.invalidateQueries({queryKey: ["auto-bid-scopes",workspace]}),
                         client.invalidateQueries({queryKey: ["auto-bid-devices",workspace]})])
    } catch (problem) {
      setMessage(problem instanceof Error ? problem.message : "Could not update Auto-Bid.")
    } finally {
      setBusy(false)
    }
  }
  function add(event: FormEvent) {
    event.preventDefault()
    if (scope && label.trim()) void change(() => request<Grant>(base+"/devices",
      json({accountId: scope.accountId, bidderId: scope.bidderId, label: label.trim()})))
  }
  function switchMode(mode: Mode) {
    if (scope) void change(async () => { await request(`${base}/accounts/${scope.accountId}/mode`,
      json({mode, historyReconciled: confirmed})) })
  }
  return <section id="auto-bid" className="settings-section">
    <div className="settings-section-title"><h2>Auto-Bid</h2></div>
    <Card className="settings-card">
      <p className="form-hint">Auto-Bid no longer adds job links to sheets. Jobs already in its queue can still be finished here.</p>
      {scopes.error && <p role="alert">{scopes.error.message}</p>}
      {devices.error && <p role="alert">{devices.error.message}</p>}
      <form className="settings-grid" onSubmit={add}>
        <label>Applicant and assigned bidder <select value={selected} onChange={event=>setSelected(event.target.value)}>
          <option value="">Select an assignment</option>
          {scopes.data?.scopes.map(row => <option key={key(row)} value={key(row)}>{row.accountLabel} · {row.bidderName}</option>)}
        </select></label>
        <label>Companion name <input value={label} maxLength={100} onChange={event=>setLabel(event.target.value)} /></label>
        <Button type="submit" size="sm" disabled={busy || !scope || !label.trim()}>Add device</Button>
      </form>
      {scope && <div>
        <p>Account mode: {scope.mode}</p>
        {scope.mode === "disabled" && <label><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/>
          Legacy dispatch is paused and history has been reconciled
        </label>}
        {scope.mode !== "pilot" && <Button size="sm" disabled={busy || scope.mode==="disabled" && !confirmed} onClick={()=>switchMode("pilot")}>Enable pilot</Button>}
        {scope.mode === "pilot" && <Button size="sm" disabled={busy} onClick={()=>switchMode("draining")}>Drain queue</Button>}
        {scope.mode === "draining" && <Button size="sm" disabled={busy} onClick={()=>switchMode("disabled")}>Disable</Button>}
      </div>}
      <ul>{devices.data?.devices.filter(device=>(!scope || device.accountId===scope.accountId) && !device.revoked).map(device=>
        <li key={device.deviceId}>{device.label} · {new Date(device.expiresAt*1000).toLocaleDateString()}
          <Button size="sm" variant="ghost" disabled={busy} onClick={()=>void change(()=>request<Grant>(`${base}/devices/${device.deviceId}/rotate`,json({})))}>Rotate</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={()=>{if(window.confirm("Revoke this companion?"))void change(async()=>{await request(`${base}/devices/${device.deviceId}`,{method:"DELETE"})})}}>Revoke</Button>
        </li>)}</ul>
      {grant && <div>
        <p>Pair the companion using workspace <code>{grant.workspaceId}</code>, account {grant.accountId}, and device <code>{grant.deviceId}</code>.</p>
        <label>Device credential <input readOnly value={grant.secret} autoComplete="off" onFocus={event=>event.target.select()}/></label>
        <Button size="sm" onClick={()=>{void navigator.clipboard.writeText(grant.secret)}}>Copy credential</Button>
        <label>Category <select value={pairCategory} onChange={event=>setPairCategory(event.target.value as "one-page"|"complex")}><option value="one-page">one-page</option><option value="complex">complex</option></select></label>
        <Button size="sm" onClick={()=>{const origin = window.location.origin; void navigator.clipboard.writeText(
          `python host.py --offerpath pair "${scope?.accountLabel ?? ""}" --category ${pairCategory} --origin ${origin} --workspace ${grant.workspaceId} --account ${grant.accountId} --device ${grant.deviceId} --secret ${grant.secret}${origin.startsWith("http://") ? " --development" : ""}`
        )}}>Copy pair command</Button>
        <Button size="sm" onClick={()=>setGrant(undefined)}>Hide credential</Button>
      </div>}
      {message && <p role="alert">{message}</p>}
    </Card>
  </section>
}
