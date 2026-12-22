import { useState } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { request } from "@/lib/api"
import BidderActivity from "./bidder-activity"
vi.mock("@/lib/api", () => ({request: vi.fn()}))
const probe = vi.hoisted(() => ({tooltip: null as any, content: null as any, lines: [] as string[], dots: {} as Record<string, (props:any)=>any>}))
vi.mock("recharts", () => ({ResponsiveContainer: ({children}: any) => <div>{children}</div>, ComposedChart: ({children, data}: any) => <div data-testid="chart-points" data-points={JSON.stringify(data)}>{children}</div>, Area: ({type, dataKey, dot}: any) => {probe.lines.push(type); probe.dots[dataKey] = dot; return null}, Customized: () => null, ReferenceLine: ({x}: any) => <div data-testid="now-marker" data-time={x}/>, CartesianGrid: () => null, Tooltip: (props: any) => {probe.tooltip = props.labelFormatter; probe.content = props.content; return null}, XAxis: () => null, YAxis: () => null}))
const clients: QueryClient[] = []
afterEach(() => {cleanup(); clients.forEach(c => c.clear()); clients.length = 0; vi.resetAllMocks(); vi.restoreAllMocks(); vi.useRealTimers()})
function payload() {
  const hourly = Array(24).fill(0); hourly[10] = 5
  return {dates: ["2026-10-12"], timezone: "America/Chicago", tracking_since: "2026-10-12T12:00:00+00:00", check_count: 2,
    bidders: [{id:1,name:"Alex",hourly,daily:[5],heatmap:[hourly],new_checks:5,active_half_hours:1,last_detected:"2026-10-12T15:00:00+00:00",latest_check:{at:"2026-10-12T16:00:00+00:00",new_checks:0,checked_total:5},previous_check:{at:"2026-10-12T15:00:00+00:00",new_checks:5,checked_total:5}},
    {id:2,name:"Blair",hourly:hourly.map(n => n ? 2 : 0),daily:[2],heatmap:[hourly.map(n => n ? 2 : 0)],new_checks:2,active_half_hours:1,last_detected:null,latest_check:null,previous_check:null}],
    timeline:[{at:"2026-10-12T15:00:00+00:00",source:"global-check",counts:{"1":5,"2":2}},{at:"2026-10-12T16:00:00+00:00",source:"global-check",counts:{"1":0,"2":0}}]}
}
function mount() {
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}}); clients.push(client)
  function Harness() {const [selected,setSelected] = useState(""); return <BidderActivity week="2026-10-12" selected={selected} onSelect={setSelected}/>}
  return render(<QueryClientProvider client={client}><Harness/></QueryClientProvider>)
}
it("filters graph and heatmap by bidder without redundant cards or summary table", async () => {
  vi.mocked(request).mockResolvedValue(payload()); mount()
  await screen.findByRole("button", {name:"Alex"})
  expect(screen.queryByText("Links with confirmation time")).toBeNull()
  expect(screen.queryByText("Busiest confirmation hour")).toBeNull()
  expect(screen.queryByText("Checks recorded this week")).toBeNull()
  expect(screen.queryByRole("columnheader",{name:"Latest / previous check"})).toBeNull()
  expect(screen.getByLabelText("2026-10-12, 10am: 7 matched checked links")).toBeTruthy()
  expect(screen.queryByText("-100%")).toBeNull()
  fireEvent.click(screen.getByRole("button", {name:"Alex"}))
  expect(screen.queryByText("Blair", {selector:"th"})).toBeNull()
  expect(screen.getByLabelText("2026-10-12, 10am: 5 matched checked links")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", {name:"By day"}))
  expect(screen.getByRole("button", {name:"By day"}).getAttribute("aria-pressed")).toBe("true")
})
it("does not invent historical activity when no checks are recorded", async () => {
  vi.mocked(request).mockResolvedValue({...payload(), bidders:[],timeline:[],check_count:0}); mount()
  expect(await screen.findByText("No confirmations in this day")).toBeTruthy()
  expect(screen.getByText(/^America\/Chicago/)).toBeTruthy()
})
it("offers a retry when activity cannot be loaded", async () => {
  vi.mocked(request).mockRejectedValue(new Error("Offline")); mount()
  await screen.findByRole("button", {name:"Retry activity"})
  vi.mocked(request).mockResolvedValue(payload())
  fireEvent.click(screen.getByRole("button", {name:"Retry activity"}))
  expect(await screen.findByRole("button", {name:"Alex"})).toBeTruthy()
})

it("switches to account trends and filters an account without mixing bidder controls", async () => {
  const base = payload()
  const accounts = [
    {...base.bidders[0], id:10, name:"shared@outlook.com"},
    {...base.bidders[1], id:20, name:"other@outlook.com"},
  ]
  vi.mocked(request).mockResolvedValue({...base,accounts,account_timeline:base.timeline.map(p => ({...p,counts:{"10":p.counts["1"],"20":p.counts["2"]}}))})
  mount(); await screen.findByRole("button", {name:"Alex"})
  fireEvent.change(screen.getByLabelText("Activity grouping"),{target:{value:"accounts"}})
  expect(await screen.findByRole("button", {name:"s****d@outlook.com"})).toBeTruthy()
  expect(document.body.innerHTML).not.toContain("shared@outlook.com")
  expect(document.body.innerHTML).not.toContain("other@outlook.com")
  fireEvent.click(screen.getByRole("button", {name:"s****d@outlook.com"}))
  expect(screen.queryByText("o****r@outlook.com", {selector:"th"})).toBeNull()
  expect(screen.getByLabelText("2026-10-12, 10am: 5 matched checked links")).toBeTruthy()
  fireEvent.change(screen.getByLabelText("Activity grouping"),{target:{value:"bidders"}})
  expect(await screen.findByRole("button", {name:"Alex"})).toBeTruthy()
})


it("separates quarter-hour confirmations, exact workday runs and weekly totals", async () => {
  const base = payload()
  const workday = {date:"2026-10-12",start:"2026-10-12T05:00:00Z",end:"2026-10-13T05:00:00Z",
    confirmations:[{at:"2026-10-12T15:15:00Z",source:"confirmation",counts:{"1":3,"2":1}}],
    runs:[{at:"2026-10-13T10:59:12Z",source:"global-check",counts:{"1":2,"2":0}}],account_confirmations:[],account_runs:[]}
  vi.mocked(request).mockResolvedValue({...base,workday}); mount()
  await screen.findByRole("button", {name:"Alex"})
  expect(screen.getByTestId("chart-points").getAttribute("data-points")).toContain("15:15")
  expect(document.querySelector('.activity-mode-description')).toBeNull()
  fireEvent.click(screen.getByRole("button", {name:"Check runs"}))
  expect(screen.getByTestId("chart-points").getAttribute("data-points")).toContain("10:59:12")
  expect(document.querySelector('.activity-mode-description')).toBeNull()
  fireEvent.click(screen.getByRole("button", {name:"By day"}))
  expect(screen.getByTestId("chart-points").getAttribute("data-points")).toContain('"1":5')
  expect(screen.queryByLabelText("Activity day")).toBeNull()
  fireEvent.click(screen.getByRole("button", {name:"Check runs"}))
  fireEvent.change(screen.getByLabelText("Activity day"), {target:{value:"2026-10-13"}})
  expect(vi.mocked(request).mock.calls.some(([url]) => String(url).includes("day=2026-10-13"))).toBe(true)
})


it("formats tooltip dates safely during mode changes and uses connected lines", async () => {
  const base = payload()
  vi.mocked(request).mockResolvedValue({...base,workday:{date:"2026-10-12",start:"2026-10-12T05:00:00Z",end:"2026-10-13T05:00:00Z",confirmations:base.timeline,runs:base.timeline,account_runs:[],account_confirmations:[]}})
  mount(); await screen.findByRole("button", {name:"Alex"})
  expect(() => probe.tooltip("2026-10-12", [])).not.toThrow()
  expect(probe.tooltip("stale label", [{payload:{at:"2026-10-12T15:00:00Z",stamp:Date.parse("2026-10-12T15:00:00Z")}}])).toContain("10:00:00 AM")
  for (const value of [undefined,null,"",NaN,"invalid"]) expect(() => probe.tooltip(value, [])).not.toThrow()
  expect(probe.lines.every(type => type === "monotone")).toBe(true)
  fireEvent.click(screen.getByRole("button", {name:"By day"}))
  expect(probe.tooltip("stale", [{payload:{at:"2026-10-12"}}])).toBe("Oct 12")
  expect(() => probe.tooltip(123, [])).not.toThrow()
})


it("places a live current-time marker precisely within the Chicago workday", async () => {
  vi.useFakeTimers({toFake:["setInterval","clearInterval"]})
  const clock = vi.spyOn(Date,"now").mockReturnValue(Date.parse("2026-10-12T15:23:45Z"))
  const base = payload()
  vi.mocked(request).mockResolvedValue({...base,workday:{date:"2026-10-12",start:"2026-10-12T05:00:00Z",end:"2026-10-13T05:00:00Z",confirmations:base.timeline,runs:base.timeline,account_runs:[],account_confirmations:[]}})
  mount(); await screen.findByRole("button", {name:"Alex"})
  expect(screen.getByTestId("now-marker").getAttribute("data-time")).toBe(String(Date.parse("2026-10-12T15:23:45Z")))
  expect(screen.getByText(/Now · Oct 12, 10:23:45 AM CDT/)).toBeTruthy()
  clock.mockReturnValue(Date.parse("2026-10-12T15:23:46Z"))
  act(() => {vi.advanceTimersByTime(1000)})
  expect(screen.getByTestId("now-marker").getAttribute("data-time")).toBe(String(Date.parse("2026-10-12T15:23:46Z")))
  fireEvent.click(screen.getByRole("button", {name:"Check runs"}))
  expect(screen.getByTestId("now-marker")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", {name:"By day"}))
  expect(screen.queryByTestId("now-marker")).toBeNull()
  clock.mockReturnValue(Date.parse("2026-10-13T05:00:00Z"))
  act(() => {vi.advanceTimersByTime(1000)})
  fireEvent.click(screen.getByRole("button", {name:"Confirmation time"}))
  expect(screen.queryByTestId("now-marker")).toBeNull()
})

it("plots running totals that stay flat in quiet intervals for bidders and accounts", async () => {
  const base=payload()
  const points=[{at:"2026-10-12T15:00:00Z",source:"confirmation",counts:{"1":3,"2":1}},
    {at:"2026-10-12T15:15:00Z",source:"confirmation",counts:{"1":0,"2":0}},
    {at:"2026-10-12T15:30:00Z",source:"confirmation",counts:{"1":2,"2":1}}]
  vi.mocked(request).mockResolvedValue({...base,accounts:[{...base.bidders[0],id:10,name:"shared@example.test"}],workday:{date:"2026-10-12",start:"2026-10-12T05:00:00Z",end:"2026-10-13T05:00:00Z",confirmations:points,runs:points,account_confirmations:points.map(p=>({...p,counts:{"10":p.counts["1"]}})),account_runs:[]}})
  mount();await screen.findByRole("button",{name:"Alex"})
  const plotted=()=>JSON.parse(screen.getByTestId("chart-points").getAttribute("data-points")!)
  expect(plotted().map((p:any)=>p["1"])).toEqual([0,3,3,5])
  expect(plotted().map((p:any)=>p["2"])).toEqual([0,1,1,2])
  expect(plotted()[0].at).toBe("2026-10-12T05:00:00Z")
  fireEvent.click(screen.getByRole("button",{name:"By day"}))
  expect(plotted().map((p:any)=>p["1"])).toEqual([0,5])
  expect(plotted()[0].at).toBe("start")
  fireEvent.click(screen.getByRole("button",{name:"Check runs"}))
  expect(plotted().map((p:any)=>p["1"])).toEqual([0,3,3,5])
  fireEvent.click(screen.getByRole("button",{name:"Confirmation time"}))
  fireEvent.change(screen.getByLabelText("Activity grouping"),{target:{value:"accounts"}})
  expect(plotted().map((p:any)=>p["10"])).toEqual([0,3,3,5])
})

it("offers original interval counts and cumulative totals and marks only value changes", async () => {
  const base=payload()
  const points=[{at:"2026-10-12T15:00:00Z",source:"confirmation",counts:{"1":3,"2":1}},
    {at:"2026-10-12T15:15:00Z",source:"confirmation",counts:{"1":0,"2":0}},
    {at:"2026-10-12T15:30:00Z",source:"confirmation",counts:{"1":2,"2":1}}]
  vi.mocked(request).mockResolvedValue({...base,workday:{date:"2026-10-12",start:"2026-10-12T05:00:00Z",end:"2026-10-13T05:00:00Z",confirmations:points,runs:points,account_confirmations:[],account_runs:[]}})
  mount();await screen.findByRole("button",{name:"Alex"})
  const values=()=>JSON.parse(screen.getByTestId("chart-points").getAttribute("data-points")!).map((p:any)=>p["1"])
  const dot=(index:number)=>probe.dots["1"]({index,cx:20,cy:20}).props.className
  expect(values()).toEqual([0,3,3,5])
  // Only the latest value of each line is marked (with its number); no per-change dots.
  expect(dot(0)).toBeUndefined()
  expect(dot(1)).toBeUndefined()
  expect(dot(2)).toBeUndefined()
  expect(dot(3)).toBe("bm-endpoint")
  fireEvent.change(screen.getByLabelText("Graph display"),{target:{value:"interval"}})
  expect(values()).toEqual([3,0,2])
  expect((screen.getByLabelText("Graph display") as HTMLSelectElement).value).toBe("interval")
  fireEvent.click(screen.getByRole("button",{name:"By day"}))
  expect(values()).toEqual([5])
  fireEvent.change(screen.getByLabelText("Graph display"),{target:{value:"cumulative"}})
  expect(values()).toEqual([0,5])
})


it("renders long tooltip lists outside the clipped chart container", async () => {
  vi.mocked(request).mockResolvedValue(payload())
  const {container} = mount()
  await screen.findByRole("button", {name:"Alex"})
  expect(typeof probe.content).toBe("function")
  const entries = Array.from({length:30}, (_,i)=>({dataKey:String(i),name:`Bidder ${i}`,value:i,color:"cyan"}))
  render(probe.content({active:true,label:"2026-10-12T15:00:00Z",coordinate:{x:200,y:200},payload:entries}))
  const tooltip = screen.getByRole("tooltip")
  expect(tooltip.parentElement).toBe(document.body)
  expect(container.contains(tooltip)).toBe(false)
  expect(tooltip.textContent).toContain("Bidder 29")
  expect(tooltip.querySelector(".bidder-chart-tooltip-list")).toHaveProperty("tabIndex",0)
})

it('discards cached team graphs as soon as the visibility policy changes',async()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});clients.push(client)
 vi.mocked(request).mockResolvedValue(payload())
 const view=(key:string)=><QueryClientProvider client={client}><BidderActivity readOnly visibilityKey={key} week="2026-10-12" selected="" onSelect={()=>{}}/></QueryClientProvider>
 const mounted=render(view('shared'))
 await screen.findByRole('button',{name:'Blair'})
 vi.mocked(request).mockImplementation(()=>new Promise(()=>{}))
 mounted.rerender(view('private'))
 expect(screen.queryByRole('button',{name:'Blair'})).toBeNull()
 expect(screen.queryByLabelText('2026-10-12, 10am: 7 matched checked links')).toBeNull()
})

it('shows the confirmed application total as the KPI, with the checked count alongside for comparison',async()=>{
 const data:any=payload()
 data.bidders[0].checked_daily=[8]
 data.bidders[1].checked_daily=[2]
 data.workday={date:'2026-10-12',start:'2026-10-12T05:00:00Z',end:'2026-10-13T05:00:00Z',confirmations:[{at:'2026-10-12T15:00:00Z',source:'confirmation',counts:{'1':5,'2':2}}],account_confirmations:[],runs:[],account_runs:[],totals:{'1':{checked:8,confirmed:5},'2':{checked:2,confirmed:2}}}
 vi.mocked(request).mockResolvedValue(data);mount()
 await screen.findByRole('button',{name:'Alex'})
 expect(document.querySelector('.bm-kpi strong')!.textContent).toBe('7')
 expect(screen.getByRole('status',{name:'Checked application comparison'}).textContent).toContain('10 checked applications')
 let points=JSON.parse(screen.getByTestId('chart-points').getAttribute('data-points')!)
 expect(points.at(-1)['1']).toBe(5)
 fireEvent.click(screen.getByRole('button',{name:'Alex'}))
 expect(document.querySelector('.bm-kpi strong')!.textContent).toBe('5')
 expect(screen.getByRole('status',{name:'Checked application comparison'}).textContent).toContain('8 checked applications')
 fireEvent.click(screen.getByRole('button',{name:'By day'}))
 points=JSON.parse(screen.getByTestId('chart-points').getAttribute('data-points')!)
 expect(points.at(-1)['1']).toBe(8)
})

it("uses workload counts for the day and week and includes checks without a recorded time", async () => {
  const data = payload()
  const bidders = data.bidders.map((bidder, index) => ({...bidder, workload_checked_daily:[index === 0 ? 8 : 3]}))
  const points = [{at:"2026-10-12T15:00:00Z", source:"Checked applications", counts:{"1":6,"2":3}}]
  vi.mocked(request).mockResolvedValue({...data, bidders, workday:{date:"2026-10-12", start:"2026-10-12T05:00:00Z", end:"2026-10-13T05:00:00Z",
    confirmations:[], account_confirmations:[], runs:[], account_runs:[],
    checked_intervals:points, workload_totals:{"1":8,"2":3}, untimed_checks:{"1":2,"2":0}}})
  mount()
  await screen.findByText("Verified links", {exact:true})
  const plotted = () => JSON.parse(screen.getByTestId("chart-points").getAttribute("data-points")!)
  expect(plotted().map((point:{total:number}) => point.total)).toEqual([2,11])
  expect(document.querySelector(".bm-kpi strong")?.textContent).toBe("11")
  fireEvent.click(screen.getByRole("button", {name:"Alex"}))
  expect(document.querySelector(".bm-kpi strong")?.textContent).toBe("8")
  fireEvent.click(screen.getByRole("button", {name:"By day"}))
  expect(plotted().at(-1)["1"]).toBe(8)
})
