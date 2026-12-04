import { useState, type FormEvent } from "react"
import { Button } from "@/components/ui/button"

export function BidderAccess({bidderId,name,enabled,busy,write}:{bidderId:number;name:string;enabled:boolean;busy:boolean;write:(url:string,body:unknown)=>Promise<unknown>}) {
  const [password,setPassword]=useState("")
  const [saving,setSaving]=useState(false)
  const save=async(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();setSaving(true)
    try{await write(`/api/auth/bidders/${bidderId}/password`,{password,enabled:true});setPassword("")}
    catch{/* Parent displays the error. */}finally{setSaving(false)}
  }
  return <section className="bidder-access bs-section" aria-label={`Web access for ${name}`}>
    <div className="bs-intro"><h3>Bidder web access</h3><p>Read-only sign-in: their own Dashboard and Job sourcing, Inbox and Bidder management. They cannot change settings or payments.</p></div>
    <div className="bs-body">
      <p className="bs-status"><span className={`bs-pill${enabled ? " is-on" : ""}`}>{enabled ? "Enabled · Read only" : "Not enabled"}</span><span>Username: <strong>{name}</strong></span></p>
      <form className="payment-inline-form" onSubmit={event=>void save(event)}>
        <label>{enabled?"New bidder password":"Bidder password"}<input type="password" name="bidder_password" autoComplete="new-password" minLength={12} maxLength={256} required placeholder="At least 12 characters" value={password} onChange={event=>setPassword(event.target.value)}/></label>
        <Button variant="outline" disabled={busy||saving}>{enabled?"Reset bidder password":"Enable bidder access"}</Button>
        {enabled&&<Button type="button" variant="ghost" className="bs-danger" disabled={busy||saving} onClick={async()=>{try{await write(`/api/auth/bidders/${bidderId}/password`,{enabled:false});setPassword("")}catch{/* Parent displays the error. */}}}>Disable bidder access</Button>}
      </form>
    </div>
  </section>
}
