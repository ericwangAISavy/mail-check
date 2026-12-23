import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
  } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import SourcingPage from "./sourcing";
import { ApiError, api } from "@/lib/api";
vi.mock("@/components/auth", () => ({ useAuth: () => ({ role: "admin" }) }));
const gridViews = vi.hoisted(() => ({ values: [] as unknown[] }));
vi.mock("@/components/sourcing-grid", () => ({
  SheetGrid: ({
    snapshot,
    changes,
    onChange,
    disabled,
    onEditingChange,
    onSelection,
    onSelectionGestureChange,
    onAppendRows,
    view,
  }: {
    view?: unknown;
    snapshot: { rows: { value: string }[][] };
    changes: { value: string }[];
    onAppendRows?: (rows: string[][]) => void;
    onChange: (changes: unknown[]) => void;
    disabled: boolean;
    onEditingChange?: (active: boolean) => void;
    onSelection?: (selection: {rows: number[]; columns: number[]}) => void;
    onSelectionGestureChange?: (active: boolean) => void;
  }) => {
    gridViews.values.push(view);
    return (
      <div>
        <button disabled={disabled} onClick={()=>onAppendRows?.([['New company','Engineer','https://jobs.test/new']])}>Paste new jobs</button>
        <output aria-label="Saved company">
          {snapshot.rows[1]?.[0]?.value}
        </output>
        <output aria-label="Draft value">
          {changes[0]?.value || "No draft"}
        </output>
        <button
          disabled={disabled}
          onClick={() => onChange([{ row: 1, col: 0, value: "New company" }])}
        >
          Edit company
        </button>
        <button
          disabled={disabled}
          onClick={() => onChange([{ row: 1, col: 1, value: "Engineer" }])}
        >
          Edit role
        </button>
        <button onClick={() => onEditingChange?.(true)}>Start typing</button>
        <button onClick={() => onSelection?.({rows: [1,2], columns: [0,1]})}>Select two job rows</button>
        {onSelectionGestureChange && <div onMouseDown={() => onSelectionGestureChange(true)} onMouseUp={() => onSelectionGestureChange(false)}>Job row gesture</div>}
      </div>
    );
  },
}));
const snapshot = {
  row_ids: ["", "row-one"],
  columns: [{ id: "company", title: "Company", kind: "company", width: 220 }],
  structure_revision: 1,
  rows: [
    [],
    [
      {
        value: "Acme",
        display: "Acme",
        formula: false,
        link: "",
        version: 1,
        style: {},
      },
    ],
  ],
  title: "Profile",
  revision: "one",
  refreshed_at: 1,
  properties: { gridProperties: { rowCount: 2, columnCount: 1 } },
};
const index = {
  books: [
    {
      id: 1,
      bidder_id: 1,
      name: "Alex",
      title: "Applications",
      tabs: [{ id: 1, account_id: 1, title: "Profile", header_row: 1 }],
    },
  ],
};
const clients: QueryClient[] = [];
it.each([false, true])("retries a stale paste only if the sheet columns still match (changed columns: %s)", async changed => {
  const newer = {...snapshot, revision:"two", columns:changed ? [{...snapshot.columns[0], id:"different"}] : snapshot.columns};
  const saved = {...newer, revision:"three", rows:[[], [{...snapshot.rows[1][0], value:"New company"}]]};
  let conflict = false;
  vi.mocked(fetch).mockImplementation(async url => new Response(JSON.stringify(
    url === "/api/sourcing" ? index : String(url).includes("/progress/") ? {stage:"preparing",processed:0,total:null} :
    conflict ? newer : snapshot
  ), {headers:{"content-type":"application/json"}}));
  const post = vi.spyOn(api,"post").mockImplementationOnce(async () => {
    conflict = true;
    throw new ApiError("The sheet changed. Reload before changing its structure or importing rows.",409);
  }).mockResolvedValueOnce(saved);
  mount();
  const paste = await screen.findByRole<HTMLButtonElement>("button", {name:"Paste new jobs"});
  await waitFor(() => expect(paste.disabled).toBe(false));
  fireEvent.click(paste);
  if (changed) {
    expect(await screen.findByText("The sheet changed. Reload before changing its structure or importing rows.")).toBeTruthy();
    expect(post).toHaveBeenCalledTimes(1);
    return;
  }
  await waitFor(() => expect(screen.getByLabelText("Saved company").textContent).toBe("New company"));
  expect(post).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenNthCalledWith(2,"/api/sourcing/tabs/1/append", expect.objectContaining({
    revision:"two", rows:[["New company","Engineer","https://jobs.test/new"]],
  }));
});
it("opens a compact sheet and keeps the saved cell version when editing", async () => {
  const {rows, ...metadata} = snapshot;
  const packed = {...metadata, row_dates: [null, "2026-10-20"], cell_entries: [[1, 0, "Café", 7, {bold: true}]], confirmation_times: []};
  vi.mocked(fetch).mockImplementation(async (url) => new Response(JSON.stringify(url === "/api/sourcing" ? index : packed), {
    headers: {"content-type": "application/json"},
  }));
  const post = vi.spyOn(api, "post").mockResolvedValue(snapshot);
  mount();
  await waitFor(() => expect(screen.getByLabelText("Saved company").textContent).toBe("Café"));
  expect(fetch).toHaveBeenCalledWith("/api/sourcing/tabs/1?compact=true", expect.objectContaining({signal: expect.any(AbortSignal)}));
  fireEvent.click(screen.getByRole("button", {name: "Edit company"}));
  await waitFor(() => expect(post).toHaveBeenCalledWith("/api/sourcing/tabs/1/save", expect.objectContaining({changes: [
    expect.objectContaining({row_id: "row-one", column_id: "company", expected_version: 7, value: "New company"}),
  ]})), {timeout: 4000});
});
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => (url === "/api/sourcing" ? index : snapshot),
    })),
  );
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((c) => c.clear());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
// Most tests exercise the editor's tool row, which the app hides by default.
function mount(fullToolbar = true) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SourcingPage fullToolbar={fullToolbar} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
it('opens the profile & resume view for the selected account and downloads its resume',async()=>{
  const profile={text:"Jamie Rivera",
    resume:{filename:"resume.pdf",content_type:"application/pdf",size:1234,revision:"r1",updated_at:"2026-01-01"}}
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>new Response(JSON.stringify(
    url==='/api/sourcing'?index:String(url).startsWith('/api/accounts/')?profile:snapshot
  ),{headers:{'content-type':'application/json'}})))
  const apiLib=await import("@/lib/api")
  const download=vi.spyOn(apiLib,'downloadBinaryFile').mockResolvedValue(undefined)
  mount(false)
  await screen.findByLabelText('Applicant account')
  fireEvent.click(await screen.findByRole('button',{name:'Profile & resume'}))
  await screen.findByText('Jamie Rivera')
  fireEvent.click(screen.getByRole('button',{name:'Download resume'}))
  await waitFor(()=>expect(download).toHaveBeenCalledWith('/api/accounts/1/resume','resume.pdf'))
})
it('switches applicant accounts from the labelled header selector',async()=>{
  const multi={...index,books:index.books.map(book=>({...book,tabs:[...book.tabs,{...book.tabs[0],id:2,title:'Second profile'}]}))}
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>new Response(JSON.stringify(url==='/api/sourcing'?multi:snapshot),{headers:{'content-type':'application/json'}})))
  mount(false)
  const account=await screen.findByLabelText('Applicant account') as HTMLSelectElement
  await waitFor(()=>expect(account.value).toBe('1'))
  expect(Array.from(account.options).map(option=>option.textContent)).toEqual(['Profile','Second profile'])
  fireEvent.change(account,{target:{value:'2'}})
  await waitFor(()=>expect((screen.getByLabelText('Applicant account') as HTMLSelectElement).value).toBe('2'))
  for(const label of ['Bidder','Account'])expect(screen.getByText(label,{selector:'.sourcing-select-label'})).toBeTruthy()
})
it('searches through form submission without a separate Search button',async()=>{
 const fetch=vi.fn(async(url:string)=>new Response(JSON.stringify(url.includes('/api/sourcing/search')?{results:[]}:url==='/api/sourcing'?index:snapshot),{headers:{'content-type':'application/json'}}))
 vi.stubGlobal('fetch',fetch)
 mount()
 await screen.findByRole("group",{name:"Job status"});
 const input=await screen.findByLabelText('Find application')
 expect(screen.queryByRole('button',{name:/^Search$/})).toBeNull()
 fireEvent.change(input,{target:{value:'Machine Learning'}})
 fireEvent.submit(input.closest('form')!)
 await waitFor(()=>expect(fetch.mock.calls.some(call=>String(call[0]).includes('/api/sourcing/search?q=Machine%20Learning'))).toBe(true))
})
it("keeps search and day controls behind Filter in the top toolbar until asked for", async () => {
  mount(false);
  await screen.findByRole("group",{name:"Job status"});
  const toggle = await screen.findByRole("button", { name: /^Filter/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(document.getElementById("sourcing-tools")?.hidden).toBe(true);
  fireEvent.click(toggle);
  expect(document.getElementById("sourcing-tools")?.hidden).toBe(false);
  const date = (await screen.findByLabelText("Job date")) as HTMLInputElement;
  const toolbar = date.closest(".sourcing-filter-panel");
  expect(toolbar).not.toBeNull();
  for (const name of ["Previous day", "Next day", "Today"]) expect(toolbar!.querySelector(`[aria-label="${name}"], button`)).not.toBeNull();
  expect(screen.getByRole("button", { name: "Today" }).closest(".sourcing-filter-panel")).toBe(toolbar);
  for (const name of ["Undo edit", "Redo edit", "Find and filter sheet", "Import CSV", "Export CSV", "Refresh sheet"]) expect(screen.queryByRole("button", { name })).toBeNull();
  for (const name of [/Delete rows/, /Check applications/, /^Rows$/, /Undated/, /Assign date/]) expect(screen.queryByRole("button", { name })).toBeNull();
  expect(screen.queryByLabelText("Saved job days")).toBeNull();
  expect(document.querySelector(".sourcing-command-bar")).toBeNull();
  const before = date.value;
  fireEvent.click(screen.getByRole("button", { name: "Next day" }));
  await waitFor(() => expect((screen.getByLabelText("Job date") as HTMLInputElement).value).not.toBe(before));
});
it("keeps failed-save drafts visible and prevents tab changes", async () => {
  vi.spyOn(api, "post").mockRejectedValue(
    new Error("Another person changed this cell."),
  );
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Edit company" }));
  await screen.findByText(
    /Another person changed this cell/,
    {},
    { timeout: 3000 },
  );
  expect(screen.getByLabelText("Draft value").textContent).toBe("New company");
  expect(
    (screen.getByLabelText("Applicant account") as HTMLSelectElement).disabled,
  ).toBe(true);
  expect(
    screen
      .getByRole("button", { name: "Edit company" })
      .hasAttribute("disabled"),
  ).toBe(true);
  expect(screen.getByRole("button", { name: "Download draft" })).toBeTruthy();
});
it("undoes an acknowledged edit through another revision-checked write", async () => {
  const post = vi.spyOn(api, "post").mockResolvedValue({
    ...snapshot,
    revision: "two",
    rows: [
      [],
      [
        {
          value: "New company",
          display: "New company",
          formula: false,
          link: "",
          version: 2,
          style: {},
        },
      ],
    ],
  });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Edit company" }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1), { timeout: 2500 });
  await screen.findByText("Saved");
  fireEvent.click(screen.getByRole("button", { name: "Undo edit" }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2), { timeout: 2500 });
  expect(post.mock.calls[1][1]).toMatchObject({
    changes: [
      {
        row_id: "row-one",
        column_id: "company",
        expected_version: 2,
        value: "Acme",
      },
    ],
  });
});
it("clears undo when a clean refresh brings external changes", async () => {
  vi.spyOn(api, "post").mockResolvedValue({
    ...snapshot,
    revision: "two",
    rows: [
      [],
      [
        {
          value: "New company",
          display: "New company",
          formula: false,
          link: "",
          version: 2,
          style: {},
        },
      ],
    ],
  });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Edit company" }));
  await screen.findByText("Saved", {}, { timeout: 3000 });
  expect(
    screen.getByRole("button", { name: "Undo edit" }).hasAttribute("disabled"),
  ).toBe(false);
  vi.mocked(fetch).mockImplementation(
    async (url) =>
      ({
        ok: true,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => String(url) === "/api/sourcing" ? index : ({
          ...snapshot,
          revision: "external-sort",
          rows: [
            [],
            [
              {
                value: "Another job",
                display: "Another job",
                formula: false,
                link: "",
                version: 1,
                style: {},
              },
            ],
          ],
        }),
      }) as Response,
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh sheet" }));
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Undo edit" })
        .hasAttribute("disabled"),
    ).toBe(true),
  );
});

it("saves a native cell using its stable row and column identity", async () => {
  const post = vi.spyOn(api, "post").mockResolvedValue(snapshot);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Edit company" }));
  await waitFor(() => expect(post).toHaveBeenCalled(), { timeout: 2500 });
  expect(post.mock.calls[0][1]).toMatchObject({
    changes: [
      {
        row_id: "row-one",
        column_id: "company",
        expected_version: 1,
        value: "New company",
      },
    ],
  });
});

it("does not replace an acknowledged save with an older pending refresh", async () => {
  const result = {
    ...snapshot,
    revision: "two",
    rows: [
      [],
      [
        {
          ...snapshot.rows[1][0],
          value: "New company",
          display: "New company",
          version: 2,
        },
      ],
    ],
  };
  vi.spyOn(api, "post").mockResolvedValue(result);
  mount();
  await screen.findByRole("button", { name: "Edit company" });
  let finish: ((value: Response) => void) | undefined;
  vi.mocked(fetch).mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  fireEvent(window, new Event("focus"));
  await waitFor(() => expect(finish).toBeDefined());
  fireEvent.click(screen.getByRole("button", { name: "Edit company" }));
  await waitFor(
    () =>
      expect(screen.getByLabelText("Saved company").textContent).toBe(
        "New company",
      ),
    { timeout: 2500 },
  );
  await act(async () => {
    finish!({
      ok: true,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => snapshot,
    } as Response);
  });
  expect(screen.getByLabelText("Saved company").textContent).toBe(
    "New company",
  );
});
it("clears unsafe undo when a merged save brings another person’s cell edit", async () => {
  const columns = [
    ...snapshot.columns,
    { id: "role", title: "Role", kind: "role", width: 220 },
  ];
  const initial = {
    ...snapshot,
    columns,
    rows: [
      [],
      [snapshot.rows[1][0], { value: "", display: "", version: 0, style: {} }],
    ],
  };
  vi.mocked(fetch).mockImplementation(
    async (url) =>
      ({
        ok: true,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => (url === "/api/sourcing" ? index : initial),
      }) as Response,
  );
  const saved = {
    ...initial,
    revision: "two",
    rows: [
      [],
      [
        { ...snapshot.rows[1][0], value: "New company", version: 2 },
        initial.rows[1][1],
      ],
    ],
  };
  const merged = {
    ...initial,
    revision: "four",
    rows: [
      [],
      [
        { ...snapshot.rows[1][0], value: "Remote company", version: 3 },
        { ...initial.rows[1][1], value: "Engineer", version: 1 },
      ],
    ],
  };
  const post = vi
    .spyOn(api, "post")
    .mockResolvedValueOnce(saved)
    .mockResolvedValueOnce(merged);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Edit company" }));
  await waitFor(
    () =>
      expect(screen.getByLabelText("Saved company").textContent).toBe(
        "New company",
      ),
    { timeout: 2500 },
  );
  fireEvent.click(screen.getByRole("button", { name: "Edit role" }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2), { timeout: 2500 });
  await waitFor(() =>
    expect(screen.getByLabelText("Saved company").textContent).toBe(
      "Remote company",
    ),
  );
  expect(
    screen.getByRole("button", { name: "Undo edit" }).hasAttribute("disabled"),
  ).toBe(true);
});
it("protects active uncommitted typing from refresh and navigation", async () => {
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Start typing" }));
  expect(
    screen
      .getByRole("button", { name: "Refresh sheet" })
      .hasAttribute("disabled"),
  ).toBe(true);
  expect(
    (screen.getByLabelText("Applicant account") as HTMLSelectElement).disabled,
  ).toBe(true);
  const requests = vi.mocked(fetch).mock.calls.length;
  fireEvent(window, new Event("focus"));
  await act(async () => {});
  expect(vi.mocked(fetch).mock.calls.length).toBe(requests);
});
it("keeps original job identity and revision when inserting rows", async () => {
  const post = vi.spyOn(api, "post").mockResolvedValue(snapshot);
  mount();
  await screen.findByRole("button", { name: "Edit company" });
  fireEvent.click(screen.getByRole("button",{name:"Rows"}));
  fireEvent.change(screen.getByLabelText("Number of rows"),{target:{value:"2"}});
  const refreshed = {
    ...snapshot,
    revision: "inserted",
    structure_revision: 2,
    row_ids: ["", "new-row", "row-one"],
    rows: [
      [],
      [{ ...snapshot.rows[1][0], value: "Inserted" }],
      snapshot.rows[1],
    ],
  };
  vi.mocked(fetch).mockResolvedValue({
    ok: true,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => refreshed,
  } as Response);
  fireEvent(window, new Event("focus"));
  await waitFor(() =>
    expect(screen.getByLabelText("Saved company").textContent).toBe("Inserted"),
  );
  fireEvent.click(screen.getByRole("button", { name: "Insert rows" }));
  await waitFor(() => expect(post).toHaveBeenCalled());
  expect(post.mock.calls[0][1]).toMatchObject({
    revision: "one",
    action: "insert_rows",at_row_id:"row-one",count:2,
  });
});

it("waits to autosave committed cells while another cell is still being typed", async () => {
  const post = vi.spyOn(api, "post").mockResolvedValue(snapshot);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Edit company" }));
  fireEvent.click(screen.getByRole("button", { name: "Start typing" }));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1400));
  });
  expect(post).not.toHaveBeenCalled();
});

it("removes the Insert/edit menu while keeping direct row and import actions",async()=>{
 mount();await screen.findByRole("button",{name:"Edit company"})
 expect(screen.queryByLabelText("Row and column actions")).toBeNull()
 expect(screen.getByRole("button",{name:"Rows"})).toBeTruthy()
 expect(screen.getByRole("button",{name:"Import CSV"})).toBeTruthy()
})

it("autosaves on HTTP browsers without crypto.randomUUID", async () => {
  vi.stubGlobal("crypto", {
    getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
  });
  const post = vi
    .spyOn(api, "post")
    .mockResolvedValue({ ...snapshot, revision: "saved" });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Edit company" }));
  await screen.findByText("Saved", {}, { timeout: 3000 });
  expect(post.mock.calls[0][1]).toMatchObject({
    operation: expect.stringMatching(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    ),
    changes: [
      {
        row_id: "row-one",
        column_id: "company",
        expected_version: 1,
        value: "New company",
      },
    ],
  });
});

it("keeps the daily grid view stable while typing so the editor stays open", async () => {
  mount();
  await screen.findByRole("button", { name: "Start typing" });
  const view = gridViews.values.at(-1);
  fireEvent.click(screen.getByRole("button", { name: "Start typing" }));
  expect(gridViews.values.at(-1)).toBe(view);
});

it("clears undo when switching job days", async () => {
  vi.spyOn(api, "post").mockResolvedValue({
    ...snapshot,
    revision: "two",
    rows: [[], [{ ...snapshot.rows[1][0], value: "New company", version: 2 }]],
  });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Edit company" }));
  await screen.findByText("Saved", {}, { timeout: 3000 });
  expect(
    screen.getByRole("button", { name: "Undo edit" }).hasAttribute("disabled"),
  ).toBe(false);
  fireEvent.change(screen.getByLabelText("Job date"), {
    target: { value: (screen.getByLabelText("Job date") as HTMLInputElement).value === "2026-10-20" ? "2026-10-19" : "2026-10-20" },
  });
  expect(
    screen.getByRole("button", { name: "Undo edit" }).hasAttribute("disabled"),
  ).toBe(true);
});

it("checks applications for the selected day and displays the verified count", async () => {
  const post = vi.spyOn(api, "post").mockResolvedValue({...snapshot, revision: "two", verification: {day: "2026-10-20", timezone: "America/Chicago", checked: 1, future_checked: 2}})
  mount()
  await screen.findByText("Saved")
  fireEvent.change(screen.getByLabelText("Job date"), {target: {value: "2026-10-20"}})
  fireEvent.click(screen.getByRole("button", {name: "Check applications"}))
  await waitFor(() => expect(post).toHaveBeenCalledWith("/api/sourcing/tabs/1/verify", expect.objectContaining({revision: "one", work_date: "2026-10-20"})))
  expect(await screen.findByText("1 links checked · 2026-10-20 · 2 future-dated checked · Chicago")).toBeTruthy()
})
it("requires a dated sheet before checking applications", async () => {
  mount()
  await screen.findByText("Saved")
  fireEvent.click(screen.getByRole("button", {name: /^Undated/}))
  expect((screen.getByRole("button", {name: "Check applications"}) as HTMLButtonElement).disabled).toBe(true)
})
it("confirms deleting the selected tab and removes it from the document", async () => {
  let deleted = false;
  vi.mocked(fetch).mockImplementation(async (url: any) => ({
    ok: true, headers: new Headers({"content-type": "application/json"}),
    json: async () => String(url) === "/api/sourcing" ? {...index, books: index.books.map(book => ({...book, tabs: deleted ? [] : book.tabs}))} : snapshot,
  }) as Response);
  const post = vi.spyOn(api, "post").mockImplementation(async () => {deleted = true; return {ok: true} as any});
  mount();
  fireEvent.click(await screen.findByRole("button", {name: "Sheet actions"}));fireEvent.click(await screen.findByRole("menuitem", {name: "Delete current profile sheet"}));
  expect(await screen.findByRole("heading", {name: "Delete Profile tab?"})).toBeTruthy();
  const confirm = await screen.findByRole("button", {name: "Delete tab permanently"});
  await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByRole("tab", {name: "Profile"})).toBeNull());
  expect(post).toHaveBeenCalledWith("/api/sourcing/tabs/1/delete", {revision: "one"});
});
it("keeps the tab when deletion is cancelled or rejected", async () => {
  const post = vi.spyOn(api, "post").mockRejectedValue(new Error("The sheet changed. Reload first."));
  mount();
  fireEvent.click(await screen.findByRole("button", {name: "Sheet actions"}));fireEvent.click(await screen.findByRole("menuitem", {name: "Delete current profile sheet"}));
  fireEvent.click(await screen.findByRole("button", {name: "Cancel"}));
  expect(post).not.toHaveBeenCalled();
  expect((screen.getByLabelText("Applicant account") as HTMLSelectElement).value).toBe("1");
  fireEvent.click(await screen.findByRole("button", {name: "Sheet actions"}));fireEvent.click(await screen.findByRole("menuitem", {name: "Delete current profile sheet"}));
  const confirm = await screen.findByRole("button", {name: "Delete tab permanently"});
  await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(confirm);
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "The sheet changed. Reload first.");
  fireEvent.click(screen.getByRole("button", {name: "Cancel"}));
  expect((screen.getByLabelText("Applicant account") as HTMLSelectElement).value).toBe("1");
});
it("keeps destructive and workbook actions in the sheet menu, and Filter with the table", async () => {
  mount();
  await screen.findByLabelText("Applicant account");
  expect(screen.queryByRole("button", {name: "Add profile sheet"})).toBeNull(); // sheets are created on assignment
  expect(screen.queryByRole("button", {name: "Delete current profile sheet"})).toBeNull();
  await waitFor(() => expect(screen.getByRole("button", {name: /^Filter/}).closest(".sourcing-queue")).not.toBeNull());
  fireEvent.click(screen.getByRole("button", {name: "Sheet actions"}));
  expect(screen.getByRole("menuitem", {name: "Delete current profile sheet"})).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitem", {name: "Manage workbooks and sheets"}));
  expect(await screen.findByRole("heading", {name: "Job sourcing settings"})).toBeTruthy();
});

it("deletes selected job rows using their stable identities from the toolbar", async () => {
  const data = {...snapshot, row_ids: ["", "row-one", "row-two"], rows: [...snapshot.rows, snapshot.rows[1]]};
  vi.mocked(fetch).mockImplementation(async (url: any) => ({ok: true, headers: new Headers({"content-type": "application/json"}), json: async () => String(url) === "/api/sourcing" ? index : data}) as Response);
  const post = vi.spyOn(api, "post").mockResolvedValue({...snapshot, revision: "two"});
  mount();
  fireEvent.click(await screen.findByRole("button", {name: "Select two job rows"}));
  fireEvent.click(screen.getByRole("button", {name: "Delete rows (2)"}));
  await waitFor(() => expect(post).toHaveBeenCalledWith("/api/sourcing/tabs/1/structure", expect.objectContaining({action: "delete_rows", revision: "one", ids: ["row-one", "row-two"]})));
});
it("refreshes a clean sheet when the global check finishes", async () => {
  mount();
  await screen.findByText("Saved");
  const calls = vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === "/api/sourcing/tabs/1?compact=true").length;
  act(() => window.dispatchEvent(new Event("mailcheck:check-completed")));
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === "/api/sourcing/tabs/1?compact=true").length).toBeGreaterThan(calls));
});
it("preserves active edits when the global check finishes", async () => {
  mount();
  fireEvent.click(await screen.findByRole("button", {name: "Start typing"}));
  const calls = vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === "/api/sourcing/tabs/1?compact=true").length;
  act(() => window.dispatchEvent(new Event("mailcheck:check-completed")));
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === "/api/sourcing/tabs/1?compact=true").length).toBe(calls);
});

it("holds a refresh response during a Job Sourcing drag and reloads after release", async () => {
  const original = vi.mocked(fetch).getMockImplementation()!;
  const endpoint = "/api/sourcing/tabs/1?compact=true";
  let sheetReads = 0;
  let finishRefresh!: (response: Response) => void;
  const changed = {...snapshot, revision: "two", rows: [[], [{...snapshot.rows[1][0], value:"Updated", display:"Updated"}]]};
  const response = () => new Response(JSON.stringify(changed), {headers: {"content-type": "application/json"}});
  vi.mocked(fetch).mockImplementation((url, init) => {
    if (String(url) !== endpoint) return original(url, init);
    sheetReads++;
    if (sheetReads === 2) return new Promise(resolve => {finishRefresh = resolve});
    if (sheetReads > 2) return Promise.resolve(response());
    return original(url, init);
  });
  mount(false);
  expect((await screen.findByLabelText("Saved company")).textContent).toBe("Acme");
  fireEvent(window, new Event("mailcheck:check-completed"));
  expect(finishRefresh).toBeTypeOf("function");
  fireEvent.mouseDown(screen.getByText("Job row gesture"));
  await act(async () => finishRefresh(response()));
  expect(screen.getByLabelText("Saved company").textContent).toBe("Acme");
  fireEvent.mouseUp(screen.getByText("Job row gesture"));
  await waitFor(() => expect(screen.getByLabelText("Saved company").textContent).toBe("Updated"));
  expect(sheetReads).toBe(3);
});

it("warns which bidders have no links on the selected date and hides it for Undated", async () => {
  const books = [
    {...index.books[0], job_dates: ["2026-10-20"]},
    {...index.books[0], id: 2, bidder_id: 2, name: "Blair", tabs: [], job_dates: ["2026-10-21"]},
  ];
  vi.mocked(fetch).mockImplementation(async (url: any) => ({
    ok: true, headers: new Headers({"content-type": "application/json"}),
    json: async () => String(url) === "/api/sourcing" ? {books} : snapshot,
  }) as Response);
  mount(); await screen.findByLabelText("Saved company");
  fireEvent.change(screen.getByLabelText("Job date"), {target: {value: "2026-10-20"}});
  await waitFor(() => expect(document.querySelector(".sourcing-missing-links button")?.getAttribute("title")).toBe("No job links · 2026-10-20: Blair"));
  fireEvent.click(screen.getByRole("button", {name: "1 missing submission"}));
  expect(document.querySelector(".sourcing-missing-popover")?.textContent).toBe("No job links on 2026-10-20Blair");
  fireEvent.change(screen.getByLabelText("Job date"), {target: {value: "2026-10-21"}});
  await waitFor(() => expect(document.querySelector(".sourcing-missing-links button")?.getAttribute("title")).toBe("No job links · 2026-10-21: Alex"));
  fireEvent.click(screen.getByRole("button", {name: /^Undated/}));
  await waitFor(() => expect(document.querySelector(".sourcing-missing-links")).toBeNull());
});

it('does not discard a slow initial sheet response when focus triggers another refresh', async () => {
  let finish!: (value: Response) => void;
  const original=vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url,init)=>String(url)==='/api/sourcing/tabs/1?compact=true'
    ? new Promise<Response>(resolve=>{finish=resolve}) : original(url,init));
  mount();
  await screen.findByText('Loading your spreadsheet…');
  fireEvent(window,new Event('focus'));
  fireEvent(window,new Event('mailcheck:check-completed'));
  expect(vi.mocked(fetch).mock.calls.filter(([url])=>String(url)==='/api/sourcing/tabs/1?compact=true')).toHaveLength(1);
  await act(async()=>finish({ok:true,headers:new Headers({'content-type':'application/json'}),json:async()=>snapshot} as Response));
  expect((await screen.findByLabelText('Saved company')).textContent).toBe('Acme');
});

it('ends a stalled sheet load with a retryable timeout instead of an endless spinner',async()=>{
  const timer=vi.spyOn(window,'setTimeout');
  const original=vi.mocked(fetch).getMockImplementation()!;
  let signal:AbortSignal|undefined;
  vi.mocked(fetch).mockImplementation((url,init)=>String(url)==='/api/sourcing/tabs/1?compact=true'
    ? new Promise<Response>((_resolve,reject)=>{
        signal=init?.signal as AbortSignal;
        signal?.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')));
      }) : original(url,init));
  mount();await screen.findByText('Loading your spreadsheet…');
  const timeout=timer.mock.calls.filter(([,delay])=>delay===30_000).at(-1)?.[0];
  expect(timeout).toBeTypeOf('function');
  await act(async()=>{(timeout as ()=>void)()});
  expect(signal?.aborted).toBe(true);
  expect((await screen.findByRole('alert')).textContent).toMatch(/took too long/i);
  expect(screen.queryByText('Loading your spreadsheet…')).toBeNull();
  vi.mocked(fetch).mockImplementation(original);
  fireEvent.click(screen.getByRole('button',{name:'Reload sheet'}));
  expect((await screen.findByLabelText('Saved company')).textContent).toBe('Acme');
});

it('cancels the old sheet request when leaving the page',async()=>{
  const original=vi.mocked(fetch).getMockImplementation()!;
  let signal:AbortSignal|undefined;
  vi.mocked(fetch).mockImplementation((url,init)=>String(url)==='/api/sourcing/tabs/1?compact=true'
    ? new Promise<Response>((_resolve,reject)=>{
        signal=init?.signal as AbortSignal;
        signal?.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')));
      }) : original(url,init));
  mount();await screen.findByText('Loading your spreadsheet…');
  await act(async()=>cleanup());
  expect(signal?.aborted).toBe(true);
});


it('shows real filtering progress and reaches 100 only when the saved sheet is displayed',async()=>{
 let finish!:(value:unknown)=>void
 const post=vi.spyOn(api,'post').mockImplementation(()=>new Promise(resolve=>{finish=resolve}))
 const original=vi.mocked(fetch).getMockImplementation()!
 vi.mocked(fetch).mockImplementation((url,init)=>String(url).includes('/progress/')
  ? Promise.resolve({ok:true,headers:new Headers({'content-type':'application/json'}),json:async()=>({stage:'filtering',processed:2,total:5})} as Response)
  : original(url,init))
 mount();fireEvent.click(await screen.findByRole('button',{name:'Paste new jobs'}))
 await waitFor(()=>expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('40'))
 expect(screen.getByLabelText('Saved company').textContent).toBe('Acme')
 const result={...snapshot,revision:'two',rows:[[],[{...snapshot.rows[1][0],value:'New company',display:'New company'}]],filtered:{duplicates:1,blocked_companies:2}}
 await act(async()=>finish(result))
 await waitFor(()=>expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100'))
 expect(screen.getByLabelText('Saved company').textContent).toBe('New company')
 expect(post).toHaveBeenCalledTimes(1)
})

it('keeps naming the refused companies after the sheet refreshes itself, until dismissed',async()=>{
 vi.spyOn(api,'post').mockResolvedValue({...snapshot,revision:'two',filtered:{duplicates:0,blocked_companies:0,completed:1,companies:[{company:'Northwind',reason:'completed',completed:3,links:1,until:null}]}})
 const original=vi.mocked(fetch).getMockImplementation()!
 mount();fireEvent.click(await screen.findByRole('button',{name:'Paste new jobs'}))
 expect(await screen.findByText('Northwind',{},{timeout:4000})).toBeTruthy()
 vi.mocked(fetch).mockImplementation((url,init)=>/\/api\/sourcing\/tabs\/\d+\?/.test(String(url))
  ? Promise.resolve({ok:true,headers:new Headers({'content-type':'application/json'}),json:async()=>({...snapshot,revision:'three'})} as Response)
  : original(url,init))
 const before=vi.mocked(fetch).mock.calls.length
 fireEvent.click(screen.getByRole('button',{name:'Refresh sheet'}))
 await waitFor(()=>expect(vi.mocked(fetch).mock.calls.slice(before).some(([url])=>/tabs\/\d+\?/.test(String(url)))).toBe(true))
 await screen.findByText('Saved')
 expect(screen.getByText('Northwind')).toBeTruthy()
 fireEvent.click(screen.getByRole('button',{name:'Dismiss'}))
 expect(screen.queryByText('Northwind')).toBeNull()
})

it('never reports 100 percent when adding jobs fails',async()=>{
 vi.spyOn(api,'post').mockRejectedValue(new Error('Could not save jobs'))
 mount();fireEvent.click(await screen.findByRole('button',{name:'Paste new jobs'}))
 await screen.findByText('Could not save jobs')
 expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).not.toBe('100')
 expect(screen.getByLabelText('Saved company').textContent).toBe('Acme')
})

it('shows the reason a link remains unchecked after checking applications',async()=>{
 vi.spyOn(api,'post').mockResolvedValue({...snapshot,revision:'one',verification:{day:'2026-10-20',timezone:'America/Chicago',checked:0,account_email:'eric.wang.swe@outlook.com',unmatched_count:1,unmatched:[{row_id:'hp',sheet_row:12,work_date:'2026-10-20',company:'HP',reason:'A matching confirmation is already linked to a checked job.'}]}})
 mount()
 await screen.findByText('Saved')
 fireEvent.change(screen.getByLabelText('Job date'),{target:{value:'2026-10-20'}})
 fireEvent.click(screen.getByRole('button',{name:'Check applications'}))
 const summary=await screen.findByText('1 link remains unchecked — view reasons')
 fireEvent.click(summary)
 expect(await screen.findByText('Row 12 · HP · 2026-10-20')).toBeTruthy()
 expect(screen.getByText('Mailbox checked: eric.wang.swe@outlook.com')).toBeTruthy()
 expect(screen.getByText(/A matching confirmation is already linked to a checked job/)).toBeTruthy()
 fireEvent.click(screen.getByRole('button',{name:'Refresh sheet'}))
 await screen.findByText('Saved')
 expect(screen.getByText('1 link remains unchecked — view reasons')).toBeTruthy()
})


it("lets admins select deleted bidders and edit their retained archived tabs", async () => {
  const deleted = { ...index.books[0], id: 2, name: "Past bidder", bidder_id: 2,
    removed_at: "2026-11-23", job_dates: ["2026-10-20"],
    tabs: [{ ...index.books[0].tabs[0], id: 2, title: "Past profile", archived: true }] }
  vi.stubGlobal("fetch", vi.fn(async (url: string) => ({
    ok: true, headers: new Headers({"content-type": "application/json"}),
    json: async () => url === "/api/sourcing" ? {books: [...index.books, deleted]} : snapshot,
  })))
  mount()
  const trigger = await screen.findByRole<HTMLButtonElement>("button", {name:/^Bidder /})
  await waitFor(() => expect(trigger.disabled).toBe(false))
  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole("option", {name:"Past bidder (Deleted)"}))
  expect(await screen.findByRole("option", {name: "Past profile"})).toBeTruthy()
  await waitFor(() => expect((screen.getByLabelText("Job date") as HTMLInputElement).value).toBe("2026-10-20"))
  expect((screen.getByRole("button", {name: "Edit company"}) as HTMLButtonElement).disabled).toBe(false)
})

it("shows review totals alongside the bidder and account and supports keyboard selection", async () => {
  const otherBook = {...index.books[0], id:2, name:"Other bidder", tabs:[{...index.books[0].tabs[0], id:2}]}
  vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(
    url === "/api/browser-confirmation/review-counts" ? {total:3, books:{1:3}, tabs:{1:2}}
      : url === "/api/sourcing" ? {books:[...index.books, otherBook]} : snapshot,
  ), {headers:{"content-type":"application/json"}})))
  mount(false)
  const trigger = await screen.findByRole("button", {name:/Bidder .*3 screenshots awaiting review/})
  expect(screen.getByRole("combobox", {name:"Applicant account", description:"2 screenshots awaiting review"})).toBeTruthy()
  fireEvent.keyDown(trigger, {key:"ArrowDown"})
  const menu = screen.getByRole("listbox", {name:"Bidder workbook"})
  const selected = within(menu).getByRole("option", {selected:true})
  expect(selected.textContent).toContain("3 screenshots awaiting review")
  expect(document.activeElement).toBe(selected)
  fireEvent.keyDown(selected, {key:"ArrowDown"})
  const other = screen.getByRole("option", {name:"Other bidder"})
  expect(document.activeElement).toBe(other)
  fireEvent.keyDown(other, {key:"Escape"})
  expect(screen.queryByRole("listbox", {name:"Bidder workbook"})).toBeNull()
  expect(document.activeElement).toBe(trigger)
})

it("searches the selected applicant account from the header and drops the settings gear", async () => {
  const fetch=vi.fn(async(url:string)=>new Response(JSON.stringify(url.includes('/api/sourcing/search')?{results:[]}:url==='/api/sourcing'?index:snapshot),{headers:{'content-type':'application/json'}}))
  vi.stubGlobal('fetch',fetch)
  mount(false);
  await screen.findByRole("group",{name:"Job status"});
  const input = await screen.findByLabelText("Find application") as HTMLInputElement;
  expect(input.closest(".sourcing-filter-panel")).not.toBeNull();
  await waitFor(() => expect(input.placeholder).toBe("Search this account’s jobs…"));
  expect(screen.queryByRole("button", {name: "Sourcing settings"})).toBeNull();
  fireEvent.change(input, {target: {value: "Acme"}});
  fireEvent.submit(input.closest("form")!);
  await waitFor(() => expect(fetch.mock.calls.some(call => String(call[0]) === "/api/sourcing/search?q=Acme&account=1")).toBe(true));
});
