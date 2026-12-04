import { afterEach, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import * as api from "@/lib/api"
import { MyConnectionAlarm, MyConnectionChip } from "./my-connection"

afterEach(() => { cleanup(); vi.restoreAllMocks() })
const mount = (place: object) => {
  vi.spyOn(api, "request").mockResolvedValue({ country: "US", region: "", city: "", local: false, ...place })
  render(<QueryClientProvider client={new QueryClient()}><MyConnectionChip /><MyConnectionAlarm /></QueryClientProvider>)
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
  expect(screen.getByRole("status", { name: "Your location: Nigeria" }).className).toContain("is-danger")
  expect(alarm.querySelector("button")).toBeNull()
})

it("does not alarm when the location cannot be determined", async () => {
  mount({ country: "" })
  expect(await screen.findByRole("status", { name: "Your location: Location unavailable" })).toBeTruthy()
  expect(screen.queryByRole("alert")).toBeNull()
})
