import {AutoBidLink} from "./auto-bid-link"
import {ScreenshotLaunch, screenshotLabels} from "./sourcing-screenshot"
import {usePageState} from "@/lib/page-state"
import {useEffect,useId,useMemo,useRef,useState,type ReactNode} from "react"
import {useQuery,useQueryClient} from "@tanstack/react-query"
import {ArrowDown,ArrowDownUp,ArrowUp,Copy,ExternalLink} from "lucide-react"
import {addedColumnIndex,chicagoDayStart,compareJobAge,compareJobRecency,inQueue,jobAddedAt,jobSite,nextQueueBoundary,queueCounts,readSourcingSheet,rowLifecycle,serializeTSV,type JobAgeOrder,type QueueCounts,type QueueFocus,type QueueLinkFilter,type QueueStatus,type Snapshot,type Tab} from "@/lib/sourcing"
import {request,serverNow} from "@/lib/api"
import {useAuth} from "@/components/auth"
import {copyPaymentReport as copyText} from "@/lib/payment-report"
import {Button} from "@/components/ui/button"
import SourcingDays from "./sourcing-days"
import SourcingQueueBar from "./sourcing-queue"
import {SourcingJobAge,useSourcingAgeClock} from "./sourcing-job-age"

/** Bidders view saved jobs and record link visits independently of sheet edits. */
export default function SourcingViewer({tab,highlightId,highlightRow,initialDay,onDayChange,onQueueCounts,queueEnd,filterBar}:{tab:Tab;queueEnd?:ReactNode;filterBar?:{open:boolean;content:ReactNode};highlightId?:string;highlightRow?:number;initialDay?:string;onDayChange?:(day:string)=>void;onQueueCounts?:(counts:QueueCounts)=>void}) {
 // The same work queue as the editor: To do across all days; the day only filters history.
 const [day,setDay]=useState(initialDay??""),[page,setPage]=usePageState("/sourcing",`tab:${tab.id}:viewer-page`,0,value=>Number.isSafeInteger(value)&&value>=0)
 const [message,setMessage]=useState(""),[copying,setCopying]=useState(false)
 const [opening,setOpening]=useState(() => new Map<string,number>())
 const [activeRow,setActiveRow]=usePageState("/sourcing",`tab:${tab.id}:active-job`,"")
 const restoreRow=useRef(activeRow)
 const activeRowElement=useRef<HTMLTableRowElement>(null)
 const [openError,setOpenError]=useState(false)
 const openedDescription=useId()
 const {session}=useAuth()
 const client=useQueryClient()
 const queryKey=["sourcing-viewer",session?.workspace_id,session?.bidder_id,tab.account_id,tab.id] as const
 const resolved=useRef("")
 const query=useQuery({
  queryKey,
  queryFn:async({signal})=>{
   const sheet=await readSourcingSheet(tab.id,signal)
   const cached=client.getQueryData<Snapshot>(queryKey)
   if(!cached?.opened_row_ids?.length)return sheet
   // A read can miss a concurrent click. Retain it only for the same job instance.
   const saved=new Set(cached.opened_row_ids)
   const knownJobs=new Map(cached.row_ids.flatMap((id,index)=>saved.has(id)?[[id,cached.row_created?.[index]] as const]:[]))
   const openedIds=new Set(sheet.opened_row_ids)
   sheet.row_ids.forEach((id,index)=>{
    if(knownJobs.has(id)&&knownJobs.get(id)===sheet.row_created?.[index])openedIds.add(id)
   })
   return {...sheet,opened_row_ids:[...openedIds]}
  },
  staleTime:30_000,
  refetchOnWindowFocus:false,
  refetchInterval: query => query.state.data?.screenshot_review || query.state.data?.screenshot_pilot ? 15000 : false,
  refetchOnReconnect:false,
 })
 const snapshot=query.data
 const showScreenshots=!!snapshot?.screenshot_pilot || Object.keys(snapshot?.screenshot_rows ?? {}).length>0
 useEffect(() => {
  const syncOpen = (event: MessageEvent) => {
   if (event.source === window && event.origin === location.origin &&
       event.data?.type === "offerpath:job-opened" && event.data.tabId === tab.id) {
    void client.invalidateQueries({queryKey})
   }
  }
  window.addEventListener("message", syncOpen)
  return () => window.removeEventListener("message", syncOpen)
 }, [client, tab.id, session?.workspace_id, session?.bidder_id, tab.account_id])
 const ageNow=useSourcingAgeClock(!!snapshot)
 const [ageOrder,setAgeOrder]=useState<JobAgeOrder>()
 const AgeSortIcon=ageOrder === "asc" ? ArrowUp : ageOrder === "desc" ? ArrowDown : ArrowDownUp
 const displayColumns=useMemo(()=>{
  if(!snapshot)return []
  const indices:(number|null)[]=snapshot.columns.map((_,index)=>index)
  indices.splice(addedColumnIndex(snapshot.columns),0,null)
  return indices
 },[snapshot?.columns])
 // Unopened jobs carry an unread dot in the first text column (the company, normally).
 const dotColumn=useMemo(()=>displayColumns.find(col=>col!=null&&snapshot!.columns[col].kind!=="link"&&snapshot!.columns[col].kind!=="check"),[displayColumns,snapshot])
 const opened=useMemo(()=>new Set(snapshot?.opened_row_ids),[snapshot?.opened_row_ids])
 const [status,setStatus]=usePageState<QueueStatus>("/sourcing",`tab:${tab.id}:queue-status`,initialDay?"all":"todo",value=>["todo","completed","expired","all"].includes(value))
 const [focus,setFocus]=useState<QueueFocus|null>(null),[linkFilter,setLinkFilter]=useState<QueueLinkFilter|null>(null),[reverse,setReverse]=useState(false),[now,setNow]=useState(()=>serverNow())
 const dayStart=useMemo(()=>chicagoDayStart(now),[now])
 const counts=useMemo(()=>snapshot?queueCounts(snapshot,[],now,dayStart):null,[snapshot,now,dayStart])
 const reportCounts=useRef(onQueueCounts);reportCounts.current=onQueueCounts
 useEffect(()=>{if(counts)reportCounts.current?.(counts)},[counts])
 useEffect(()=>{setNow(serverNow())},[snapshot])
 useEffect(()=>{
  if(!snapshot)return
  const timer=window.setTimeout(()=>setNow(serverNow()),Math.max(1000,Math.min(nextQueueBoundary(snapshot,[],now,dayStart)-serverNow()+250,2**31-1)))
  return()=>window.clearTimeout(timer)
 },[snapshot,now,dayStart])
 useEffect(()=>{onDayChange?.(day);setMessage("")},[day,onDayChange])
 useEffect(()=>{
  if(!snapshot)return
  const target=highlightId? snapshot.row_ids.indexOf(highlightId):highlightRow
  const key=highlightId||String(highlightRow??"")
  if(key&&key!==resolved.current&&target!=null&&target>0){
   resolved.current=key;setDay("");setStatus("all");setFocus(null);setAgeOrder(undefined);setReverse(false)
   const order=queueRows(snapshot,"all",null,"",serverNow(),chicagoDayStart(serverNow()))
   setPage(Math.max(0,Math.floor(order.findIndex(row=>row.index===target)/100)))
  }
 },[snapshot,highlightId,highlightRow])
 const rows=useMemo(()=>snapshot?queueRows(snapshot,status,focus,day,now,dayStart,reverse,ageOrder,linkFilter):[],[snapshot,status,focus,day,now,dayStart,reverse,ageOrder,linkFilter])
 const pages=Math.max(1,Math.ceil(rows.length/100)),currentPage=Math.min(page,pages-1)
 useEffect(()=>{
  if(!snapshot||!restoreRow.current||highlightId||highlightRow!=null)return
  const index=rows.findIndex(row=>snapshot.row_ids[row.index]===restoreRow.current)
  if(index<0){restoreRow.current="";return}
  const targetPage=Math.floor(index/100)
  if(targetPage!==currentPage){setPage(targetPage);return}
  activeRowElement.current?.scrollIntoView?.({block:"nearest"})
  restoreRow.current=""
 },[snapshot,rows,currentPage,setPage,highlightId,highlightRow])
 const copy=async(text:string)=>{
  setCopying(true);setMessage("")
  try{await copyText(text);setMessage("Copied to clipboard.")}catch{setMessage("Automatic copy is unavailable. Select the text in the table and copy it manually.")}finally{setCopying(false)}
 }
 const openJob=async(rowId:string,createdAt:number|null|undefined)=>{
  if(tab.account_id===null||createdAt==null||opened.has(rowId)||opening.get(rowId)===createdAt)return
  setOpenError(false)
  setOpening(jobs=>new Map(jobs).set(rowId,createdAt))
  try{
   await request(`/api/sourcing/tabs/${tab.id}/opened`,{
    method:"POST",body:JSON.stringify({row_id:rowId,job_created_at:createdAt}),keepalive:true,
   })
   client.setQueryData<Snapshot>(queryKey,sheet=>sheet?.row_created?.[sheet.row_ids.indexOf(rowId)]===createdAt?{
    ...sheet,opened_row_ids:[...new Set([...sheet.opened_row_ids??[],rowId])],
   }:sheet)
  }catch{
   setOpenError(true)
   // Refused because the account's resume or info just changed: show that step now.
   void client.invalidateQueries({queryKey:["profile-updates"]})
  }finally{
   setOpening(jobs=>{
    if(jobs.get(rowId)!==createdAt)return jobs
    const next=new Map(jobs)
    next.delete(rowId)
    return next
   })
  }
 }
 const text=(cell:Snapshot["rows"][number][number]|undefined)=>String(cell?.display??cell?.value??"")
 return <section className="sheet-editor sourcing-viewer" aria-label="Read-only job sourcing">
  {counts&&<SourcingQueueBar counts={counts} status={status} focus={focus} linkFilter={linkFilter} onLinkFilter={value=>{setLinkFilter(value);setPage(0)}} reverse={reverse} ageOrder={ageOrder} onStatus={value=>{setStatus(value);setFocus(null);setReverse(false);setAgeOrder(undefined);setPage(0)}} onFocus={value=>{setFocus(value);setPage(0)}} onReverse={value=>{setReverse(ageOrder?false:value);setAgeOrder(undefined);setPage(0)}} end={<><Button variant="ghost" size="sm" className="sourcing-copy-jobs" disabled={!rows.length||copying} onClick={()=>void copy(serializeTSV([snapshot!.columns.map((col,index)=>text(snapshot!.rows[0]?.[index])||col.title),...rows.map(row=>row.cells.map(text))]))}><Copy size={14}/>Copy these jobs</Button>{queueEnd}</>} below={<div className="sourcing-filter-panel" id="sourcing-tools" hidden={filterBar?!filterBar.open:false}>{filterBar?.content}<SourcingDays allowAll day={day} onChange={value=>{setDay(value);setStatus(value?"all":"todo");setFocus(null);setPage(0)}} disabled={query.isPending} snapshot={snapshot||null} canAssign={false} onAssign={()=>{}} readOnly/></div>}/>}
  {message&&<p role="status" className="sourcing-viewer-message">{message}</p>}
  {openError&&<p role="status" className="sourcing-viewer-message">OfferPath couldn’t remember an opened link. Opening it again will retry.</p>}
  <span className="sr-only" id={openedDescription}>Opened previously</span>
  {query.isPending?<p role="status" className="inline-loading">Loading saved jobs…</p>:!snapshot&&query.error?<p role="alert">{query.error.message}</p>:!rows.length?<p className="sourcing-viewer-message">{status==="todo"&&!focus&&!linkFilter&&!day?"Nothing to do. New jobs appear here as soon as they are added.":"No jobs match this view."}</p>:<>
   <div className="sourcing-viewer-scroll" role="region" aria-label="Job table" tabIndex={0}><table className="sourcing-viewer-table" data-screenshots={showScreenshots || undefined}>
   <colgroup><col className="sheet-number-col" />{displayColumns.map(col => col == null ? <col key="added" className="sheet-added-col" />
     : <col key={snapshot!.columns[col].id} className={`sheet-${snapshot!.columns[col].kind}-col`} />)}
     {showScreenshots && <col className="sheet-screenshot-col"/>}</colgroup>
   <thead><tr><th scope="col">#</th>{displayColumns.map(col => col == null
    ? <th scope="col" key="added" className="sheet-added-col" aria-sort={ageOrder === "asc" ? "ascending" : ageOrder === "desc" ? "descending" : "none"}>
      <button type="button" className="sheet-age-sort" onClick={()=>{setAgeOrder(ageOrder === "asc" ? "desc" : ageOrder === "desc" ? undefined : "asc");setPage(0)}}>Added<AgeSortIcon size={11} aria-hidden="true" /></button>
    </th>
    : <th scope="col" key={snapshot!.columns[col].id} className={`sheet-${snapshot!.columns[col].kind}-col`}>{text(snapshot!.rows[0]?.[col])||snapshot!.columns[col].title}</th>)}
    {showScreenshots && <th scope="col" className="sheet-screenshot-col">Screenshot</th>}</tr></thead>
   <tbody>{rows.slice(currentPage*100,(currentPage+1)*100).map(({cells,index,expiring},offset)=>{
    const rowId=snapshot!.row_ids[index],createdAt=snapshot!.row_created?.[index]
    const isOpened=opened.has(rowId)||(createdAt!=null&&opening.get(rowId)===createdAt)
    const evidence=snapshot!.screenshot_rows?.[rowId]
    const queueJob=snapshot!.auto_bid_rows?.[rowId]
    const canLaunch=snapshot!.screenshot_pilot && (!evidence || evidence.decision === "rejected") && createdAt != null &&
      !queueJob && snapshot!.columns.some((column, i) => column.kind === "link" &&
        /^https:\/\/(?:job-)?boards\.greenhouse\.io\/[^/]+\/jobs\/\d+(?:[/?#]|$)/i.test(String(cells[i]?.value))) &&
      !snapshot!.columns.some((column, i) => column.kind === "check" && String(cells[i]?.value) === "true")
    return <tr key={rowId} ref={activeRow===rowId?activeRowElement:undefined} data-active-job={activeRow===rowId||undefined} onClick={()=>setActiveRow(rowId)} onFocus={()=>setActiveRow(rowId)} onAuxClick={event=>{if(event.button===1)setActiveRow(rowId)}} data-opened={isOpened||undefined} data-screenshot-decision={evidence?.decision} className={rowId===highlightId?"sourcing-viewer-highlight":undefined}><th scope="row">{currentPage*100+offset+1}</th>{displayColumns.map(col=>{
    if(col==null)return <td key="added" className="sheet-added-col"><SourcingJobAge added={jobAddedAt(snapshot!,index)} now={ageNow} expiring={expiring}/></td>
    const cell=cells[col],definition=snapshot!.columns[col]
    const value=text(cell),url=String(cell?.value??""),isLink=definition.kind==="link"&&/^https?:\/\//i.test(url)
    return <td key={definition.id} className={`sheet-${definition.kind}-col`} style={{fontWeight:cell?.style?.bold?700:undefined,fontStyle:cell?.style?.italic?"italic":undefined,textAlign:cell?.style?.align}}>{definition.kind==="check"?<span aria-label={url==="true"?"Checked":"Not checked"}>{url==="true"?"✓":"—"}</span>:isLink?<div className="sourcing-viewer-link">
     {queueJob && queueJob.category !== "complex" ? <AutoBidLink key={rowId} tabId={tab.id} rowId={rowId} createdAt={createdAt} job={queueJob}/> :
     <a href={url} target="_blank" rel="noopener noreferrer" title={`${isOpened?"Opened · ":""}${jobSite(value)} · ${url}`} className="sheet-link-site" aria-label={url} aria-describedby={isOpened?openedDescription:undefined} onClick={()=>void openJob(rowId,createdAt)} onAuxClick={event=>{if(event.button===1)void openJob(rowId,createdAt)}}><ExternalLink size={15} aria-hidden="true"/></a>}
     <Button variant="ghost" size="icon" aria-label={`Copy job link ${currentPage*100+offset+1}`} disabled={copying} onClick={()=>void copy(url)}><Copy size={14}/></Button>
    </div>:<>{col===dotColumn&&snapshot!.opened_row_ids&&!isOpened&&<span className="sourcing-unread-dot" data-testid="unread-dot" aria-hidden="true"/>}<span className="sheet-job-text" title={value}>{value}</span></>}</td>
   })}{showScreenshots && <td className="sheet-screenshot-col">
     {evidence && <span className="sourcing-screenshot-badge" data-decision={evidence.decision} title={screenshotLabels[evidence.decision]}>
       {evidence.decision === "pending" ? "Pending review" : evidence.decision === "rejected" ? "Needs attention" : screenshotLabels[evidence.decision]}
     </span>}
     {canLaunch && <ScreenshotLaunch tabId={tab.id} rowId={rowId} created={createdAt}/>}
   </td>}</tr>})}</tbody></table></div>
   {pages>1&&<div className="sourcing-viewer-pagination"><Button variant="outline" size="sm" disabled={currentPage===0} onClick={()=>setPage(currentPage-1)}>Previous rows</Button><span>Page {currentPage+1} of {pages} · {rows.length} jobs</span><Button variant="outline" size="sm" disabled={currentPage>=pages-1} onClick={()=>setPage(currentPage+1)}>Next rows</Button></div>}
  </>}
 </section>
}

/** Rows for one queue view, newest updated links first by default. */
function queueRows(snapshot:Snapshot,status:QueueStatus,focus:QueueFocus|null,day:string,now:number,dayStart:number,reverse=false,ageOrder?:JobAgeOrder,linkFilter:QueueLinkFilter|null=null){
 const value=(r:number,c:number)=>String(snapshot.rows[r]?.[c]?.value??"")
 return snapshot.rows.map((cells,index)=>({cells,index,life:index>0?rowLifecycle(snapshot,index,value,now,dayStart):null}))
  .filter(({index,life})=>{
   if(!life||!life.job)return false
   if(day&&(snapshot.row_dates?.[index]||"undated")!==day)return false
   return inQueue(life,{status,focus,linkFilter})
  })
  .sort((a,b)=>ageOrder?compareJobAge(snapshot,a.index,b.index,ageOrder):compareJobRecency(snapshot,a.index,b.index,reverse,a.life!.created,b.life!.created))
  .map(({cells,index,life})=>({cells,index,expiring:life!.expiring}))
}
