import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter, useNavigate } from "react-router-dom"
import { ToastProvider } from "@/components/common"
import { api, request } from "@/lib/api"
import type { Bootstrap, InterviewEvent } from "@/lib/types"
import InterviewsPage from "./interviews"
vi.mock("@/lib/api", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/api")>(),request:vi.fn(),api:{status:vi.fn(),startCheck:vi.fn(),post:vi.fn(),reader:vi.fn()}}))
const bootstrap:Bootstrap={readiness:{model:true,accounts:true,privacy_ack:true,outlook:true},counts:{},taxonomy:[],presets:[],last_run:"",account_count:2}
const event=():InterviewEvent=>({id:1,calendar_uid:"uid",company:"Acme",role:"Engineer",stage:"Technical Interview",status:"Scheduled",display_status:"Scheduled",start_at:new Date(new Date().setHours(23,0,0,0)).toISOString(),end_at:new Date(new Date().setHours(23,45,0,0)).toISOString(),timezone:"UTC",meeting_platform:"Zoom",meeting_url:"https://zoom.us/j/123",location:null,organizer_name:"Recruiter",organizer_email:"recruiter@acme.test",participants:[],notes:null,confidence:.98,needs_review:false,review_reason:null,manual_fields:[],created_at:new Date().toISOString(),updated_at:new Date().toISOString()})
const clients:QueryClient[]=[]
let current=event()
beforeEach(()=>{
  // Keep the fixture inside the default work-week view, including on weekends.
  vi.useFakeTimers({toFake:["Date"]})
  vi.setSystemTime(new Date("2026-10-16T12:00:00Z"))
  current=event()
  vi.mocked(api.status).mockResolvedValue({running:false,completion_id:0,auto:false,next_in:null,message:"",detail:"",ok:true,stage_elapsed:null})
  vi.mocked(api.startCheck).mockResolvedValue({ok:true})
  vi.mocked(api.post).mockResolvedValue({ok:true})
  vi.mocked(request).mockImplementation(async(url)=>{
    if(url==="/api/interviews/scan")return {running:false,processed:0,total:0,found:0,errors:0} as any
    if(url==="/api/interviews/1")return {event:current,sources:[{id:1,account_id:1,message_pk:100,account_label:"work",account_email:"work@example.test",source_subject:"Interview confirmation",source_sender:"recruiter@acme.test",source_received_at:new Date().toISOString()}]} as any
    return {events:[current],accounts:[{id:1,label:"work",email:"work@example.test",provider:"outlook"},{id:2,label:"personal",email:"me@example.test",provider:"imap"}],companies:["Acme"],stages:["Technical Interview","Other"],statuses:["Scheduled","Cancelled","Needs review"]} as any
  })
})
afterEach(()=>{vi.useRealTimers();cleanup();clients.splice(0).forEach(c=>c.clear());vi.clearAllMocks()})
function ChangeInterview() { const navigate=useNavigate(); return <button data-testid="other-interview" onClick={()=>navigate("/interviews?event=2")}>Navigate to another interview</button> }
function mount(){const client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});clients.push(client);render(<QueryClientProvider client={client}><MemoryRouter><ChangeInterview/><ToastProvider><InterviewsPage bootstrap={bootstrap}/></ToastProvider></MemoryRouter></QueryClientProvider>)}
it("renders real records in the work week with date navigation",async()=>{
  mount();await screen.findByRole("button",{name:"Check now"})
  await waitFor(()=>expect(document.querySelectorAll('.calendar-day').length).toBe(5))
  const day=document.querySelector('.calendar-day')!.getAttribute('aria-label')
  fireEvent.click(screen.getByRole("button",{name:"Next calendar period"}));expect(document.querySelector('.calendar-day')!.getAttribute('aria-label')).not.toBe(day)
  fireEvent.click(screen.getByRole("button",{name:"Today"}));expect(document.querySelector('.calendar-day')!.getAttribute('aria-label')).toBe(day)
})
it("puts New event and Check now on the calendar toolbar",async()=>{
  mount();await screen.findByRole("button",{name:"Check now"})
  for(const name of ["Month","Week","Day","Work week","Split view","Print","Refresh"])expect(screen.queryByRole("button",{name})).toBeNull()
  expect(screen.getByRole("button",{name:"Check now"}).closest(".outlook-date-bar")).not.toBeNull()
  expect(screen.getByRole("button",{name:"New event"}).closest(".outlook-date-bar")).not.toBeNull()
})
it("creates an Outlook event with invitations and shows the scheduled day", async () => {
  vi.mocked(api.post).mockResolvedValueOnce({ id: 12, start_at: "2026-10-16T15:00:00Z", invited: 1 })
  mount()
  fireEvent.click(await screen.findByRole("button", { name: "New event" }))
  const dialog = within(screen.getByRole("dialog", { name: "New event" }))
  expect(dialog.getByLabelText("Calendar")).toHaveProperty("value", "1")
  expect(dialog.queryByRole("option", { name: /personal/ })).toBeNull()
  fireEvent.change(dialog.getByLabelText("Title"), { target: { value: "Project interview" } })
  fireEvent.change(dialog.getByLabelText("Invite attendees"), { target: { value: "recruiter@example.test" } })
  fireEvent.click(dialog.getByRole("button", { name: "Send invitations" }))
  await screen.findByText("Event saved and invitations sent.")
  expect(api.post).toHaveBeenCalledWith("/api/interviews/events", expect.objectContaining({
    account_id: 1, title: "Project interview", attendees: ["recruiter@example.test"], operation: expect.any(String),
  }))
  expect(screen.queryByRole("dialog", { name: "New event" })).toBeNull()
  await waitFor(() => expect(screen.getByLabelText("Calendar view")).toHaveProperty("value", "day"))
})
it("opens event details and persists only fields explicitly corrected",async()=>{
  mount();await screen.findByRole("button",{name:"Check now"})
  fireEvent.click(screen.getAllByRole("button",{name:/Acme, Technical Interview/})[0])
  const dialog=await screen.findByRole("dialog")
  await within(dialog).findByRole("button",{name:"Edit details"})
  const feedback=within(dialog).getByRole('region',{name:'Interview feedback'})
  const links=within(dialog).getByRole('region',{name:'Possible job matches'})
  expect(feedback.compareDocumentPosition(links)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(within(dialog).getByRole("link",{name:current.meeting_url!}).getAttribute('href')).toBe('https://zoom.us/j/123')
  expect(within(dialog).queryByRole("button",{name:"View source email"})).toBeNull()
  fireEvent.click(within(dialog).getByRole("button",{name:"Edit details"}))
  fireEvent.change(within(dialog).getByLabelText("Company"),{target:{value:"Correct Company"}})
  fireEvent.click(within(dialog).getByRole("button",{name:"Save corrections"}))
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/api/interviews/1',{company:'Correct Company'}))
})
it("protects interview corrections during a pending save and preserves a failed draft",async()=>{
  let rejectSave!:(error:Error)=>void
  vi.mocked(api.post).mockImplementation(()=>new Promise((_,reject)=>{rejectSave=reject}))
  mount();await screen.findByRole("button",{name:"Check now"})
  fireEvent.click(screen.getAllByRole("button",{name:/Acme, Technical Interview/})[0])
  const dialog=await screen.findByRole("dialog")
  fireEvent.click(await within(dialog).findByRole("button",{name:"Edit details"}))
  fireEvent.change(within(dialog).getByLabelText("Company"),{target:{value:"Correct Company"}})
  fireEvent.click(within(dialog).getByRole("button",{name:"Save corrections"}))
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith("/api/interviews/1",{company:"Correct Company"}))
  for(const input of dialog.querySelectorAll(".interview-editor input, .interview-editor select, .interview-editor textarea"))expect(input).toHaveProperty("disabled",true)
  rejectSave(new Error("Could not save corrections"))
  await within(dialog).findByText("Could not save corrections")
  expect(within(dialog).getByLabelText("Company")).toHaveProperty("value","Correct Company")
  expect(within(dialog).getByLabelText("Company")).toHaveProperty("disabled",false)
})
it("shows only dated calendar events without upcoming or review panels",async()=>{
  current={...event(),start_at:null,end_at:null,display_status:'Needs review',needs_review:true}
  mount();await screen.findByRole("button",{name:"Check now"})
  expect(document.querySelector('.calendar-day .interview-event')).toBeNull()
  expect(document.querySelector('.interview-agenda')).toBeNull()
  expect(document.querySelector('.interview-summary')).toBeNull()
  expect(screen.queryByText('UPCOMING INTERVIEWS')).toBeNull()
  expect(screen.queryByText('NEEDS REVIEW')).toBeNull()
})
it("sends the editor timezone when correcting a date with missing original timezone",async()=>{
  current={...event(),timezone:null}
  mount();await screen.findByRole("button",{name:"Check now"})
  fireEvent.click(screen.getAllByRole("button",{name:/Acme, Technical Interview/})[0])
  const dialog=await screen.findByRole("dialog")
  fireEvent.click(await within(dialog).findByRole("button",{name:"Edit details"}))
  const start=within(dialog).getByLabelText("Start date/time") as HTMLInputElement
  const end=within(dialog).getByLabelText("End date/time") as HTMLInputElement
  fireEvent.change(start,{target:{value:"2026-10-20T10:00"}})
  fireEvent.change(end,{target:{value:"2026-10-20T11:00"}})
  const zone=(within(dialog).getByLabelText("Timezone") as HTMLInputElement).value
  fireEvent.click(within(dialog).getByRole("button",{name:"Save corrections"}))
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/api/interviews/1',{start_at:'2026-10-20T10:00',end_at:'2026-10-20T11:00',timezone:zone}))
})
it("resets editing and drafts when navigation selects another event",async()=>{
  const original=vi.mocked(request).getMockImplementation()!
  vi.mocked(request).mockImplementation(async(url,...rest)=>url==='/api/interviews/2'?{event:{...event(),id:2,company:'Second Company'},sources:[]} as any:original(url,...rest))
  mount();await screen.findByRole("button",{name:"Check now"})
  fireEvent.click(screen.getAllByRole("button",{name:/Acme, Technical Interview/})[0])
  let dialog=await screen.findByRole("dialog")
  fireEvent.click(await within(dialog).findByRole("button",{name:"Edit details"}))
  fireEvent.change(within(dialog).getByLabelText("Company"),{target:{value:'Wrong draft from previous event'}})
  fireEvent.click(screen.getByTestId('other-interview'))
  dialog=await screen.findByRole('dialog')
  await within(dialog).findByRole('heading',{name:'Second Company'})
  fireEvent.click(await within(dialog).findByRole('button',{name:'Edit details'}))
  expect((within(dialog).getByLabelText('Company') as HTMLInputElement).value).toBe('Second Company')
})
it("does not protect an unchanged end time when only the start is corrected",async()=>{
  mount();await screen.findByRole("button",{name:"Check now"})
  fireEvent.click(screen.getAllByRole("button",{name:/Acme, Technical Interview/})[0])
  const dialog=await screen.findByRole("dialog")
  fireEvent.click(await within(dialog).findByRole("button",{name:"Edit details"}))
  const zone=(within(dialog).getByLabelText("Timezone") as HTMLInputElement).value
  fireEvent.change(within(dialog).getByLabelText("Start date/time"),{target:{value:"2026-10-20T10:00"}})
  fireEvent.click(within(dialog).getByRole("button",{name:"Save corrections"}))
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/api/interviews/1',{start_at:'2026-10-20T10:00',timezone:zone}))
})

it('shows only useful details and the linked email account',async()=>{
 mount();await screen.findByRole('button',{name:'Check now'})
 fireEvent.click(screen.getAllByRole('button',{name:/Acme, Technical Interview/})[0])
 const dialog=await screen.findByRole('dialog')
 await within(dialog).findByText('Email account')
 expect(within(dialog).getByText('work@example.test')).toBeTruthy()
 expect(within(dialog).getByText('Company')).toBeTruthy()
 expect(within(dialog).getByText('Role')).toBeTruthy()
 expect(within(dialog).getByText('Interviewer / contact')).toBeTruthy()
 expect(within(dialog).getByText('Location')).toBeTruthy()
 for(const label of ['Original timezone','Display timezone','Participants','Detected status','Last updated','Notes','Connected calendar accounts'])expect(within(dialog).queryByText(label)).toBeNull()
 expect(within(dialog).queryByRole('button',{name:'Remove from calendar'})).toBeNull()
})
it("removes a saved event and closes its details", async () => {
  mount()
  await screen.findByRole("button",{name:"Check now"})
  fireEvent.click(screen.getAllByRole("button", {name:/Acme, Technical Interview/})[0])
  const dialog = await screen.findByRole("dialog")
  fireEvent.click(await within(dialog).findByRole("button", {name:"Edit details"}))
  fireEvent.click(within(dialog).getByRole("button", {name:"Remove from calendar"}))
  await waitFor(()=>expect(screen.queryByRole("dialog")).toBeNull())
  expect(api.post).toHaveBeenCalledWith("/api/interviews/1/remove")
})
it("keeps the event details open if removal fails", async () => {
  vi.mocked(api.post).mockRejectedValueOnce(new Error("Could not remove event"))
  mount()
  await screen.findByRole("button",{name:"Check now"})
  fireEvent.click(screen.getAllByRole("button", {name:/Acme, Technical Interview/})[0])
  const dialog = await screen.findByRole("dialog")
  fireEvent.click(await within(dialog).findByRole("button", {name:"Edit details"}))
  fireEvent.click(within(dialog).getByRole("button", {name:"Remove from calendar"}))
  expect((await within(dialog).findByRole("alert")).textContent).toBe("Could not remove event")
  expect((within(dialog).getByRole("button", {name:"Remove from calendar"}) as HTMLButtonElement).disabled).toBe(false)
})

it('Check now requests a real Outlook calendar sync',async()=>{
  mount();await screen.findByRole('button',{name:'Check now'})
  fireEvent.click(screen.getByRole('button',{name:'Check now'}))
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/api/interviews/sync'))
})

it('keeps Check now usable while saved events are analyzed, and checks right after',async()=>{
  let running=true
  vi.mocked(api.status).mockImplementation(async()=>({running,background:running,completion_id:1,message:''}) as any)
  mount()
  const button=await screen.findByRole('button',{name:'Check now'}) as HTMLButtonElement
  await waitFor(()=>expect(button.disabled).toBe(false))
  expect(button.querySelector('.is-spinning')).toBeNull()
  vi.mocked(api.post).mockClear()
  fireEvent.click(button)
  await waitFor(()=>expect(button.disabled).toBe(true))
  expect(api.post).not.toHaveBeenCalled()
  running=false
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/api/interviews/sync'),{timeout:4000})
  expect(vi.mocked(api.post).mock.calls.filter(([url])=>url==='/api/interviews/sync')).toHaveLength(1)
})

it('deduplicates native accounts and contacts without treating the event title as a company',async()=>{
 current.company='CONFIRMED - VIDEO Interview Danny Vo - HR AI Solutions Lead'
 current.role=null
 current.organizer_name='Rebecca Moore';current.organizer_email='rebecca@airbus.com'
 current.participants=['REBECCA@airbus.com','antonio@airbus.com','work@example.test']
 current.location=current.meeting_url
 const base=vi.mocked(request).getMockImplementation()!
 vi.mocked(request).mockImplementation(async(url,init)=>{
  if(url==='/api/interviews/1')return {event:current,sources:[1,2].map(id=>({id,account_id:1,message_pk:null,account_label:'work',account_email:id===1?'work@example.test':'WORK@example.test',source_subject:current.company}))} as any
  return base(url,init)
 })
 mount();await screen.findByRole('button',{name:'Check now'})
 fireEvent.click(screen.getAllByRole('button',{name:/CONFIRMED - VIDEO Interview/})[0])
 const dialog=await screen.findByRole('dialog')
 await within(dialog).findByText('Email account')
 expect(within(dialog).getAllByText(/^work@example.test$/i)).toHaveLength(1)
 expect(within(dialog).getByText('Company').nextElementSibling!.textContent).toBe('Not provided')
 expect(within(dialog).getByText('Role').nextElementSibling!.textContent).toBe('Not provided')
 const contacts=within(dialog).getByText('Interviewer / contact').nextElementSibling!
 expect(contacts.textContent).toBe('Rebecca Moore · rebecca@airbus.comantonio@airbus.com')
 expect(within(dialog).getAllByRole('link',{name:current.meeting_url!})).toHaveLength(1)
 expect(within(dialog).getByText('Meeting link')).toBeTruthy()
 expect(within(dialog).getByRole('link',{name:current.meeting_url!}).getAttribute('href')).toBe(current.meeting_url)
})

it('shows extracted interviewers instead of treating every attendee as an interviewer',async()=>{
 current.interviewers=['Rebecca Moore <rebecca@airbus.com>']
 current.participants=['scheduler@airbus.com','candidate@example.test']
 mount();await screen.findByRole('button',{name:'Check now'})
 fireEvent.click(screen.getAllByRole('button',{name:/Acme, Technical Interview/})[0])
 const dialog=await screen.findByRole('dialog')
 await within(dialog).findByText('Rebecca Moore <rebecca@airbus.com>')
 expect(within(dialog).queryByText('scheduler@airbus.com')).toBeNull()
 expect(within(dialog).queryByText('Recruiter · recruiter@acme.test')).toBeNull()
 fireEvent.click(within(dialog).getByRole('button',{name:'Edit details'}))
 fireEvent.change(within(dialog).getByLabelText('Interviewers (one per line)'),{target:{value:'Correct person <correct@airbus.com>\nSecond person'}})
 fireEvent.click(within(dialog).getByRole('button',{name:'Save corrections'}))
 await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/api/interviews/1',{interviewers:['Correct person <correct@airbus.com>','Second person']}))
})
it('keeps explicitly cleared interviewers empty instead of restoring unrelated attendees',async()=>{
 current.interviewers=[];current.manual_fields=['interviewers']
 mount();await screen.findByRole('button',{name:'Check now'})
 fireEvent.click(screen.getAllByRole('button',{name:/Acme, Technical Interview/})[0])
 const dialog=await screen.findByRole('dialog')
 await within(dialog).findByText('Interviewer / contact')
 expect(within(dialog).getByText('Interviewer / contact').nextElementSibling!.textContent).toBe('Not provided')
})

it('shows real queued analysis progress and a manual retry without labeling collection a failure',async()=>{
 const base=vi.mocked(request).getMockImplementation()!
 vi.mocked(request).mockImplementation(async(url,init)=>{
  const result:any=await base(url,init)
  return url.startsWith('/api/interviews?') ? {...result,analysis:{done:3,total:356,pending:353,retrying:1,running:0,retry_in:60,last_error:'Model response timed out'}} : result
 })
 mount()
 await screen.findByText('3/356 complete')
 expect(screen.getByText('353 remaining')).toBeTruthy()
 expect(screen.getByText('Retry scheduled')).toBeTruthy()
 expect(screen.queryByText('Model response timed out')).toBeNull()
 expect(screen.getByText('Retry scheduled').getAttribute('title')).toBe('Model response timed out')
 fireEvent.click(screen.getByRole('button',{name:'Retry analysis now'}))
 await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/api/interviews/analysis/retry'))
})

it('keeps invalid analyses visible as needing review instead of claiming completion or endless retries',async()=>{
 const base=vi.mocked(request).getMockImplementation()!
 vi.mocked(request).mockImplementation(async(url,init)=>{
  const result:any=await base(url,init)
  const progress={done:341,total:364,pending:0,needs_review:23,retrying:0,running:0,retry_in:0,last_error:'Invalid analysis fields: confidence'}
  if(url==='/api/interviews/analysis')return progress
  return url.startsWith('/api/interviews?')?{...result,analysis:progress}:result
 })
 mount()
 expect(await screen.findByRole('status',{name:'Interview counts'})).toBeTruthy()
 expect(screen.queryByText(/need review/)).toBeNull() // no toolbar chip
 expect(screen.queryByText(/Automatic retry scheduled/)).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'More calendar options'}))
 const retry=await screen.findByRole('button',{name:/Retry analysis · 23 need review/})
 expect(retry.getAttribute('title')).toBe('Invalid analysis fields: confidence')
 fireEvent.click(retry)
 await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/api/interviews/analysis/retry'))
})

