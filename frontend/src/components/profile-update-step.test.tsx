import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { api, downloadBinaryFile, request } from "@/lib/api"
import { ToastProvider } from "@/components/common"
import { ProfileUpdateNotice } from "./profile-update-step"
vi.mock("@/components/auth", () => ({ useAuth: () => ({ role: "bidder", session: { role: "bidder", bidder_id: 1, workspace_id: "w" } }) }))
vi.mock("@/lib/api", async original => ({ ...await original<typeof import("@/lib/api")>(), request: vi.fn(), api: { post: vi.fn() }, downloadBinaryFile: vi.fn() }))

let update: Record<string, unknown> | null
beforeEach(() => {
  localStorage.clear()
  update = { account_id: 5, label: "personal", version: "v1", first: false, text: true, resume: "new", downloaded: false, updated_at: null }
  vi.mocked(request).mockImplementation(async (url: string) => url === "/api/profile-updates" ? { updates: update ? [{ ...update }] : [] }
    : { text: "Jamie\nPhone 2", previous_text: "Jamie\nPhone 1", resume: { filename: "new.pdf", size: 9 }, update: update && { ...update } })
  vi.mocked(downloadBinaryFile).mockImplementation(async () => { update = { ...update, downloaded: true } })
  vi.mocked(api.post).mockImplementation(async () => { update = null; return { ok: true } })
})
afterEach(() => { cleanup(); vi.resetAllMocks() })
const show = () => render(<QueryClientProvider client={new QueryClient()}><ToastProvider><ProfileUpdateNotice onSourcing={false} /></ToastProvider></QueryClientProvider>)

it("alerts once, and asks for the download before it can be confirmed", async () => {
  show()
  await screen.findByText(/^personal: new resume and personal info changed\.$/)
  fireEvent.click(screen.getAllByRole("button", { name: "See what changed" })[0])
  const confirm = await screen.findByRole("button", { name: "I’m using the new version" })
  expect(confirm).toHaveProperty("disabled", true)
  expect(screen.getByText("Phone 2").tagName).toBe("INS")
  expect(screen.getByText("Phone 1").tagName).toBe("DEL")
  fireEvent.click(screen.getByRole("button", { name: "Download" }))
  await waitFor(() => expect(confirm).toHaveProperty("disabled", false))
  fireEvent.click(confirm)
  await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/accounts/5/profile/confirm", { version: "v1" }))
  await waitFor(() => expect(screen.queryByText(/Confirm before you apply/)).toBeNull())
})

it("does not sound twice for a change already announced", async () => {
  show()
  await screen.findByText(/^personal: new resume and/)
  cleanup()
  show()
  await screen.findByText(/Confirm before you apply/)
  expect(screen.queryByText(/^personal: new resume and/)).toBeNull()
})
