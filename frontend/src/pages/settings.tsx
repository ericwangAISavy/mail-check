import AutoBidSettings from "@/components/auto-bid-settings"
import { useState, type ReactNode } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Check, LoaderCircle, Plus, Save, ShieldCheck, Sparkles, Wifi } from "lucide-react"
import { api } from "@/lib/api"
import type { Bootstrap, Settings } from "@/lib/types"
import { WorkspaceCheckIntervals } from "@/components/workspace-check-intervals"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import "./settings.css"
import { EmptyState, Loading, PageHeading, Switch, useToast } from "@/components/common"
import { useAuth } from "@/components/auth"
import { AvatarSettings } from "@/components/avatar-settings"
import { MyLocation } from "@/components/my-location"
import { useAccountAvatars } from "@/components/account-avatar"
import { AppearanceSettings } from "@/components/appearance-settings"
import { DesktopAppSettings } from "@/components/desktop-app-settings"
import {
  bidderAlertScope, DESKTOP_ALERT, setBidderAlertPreference, showBidderMailAlert,
  SOUND_ALERT, unlockBidderAlertSound, useBidderAlertPreferences,
} from "@/lib/bidder-mail-alerts"

export function PasswordSettings() {
  const { signOut } = useAuth()
  const toast = useToast()
  const [role, setRole] = useState<"admin">("admin")
  const [password, setPassword] = useState("")
  const [confirmation, setConfirmation] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const save = async (event: React.FormEvent) => {
    event.preventDefault(); setError("")
    if (password !== confirmation) { setError("Passwords do not match."); return }
    setBusy(true)
    try {
      const result = await api.post<{ message: string }>("/api/auth/password", { role, password })
      setPassword(""); setConfirmation("")
      toast(result.message, "success")
      if (role === "admin") await signOut()
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not change the password.") }
    finally { setBusy(false) }
  }
  return <section id="sign-in" className="settings-section"><div className="settings-section-title"><span className="section-symbol"><ShieldCheck size={17} /></span><div><h2>Sign-in passwords</h2><p>Only admins can change these passwords.</p></div></div><Card className="settings-card"><p className="form-hint">Change your own sign-in password. Only the owner can manage other admins.</p><form className="password-form" onSubmit={(event) => void save(event)}>
    <Field label="Account role"><select name="username" autoComplete="username" value={role} onChange={(event) => { setRole(event.target.value as "admin"); setPassword(""); setConfirmation(""); setError("") }}><option value="admin">Admin</option></select></Field>
    <Field label="New password"><input type="password" autoComplete="new-password" required minLength={12} maxLength={256} value={password} onChange={(event) => setPassword(event.target.value)} /></Field>
    <Field label="Confirm new password"><input type="password" autoComplete="new-password" required minLength={12} maxLength={256} value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /></Field>
    {error && <p role="alert" className="inline-error">{error}</p>}
    <Button type="submit" disabled={busy}>{busy ? "Updating…" : "Update password"}</Button>
    <p className="form-hint">Changing a password signs out its other sessions.</p>
  </form></Card></section>
}

function Field({ label, hint, children, className = "" }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return <label className={`setting-field ${className}`}><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
}

/** Urgent-mail alerts for this browser only; no workspace setting is involved. */
function NotificationSettings() {
  const toast = useToast()
  const [notify, setNotify] = useState(() => localStorage.getItem("mailcheck.notify") === "on")
  const notification = async (enabled: boolean) => {
    if (enabled && "Notification" in window && Notification.permission === "default") {
      const permission = await Notification.requestPermission()
      if (permission !== "granted") { toast("Browser notification permission was not granted.", "error"); return }
    }
    setNotify(enabled); localStorage.setItem("mailcheck.notify", enabled ? "on" : "off")
    toast(enabled ? "Urgent mail notifications are on in this browser." : "Urgent mail notifications are off.", "success")
  }
  const testNotification = () => {
    try { const note = new Notification("OfferPath", { body: "Urgent mail notifications are ready." }); note.onclick = () => window.focus(); toast("Test notification sent.", "success") }
    catch { toast("Could not show a notification. Check this browser’s site permissions.", "error") }
  }
  return <section id="notifications" className="settings-section"><div className="settings-section-title"><span className="section-symbol"><Check size={17} /></span><div><h2>Notifications</h2><p>Choose what this browser brings to your attention.</p></div></div><Card className="settings-card"><div className="switch-row"><div><strong>Urgent mail alerts</strong><small>Notify once for interviews, timed assessments, and offers.</small></div><Switch checked={notify} label="Urgent mail browser notifications" onChange={(checked) => void notification(checked)} /></div>{notify && <Button variant="outline" size="sm" onClick={testNotification}>Test notification</Button>}</Card></section>
}

function BidderNotificationSettings() {
  const { session } = useAuth()
  const scope = bidderAlertScope(session)
  const preferences = useBidderAlertPreferences(scope)
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const change = async (channel: number, enabled: boolean) => {
    if (enabled && channel === DESKTOP_ALERT) {
      if (typeof Notification === "undefined") {
        toast("Desktop notifications are unavailable in this browser.", "error")
        return
      }
      setBusy(true)
      try {
        const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission
        if (permission !== "granted") {
          toast("Allow notifications for OfferPath in your browser settings.", "error")
          return
        }
      } catch {
        toast("Your browser couldn’t enable desktop notifications.", "error")
        return
      } finally {
        setBusy(false)
      }
    }
    if (enabled && channel === SOUND_ALERT) {
      if (typeof AudioContext === "undefined") {
        toast("Alert sounds are unavailable in this browser.", "error")
        return
      }
      void unlockBidderAlertSound()
    }
    if (!setBidderAlertPreference(scope, channel, enabled)) toast("This browser couldn’t save your alert settings.", "error")
  }
  const test = async () => {
    if (preferences & SOUND_ALERT) await unlockBidderAlertSound()
    if (!showBidderMailAlert(preferences)) toast("Check this browser’s permissions and sound settings.", "error")
  }
  return <section id="notifications" className="settings-section">
    <div className="settings-section-title"><span className="section-symbol"><Check size={17} /></span><div><h2>Notifications</h2><p>Get alerts for new mail in your assigned inboxes while OfferPath is open.</p></div></div>
    <Card className="settings-card">
      <div className="switch-row">
        <div><strong>Desktop notifications</strong><small>Show a notification in this browser when OfferPath collects new mail.</small></div>
        <Switch checked={Boolean(preferences & DESKTOP_ALERT)} label="Desktop notifications" disabled={busy} onChange={enabled => void change(DESKTOP_ALERT, enabled)} />
      </div>
      <div className="switch-row">
        <div><strong>Play a sound</strong><small>Play a short chime after you’ve interacted with OfferPath.</small></div>
        <Switch checked={Boolean(preferences & SOUND_ALERT)} label="Play a sound" onChange={enabled => void change(SOUND_ALERT, enabled)} />
      </div>
      {preferences !== 0 && <Button variant="outline" size="sm" onClick={() => void test()}>Test alert</Button>}
    </Card>
  </section>
}

/** Settings for admins who are not the owner: only what is theirs. Workspace-wide
 * settings (model, checking, Outlook, local rules, privacy) stay with the owner. */
export function PersonalSettingsPage() {
  const { role } = useAuth()
  const bidder = role === "bidder"
  const { supported: avatarSupported } = useAccountAvatars()
  const sections = [["appearance", "Appearance"], ["notifications", "Notifications"]]
  if (!bidder) sections.push(["desktop-app", "Desktop app"])
  if (avatarSupported) sections.unshift(["profile-photo", "Profile photo"])
  if (!bidder) sections.unshift(["sign-in", "Sign-in"])
  return <div className="page-wrap settings-page personal-settings">
    <PageHeading title="Settings" description={bidder ? "Your appearance and new mail alerts." : "Your sign-in, appearance and alerts. Workspace settings are managed by the owner."} />
    <div className="settings-layout"><nav className="settings-nav" aria-label="Settings sections">{sections.map(([id, label]) => <a href={`#${id}`} key={id}>{label}</a>)}</nav>
      <div className="settings-sections"><div className="settings-form-sections">
        {!bidder && <PasswordSettings />}
        <AvatarSettings />
        <AppearanceSettings />
        {bidder ? <BidderNotificationSettings /> : <NotificationSettings />}
        {!bidder && <DesktopAppSettings />}
        {bidder && <MyLocation />}
      </div></div>
    </div>
  </div>
}

export default function SettingsPage({ bootstrap }: { bootstrap: Bootstrap }) {
  const {session} = useAuth()
  const { supported: avatarSupported } = useAccountAvatars()
  const queryClient = useQueryClient()
  const toast = useToast()
  const { data, isPending, error } = useQuery({ queryKey: ["settings"], queryFn: ({ signal }) => api.settings(signal) })
  const [draft, setDraft] = useState<Settings | null>(null)
  const [modelsUrl, setModelsUrl] = useState("")
  const availableModels = useQuery({ queryKey: ["available-models", modelsUrl], queryFn: ({ signal }) => api.availableModels(modelsUrl, signal), enabled: Boolean(modelsUrl), retry: false })
  const [category, setCategory] = useState("job_alert")
  const [sender, setSender] = useState("")
  const [domain, setDomain] = useState("")
  const [subject, setSubject] = useState("")
  const [testing, setTesting] = useState(false)
  const [privacyBusy, setPrivacyBusy] = useState(false)
  const settings = draft || data?.settings || null
  const validIntervals = !settings || [settings.watch.interval_minutes, settings.watch.other_interval_minutes ?? 10].every(value=>Number.isInteger(value) && value>=1 && value<=1440)
  const modelDirty = Boolean(settings && data && JSON.stringify(settings.llm) !== JSON.stringify(data.settings.llm))
  const dirty = Boolean(draft && data && JSON.stringify(draft) !== JSON.stringify(data.settings))
  const rules = data?.rules || []
  const update = (group: keyof Settings, key: string, value: unknown) => {
    if (!settings) return
    const section = { ...(settings[group] as object), [key]: value }
    setDraft({ ...settings, [group]: section } as Settings)
  }
  const save = useMutation({ mutationFn: (payload: Settings) => api.post<{ message: string }>("/api/settings", {
    base_url: payload.llm.base_url, model: payload.llm.model, batch_size: payload.llm.batch_size,
    max_body_chars: payload.llm.max_body_chars, timeout_seconds: payload.llm.timeout_seconds,
    classification_deadline_seconds: payload.llm.classification_deadline_seconds,
    concurrency: payload.llm.concurrency,
    check_mode: payload.check.mode || "lookback", lookback_days: payload.check.lookback_days, retain_days: payload.check.retain_days,
    interval_minutes: payload.watch.interval_minutes, other_interval_minutes: payload.watch.other_interval_minutes ?? 10, auto_check: payload.watch.auto_check,
    outlook_client_id: payload.outlook.client_id, privacy_ack: payload.privacy_ack,
  }), onSuccess: (result, saved) => { toast(result.message || "Settings saved.", "success"); void queryClient.invalidateQueries({ queryKey: ["settings"] }); void queryClient.invalidateQueries({ queryKey: ["bootstrap"] }); setDraft((current) => current && JSON.stringify(current) !== JSON.stringify(saved) ? current : null); window.dispatchEvent(new Event("mailcheck:settings-updated")) }, onError: (reason) => toast(reason instanceof Error ? reason.message : "Could not save settings.", "error") })
  const testModel = async () => {
    setTesting(true)
    try { const result = await api.post<{ message: string }>("/api/settings/test"); toast(result.message || "Connection looks good.", "success") }
    catch (reason) { toast(reason instanceof Error ? reason.message : "Model connection failed.", "error") }
    finally { setTesting(false) }
  }
  const addRule = useMutation({ mutationFn: () => api.post<{ message: string }>("/api/rules", { category, sender: sender.trim() || null, sender_domain: domain.trim() || null, subject_contains: subject.trim() || null }), onSuccess: () => { toast("Local rule added.", "success"); setSender(""); setDomain(""); setSubject(""); void queryClient.invalidateQueries({ queryKey: ["settings"] }) }, onError: (reason) => toast(reason instanceof Error ? reason.message : "Could not add this rule.", "error") })
  const removeRule = useMutation({ mutationFn: (index: number) => api.post(`/api/rules/${index}/delete`), onSuccess: () => { toast("Rule removed.", "success"); void queryClient.invalidateQueries({ queryKey: ["settings"] }) }, onError: (reason) => toast(reason instanceof Error ? reason.message : "Could not remove this rule.", "error") })
  const privacy = async (accepted: boolean) => {
    if (!settings || privacyBusy) return
    const previous = settings.privacy_ack
    setPrivacyBusy(true)
    const updated = { ...settings, privacy_ack: accepted }
    setDraft(updated)
    try {
      await api.post("/api/settings", { privacy_ack: accepted })
      await Promise.all([queryClient.invalidateQueries({ queryKey: ["bootstrap"] }), queryClient.invalidateQueries({ queryKey: ["settings"] })])
      toast(accepted ? "Privacy acknowledgement saved." : "Privacy acknowledgement cleared.", "success")
    } catch (reason) { setDraft((current) => current ? { ...current, privacy_ack: previous } : null); toast(reason instanceof Error ? reason.message : "Could not save acknowledgement.", "error") }
    finally { setPrivacyBusy(false) }
  }
  if (isPending) return <div className="page-wrap"><Loading label="Opening your local settings…" /></div>
  if (error || !data || !settings) return <div className="page-wrap"><EmptyState title="Settings could not be loaded" description={error instanceof Error ? error.message : "Try again shortly."} action={<Button onClick={() => void queryClient.invalidateQueries({ queryKey: ["settings"] })}>Try again</Button>} /></div>
  return <div className="page-wrap settings-page">
    <PageHeading title="Settings" description="Make OfferPath feel at home on your machine." action={<Button onClick={() => save.mutate(settings)} disabled={!dirty || save.isPending || !validIntervals}><Save size={15} />{save.isPending ? "Saving…" : dirty ? "Save changes" : "All saved"}</Button>} />
    {!bootstrap.readiness.model || !bootstrap.readiness.accounts ? <Card className="setup-checklist"><span className="setup-icon"><Sparkles size={17} /></span><div><p className="eyebrow">A SMALL FIRST-RUN CHECKLIST</p><h2>Three little steps to begin</h2><p>Connect a model, add a mailbox, and run your first check when you’re ready.</p><div className="checklist-steps"><a href="#model"><span className={bootstrap.readiness.model ? "step-done" : ""}>{bootstrap.readiness.model ? <Check size={13} /> : "1"}</span>Connect a model server</a><a href="/accounts"><span className={bootstrap.readiness.accounts ? "step-done" : ""}>{bootstrap.readiness.accounts ? <Check size={13} /> : "2"}</span>Connect a mailbox</a><a href="/"><span>3</span>Review your triage</a></div></div></Card> : null}
    <div className="settings-layout"><nav className="settings-nav" aria-label="Settings sections">{[["sign-in", "Sign-in"], ...(avatarSupported ? [["profile-photo", "Profile photo"]] : []), ["appearance", "Appearance"], ["model", "Model"], ["checking", "Checking"], ["notifications", "Notifications"], ["desktop-app", "Desktop app"], ["outlook", "Outlook"], ["rules", "Local rules"], ["privacy", "Privacy"], ...(session?.is_owner ? [["auto-bid", "Auto-Bid"]] : [])].map(([id, label]) => <a href={`#${id}`} key={id}>{label}</a>)}</nav>
      <div className="settings-sections">
        <div className="settings-form-sections">
        <PasswordSettings />
        <AvatarSettings />
        <AppearanceSettings />
        <section id="model" className="settings-section"><div className="settings-section-title"><span className="section-symbol"><Sparkles size={17} /></span><div><h2>Model</h2><p>Choose where classification runs.</p></div>{bootstrap.readiness.model && <Badge variant="default"><span className="status-dot" />Connected</Badge>}</div><Card className="settings-card"><Field label="Model server URL" hint="Enter the server root. Do not include /v1 or /chat/completions."><input autoComplete="url" value={settings.llm.base_url} onChange={(e) => update("llm", "base_url", e.target.value)} placeholder="http://192.168.2.230:11400" /></Field><Field label="Model" hint={availableModels.isFetching ? "Loading models…" : availableModels.isError ? (availableModels.error instanceof Error ? availableModels.error.message : "Could not load models.") : availableModels.data?.models.length ? "Pick the model the server runs." : "The exact model name the server runs."}><div style={{ display: "flex", gap: 8 }}>{availableModels.data?.models.length ? <select value={settings.llm.model} onChange={(e) => update("llm", "model", e.target.value)}>{!availableModels.data.models.includes(settings.llm.model) && settings.llm.model && <option value={settings.llm.model}>{settings.llm.model}</option>}{availableModels.data.models.map((name) => <option key={name} value={name}>{name}</option>)}</select> : <input value={settings.llm.model} onChange={(e) => update("llm", "model", e.target.value)} placeholder="gemma4-26b" />}<Button type="button" variant="outline" size="sm" disabled={!settings.llm.base_url || availableModels.isFetching} onClick={() => setModelsUrl(settings.llm.base_url)}>{availableModels.isFetching ? <LoaderCircle className="spin" size={15} /> : "Load models"}</Button></div></Field><details className="advanced-field"><summary>Advanced inference settings</summary><div className="settings-grid"><Field label="Request timeout · seconds"><input type="number" min="5" max="60" value={settings.llm.timeout_seconds} onChange={(e) => update("llm", "timeout_seconds", Number(e.target.value))} /></Field><Field label="Classification deadline · seconds"><input type="number" min="5" max="300" value={settings.llm.classification_deadline_seconds} onChange={(e) => update("llm", "classification_deadline_seconds", Number(e.target.value))} /></Field><Field label="Emails per request"><input type="number" min="1" max="32" value={settings.llm.batch_size} onChange={(e) => update("llm", "batch_size", Number(e.target.value))} /></Field><Field label="Body characters sent to model"><input type="number" min="200" max="8000" value={settings.llm.max_body_chars} onChange={(e) => update("llm", "max_body_chars", Number(e.target.value))} /></Field></div></details><Button variant="outline" size="sm" disabled={testing || !settings.llm.base_url || !settings.llm.model || modelDirty} title={modelDirty ? "Save model changes before testing this connection." : undefined} onClick={() => void testModel()}>{testing ? <LoaderCircle className="spin" /> : <Wifi size={15} />}{testing ? "Testing connection…" : "Test connection"}</Button>{modelDirty && <p className="form-hint">Save model changes before testing this connection.</p>}</Card></section>
        <section id="checking" className="settings-section"><div className="settings-section-title"><span className="section-symbol"><LoaderCircle size={17} /></span><div><h2>Checking</h2><p>Choose a faster rhythm for the owner and a lighter schedule for other admins.</p></div></div><Card className="settings-card"><div className="switch-row"><div><strong>Check automatically</strong><small>Scheduled mail checks for all workspaces.</small></div><Switch checked={settings.watch.auto_check} label="Check automatically" onChange={(checked) => update("watch", "auto_check", checked)} /></div><WorkspaceCheckIntervals ownerMinutes={settings.watch.interval_minutes} otherMinutes={settings.watch.other_interval_minutes ?? 10} enabled={settings.watch.auto_check} onChange={(key,value)=>update("watch",key,value)}/><div className="settings-grid"><Field label="Mail check range" hint={(settings.check.mode||"lookback")==="since_last"?"Each check continues from the last one.":"Each check reads the full lookback window."}><select value={settings.check.mode||"lookback"} onChange={e=>update("check","mode",e.target.value)}><option value="lookback">Fixed lookback window</option><option value="since_last">Since last successful check</option></select></Field><Field label={(settings.check.mode||"lookback")==="since_last"?"First check lookback · days":"Look back · days"} hint="Used by manual and automatic mail checks."><input type="number" min="1" max="3650" value={settings.check.lookback_days} onChange={(e) => update("check", "lookback_days", Number(e.target.value))} /></Field><Field label="Keep local mail · days" hint="Older mail is removed from this computer on a future check."><input type="number" min="1" max="3650" value={settings.check.retain_days} onChange={(e) => update("check", "retain_days", Number(e.target.value))} /></Field></div></Card></section>
        <NotificationSettings />
        <DesktopAppSettings />
        <section id="outlook" className="settings-section"><div className="settings-section-title"><span className="section-symbol">M</span><div><h2>Outlook</h2><p>For personal Outlook.com, Hotmail, or Live.</p></div>{bootstrap.readiness.outlook && <Badge variant="muted">Ready</Badge>}</div><Card className="settings-card"><Field label="Microsoft application (client) ID" hint="From your Microsoft app registration."><input value={settings.outlook.client_id} onChange={(e) => update("outlook", "client_id", e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" /></Field><p className="form-hint">Personal Microsoft accounts only.</p></Card></section>
        <section id="rules" className="settings-section"><div className="settings-section-title"><span className="section-symbol"><ShieldCheck size={17} /></span><div><h2>Local rules</h2><p>Label known senders before email reaches the model.</p></div></div><Card className="settings-card">{rules.length ? <div className="rules-list">{rules.map((rule, index) => <div className="rule-row" key={`${index}-${rule.category}`}><Badge variant="muted">{data.categories.find((item) => item.name === rule.category)?.label || rule.category}</Badge><span>{[rule.sender && `from ${rule.sender}`, rule.sender_domain && `domain ${rule.sender_domain}`, rule.subject_contains && `subject “${rule.subject_contains}”`].filter(Boolean).join(" · ")}</span><Button variant="ghost" size="sm" onClick={() => removeRule.mutate(index)} disabled={removeRule.isPending}>Remove</Button></div>)}</div> : <p className="form-hint">No local rules yet. Known job-board digests are filtered automatically.</p>}<div className="settings-grid rule-fields"><Field label="Label as"><select value={category} onChange={(e) => setCategory(e.target.value)}>{data.categories.map((item) => <option key={item.name} value={item.name}>{item.label}</option>)}</select></Field><Field label="Sender address"><input value={sender} onChange={(e) => setSender(e.target.value)} placeholder="alerts@example.com" /></Field><Field label="Sender domain"><input value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="example.com" /></Field><Field label="Subject contains"><input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Application received" /></Field></div><Button size="sm" variant="outline" onClick={() => addRule.mutate()} disabled={addRule.isPending}><Plus size={14} />Add local rule</Button></Card></section>
        {session?.is_owner && session.workspace_id && <AutoBidSettings key={session.workspace_id} workspace={session.workspace_id} />}
        <section id="privacy" className="settings-section"><div className="settings-section-title"><span className="section-symbol"><ShieldCheck size={17} /></span><div><h2>Privacy &amp; local data</h2><p>You stay in control of what crosses your device.</p></div></div><Card className="settings-card privacy-settings"><p>Sender, subject, and up to <strong>{settings.llm.max_body_chars.toLocaleString()}</strong> characters of each email body go to your configured model server for classification. Mailbox credentials stay in your OS keyring, and collection remains read-only. Replies are sent only when you click Send.</p><label className="acknowledge-row"><input type="checkbox" disabled={privacyBusy} checked={settings.privacy_ack} onChange={(e) => void privacy(e.target.checked)} /><span><strong>I understand and accept this</strong></span></label><dl><div><dt>Config file</dt><dd>{data.config_path}</dd></div><div><dt>Local database</dt><dd>{data.db_path}</dd></div></dl></Card></section>
        </div>
        <div className="settings-bottom-action"><span>{dirty ? "You have unsaved changes." : "Your preferences are saved on this computer."}</span><Button onClick={() => save.mutate(settings)} disabled={!dirty || save.isPending || !validIntervals}><Save size={15} />{save.isPending ? "Saving…" : "Save changes"}</Button></div>
      </div>
    </div>
  </div>
}
