import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { request } from "@/lib/api"
import { ToastProvider } from "@/components/common"
import ScreenshotReviewQueue from "./screenshot-review-queue"
vi.mock("@/lib/api", async original => ({ ...await original<typeof import("@/lib/api")>(), request: vi.fn() }))

const item = (id: string, bidder_id: number, company: string) => ({ id, tab_id: bidder_id * 10, row_id: "row-" + id, bidder_id, received_at: 1000, account: "personal",
  company, role: "Engineer", job_url: "https://jobs.test/1", job_host: "jobs.test", page_host: "jobs.test", email: false })
let items: ReturnType<typeof item>[], refuse = false
beforeEach(() => {
  items = [item("a1", 1, "Acme"), item("b1", 2, "Beta"), item("a2", 1, "Apex")]; refuse = false
  URL.createObjectURL = vi.fn(() => "blob:shot"); URL.revokeObjectURL = vi.fn()
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(["x"]), { headers: { "content-type": "image/png" } })))
  vi.mocked(request).mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") { if (refuse) throw new Error("Already reviewed."); items = items.filter(entry => !url.includes(entry.id)); return { ok: true } }
    return { total: items.length, items, bidders: [1, 2].map(id => ({ id, name: id === 1 ? "Ann" : "Ben", removed: false, waiting: items.filter(entry => entry.bidder_id === id).length, oldest: 1000, approved_today: 0, rejected_today: 0 })) }
  })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.resetAllMocks() })
const open = () => render(<QueryClientProvider client={new QueryClient()}><ToastProvider><ScreenshotReviewQueue onClose={() => {}} /></ToastProvider></QueryClientProvider>)
const posts = () => vi.mocked(request).mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => url)

it("approves only what has been seen, then moves to the next one", async () => {
  open()
  await screen.findByRole("heading", { name: "Acme" })
  expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", true)
  fireEvent.keyDown(window, { key: "a" })
  expect(posts()).toEqual([])
  fireEvent.load(await screen.findByRole("img", { name: /Acme/ }))
  fireEvent.keyDown(window, { key: "a", repeat: true })
  expect(posts()).toEqual([])
  fireEvent.keyDown(window, { key: "a" })
  await screen.findByRole("heading", { name: "Beta" })
  expect(posts()).toEqual(["/api/browser-confirmation/tabs/10/evidence/a1/accept"])
  expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", true)
  await screen.findByText("2 waiting, oldest first")
})

it("narrows to one bidder and says when they are done", async () => {
  open()
  fireEvent.click(await screen.findByRole("button", { name: /^Ben/ }))
  await screen.findByRole("heading", { name: "Beta" })
  fireEvent.click(screen.getByRole("button", { name: "Reject" }))
  await screen.findByRole("heading", { name: "Ben is all reviewed" })
  expect(posts()).toEqual(["/api/browser-confirmation/tabs/20/evidence/b1/reject"])
  fireEvent.click(screen.getByRole("button", { name: "Review the rest" }))
  await screen.findByRole("heading", { name: "Acme" })
})

it("puts a screenshot back when the decision was not saved", async () => {
  refuse = true
  open()
  await screen.findByRole("heading", { name: "Acme" })
  fireEvent.click(screen.getByRole("button", { name: "Reject" }))
  await screen.findByText(/Acme was not saved. Already reviewed./)
  await waitFor(() => expect(screen.getByText("3 waiting, oldest first")).toBeTruthy())
})
