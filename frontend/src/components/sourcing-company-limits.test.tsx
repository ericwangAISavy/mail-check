import { afterEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { api, request } from "@/lib/api"
import { Dialog } from "@/components/ui/dialog"
import SourcingFilters from "./sourcing-filters"
vi.mock("@/lib/api", () => ({ request: vi.fn(), api: { post: vi.fn() } }))
afterEach(() => { cleanup(); vi.resetAllMocks() })

it("switches between 30 days and permanent, and keeps the saved choice when saving fails", async () => {
  vi.mocked(request).mockImplementation(async (url: any) => (String(url).includes("company-limits") ? { completed_period: "30_days" } : { companies: [] }) as any)
  vi.mocked(api.post).mockRejectedValueOnce(new Error("Could not save"))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><Dialog open><SourcingFilters /></Dialog></QueryClientProvider>)
  fireEvent.click(screen.getByRole("button", { name: "Company limits" }))
  const days = await screen.findByRole("radio", { name: /For 30 days/ }), permanent = screen.getByRole("radio", { name: /Permanently/ })
  await waitFor(() => expect(days).toHaveProperty("checked", true))
  fireEvent.click(permanent)
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Could not save")
  expect(days).toHaveProperty("checked", true)
  vi.mocked(api.post).mockResolvedValue({ completed_period: "permanent" })
  fireEvent.click(permanent)
  expect(await screen.findByText(/^Saved\./)).toBeTruthy()
  expect(permanent).toHaveProperty("checked", true)
  expect(api.post).toHaveBeenLastCalledWith("/api/sourcing/company-limits", { completed_period: "permanent" })
  client.clear()
})
