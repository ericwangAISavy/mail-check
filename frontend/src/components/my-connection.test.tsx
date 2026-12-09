import { afterEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import * as api from "@/lib/api"
import { LocationLockout, MyConnectionAlarm, MyConnectionChip } from "./my-connection"

afterEach(() => { cleanup(); vi.restoreAllMocks() })
const mount = (place: object) => {
  vi.spyOn(api, "request").mockResolvedValue({ country: "US", region: "", city: "", local: false, ...place })
  const client = new QueryClient()
  render(<QueryClientProvider client={client}><MyConnectionChip /><MyConnectionAlarm /></QueryClientProvider>)
  return client
}

it("stays calm in the United States", async () => {
  mount({})
  expect((await screen.findByRole("status", { name: "Your location: US" })).className).toContain("is-ok")
  expect(screen.queryByRole("alert")).toBeNull()
})

it("raises an alarm that cannot be dismissed outside the United States", async () => {
  mount({ country: "NG", city: "Lagos" })
  const alarm = await screen.findByRole("alert")
  expect(alarm.textContent).toContain("outside the United States")
  expect(alarm.textContent).toContain("Lagos, Nigeria")
  expect(alarm.textContent).toContain("Inbox")
  expect(alarm.textContent).toContain("Job sourcing")
  expect(alarm.textContent).toContain("VPN")
  expect(screen.getByRole("status", { name: "Your location: Nigeria" }).className).toContain("is-danger")
  expect(alarm.querySelector("button")).toBeNull()
})

it("does not alarm when the location cannot be determined", async () => {
  mount({ country: "" })
  expect(await screen.findByRole("status", { name: "Your location: Location unavailable" })).toBeTruthy()
  expect(screen.queryByRole("alert")).toBeNull()
})

it("locks out a page outside the United States and lets the bidder recheck", async () => {
  const request = vi.spyOn(api, "request").mockResolvedValue({ country: "NG", region: "Lagos State", city: "Lagos", local: false })
  render(<QueryClientProvider client={new QueryClient()}><LocationLockout area="Inbox" /></QueryClientProvider>)
  expect(await screen.findByText("Inbox is locked outside the United States")).toBeTruthy()
  expect((await screen.findByText(/Lagos, Lagos State, Nigeria/)).closest("p")?.textContent).toContain("unlocks automatically")
  const calls = request.mock.calls.length
  fireEvent.click(screen.getByRole("button", { name: "Check again" }))
  await waitFor(() => expect(request.mock.calls.length).toBeGreaterThan(calls))
})
