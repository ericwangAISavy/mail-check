import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SheetGrid } from "./sourcing-grid";
import { PageStateProvider } from "@/lib/page-state";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SourcingJobAge } from "./sourcing-job-age";
import { defaultView, type Snapshot } from "@/lib/sourcing";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1200);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(500);
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  const query = Element.prototype.querySelector;
  vi.spyOn(Element.prototype, "querySelector").mockImplementation(function(this: Element, selector: string) {
    return query.call(this, selector.startsWith("&") ? ":scope" + selector.slice(1) : selector);
  } as typeof Element.prototype.querySelector);
});
afterEach(() => {cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks()});
const cell = (value: string) => ({value, display: value, formula: false, link: "", version: 1, style: {}});
function snapshot(): Snapshot {
  return {id: 1, title: "personal", revision: "1", structure_revision: 1, refreshed_at: 1,
    columns: [{id:"company", title:"Company", kind:"company", width:220}, {id:"role",title:"Role",kind:"role",width:220}, {id:"link",title:"Job link",kind:"link",width:220}, {id:"check",title:"Check",kind:"check",width:76}],
    row_ids:["","row1"], rows:[[cell("Company"),cell("Role"),cell("Job link"),cell("Check")],[cell("Acme"),cell("Engineer"),cell("https://jobs.test/1"),cell("false")]],
    properties:{gridProperties:{rowCount:2,columnCount:4}}};
}
it("renders a compact Check checkbox and commits its state", () => {
  const change = vi.fn();
  render(<SheetGrid snapshot={snapshot()} changes={[]} onChange={change}/>);
  const check = screen.getByRole("checkbox",{name:"Check row 1"}) as HTMLInputElement;
  expect(check.checked).toBe(false);
  fireEvent.click(check);
  expect(change).toHaveBeenCalledWith([{row:1,col:3,value:"true",style:undefined}]);
});

it("puts pending evidence next to Check in its own column and keeps the employer link accessible", () => {
  const data = snapshot();
  data.screenshot_rows = {row1: {id:"evidence", decision:"pending"}};
  data.row_ids.push("row2");
  data.rows.push([cell("Other company"), cell("Engineer"), cell("https://jobs.test/2"), cell("false")]);
  const view = {...defaultView, pendingScreenshotsOnly:true, find:"Other company"};
  const client = new QueryClient();
  const onChange = vi.fn();
  render(<QueryClientProvider client={client}>
    <SheetGrid snapshot={data} changes={[]} view={view} onChange={onChange} rowMode showAdded />
  </QueryClientProvider>);
  expect(screen.getByRole("columnheader", {name:"Screenshot"})).toBeTruthy();
  expect(screen.getByRole("button", {name:"View screenshot"}).closest("[role=gridcell]")?.textContent)
    .toContain("Pending review");
  expect(screen.getByRole("link", {name:"https://jobs.test/1"})).toBeTruthy();
  const check = screen.getByRole<HTMLInputElement>("checkbox", {name:"Check row 1"});
  expect(check.disabled).toBe(false);
  fireEvent.click(check);
  expect(onChange).toHaveBeenCalledWith([expect.objectContaining({row:1, col:3, value:"true", screenshotEvidenceId:"evidence"})]);
  expect(screen.getByRole("gridcell", {name:"Acme"}).closest("[role=row]")?.classList.contains("sheet-screenshot-pending")).toBe(true);
  expect(screen.queryByRole("gridcell", {name:"Other company"})).toBeNull();
});

it("opens a focused image viewer and enables approval when the image loads", async () => {
  const data = snapshot();
  data.screenshot_rows = {row1: {id:"evidence", decision:"pending"}};
  const fetchImage = vi.fn().mockResolvedValue(new Response("webp", {headers: {"content-type":"image/webp"}}));
  vi.stubGlobal("fetch", fetchImage);
  const objectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:review");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  render(<QueryClientProvider client={new QueryClient()}>
    <SheetGrid snapshot={data} changes={[]} onChange={vi.fn()} rowMode showAdded />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", {name:"View screenshot"}));
  const dialog = screen.getByRole("dialog", {name:"Application screenshot"});
  const image = await within(dialog).findByRole("img");
  expect(objectUrl).toHaveBeenCalledOnce();
  expect(fetchImage).toHaveBeenCalledWith("/api/browser-confirmation/tabs/1/evidence/evidence?image=true", expect.anything());
  expect(within(dialog).queryByText(/OfferPath saves the check automatically/)).toBeNull();
  const approve = within(dialog).getByRole<HTMLButtonElement>("button", {name:"Approve screenshot"});
  expect(approve.disabled).toBe(true);
  fireEvent.load(image);
  expect(approve.disabled).toBe(false);
  fireEvent.click(within(dialog).getByRole("button", {name:"Zoom in"}));
  const region = within(dialog).getByRole("region", {name:"Screenshot preview"});
  expect(region.getAttribute("data-zoomed")).toBe("true");
  fireEvent.click(within(dialog).getByRole("button", {name:"Fit screenshot"}));
  expect(region.getAttribute("data-zoomed")).toBe("false");
  fireEvent.click(within(dialog).getByRole("button", {name:"Close"}));
  expect(screen.getByRole<HTMLInputElement>("checkbox", {name:"Check row 1"}).disabled).toBe(false);
  expect(revoke).toHaveBeenCalledWith("blob:review");
});

it("keeps the verified badge next to a compact review action", () => {
  const data = snapshot();
  data.screenshot_rows = {row1: {id:"evidence", decision:"accepted"}};
  render(<QueryClientProvider client={new QueryClient()}>
    <SheetGrid snapshot={data} changes={[]} onChange={vi.fn()} rowMode showAdded />
  </QueryClientProvider>);
  const action = screen.getByRole("button", {name:"View screenshot"});
  expect(action.textContent).toBe("View");
  expect(action.closest(".sheet-screenshot-review")?.textContent).toBe("Screenshot verifiedView");
});

it("approves a viewed screenshot in one request for an unchecked link", async () => {
  const data = snapshot();
  data.rows[1][3] = cell("false");
  data.screenshot_rows = {row1: {id:"evidence", decision:"pending"}};
  const fetch = vi.fn(async (url: string) => url.endsWith("/accept")
    ? new Response('{"ok":true}', {headers:{"content-type":"application/json"}})
    : new Response("image", {headers:{"content-type":"image/webp"}}));
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:review");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const onChange = vi.fn();
  const onEvidenceChanged = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <SheetGrid snapshot={data} changes={[]} onChange={onChange} onEvidenceChanged={onEvidenceChanged} rowMode showAdded />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", {name:"View screenshot"}));
  const approve = screen.getByRole<HTMLButtonElement>("button", {name:"Approve screenshot"});
  expect(approve.disabled).toBe(true);
  fireEvent.load(await screen.findByRole("img"));
  expect(approve.disabled).toBe(false);
  fireEvent.click(approve);
  await waitFor(() => expect(onEvidenceChanged).toHaveBeenCalledOnce());
  expect(fetch).toHaveBeenLastCalledWith("/api/browser-confirmation/tabs/1/evidence/evidence/accept",
    expect.objectContaining({method:"POST"}));
  expect(onChange).not.toHaveBeenCalled();
});
it("keeps the screenshot visible after platform verification without review actions", async () => {
  const data = snapshot();
  data.rows[1][3] = cell("true");
  data.screenshot_rows = {row1: {id:"evidence", decision:"on_file"}};
  vi.stubGlobal("fetch", vi.fn(async () => new Response("image", {headers:{"content-type":"image/webp"}})));
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:review");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  render(<QueryClientProvider client={new QueryClient()}>
    <SheetGrid snapshot={data} changes={[]} onChange={vi.fn()} rowMode showAdded />
  </QueryClientProvider>);
  expect(screen.getByText("Screenshot on file")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", {name:"View screenshot"}));
  expect(await screen.findByRole("img")).toBeTruthy();
  expect(screen.queryByRole("button", {name:"Approve screenshot"})).toBeNull();
  expect(screen.queryByRole("button", {name:"Reject screenshot"})).toBeNull();
});
it('uses row selection without formula bar or cell editors in row mode',()=>{
 const change=vi.fn()
 const {container}=render(<SheetGrid snapshot={snapshot()} changes={[]} onChange={change} rowMode/>);
 const company=screen.getByRole('gridcell',{name:'Acme'})
 fireEvent.mouseDown(company,{button:0,buttons:1});fireEvent.mouseUp(document)
 fireEvent.doubleClick(company)
 fireEvent.keyDown(company,{key:'Enter'})
 fireEvent.keyDown(company,{key:'F2'})
 fireEvent.keyDown(company,{key:'x'})
 expect(screen.queryByRole('textbox',{name:'Edit cell'})).toBeNull()
 expect(container.querySelector('.sheet-formula-bar')).toBeNull()
 expect(change).not.toHaveBeenCalled()
 fireEvent.click(screen.getByRole('checkbox',{name:'Check row 1'}))
 expect(change).toHaveBeenCalledWith([{row:1,col:3,value:'true',style:undefined}])
})
it('appends pasted job rows in row mode without overwriting the selected cell',()=>{
 const change=vi.fn(),append=vi.fn()
 render(<SheetGrid snapshot={snapshot()} changes={[]} onChange={change} onAppendRows={append} rowMode/>);
 const role=screen.getByRole('gridcell',{name:'Engineer'})
 fireEvent.mouseDown(role,{button:0,buttons:1});fireEvent.mouseUp(document)
 fireEvent.paste(screen.getByRole('grid'),{clipboardData:{getData:(type:string)=>type==='text/plain'?'Beta\tDesigner\thttps://jobs.test/2\ttrue':''}})
 expect(append).toHaveBeenCalledWith([['Beta','Designer','https://jobs.test/2','']])
 expect(change).not.toHaveBeenCalled()
 expect(screen.getByRole('gridcell',{name:'Engineer'})).toBeTruthy()
})
it('copies whole rows in row mode and hides the unused trailing input row',()=>{
 const data=snapshot();data.row_ids.push('empty');data.rows.push([cell(''),cell(''),cell(''),cell('false')]);
 const setData=vi.fn()
 render(<SheetGrid snapshot={data} changes={[]} onChange={vi.fn()} rowMode/>);
 const company=screen.getByRole('gridcell',{name:'Acme'})
 fireEvent.mouseDown(company,{button:0,buttons:1});fireEvent.mouseUp(document)
 fireEvent.copy(screen.getByRole('grid'),{clipboardData:{setData}})
 expect(setData).toHaveBeenCalledWith('text/plain','Acme\tEngineer\thttps://jobs.test/1\tfalse')
 expect(screen.queryByRole('gridcell',{name:'2'})).toBeNull()
})

it("preserves the exact clipboard and paste contract for a dragged row range", () => {
  const data = snapshot();
  data.row_ids.push("row2");
  data.rows.push([cell('Beta "AI"'), cell("Senior\tEngineer"), cell("https://jobs.test/2?ref=mail"), cell("true")]);
  const append = vi.fn(), setData = vi.fn();
  render(<SheetGrid snapshot={data} changes={[]} onChange={vi.fn()} onAppendRows={append} rowMode />);
  const grid = screen.getByRole("grid");
  fireEvent.mouseDown(screen.getByRole("gridcell", {name: "Acme"}), {button: 0, buttons: 1});
  fireEvent.mouseMove(screen.getByRole("gridcell", {name: 'Beta "AI"'}), {buttons: 1, clientY: 38});
  fireEvent.mouseUp(document);
  fireEvent.copy(grid, {clipboardData: {setData}});
  const payload = 'Acme\tEngineer\thttps://jobs.test/1\tfalse\n"Beta ""AI"""\t"Senior\tEngineer"\thttps://jobs.test/2?ref=mail\ttrue';
  expect(setData.mock.calls).toEqual([["text/plain", payload]]);
  fireEvent.paste(grid, {clipboardData: {getData: (type: string) => type === "text/plain" ? payload : ""}});
  expect(append).toHaveBeenCalledWith([
    ["Acme", "Engineer", "https://jobs.test/1", ""],
    ['Beta "AI"', "Senior\tEngineer", "https://jobs.test/2?ref=mail", ""],
  ]);
});

it("selects through Added without copying it or changing which source rows Delete clears", () => {
  const data = snapshot();
  data.row_ids.push("row2");
  data.rows.push([cell("Beta"), cell("Designer"), cell("https://jobs.test/2"), cell("false")]);
  data.row_created = [null, Date.now() / 1000 - 7_200, null];
  const setData = vi.fn(), change = vi.fn();
  render(<SheetGrid snapshot={data} changes={[]} onChange={change} rowMode showAdded />);
  expect(screen.getAllByRole("columnheader").map(header => header.textContent)).toEqual(["#", "Company", "Role", "Added", "Job link", "Check"]);
  const ageCells = screen.getAllByRole("gridcell").filter(cell => cell.classList.contains("sheet-added-col"));
  expect(ageCells[0].querySelector("time")?.textContent).toContain("2h");
  expect(ageCells[1].textContent).toContain("—");
  const grid = screen.getByRole("grid");
  fireEvent.mouseDown(ageCells[0], {button: 0, buttons: 1});
  fireEvent.mouseMove(ageCells[1], {buttons: 1, clientY: 38});
  fireEvent.mouseUp(document);
  fireEvent.copy(grid, {clipboardData: {setData}});
  expect(setData.mock.calls).toEqual([["text/plain", "Acme\tEngineer\thttps://jobs.test/1\tfalse\nBeta\tDesigner\thttps://jobs.test/2\tfalse"]]);
  fireEvent.keyDown(grid, {key: "Delete"});
  const cleared = change.mock.calls[0][0];
  expect(cleared.map(({row, col}: {row: number; col: number}) => [row, col])).toEqual([
    [1, 0], [1, 1], [1, 2], [1, 3], [2, 0], [2, 1], [2, 2], [2, 3],
  ]);
});

it("keeps a selected range tied to its saved row IDs after a background insertion", () => {
  const data = snapshot();
  data.rows.push([cell("Beta"), cell("Designer"), cell("https://jobs.test/2"), cell("false")]);
  data.row_ids.push("row2");
  const setData = vi.fn(), change = vi.fn();
  const {rerender} = render(<SheetGrid snapshot={data} changes={[]} onChange={change} rowMode showAdded />);
  fireEvent.mouseDown(screen.getByRole("gridcell", {name: "Acme"}), {button: 0, buttons: 1});
  fireEvent.mouseMove(screen.getByRole("gridcell", {name: "Beta"}), {buttons: 1, clientY: 38});
  fireEvent.mouseUp(document);
  const inserted = [cell("New company"), cell("Researcher"), cell("https://jobs.test/3"), cell("false")];
  const refreshed = {...data, row_ids: ["", "new-row", ...data.row_ids.slice(1)], rows: [data.rows[0], inserted, ...data.rows.slice(1)]};
  rerender(<SheetGrid snapshot={refreshed} changes={[]} onChange={change} rowMode showAdded />);
  const grid = screen.getByRole("grid");
  fireEvent.copy(grid, {clipboardData: {setData}});
  expect(setData.mock.calls).toEqual([["text/plain", "Acme\tEngineer\thttps://jobs.test/1\tfalse\nBeta\tDesigner\thttps://jobs.test/2\tfalse"]]);
  fireEvent.keyDown(grid, {key: "Delete"});
  expect(new Set(change.mock.calls[0][0].map(({row}: {row: number}) => refreshed.row_ids[row]))).toEqual(new Set(["row1", "row2"]));
});

it("marks the last worked job when a link is clicked or receives keyboard focus", () => {
  const data = snapshot();
  data.rows.push([cell("Beta"), cell("Designer"), cell("https://jobs.test/2"), cell("false")]);
  data.row_ids.push("row2");
  const mount = () => render(<PageStateProvider scope="last-worked-grid-test"><SheetGrid snapshot={data} changes={[]} onChange={vi.fn()} rowMode showAdded /></PageStateProvider>);
  const screenBeforeNavigation = mount();
  const first = screen.getByRole("link", {name:"https://jobs.test/1"});
  const second = screen.getByRole("link", {name:"https://jobs.test/2"});
  const pointerClick = createEvent.click(first, {detail: 1});
  fireEvent(first, pointerClick);
  expect(pointerClick.defaultPrevented).toBe(true);
  expect(first.closest('[role="row"]')?.classList.contains("sheet-active-job")).toBe(true);
  fireEvent.focus(second);
  fireEvent.blur(second);
  expect(first.closest('[role="row"]')?.classList.contains("sheet-active-job")).toBe(false);
  expect(second.closest('[role="row"]')?.classList.contains("sheet-active-job")).toBe(true);
  const keyboardClick = createEvent.click(second, {detail: 0});
  fireEvent(second, keyboardClick);
  expect(keyboardClick.defaultPrevented).toBe(false);
  screenBeforeNavigation.unmount();
  mount();
  expect(screen.getByRole("link", {name:"https://jobs.test/2"}).closest('[role="row"]')?.classList.contains("sheet-active-job")).toBe(true);
});

it("uses elapsed time across daylight saving and exposes exact Chicago timestamps", () => {
  const added = Date.parse("2026-10-31T14:00:00Z");
  const now = Date.parse("2026-11-01T14:00:00Z");
  const {rerender} = render(<SourcingJobAge added={added} now={now} expiring={false} />);
  expect(screen.getByText("1d").getAttribute("datetime")).toBe("2026-10-31T14:00:00.000Z");
  expect(screen.getByText(/Added Oct 31, 2026/).textContent).toContain("CDT");
  rerender(<SourcingJobAge added={now - 67 * 60_000} now={now} expiring={false} />);
  expect(screen.getByText("1h")).toBeTruthy();
  rerender(<SourcingJobAge added={now - 30 * 60_000} now={now} expiring={false} />);
  expect(screen.getByText("30m")).toBeTruthy();
  rerender(<SourcingJobAge added={now - 30_000} now={now} expiring={false} />);
  expect(screen.getByText("Now")).toBeTruthy();
  rerender(<SourcingJobAge added={added} now={added + 6 * 24 * 3600_000} expiring />);
  expect(screen.getByRole("img", {name: "Expiring soon"})).toBeTruthy();
  expect(screen.getByText(/Expires Nov 7, 2026/).textContent).toContain("CST");
});
it("shows the saved checked state and disables editing while saving", () => {
  const data = snapshot(); data.rows[1][3] = cell("true");
  render(<SheetGrid snapshot={data} changes={[]} onChange={vi.fn()} disabled/>);
  const check = screen.getByRole("checkbox",{name:"Check row 1"}) as HTMLInputElement;
  expect(check.checked).toBe(true);
  expect(check.disabled).toBe(true);
});
it("removes blank pasted rows before appending jobs beyond the input row", () => {
  const data = snapshot(); data.rows[1] = data.rows[1].map(() => cell(""));
  const append = vi.fn();
  render(<SheetGrid snapshot={data} changes={[]} onChange={vi.fn()} onAppendRows={append}/>);
  const grid = screen.getByRole("grid", {name: "Job sourcing spreadsheet"});
  fireEvent.paste(grid, {clipboardData: {getData: () => "Acme\tEngineer\thttps://jobs.test/1\ttrue\n\t\t\nBeta\tEngineer\thttps://jobs.test/2\n\t\t"}});
  // The copied "true" Check value is dropped: appended jobs start unchecked.
  expect(append).toHaveBeenCalledWith([["Acme", "Engineer", "https://jobs.test/1", ""], ["Beta", "Engineer", "https://jobs.test/2"]]);
});
it("never copies a Check value from another sheet when pasting in place", () => {
  const data = snapshot(); data.rows.push([cell(""),cell(""),cell(""),cell("")]); data.row_ids.push("row2");
  const change = vi.fn();
  render(<SheetGrid snapshot={data} changes={[]} onChange={change}/>);
  fireEvent.click(screen.getByRole("gridcell", {name: "Acme"}));
  fireEvent.paste(screen.getByRole("grid"), {clipboardData: {getData: (type:string) => type==="text/plain" ? "Beta\tDesigner\thttps://jobs.test/2\ttrue" : ""}});
  const pasted = change.mock.calls.at(-1)?.[0] as {col:number;value:string}[];
  expect(pasted.map(c=>c.value)).toEqual(expect.arrayContaining(["Beta","Designer","https://jobs.test/2"]));
  expect(pasted.some(c=>c.col===3)).toBe(false);
});
it("deletes all dragged rows with Delete instead of clearing cell values", () => {
  const data = snapshot();
  data.rows.push([cell("Beta"),cell("Designer"),cell("https://jobs.test/2"),cell("false")]);
  data.row_ids.push("row2");
  const change = vi.fn();
  render(<SheetGrid snapshot={data} changes={[]} onChange={change}/>);
  const first = screen.getByRole("gridcell", {name: "Acme"});
  const last = screen.getByRole("gridcell", {name: "Designer"});
  fireEvent.mouseDown(first, {button:0, buttons:1});
  fireEvent.mouseMove(last, {buttons:1});
  fireEvent.mouseUp(document);
  fireEvent.keyDown(screen.getByRole("grid"), {key:"Delete"});
  // The grid submits cleared contents; the server compacts blank rows on save.
  const cleared = change.mock.calls.at(-1)?.[0] as {row:number;col:number;value:string}[];
  expect(new Set(cleared.map(c=>c.row))).toEqual(new Set([1,2]));
  expect(cleared.every(c=>c.value==="")).toBe(true);
});
it("uses the filtered job identity for keyboard deletion", () => {
  const data = snapshot();
  data.rows.push([cell("Beta"),cell("Designer"),cell("https://jobs.test/2"),cell("false")]); data.row_ids.push("row2");
  const change = vi.fn();
  render(<SheetGrid snapshot={data} changes={[]} onChange={change}
    view={{find:"Beta",filterColumn:0,filter:"",sortColumn:0,direction:"none"}}/>);
  fireEvent.keyDown(screen.getByRole("grid"), {key:"Delete"});
  const cleared = change.mock.calls.at(-1)?.[0] as {row:number}[];
  expect(new Set(cleared.map(c=>c.row))).toEqual(new Set([2]));
});
it("keeps Delete inside a text editor from clearing whole rows", () => {
  const change = vi.fn();
  render(<SheetGrid snapshot={snapshot()} changes={[]} onChange={change}/>);
  fireEvent.doubleClick(screen.getByRole("gridcell", {name:"Acme"}));
  const input = screen.getByRole("textbox", {name:"Edit cell"});
  fireEvent.keyDown(input, {key:"Delete"});
  expect(change).not.toHaveBeenCalled();
});
it("adds pasted rows when the day has no job rows to paste into", () => {
  const data = snapshot();
  data.rows = data.rows.slice(0,1); data.row_ids = data.row_ids.slice(0,1);
  const append = vi.fn(), change = vi.fn();
  render(<SheetGrid snapshot={data} changes={[]} onChange={change} onAppendRows={append}/>);
  expect(screen.getAllByRole("gridcell").map(cell => cell.getAttribute("aria-label"))).toEqual(["Paste copied job rows here"]);
  fireEvent.paste(screen.getByRole("columnheader", {name: "Company"}), {clipboardData: {getData: (type:string) => type==="text/plain" ? "Acme\tEngineer\thttps://jobs.test/1\nBeta\tDesigner\thttps://jobs.test/2" : ""}});
  expect(append).toHaveBeenCalledWith([["Acme","Engineer","https://jobs.test/1"],["Beta","Designer","https://jobs.test/2"]]);
  expect(change).not.toHaveBeenCalled();
});
it("offers a focusable paste row on an empty day and accepts a page-level paste", () => {
  const data = snapshot();
  data.rows = data.rows.slice(0,1); data.row_ids = data.row_ids.slice(0,1);
  const append = vi.fn();
  render(<SheetGrid snapshot={data} changes={[]} onChange={vi.fn()} onAppendRows={append}/>);
  const target = screen.getByRole("gridcell", {name: "Paste copied job rows here"});
  fireEvent.paste(target, {clipboardData: {getData: (type:string) => type==="text/plain" ? "Acme\tEngineer\thttps://jobs.test/1" : ""}});
  expect(append).toHaveBeenLastCalledWith([["Acme","Engineer","https://jobs.test/1"]]);
  // Clicking the blank area leaves focus on the page; Ctrl+V still adds the rows.
  fireEvent.paste(document.body, {clipboardData: {getData: (type:string) => type==="text/plain" ? "Beta\tDesigner\thttps://jobs.test/2" : ""}});
  expect(append).toHaveBeenLastCalledWith([["Beta","Designer","https://jobs.test/2"]]);
  expect(append).toHaveBeenCalledTimes(2);
});
it("ignores page-level pastes into text fields and on days that already have rows", () => {
  const append = vi.fn();
  render(<><input aria-label="Search"/><SheetGrid snapshot={snapshot()} changes={[]} onChange={vi.fn()} onAppendRows={append}/></>);
  fireEvent.paste(document.body, {clipboardData: {getData: () => "Beta\tDesigner\thttps://jobs.test/2"}});
  fireEvent.paste(screen.getByRole("textbox", {name: "Search"}), {clipboardData: {getData: () => "x"}});
  expect(append).not.toHaveBeenCalled();
  expect(screen.queryByRole("gridcell", {name: "Paste copied job rows here"})).toBeNull();
});

it("appends only job rows from a populated sheet's page-level paste and retains hidden hyperlink URLs", () => {
  const append = vi.fn();
  render(<><input aria-label="Search"/><SheetGrid snapshot={snapshot()} changes={[]} rowMode onChange={vi.fn()} onAppendRows={append}/></>);
  const html = '<table><tr><th>Company</th><th>Role</th><th>Job link</th><th>Check</th></tr><tr><td>Beta</td><td>Engineer</td><td><a href="https://jobs.test/2">Open</a></td><td>true</td></tr></table>';
  fireEvent.paste(document.body, {clipboardData:{getData:(type:string) => type === "text/html" ? html : ""}});
  expect(append).toHaveBeenLastCalledWith([["Beta","Engineer","https://jobs.test/2",""]]);
  const urls = "https://jobs.test/3\nhttps://jobs.test/4";
  fireEvent.paste(document.body, {clipboardData:{getData:(type:string) => type === "text/plain" ? urls : ""}});
  expect(append).toHaveBeenLastCalledWith([["","","https://jobs.test/3"],["","","https://jobs.test/4"]]);
  fireEvent.paste(screen.getByRole("textbox", {name:"Search"}), {clipboardData:{getData:() => urls}});
  expect(append).toHaveBeenCalledTimes(2);
});

it("prevents clearing an already checked job", () => {
  const data = snapshot(); data.rows[1][3] = cell("true");
  const change = vi.fn();
  render(<SheetGrid snapshot={data} changes={[]} onChange={change}/>);
  const check = screen.getByRole("checkbox", {name:"Check row 1"}) as HTMLInputElement;
  expect(check.checked).toBe(true);
  expect(check.disabled).toBe(true);
  fireEvent.click(check);
  expect(change).not.toHaveBeenCalled();
});

it("shows the matching confirmation received time on checked links", () => {
  const data = snapshot(); data.rows[1][3] = {...cell("true"),checked_at:"2026-10-21T14:23:00+00:00"};
  render(<SheetGrid snapshot={data} changes={[]} onChange={vi.fn()}/>);
  expect(screen.getByRole("checkbox", {name:"Check row 1"}).getAttribute("title")).toContain("9:23 AM")
});

it("uses fixed field headings and starts with the first job instead of an editable header row",()=>{
 const data=snapshot();data.columns[0].title="Old custom label";data.rows[0][0]=cell("Old custom label")
 const change=vi.fn()
 render(<SheetGrid snapshot={data} changes={[]} onChange={change}/>)
 expect(screen.getByRole("columnheader",{name:"Company"})).toBeTruthy()
 expect(screen.getByRole("columnheader",{name:"Role"})).toBeTruthy()
 expect(screen.getByRole("columnheader",{name:"Job link"})).toBeTruthy()
 expect(screen.getByRole("columnheader",{name:"Check"})).toBeTruthy()
 expect(screen.queryByRole("columnheader",{name:"A"})).toBeNull()
 expect(screen.queryByRole("gridcell",{name:"Old custom label"})).toBeNull()
 fireEvent.doubleClick(screen.getByRole("columnheader",{name:"Company"}))
 expect(screen.queryByRole("textbox",{name:"Edit cell"})).toBeNull()
 fireEvent.doubleClick(screen.getByRole("gridcell",{name:"Acme"}))
 const editor=screen.getByRole("textbox",{name:"Edit cell"})
 fireEvent.change(editor,{target:{value:"Updated company"}});fireEvent.blur(editor)
 expect(change).toHaveBeenCalledWith([{row:1,col:0,value:"Updated company",style:undefined}])
})

it("preserves the saved row identity when the first visible job is filtered",()=>{
 const data=snapshot();data.rows.push([cell("Beta"),cell("Designer"),cell("https://jobs.test/2"),cell("false")]);data.row_ids.push("row2")
 const change=vi.fn()
 render(<SheetGrid snapshot={data} changes={[]} onChange={change} view={{find:"Beta",filterColumn:0,filter:"",sortColumn:0,direction:"none"}}/>)
 fireEvent.doubleClick(screen.getByRole("gridcell",{name:"Beta"}))
 const editor=screen.getByRole("textbox",{name:"Edit cell"})
 fireEvent.change(editor,{target:{value:"Beta updated"}});fireEvent.blur(editor)
 expect(change).toHaveBeenCalledWith([{row:2,col:0,value:"Beta updated",style:undefined}])
})

it("selects and copies the whole row from any clicked cell",()=>{
 const selection=vi.fn(),setData=vi.fn()
 render(<SheetGrid snapshot={snapshot()} changes={[]} onChange={vi.fn()} onSelection={selection}/>)
 fireEvent.mouseDown(screen.getByRole("gridcell",{name:"Engineer"}),{button:0,buttons:1});fireEvent.mouseUp(document)
 expect(selection).toHaveBeenLastCalledWith({rows:[1],columns:[0,1,2,3]})
 fireEvent.copy(screen.getByRole("grid"),{clipboardData:{setData}})
 expect(setData).toHaveBeenCalledWith("text/plain","Acme\tEngineer\thttps://jobs.test/1\tfalse")
})

it("locks every cell in a checked row and gives it a checked style",()=>{
 const data=snapshot();data.rows[1][3]=cell("true")
 render(<SheetGrid snapshot={data} changes={[]} onChange={vi.fn()}/>)
 const company=screen.getByRole("gridcell",{name:"Acme"})
 fireEvent.doubleClick(company)
 expect(screen.queryByRole("textbox",{name:"Edit cell"})).toBeNull()
 expect(company.closest('[role="row"]')?.className).toContain("sheet-checked-row")
})

it("rejects pasting over checked row cells",()=>{
 const data=snapshot();data.rows[1][3]=cell("true");const change=vi.fn()
 render(<SheetGrid snapshot={data} changes={[]} onChange={change}/>)
 fireEvent.paste(screen.getByRole("grid"),{clipboardData:{getData:()=>"Changed"}})
 expect(change).not.toHaveBeenCalled()
})

it("clears a row selected using its row number and keeps the row",()=>{
 const change=vi.fn()
 render(<SheetGrid snapshot={snapshot()} changes={[]} onChange={change}/>)
 fireEvent.mouseDown(screen.getByRole("gridcell",{name:"1"}),{button:0,buttons:1});fireEvent.mouseUp(document)
 fireEvent.keyDown(screen.getByRole("grid"),{key:"Delete"})
 const cleared=change.mock.calls.at(-1)?.[0] as {row:number;value:string}[]
 expect(cleared.length).toBeGreaterThan(0)
 expect(cleared.every(c=>c.row===1&&c.value==="")).toBe(true)
})

it("keeps copying selected editor text from copying the entire job row", () => {
  const setData = vi.fn();
  render(<SheetGrid snapshot={snapshot()} changes={[]} onChange={vi.fn()}/>);
  fireEvent.doubleClick(screen.getByRole("gridcell", {name:"Acme"}));
  const input = screen.getByRole("textbox", {name:"Edit cell"});
  expect(fireEvent.copy(input, {clipboardData:{setData}})).toBe(true);
  expect(setData).not.toHaveBeenCalled();
});

it("keeps pasting text inside the editor from changing whole spreadsheet cells", () => {
  const change = vi.fn();
  render(<SheetGrid snapshot={snapshot()} changes={[]} onChange={change}/>);
  fireEvent.doubleClick(screen.getByRole("gridcell", {name:"Acme"}));
  const input = screen.getByRole("textbox", {name:"Edit cell"});
  expect(fireEvent.paste(input, {clipboardData:{getData:()=>"replacement"}})).toBe(true);
  expect(change).not.toHaveBeenCalled();
});

it("auto-scrolls a held drag beyond the viewport and stops on release", () => {
  const data = snapshot();
  for (let i = 2; i <= 40; i++) {
    data.rows.push([cell(`Company ${i}`), cell("Engineer"), cell(`https://jobs.test/${i}`), cell("false")]);
    data.row_ids.push(`row${i}`);
  }
  data.rows[2][0].style = { wrap: true };
  const selection = vi.fn();
  render(<SheetGrid snapshot={data} changes={[]} onChange={vi.fn()} onSelection={selection}/>);
  const grid = screen.getByRole("grid");
  vi.spyOn(grid, "getBoundingClientRect").mockReturnValue({top:10,bottom:160,left:0,right:900,width:900,height:150,x:0,y:10,toJSON:()=>({})});
  Object.defineProperty(grid,"clientHeight",{value:120,configurable:true});
  Object.defineProperty(grid,"scrollHeight",{value:1262,configurable:true});
  let next = 0;
  const frames = new Map<number,FrameRequestCallback>();
  vi.spyOn(window,"requestAnimationFrame").mockImplementation(callback=>{frames.set(++next,callback);return next});
  vi.spyOn(window,"cancelAnimationFrame").mockImplementation(id=>{frames.delete(id)});
  const tick = (time:number) => act(()=>{
    const callbacks=[...frames.values()];frames.clear();callbacks.forEach(callback=>callback(time));
  });
  fireEvent.mouseDown(screen.getByRole("gridcell",{name:"Acme"}),{button:0,buttons:1,clientX:200,clientY:125});
  // A click-and-hold near the edge is not a drag and must not scroll.
  tick(16);
  expect(grid.scrollTop).toBe(0);
  fireEvent.mouseMove(document,{buttons:1,clientX:200,clientY:160});
  tick(32);
  // The scrollbar is outside the usable body; wrapped row 2 ends at 94px.
  expect(selection.mock.lastCall![0].rows).toEqual([1,2,3]);
  for(let i=3;i<=21;i++)tick(i*16);
  expect(grid.scrollTop).toBeGreaterThan(0);
  const down=grid.scrollTop;
  expect(selection.mock.lastCall![0].rows[0]).toBe(1);
  expect(selection.mock.lastCall![0].rows.at(-1)).toBeGreaterThan(4);
  fireEvent.mouseMove(document,{buttons:1,clientX:200,clientY:20});
  tick(352);
  expect(grid.scrollTop).toBeLessThan(down);
  fireEvent.mouseUp(document);
  expect(frames.size).toBe(0);
  const stopped=grid.scrollTop;
  tick(368);
  expect(grid.scrollTop).toBe(stopped);
  fireEvent.mouseDown(screen.getByRole("gridcell",{name:"Acme"}),{button:0,buttons:1,clientX:200,clientY:60});
  expect(frames.size).toBeGreaterThan(0);
  fireEvent(window,new Event("blur"));
  expect(frames.size).toBe(0);
});

it("preserves the original anchor when extending selection with Shift-click", () => {
  const data=snapshot();
  for(let row=2;row<=3;row++) {
    data.rows.push([cell(`Company ${row}`),cell("Engineer"),cell(`https://jobs.test/${row}`),cell("false")]);
    data.row_ids.push(`row${row}`);
  }
  const selection=vi.fn();
  render(<SheetGrid snapshot={data} changes={[]} onChange={vi.fn()} onSelection={selection}/>);
  fireEvent.mouseDown(screen.getByRole("gridcell",{name:"Acme"}),{button:0,buttons:1});
  fireEvent.mouseUp(document);
  fireEvent.mouseDown(screen.getByRole("gridcell",{name:"Company 3"}),{button:0,buttons:1,shiftKey:true});
  fireEvent.mouseUp(document);
  expect(selection.mock.lastCall![0].rows).toEqual([1,2,3]);
});

it('pastes HTML table rows without splitting a wrapped company from its job link',()=>{
 const data=snapshot();data.rows[1]=data.rows[1].map(()=>cell(''))
 const append=vi.fn()
 render(<SheetGrid snapshot={data} changes={[]} onChange={vi.fn()} onAppendRows={append}/> )
 fireEvent.paste(screen.getByRole('grid'),{clipboardData:{getData:(type:string)=>type==='text/html'?'<table><tr><td>Sem-Sol<br></td><td>Engineer</td><td>https://jobs.test/1</td></tr><tr><td>Acme</td><td>Engineer</td><td>https://jobs.test/2</td></tr></table>':'Sem-Sol\n\tEngineer\thttps://jobs.test/1\nAcme\tEngineer\thttps://jobs.test/2'}})
 expect(append).toHaveBeenCalledWith([['Sem-Sol','Engineer','https://jobs.test/1'],['Acme','Engineer','https://jobs.test/2']])
})
it('reports oversized rich clipboard data without changing the sheet',()=>{
 const change=vi.fn(),append=vi.fn(),alert=vi.spyOn(window,'alert').mockImplementation(()=>{})
 render(<SheetGrid snapshot={snapshot()} changes={[]} onChange={change} onAppendRows={append}/> )
 fireEvent.paste(screen.getByRole('grid'),{clipboardData:{getData:(type:string)=>type==='text/html'?'<table><tr>'+Array(11).fill('<td colspan="1000">x</td>').join('')+'</tr></table>':'x'}})
 expect(alert).toHaveBeenCalledWith('Paste up to 10,000 cells at a time.')
 expect(change).not.toHaveBeenCalled();expect(append).not.toHaveBeenCalled()
})
it('leaves the sheet unchanged when quoted clipboard text is incomplete',()=>{
 const change=vi.fn(),append=vi.fn(),alert=vi.spyOn(window,'alert').mockImplementation(()=>{})
 render(<SheetGrid snapshot={snapshot()} changes={[]} onChange={change} onAppendRows={append}/> )
 fireEvent.paste(screen.getByRole('grid'),{clipboardData:{getData:(type:string)=>type==='text/html'?'':'"Acme\nEngineer\thttps://jobs.test/1\nBeta\tEngineer\thttps://jobs.test/2'}})
 expect(alert).toHaveBeenCalledWith('This clipboard text has an unclosed quoted cell.')
 expect(change).not.toHaveBeenCalled();expect(append).not.toHaveBeenCalled()
})
it("shows the admin which jobs the bidder has opened in row mode", () => {
 const base = snapshot()
 const sheet: Snapshot = {...base, row_ids:["","row1","row2"], row_created:[null,1,2],
  rows:[...base.rows,[cell("Beta"),cell("Engineer"),cell("https://jobs.test/2"),cell("false")]],
  properties:{gridProperties:{rowCount:3,columnCount:4}}, opened_row_ids:["row2"]}
 const {container, rerender} = render(<SheetGrid snapshot={sheet} changes={[]} onChange={vi.fn()} rowMode/>)
 const row = (name: string) => screen.getByRole("gridcell",{name}).closest(".rdg-row")!
 expect(row("Acme").querySelector("[data-testid=unread-dot]")).toBeTruthy()
 expect(row("Acme").classList.contains("sheet-opened-row")).toBe(false)
 expect(row("Beta").querySelector("[data-testid=unread-dot]")).toBeNull()
 expect(row("Beta").classList.contains("sheet-opened-row")).toBe(true)
 expect(row("Beta").querySelector("a.sheet-link-site")?.getAttribute("title")).toMatch(/^Opened by the bidder · /)
 expect(row("Acme").querySelector("a.sheet-link-site")?.getAttribute("title")).not.toMatch(/^Opened/)
 // A tab that cannot track opens (no opened_row_ids) shows no marks at all.
 rerender(<SheetGrid snapshot={{...sheet, opened_row_ids: undefined}} changes={[]} onChange={vi.fn()} rowMode/>)
 expect(container.querySelector("[data-testid=unread-dot]")).toBeNull()
 expect(container.querySelector(".sheet-opened-row")).toBeNull()
})
