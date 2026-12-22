import {useCallback, useEffect, useRef, useState} from "react"
import {useQuery, useQueryClient} from "@tanstack/react-query"
import {Check, LoaderCircle, Paperclip, Reply, ReplyAll, Send, Trash2, X} from "lucide-react"
import {api, ApiError, request, getWorkspaceIdentity} from "@/lib/api"
import {operationId} from "@/lib/operation-id"
import {Button} from "@/components/ui/button"
import {Dialog,DialogContent,DialogDescription,DialogHeader,DialogTitle} from "@/components/ui/dialog"
import {AttachmentTray,formatSize,mentionedAttachment,sentAttachments,MAX_FILES,MAX_FILE_BYTES,MAX_TOTAL_BYTES,type ReplyFile,type StoredFile} from "./reply-attachments"
import {useToast} from "@/components/common"
import OutgoingDialog from "./outgoing-dialog"
import OutlookDialog from "./outlook-dialog"
import type {SentReply} from "@/lib/types"
import "./reply-composer.css"

type Mode = "reply" | "reply_all"
type Context = {from:string;to:string[];cc:string[];subject:string}
type Draft = {body:string;mode:Mode;operation:string;markDone?:boolean;uncertain?:boolean;files?:StoredFile[]}
function loadDraft(key:string):Draft {
  try {const value=JSON.parse(localStorage.getItem(key)||"null");if(typeof value?.body==="string" && typeof value?.operation==="string") return value} catch { /* Storage can be unavailable in private browsing. */ }
  return {body:"",mode:"reply",operation:operationId()}
}
export default function ReplyComposer({pk,accountLabel,messageId,provider="outlook",mode,onModeChange,replies,showSentHistory=true}:{pk:number;accountLabel:string;messageId?:string;provider?:string;mode:Mode|null;onModeChange:(mode:Mode|null)=>void;replies:SentReply[];showSentHistory?:boolean}) {
  const workspace=getWorkspaceIdentity()
  const key=`${workspace && workspace!=="legacy" ? `offerpath:${workspace}:` : ""}mailcheck:reply:${encodeURIComponent(accountLabel)}:${encodeURIComponent(messageId || String(pk))}`
  const [draft,setDraft]=useState(()=>loadDraft(key))
  const [files,setFiles]=useState<ReplyFile[]>(()=>(loadDraft(key).files??[]).map(file=>({...file,key:file.id,state:"ready" as const})))
  const [dragging,setDragging]=useState(false)
  const [reminder,setReminder]=useState<{word:string;markDone:boolean}|null>(null)
  const picker=useRef<HTMLInputElement>(null)
  const dragDepth=useRef(0)
  const withdrawn=useRef(new Set<string>())
  const reminded=useRef(false)
  const pastes=useRef(0)
  const [draftSaved,setDraftSaved]=useState(false)
  const [sending,setSending]=useState(false)
  const [error,setError]=useState("")
  const [uncertain,setUncertain]=useState(false)
  const [checking,setChecking]=useState(false)
  const [reconnect,setReconnect]=useState(false)
  const [discard,setDiscard]=useState(false)
  const deliveryUncertain=uncertain || draft.uncertain || replies.some(r=>r.operation===draft.operation && ["preparing","sending","unknown"].includes(r.status))
  const lock=useRef(false)
  const area=useRef<HTMLTextAreaElement>(null)
  const client=useQueryClient()
  const toast=useToast()
  const open=mode!==null
  const ready=files.filter(file=>file.state==="ready")
  const uploading=files.some(file=>file.state==="uploading")
  const hasDraft=Boolean(draft.body||files.length)
  const hasContent=Boolean(draft.body.trim()||ready.length)
  const context=useQuery({queryKey:["reply-context",pk,mode],queryFn:({ signal }) =>request<Context>(`/api/messages/${pk}/reply?mode=${mode}`, { signal }),enabled:open,retry:false,staleTime:60_000})
  const refresh=useCallback(()=>{void client.invalidateQueries({queryKey:["reply-context",pk]})},[client,pk])
  useEffect(()=>{if(open){area.current?.focus();area.current?.scrollIntoView?.({block:"nearest",behavior:"smooth"})}},[open,context.data])
  useEffect(()=>{try {if(draft.body||ready.length){localStorage.setItem(key,JSON.stringify({...draft,files:ready.map(({id,name,size,type})=>({id:id!,name,size,type}))}));setDraftSaved(true)}else{localStorage.removeItem(key);setDraftSaved(false)}} catch {setDraftSaved(false)}},[draft,ready.length,files,key])
  useEffect(()=>{if(!hasDraft)return;const warn=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue=""};window.addEventListener("beforeunload",warn);return()=>window.removeEventListener("beforeunload",warn)},[hasDraft])
  const discardStaged=(ids:string[])=>{for(const id of ids)void request(`/api/messages/${pk}/reply/attachments/${id}`,{method:"DELETE"}).catch(()=>{})}
  const attach=(picked:File[])=>{
    if(!picked.length||sending||deliveryUncertain)return
    const accepted:{entry:ReplyFile;file:File}[]=[];const refused:string[]=[]
    let count=files.length,total=files.reduce((sum,file)=>sum+file.size,0)
    for(const file of picked){
      const name=file.name==="image.png"?`image${String(++pastes.current).padStart(3,"0")}.png`:file.name||"attachment"
      if(!file.size)refused.push(`"${name}" is empty and cannot be attached.`)
      else if(file.size>MAX_FILE_BYTES)refused.push(`"${name}" is larger than the ${MAX_FILE_BYTES/1048576} MB limit for one message.`)
      else if(count>=MAX_FILES)refused.push(`A message can have at most ${MAX_FILES} attachments.`)
      else if(total+file.size>MAX_TOTAL_BYTES)refused.push(`Adding "${name}" would make the message larger than ${MAX_TOTAL_BYTES/1048576} MB.`)
      else{count++;total+=file.size;accepted.push({file,entry:{key:operationId(),name,size:file.size,type:file.type,state:"uploading"}})}
    }
    setError(refused.length?[...new Set(refused)].join(" "):"")
    if(!accepted.length)return
    setFiles(current=>[...current,...accepted.map(item=>item.entry)])
    setDraft(d=>({...d,operation:operationId(),markDone:undefined}))
    for(const {file,entry} of accepted)void upload(file,entry)
  }
  const upload=async(file:File,entry:ReplyFile)=>{
    try{
      const staged=await request<{id:string;name:string;size:number;content_type:string}>(`/api/messages/${pk}/reply/attachments?name=${encodeURIComponent(entry.name)}`,{method:"POST",body:file,headers:{"Content-Type":file.type||"application/octet-stream"}})
      if(withdrawn.current.delete(entry.key)){discardStaged([staged.id]);return}
      setFiles(current=>current.map(item=>item.key===entry.key?{...item,id:staged.id,name:staged.name,size:staged.size,type:staged.content_type,state:"ready"}:item))
    }catch(caught){
      withdrawn.current.delete(entry.key)
      setFiles(current=>current.filter(item=>item.key!==entry.key))
      setError(caught instanceof Error?caught.message:`"${entry.name}" could not be attached.`)
    }
  }
  const removeFile=(fileKey:string)=>{
    const file=files.find(item=>item.key===fileKey);if(!file)return
    if(file.state==="uploading")withdrawn.current.add(fileKey);else if(file.id)discardStaged([file.id])
    setFiles(current=>current.filter(item=>item.key!==fileKey))
    setDraft(d=>({...d,operation:operationId(),markDone:undefined}))
  }
  const hasFiles=(event:{dataTransfer:DataTransfer|null})=>Array.from(event.dataTransfer?.types??[]).includes("Files")
  const send=async(markDone:boolean,retry=false)=>{
    if(lock.current || !hasContent || uploading || !context.data || !mode || (deliveryUncertain&&!retry))return
    const sendMode=retry?draft.mode:mode
    if(retry)markDone=draft.markDone??false
    lock.current=true;setSending(true);setError("")
    const operation = !retry && draft.markDone !== undefined && draft.markDone !== markDone ? operationId() : draft.operation
    setDraft(d=>({...d,operation,markDone,mode:sendMode}))
    try {
      const result=await api.post<{warning?:string;done?:boolean}>(`/api/messages/${pk}/reply`,{operation,body:draft.body,mode:sendMode,mark_done:markDone,attachments:ready.map(file=>file.id),expected_account_label:accountLabel,...(messageId?{expected_message_id:messageId}:{})})
      setUncertain(false);setDraft({body:"",mode,operation:operationId()});setFiles([]);reminded.current=false;try{localStorage.removeItem(key)}catch{/* optional browser storage */}
      toast(result.warning || (result.done?"Reply sent. Message marked done.":"Reply sent."),result.warning?"error":"success")
      await Promise.all([client.invalidateQueries({queryKey:["interviews","processes"]}),client.invalidateQueries({queryKey:["reader"]}),client.invalidateQueries({queryKey:["triage"]}),client.invalidateQueries({queryKey:["bootstrap"]})])
      onModeChange(null)
    }catch(caught){const text=caught instanceof Error?caught.message:"Could not send your reply.";setError(text);if(!(caught instanceof ApiError)||caught.status===0||caught.status>=500||text.includes("not confirmed")){setUncertain(true);setDraft(d=>({...d,uncertain:true}))}}
    finally{lock.current=false;setSending(false)}
  }
  const checkDelivery=async()=>{
    setChecking(true)
    try {
      const reader=await api.reader(pk)
      client.setQueryData(["reader",pk],reader)
      const record=reader.replies?.find(r=>r.operation===draft.operation)
      if(record?.status==="sent"){
        setDraft({body:"",mode:draft.mode,operation:operationId()});setFiles([]);setUncertain(false);setError("")
        toast("Reply sent. Delivery record confirmed.","success");onModeChange(null)
        await Promise.all([client.invalidateQueries({queryKey:["triage"]}),client.invalidateQueries({queryKey:["interviews","processes"]})])
      }else if(record?.status==="failed"){
        setUncertain(false);setDraft(d=>({...d,uncertain:false}));setError(record.error||"The reply was not sent. You can try again.")
      }else{setError(record?"Delivery is still not confirmed. Do not start another reply for this send.":"No delivery record was found yet. Retry the original send to safely reuse its request ID.")}
    }catch(caught){setError(caught instanceof Error?caught.message:"Could not check delivery status.")}
    finally{setChecking(false)}
  }
  const choose=(next:Mode)=>{setError("");setDiscard(false);setDraft(d=>({...d,mode:next,operation:d.mode===next?d.operation:operationId(),markDone:d.mode===next?d.markDone:undefined}));onModeChange(next)}
  const clear=()=>{discardStaged(ready.flatMap(file=>file.id?[file.id]:[]));files.forEach(file=>{if(file.state==="uploading")withdrawn.current.add(file.key)});setFiles([]);reminded.current=false;setDraft({body:"",mode:"reply",operation:operationId()});setError("");setUncertain(false);setDiscard(false);onModeChange(null)}
  // Like Outlook, ask once before sending a message that talks about a file but has none.
  const trySend=(markDone:boolean)=>{
    const word=!ready.length&&!reminded.current?mentionedAttachment(draft.body):null
    if(word)setReminder({word,markDone});else void send(markDone)
  }
  const visibleReplies=showSentHistory?replies:replies.filter(reply=>reply.status!=="sent")
  return <section className="mail-reply" aria-label="Message replies">
    {visibleReplies.length>0 && <div className="reply-history">{visibleReplies.map(reply=><article className={`reply-record reply-${reply.status}`} key={reply.operation}><div><strong><Check size={14}/>{reply.status==="sent"?"Your reply · sent":reply.status==="unknown"||reply.status==="sending"||reply.status==="preparing"?"Reply · delivery not confirmed":"Reply · not sent"}</strong><time>{new Date(reply.sent_at||reply.created_at).toLocaleString("en-US",{timeZone:"America/Chicago",timeZoneName:"short"})}</time></div>{reply.body&&<p>{reply.body}</p>}{sentAttachments(reply.recipients).length>0&&<ul className="reply-record-files" aria-label="Attached files">{sentAttachments(reply.recipients).map((file,index)=><li key={`${file.name}-${index}`}><Paperclip size={12} aria-hidden="true"/>{file.name}<small>{formatSize(file.size)}</small></li>)}</ul>}{reply.error && <small>{reply.error}</small>}</article>)}</div>}
    {!open ? <div className="reply-open-actions"><Button variant="outline" size="sm" onClick={()=>choose(hasDraft?draft.mode:"reply")}><Reply size={15}/>{hasDraft?"Continue draft":"Reply"}</Button><Button variant="ghost" size="sm" disabled={Boolean(deliveryUncertain)} onClick={()=>choose("reply_all")}><ReplyAll size={15}/>Reply all</Button>{hasDraft&&<small>{draftSaved?"Draft saved on this browser":"Draft kept in this view"}</small>}</div> : <div className={`reply-editor${dragging?" reply-dropping":""}`}
      onDragEnter={e=>{if(!hasFiles(e))return;e.preventDefault();dragDepth.current++;setDragging(true)}}
      onDragOver={e=>{if(!hasFiles(e))return;e.preventDefault();e.dataTransfer.dropEffect=sending||deliveryUncertain?"none":"copy"}}
      onDragLeave={e=>{if(!hasFiles(e))return;dragDepth.current=Math.max(0,dragDepth.current-1);if(!dragDepth.current)setDragging(false)}}
      onDrop={e=>{if(!hasFiles(e))return;e.preventDefault();dragDepth.current=0;setDragging(false);attach(Array.from(e.dataTransfer.files))}}>
      {dragging&&<div className="reply-drop-hint" aria-hidden="true"><Paperclip size={22}/><strong>Drop files here to attach</strong><span>Up to {MAX_FILES} files, {MAX_TOTAL_BYTES/1048576} MB in total</span></div>}
      <header><h3>{mode==="reply_all"?<ReplyAll size={17}/>:<Reply size={17}/>} {mode==="reply_all"?"Reply all":"Reply"}</h3><div role="group" aria-label="Reply recipients"><Button type="button" size="sm" variant={mode==="reply"?"secondary":"ghost"} disabled={Boolean(sending||deliveryUncertain)} aria-pressed={mode==="reply"} onClick={()=>choose("reply")}>Reply</Button><Button type="button" size="sm" variant={mode==="reply_all"?"secondary":"ghost"} disabled={Boolean(sending||deliveryUncertain)} aria-pressed={mode==="reply_all"} onClick={()=>choose("reply_all")}>Reply all</Button><Button type="button" variant="ghost" size="icon" aria-label="Close reply composer and keep draft" disabled={sending} onClick={()=>onModeChange(null)}><X size={15}/></Button></div></header>
      {context.isPending?<p role="status" className="reply-loading"><LoaderCircle size={15} className="spin"/>Loading reply details…</p>:context.error?<div className="reply-error" role="alert"><p>{context.error.message}</p><Button variant="outline" size="sm" onClick={()=>void context.refetch()}>Try again</Button><Button variant="outline" size="sm" onClick={()=>setReconnect(true)}>{provider==="outlook"?"Reconnect Outlook":"Configure outgoing mail"}</Button></div>:context.data&&<>
        <div className="reply-envelope"><label>From<input readOnly value={context.data.from} /></label><label>To<input readOnly value={context.data.to.join("; ")} /></label>{context.data.cc.length>0&&<label>Cc<input readOnly value={context.data.cc.join("; ")} /></label>}<label>Subject<input readOnly value={context.data.subject}/></label></div>
        <AttachmentTray files={files} disabled={Boolean(sending||deliveryUncertain)} onRemove={removeFile}/>
        <textarea ref={area} aria-label="Your reply" placeholder="Write your reply…" maxLength={30000} disabled={Boolean(sending||deliveryUncertain)} value={draft.body} onPaste={e=>{const pasted=Array.from(e.clipboardData?.files??[]);if(pasted.length){e.preventDefault();attach(pasted)}}} onChange={e=>setDraft(d=>({...d,body:e.target.value,operation:operationId()}))}/>
        {error&&<p role="alert" className="reply-error">{error}</p>}{deliveryUncertain&&<div className="reply-delivery-check"><p>Delivery is not confirmed. Keep this draft unchanged until its status is known.</p><Button variant="outline" size="sm" disabled={sending||checking} onClick={()=>void checkDelivery()}>Check send status</Button><Button variant="outline" size="sm" disabled={sending||checking} onClick={()=>void send(draft.markDone??false,true)}>Retry original send safely</Button></div>}
        <footer><div><Button disabled={Boolean(sending||deliveryUncertain||uploading||!hasContent||!context.data.to.length)} onClick={()=>trySend(false)}>{sending?<LoaderCircle className="spin" size={15}/>:<Send size={15}/>}Send</Button><Button variant="outline" disabled={Boolean(sending||deliveryUncertain||uploading||!hasContent||!context.data.to.length)} onClick={()=>trySend(true)}>Send &amp; Done</Button><Button type="button" variant="ghost" className="reply-attach" title="Attach file" aria-label="Attach file" disabled={Boolean(sending||deliveryUncertain)} onClick={()=>picker.current?.click()}><Paperclip size={16}/><span>Attach file</span></Button><input ref={picker} type="file" multiple hidden tabIndex={-1} aria-hidden="true" data-testid="reply-file-input" onChange={e=>{attach(Array.from(e.target.files??[]));e.target.value=""}}/></div><span>{sending?"Sending…":uploading?"Attaching files…":hasDraft?(draftSaved?"Draft saved on this browser":"Draft kept in this view"):""}</span><Button variant="ghost" size="sm" disabled={sending} aria-label="Discard reply draft" onClick={()=>hasDraft?setDiscard(true):clear()}><Trash2 size={16}/></Button></footer>
      </>}
      {discard&&<div className="reply-discard" role="alert"><span>Discard this draft?</span><Button size="sm" variant="outline" onClick={()=>setDiscard(false)}>Keep writing</Button><Button size="sm" onClick={clear}>Discard draft</Button></div>}
    </div>}
    <Dialog open={reminder!==null} onOpenChange={next=>{if(!next)setReminder(null)}}><DialogContent><DialogHeader><DialogTitle>Did you forget to attach a file?</DialogTitle><DialogDescription>Your message says “{reminder?.word}”, but it has no attachments.</DialogDescription></DialogHeader><div className="dialog-footer"><Button variant="outline" onClick={()=>{setReminder(null);area.current?.focus()}}>Don't send</Button><Button onClick={()=>{const markDone=reminder?.markDone??false;reminded.current=true;setReminder(null);void send(markDone)}}>Send anyway</Button></div></DialogContent></Dialog>
    {provider==="outlook"?<OutlookDialog open={reconnect} onOpenChange={setReconnect} accountLabel={accountLabel} refresh={refresh}/>:<OutgoingDialog open={reconnect} onOpenChange={setReconnect} label={accountLabel} onSaved={refresh}/>}
  </section>
}
