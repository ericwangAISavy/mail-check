import { PageStateProvider } from "@/lib/page-state"
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "react-router-dom"
import { Eye, EyeOff } from "lucide-react"
import { api, setWorkspaceIdentity, type Session } from "@/lib/api"
import { appearanceIdentity, setAppearanceIdentity } from "@/lib/appearance"
import { Button } from "@/components/ui/button"
import { Loading } from "@/components/common"
import "./sign-in.css"

export type Role = "admin" | "bidder"
const AuthContext = createContext<{ role: Role; session?: Session; signOut: () => Promise<void> } | null>(null)
export function useAuth() {
  const value=useContext(AuthContext)
  if (!value) throw new Error("Sign-in context is missing.")
  return value
}

// Keep the complete form visible without changing the user's browser zoom.
function SignInViewport({children}:{children:ReactNode}) {
  const pageRef=useRef<HTMLElement>(null)
  useLayoutEffect(()=>{
    const page=pageRef.current!
    const roots=[document.documentElement,document.body]
    const properties={overflow:"hidden","min-width":"0"}
    const previous=roots.map(root=>Object.keys(properties).map(property=>({property,value:root.style.getPropertyValue(property),priority:root.style.getPropertyPriority(property)})))
    roots.forEach(root=>Object.entries(properties).forEach(([property,value])=>root.style.setProperty(property,value)))
    let frame=0
    const fit=()=>{
      const viewport=window.visualViewport
      page.style.width=`${viewport?.width ?? window.innerWidth}px`
      page.style.height=`${viewport?.height ?? window.innerHeight}px`
      page.style.left=`${viewport?.offsetLeft ?? 0}px`
      page.style.top=`${viewport?.offsetTop ?? 0}px`
    }
    const schedule=()=>{cancelAnimationFrame(frame);frame=requestAnimationFrame(fit)}
    fit()
    window.addEventListener("resize",schedule)
    window.visualViewport?.addEventListener("resize",schedule)
    window.visualViewport?.addEventListener("scroll",schedule)
    return ()=>{
      cancelAnimationFrame(frame)
      window.removeEventListener("resize",schedule)
      window.visualViewport?.removeEventListener("resize",schedule)
      window.visualViewport?.removeEventListener("scroll",schedule)
      roots.forEach((root,index)=>previous[index].forEach(({property,value,priority})=>{if(value)root.style.setProperty(property,value,priority);else root.style.removeProperty(property)}))
    }
  },[])
  return <main ref={pageRef} className="sign-in-page offerpath-login">
    <div className="login-layout">{children}</div>
    </main>
}

export function AuthGate({children}:{children:ReactNode}) {
  const client=useQueryClient(), navigate=useNavigate()
  const session=useQuery({queryKey:["auth"],queryFn:({ signal }) => api.session(signal),retry:false,staleTime:0,refetchOnWindowFocus:true,refetchInterval:query=>query.state.data?.role?30000:false})
  const data=session.data
  useEffect(()=>{
    if(data?.workspace_id&&!data.is_owner&&data.job_links_access!==true){
      void client.cancelQueries({queryKey:['job-links']})
      client.removeQueries({queryKey:['job-links']})
    }
  },[data?.workspace_id,data?.is_owner,data?.job_links_access,client])
  const pageScope=JSON.stringify([data?.workspace_id || "legacy",data?.user_id ?? data?.username ?? "legacy",data?.role,data?.bidder_id ?? null])
  const identity=JSON.stringify([pageScope,Boolean(data?.must_change_password),Boolean(data?.managed)])
  const [activeIdentity,setActiveIdentity]=useState("")
  // Before paint, so no one briefly sees the previous person's colors.
  const signedInRole = !data?.must_change_password && (data?.role==="admin" || data?.role==="bidder" && data.managed && data.workspace_id) ? data.role : null
  const person=signedInRole ? appearanceIdentity(data) : undefined
  useLayoutEffect(()=>{
    if(!session.isPending)setAppearanceIdentity(person)
  },[person,session.isPending])
  useEffect(()=>{
    if(session.isPending)return
    setWorkspaceIdentity(data?.workspace_id,identity)
    if(activeIdentity!==identity){
      void client.cancelQueries({predicate:query=>query.queryKey[0]!=="auth"})
      client.removeQueries({predicate:query=>query.queryKey[0]!=="auth"})
      setActiveIdentity(identity)
    }
  },[identity,activeIdentity,session.isPending,client])
  useEffect(()=>{
    if(activeIdentity!==identity||data?.role!=="admin"||!data.workspace_id||data.must_change_password)return
    const heartbeat=async()=>{
      if(document.visibilityState!=="visible")return
      try{await api.post("/api/auth/presence",{})}catch{/* Presence must not interrupt the workspace. */}
    }
    void heartbeat()
    const interval=window.setInterval(()=>void heartbeat(),30000)
    document.addEventListener("visibilitychange",heartbeat)
    return ()=>{window.clearInterval(interval);document.removeEventListener("visibilitychange",heartbeat)}
  },[activeIdentity,identity,data?.role,data?.workspace_id,data?.must_change_password])
  const [username,setUsername]=useState(""),[password,setPassword]=useState(""),[confirmation,setConfirmation]=useState("")
  const [showPassword,setShowPassword]=useState(false)
  const [error,setError]=useState(""),[busy,setBusy]=useState(false)
  const authAttempt=useRef(0)
  const reset=()=>{authAttempt.current++;setBusy(false);setWorkspaceIdentity();client.clear();client.setQueryData(["auth"],{role:null});setPassword("");setUsername("");setShowPassword(false);navigate("/login",{replace:true})}
  useEffect(()=>{
    const expired=()=>reset()
    const changed=()=>{void client.cancelQueries();client.removeQueries({predicate:q=>q.queryKey[0]!=="auth"});void session.refetch()}
    window.addEventListener("mailcheck:unauthorized",expired)
    window.addEventListener("offerpath:workspace-changed",changed)
    return ()=>{window.removeEventListener("mailcheck:unauthorized",expired);window.removeEventListener("offerpath:workspace-changed",changed)}
  },[client,navigate])
  const signOut=async()=>{await api.post("/api/auth/logout",{});reset()}
  const accountReady=!!username.trim() && !!password
  const submit=async(event:React.FormEvent)=>{
    event.preventDefault()
    if(busy||(!data?.must_change_password&&!accountReady))return
    const attempt=++authAttempt.current
    setBusy(true);setError("")
    try {
      if(data?.must_change_password){
        if(password!==confirmation)throw new Error("Passwords do not match.")
        const result=await api.post<{session:Session}>("/api/auth/password",{password,role:"admin"})
        if(attempt!==authAttempt.current)return
        client.clear();client.setQueryData(["auth"],result.session)
        navigate("/",{replace:true})
      } else {
        const result=await api.login(username.trim(),password)
        if(attempt!==authAttempt.current)return
        client.clear();client.setQueryData(["auth"],result)
        navigate(result.role==="bidder"?"/dashboard":"/",{replace:true})
      }
      setPassword("");setConfirmation("");setShowPassword(false)
    } catch(reason){if(attempt===authAttempt.current)setError(reason instanceof Error?reason.message:"Could not sign in.")}
    finally{if(attempt===authAttempt.current)setBusy(false)}
  }
  if(session.isPending || activeIdentity!==identity)return <SignInViewport><div className="login-pending"><Loading label="Checking sign-in…"/></div></SignInViewport>
  if(signedInRole)return <AuthContext.Provider value={{role:signedInRole,session:data,signOut}}><PageStateProvider key={pageScope} scope={pageScope}>{children}</PageStateProvider></AuthContext.Provider>
  return <SignInViewport>
      <header className="login-brand-header">
        <div className="sign-in-brand"><span className="login-logo" aria-hidden="true" /><span className="sign-in-wordmark">OfferPath</span></div>
      </header>
      <section className="login-form-panel" aria-labelledby="login-title">
        <h1 id="login-title" className={data?.must_change_password ? undefined : "sr-only"}>{data?.must_change_password?"Choose your password":"Sign in to OfferPath"}</h1>
        {data?.must_change_password && <p className="login-subtitle">Replace your temporary password before opening your workspace.</p>}
        {session.error && <div role="alert" className="inline-error">Could not reach sign-in. <button type="button" onClick={()=>void session.refetch()}>Try again</button></div>}
        <form onSubmit={event=>void submit(event)}>
          {!data?.must_change_password && <>
            <label className="setting-field"><span>Username</span><span className="login-input-wrap"><input name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} required maxLength={192} value={username} onChange={e=>setUsername(e.target.value)} disabled={busy} placeholder="Enter your username"/></span></label>
          </>}
          <label className="setting-field"><span>{data?.must_change_password?"New password":"Password"}</span><span className="login-input-wrap"><input aria-label={data?.must_change_password?"New password":"Password"} disabled={busy} name="password" type={showPassword?"text":"password"} autoComplete={data?.must_change_password?"new-password":"current-password"} required minLength={data?.must_change_password?12:1} maxLength={256} value={password} onChange={e=>setPassword(e.target.value)} placeholder="Enter your password"/><button className="login-password-toggle" type="button" disabled={busy} aria-label={showPassword?"Hide password":"Show password"} aria-pressed={showPassword} onClick={()=>setShowPassword(!showPassword)}>{showPassword?<EyeOff size={20}/>:<Eye size={20}/>}</button></span></label>
          {data?.must_change_password && <label className="setting-field"><span>Confirm password</span><span className="login-input-wrap"><input disabled={busy} type="password" autoComplete="new-password" required minLength={12} maxLength={256} value={confirmation} onChange={e=>setConfirmation(e.target.value)}/></span></label>}
          {error && <p role="alert" className="inline-error">{error}</p>}
          <Button className="login-submit" type="submit" aria-busy={busy} disabled={busy||(!data?.must_change_password&&!accountReady)}>{busy?"Please wait…":data?.must_change_password?"Save password":"Sign in"}</Button>
        </form>
        {data?.must_change_password && <Button variant="ghost" disabled={busy} onClick={()=>void signOut()}>Sign out</Button>}
        {!data?.must_change_password && <details className="login-help-panel">
          <summary>Need help signing in?</summary>
          <div className="login-help-content">
            <p>Use the username and password provided by your administrator. Contact them if you need access or a password reset.</p>
          </div>
        </details>}
      </section>
      <footer className="login-footer"><span>Privacy</span><span aria-hidden="true">&middot;</span><span>Terms</span></footer>
  </SignInViewport>
}
