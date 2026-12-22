import {afterEach,beforeEach,expect,it,vi} from "vitest"
import {cleanup,fireEvent,render,screen,waitFor,within} from "@testing-library/react"
import {QueryClient,QueryClientProvider} from "@tanstack/react-query"
import SourcingViewer from "./sourcing-viewer"
import {PageStateProvider} from "@/lib/page-state"
import {api,request} from "@/lib/api"
vi.mock("@/lib/api",()=>({request:vi.fn(),api:{post:vi.fn()},serverNow:()=>Date.now()}))
const cell=(value:string)=>({value,display:value,style:{},formula:false,link:"",version:0})
const snapshot={id:7,title:"Work",revision:"1",structure_revision:0,refreshed_at:0,columns:[{id:"c",title:"Company",kind:"company",width:200},{id:"l",title:"Job link",kind:"link",width:400}],row_ids:["h","a","b"],row_dates:[null,"2026-10-20","2026-10-21"],rows:[[cell("Company"),cell("Job link")],[cell("Acme"),cell("https://jobs.test/1")],[cell("Beta"),cell("https://jobs.test/2")]],properties:{gridProperties:{rowCount:3,columnCount:2}}}
let client:QueryClient
const copy=vi.fn().mockResolvedValue(undefined)
beforeEach(()=>{vi.mocked(request).mockResolvedValue(snapshot);Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:copy}});client=new QueryClient({defaultOptions:{queries:{retry:false}}})})
afterEach(()=>{cleanup();client.clear();vi.clearAllMocks()})
function mount(){return render(<QueryClientProvider client={client}><SourcingViewer tab={{id:7,title:"Work",account_id:1,header_row:1,refreshed_at:0}} initialDay="2026-10-20"/></QueryClientProvider>)}
it("shows and clears the LinkedIn filter in the bidder's To do view", async () => {
 const created = Date.now() / 1000
 vi.mocked(request).mockResolvedValue({
  ...snapshot,
  row_created:[null,created,created],
  rows:[snapshot.rows[0],[cell("Acme"),cell("https://www.linkedin.com/jobs/view/123")],snapshot.rows[2]],
 })
 render(<QueryClientProvider client={client}><SourcingViewer tab={{id:7,title:"Work",account_id:1,header_row:1,refreshed_at:0}}/></QueryClientProvider>)
 const linkedin = await screen.findByRole("button", {name:"LinkedIn 1"})
 const allPending = screen.getByRole("button", {name:"All pending"})
 fireEvent.click(linkedin)
 expect(linkedin.getAttribute("aria-pressed")).toBe("true")
 expect(allPending.getAttribute("aria-pressed")).toBe("false")
 expect(screen.getByText("Acme")).toBeTruthy()
 expect(screen.queryByText("Beta")).toBeNull()
 fireEvent.click(allPending)
 expect(linkedin.getAttribute("aria-pressed")).toBe("false")
 expect(screen.getByText("Beta")).toBeTruthy()
})

it("reserves one screenshot status cell per row and keeps job link actions together",async()=>{
 vi.mocked(request).mockResolvedValue({
  ...snapshot, row_dates:[null,"2026-10-20","2026-10-20"],
  screenshot_rows:{a:{id:"evidence",decision:"pending"}},
 })
 mount()
 const header=await screen.findByRole("columnheader",{name:"Screenshot"})
 const rows=["Acme","Beta"].map(company=>screen.getByText(company).closest("tr")!)
 expect(rows.every(row=>row.cells.length===header.closest("tr")?.cells.length)).toBe(true)
 const badge=within(rows[0]).getByText("Pending review")
 expect(badge.closest("td")?.cellIndex).toBe((header as HTMLTableCellElement).cellIndex)
 expect(rows[0].dataset.screenshotDecision).toBe("pending")
 for(const [index,row] of rows.entries()){
  const link=within(row).getByRole("link",{name:`https://jobs.test/${index+1}`})
  expect(within(link.closest("td")!).getByRole("button",{name:/Copy job link/})).toBeTruthy()
  expect(link.closest("td")?.classList.contains("sheet-link-col")).toBe(true)
 }
 expect(within(rows[1]).queryByText("Pending review")).toBeNull()
})
it("views saved dates and copies rows without edit, refresh or write actions",async()=>{
 mount();await screen.findByText("Acme")
 expect(screen.queryByText("Beta")).toBeNull()
 fireEvent.click(screen.getByRole("button",{name:"Copy these jobs"}))
 await waitFor(()=>expect(copy).toHaveBeenCalledWith("Company\tJob link\nAcme\thttps://jobs.test/1"))
 fireEvent.change(screen.getByLabelText("Saved job days"),{target:{value:"2026-10-21"}})
 await screen.findByText("Beta")
 expect(screen.queryByText("Acme")).toBeNull()
 expect(screen.queryByRole("button",{name:/Refresh|Assign date|Check applications|Rows|Import|Save|Delete/})).toBeNull()
 expect(api.post).not.toHaveBeenCalled()
 expect(request).toHaveBeenCalledTimes(1)
})

it("marks an opened link immediately and restores the same job after returning to a reordered sheet",async()=>{
 const opened:string[]=[]
 const createdAt=Date.now()/1000
 let finishSave:()=>void=()=>{}
 vi.mocked(request).mockImplementation(async(_,init)=>{
  if(init?.method==="POST"){
   await new Promise<void>(resolve=>{finishSave=resolve})
   opened.push(JSON.parse(String(init.body)).row_id)
   return {ok:true} as never
  }
  return (opened.length?{
   ...snapshot,row_ids:["h","b","a"],row_dates:[null,"2026-10-20","2026-10-20"],row_created:[null,createdAt+1,createdAt],
   rows:[snapshot.rows[0],snapshot.rows[2],snapshot.rows[1]],opened_row_ids:opened,
  }:{...snapshot,row_created:[null,createdAt,createdAt+1],opened_row_ids:[]}) as never
 })
 mount()
 const link=await screen.findByRole("link",{name:"https://jobs.test/1"})
 expect(link.getAttribute("target")).toBe("_blank")
 expect(link.getAttribute("title")).not.toMatch(/^Opened/)
 expect(link.closest("tr")?.querySelector("[data-testid=unread-dot]")).toBeTruthy()
 fireEvent.click(link)
 expect(link.closest("tr")?.getAttribute("data-opened")).toBe("true")
 expect(link.closest("tr")?.querySelector("[data-testid=unread-dot]")).toBeNull()
 expect(link.getAttribute("title")).toMatch(/^Opened · /)
 expect(screen.getByRole("button",{name:/Completed 0/})).toBeTruthy()
 expect(request).toHaveBeenCalledWith("/api/sourcing/tabs/7/opened",expect.objectContaining({
  method:"POST",body:JSON.stringify({row_id:"a",job_created_at:createdAt}),keepalive:true,
 }))
 finishSave()
 await waitFor(()=>expect(opened).toEqual(["a"]))
 cleanup()
 client.clear()
 mount()
 expect((await screen.findByText("Acme")).closest("tr")?.getAttribute("data-opened")).toBe("true")
 expect(screen.getByText("Beta").closest("tr")?.hasAttribute("data-opened")).toBe(false)
 expect(screen.getByText("Beta").closest("tr")?.querySelectorAll("[data-testid=unread-dot]").length).toBe(1)
})

vi.mock("@/components/auth",()=>({useAuth:()=>({role:"bidder"})}))
vi.mock("@/components/sourcing-editor",()=>({default:()=>{throw new Error("Bidder must never mount the editor")}}))
it("does not expose a search refresh button to bidders",async()=>{
 const {MemoryRouter}=await import("react-router-dom")
 const {default:SourcingPage}=await import("@/pages/sourcing")
 vi.mocked(request).mockImplementation(async(url)=>url==="/api/sourcing"?{books:[]}: {results:[]} as never)
 render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/sourcing?q=Acme"]}><SourcingPage/></MemoryRouter></QueryClientProvider>)
 await screen.findByRole("heading",{name:/Applications matching/})
 expect(screen.queryByRole("button",{name:"Refresh results"})).toBeNull()
 expect(api.post).not.toHaveBeenCalled()
})

it("shows a bidder every unfinished job across days, marks the ones expiring soon and keeps expired ones in history",async()=>{
 const now=Date.now(),hour=3600_000
 const queued={...snapshot,row_ids:["h","a","b","c"],row_dates:[null,"2026-10-01","2026-10-20","2026-10-21"],
  row_created:[null,(now-6*24*hour)/1000,(now-hour)/1000,(now-8*24*hour)/1000],
  rows:[[cell("Company"),cell("Job link")],[cell("Aging"),cell("https://jobs.test/1")],[cell("Fresh"),cell("https://jobs.test/2")],[cell("Lapsed"),cell("https://jobs.test/3")]]}
 vi.mocked(request).mockResolvedValue(queued)
 render(<QueryClientProvider client={client}><SourcingViewer tab={{id:7,title:"Work",account_id:1,header_row:1,refreshed_at:0}}/></QueryClientProvider>)
 await screen.findByText("Aging")
 // No opened_row_ids: this tab cannot track opens, so no unread dots either.
 expect(document.querySelector("[data-testid=unread-dot]")).toBeNull()
 expect(screen.getByText("Fresh")).toBeTruthy()
 expect(screen.queryByText("Lapsed")).toBeNull()
 expect(screen.getAllByLabelText("Expiring soon").length).toBeGreaterThan(0)
 expect(screen.getByRole("button",{name:/To do 2/}).getAttribute("aria-pressed")).toBe("true")
 fireEvent.click(screen.getByRole("button",{name:/Expired 1/}))
 await screen.findByText("Lapsed")
 expect(screen.queryByText("Aging")).toBeNull()
 expect(api.post).not.toHaveBeenCalled()
})

it("sorts the bidder table by Added while keeping the saved clipboard fields", async () => {
 const now = Date.now() / 1000
 const data = {...snapshot, row_dates: [null, "2026-10-20", "2026-10-20"], row_created: [null, now - 7200, now - 3600]}
 vi.mocked(request).mockResolvedValue(data)
 mount()
 const header = await screen.findByRole("columnheader", {name: "Added"})
 const sort = screen.getByRole("button", {name: "Added"})
 fireEvent.click(sort)
 expect(header.getAttribute("aria-sort")).toBe("ascending")
 fireEvent.click(sort)
 expect(header.getAttribute("aria-sort")).toBe("descending")
 const links = screen.getAllByRole("link").map(link => link.getAttribute("href"))
 expect(links).toEqual(["https://jobs.test/2", "https://jobs.test/1"])
 fireEvent.click(screen.getByRole("button", {name: "Copy these jobs"}))
 await waitFor(() => expect(copy).toHaveBeenCalledWith("Company\tJob link\nBeta\thttps://jobs.test/2\nAcme\thttps://jobs.test/1"))
})

it("orders by link updates and keeps the last clicked or keyboard-focused job marked", async () => {
 const now = Date.now() / 1000
 vi.mocked(request).mockResolvedValue({
  ...snapshot, row_dates:[null,"2026-10-20","2026-10-20"],
  row_created:[null,now-7200,now-3600], row_link_updated:[null,now-60,null],
 })
 mount()
 const first = await screen.findByRole("link", {name:"https://jobs.test/1"})
 const second = screen.getByRole("link", {name:"https://jobs.test/2"})
 expect(screen.getAllByRole("link")).toEqual([first,second])
 fireEvent.click(first)
 expect(first.closest("tr")?.dataset.activeJob).toBe("true")
 fireEvent.focus(second)
 fireEvent.blur(second)
 expect(first.closest("tr")?.dataset.activeJob).toBeUndefined()
 expect(second.closest("tr")?.dataset.activeJob).toBe("true")
})

it("restores a clicked job after leaving and returning to the sheet", async () => {
 const draw = (tabId: number) => <PageStateProvider scope="last-worked-viewer-test"><QueryClientProvider client={client}><SourcingViewer key={tabId} tab={{id:tabId,title:"Work",account_id:1,header_row:1,refreshed_at:0}} initialDay="2026-10-20"/></QueryClientProvider></PageStateProvider>
 const page = render(draw(7))
 fireEvent.click(await screen.findByText("Acme"))
 page.rerender(draw(8))
 expect((await screen.findByText("Acme")).closest("tr")?.dataset.activeJob).toBeUndefined()
 page.rerender(draw(7))
 expect((await screen.findByText("Acme")).closest("tr")?.dataset.activeJob).toBe("true")
})
it("requires a platform hold before navigating an integrated employer link",async()=>{
 const createdAt=Date.now()/1000
 const tab={opener:window,location:{replace:vi.fn()},close:vi.fn()}
 const open=vi.spyOn(window,"open").mockReturnValue(tab as unknown as Window)
 try{
  let grant:(value:unknown)=>void=()=>{}
  vi.mocked(request).mockImplementation(async(_,init)=>init?.method==="POST"?
   new Promise(resolve=>{grant=resolve}) as never:
   {...snapshot,row_created:[null,createdAt,createdAt+1],auto_bid_rows:{a:{queueItemId:"q1",status:"queued"}}} as never)
  mount()
  fireEvent.click(await screen.findByRole("button",{name:"Open application"}))
  expect(tab.location.replace).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledWith("/api/sourcing/tabs/7/opened",expect.objectContaining({method:"POST"}))
  grant({applyUrl:"https://jobs.test/1",attemptId:"a1"})
  await waitFor(()=>expect(tab.location.replace).toHaveBeenCalledWith("https://jobs.test/1"))
 }finally{open.mockRestore()}
})
