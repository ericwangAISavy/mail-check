import { afterEach, expect, it, vi } from "vitest"
import { cleanup, render, screen, within } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import * as api from "@/lib/api"
import { duration, LocationTimeline, tone } from "./bidder-location-timeline"

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const segment = (start: string, end: string, country: string, vpn = "no") => ({ start: `2026-12-03T${start}:00+00:00`, end: `2026-12-03T${end}:00+00:00`, country, vpn, city: "", ip: "203.0.113.7" })

it("classifies each stretch of the day", () => {
  expect([tone({ country: "US", vpn: "no" }), tone({ country: "NG", vpn: "no" }), tone({ country: "US", vpn: "yes" }), tone({ country: "", vpn: "" })])
    .toEqual(["us", "outside", "vpn", "unknown"])
  expect([duration(600000), duration(3600000), duration(5400000)]).toEqual(["10m", "1h", "1h 30m"])
})

it("draws one bar per bidder, listing anyone outside the US first with confirmed marks", async () => {
  vi.spyOn(api, "request").mockResolvedValue({ day: "2026-12-03", start: "2026-12-03T06:00:00+00:00", end: "2026-12-04T06:00:00+00:00", history_since: "2026-12-03",
    bidders: [{ bidder_id: 1, segments: [segment("12:00", "14:00", "US")] }, { bidder_id: 2, segments: [segment("08:00", "09:30", "NG"), segment("10:00", "10:30", "US")] }] })
  render(<QueryClientProvider client={new QueryClient()}><LocationTimeline day="2026-12-03" now={Date.parse("2026-12-03T18:00:00Z")}
    bidders={[{ id: 1, name: "Alex" }, { id: 2, name: "Sam" }, { id: 3, name: "EW" }]} confirmations={[{ at: "2026-12-03T08:15:00+00:00", counts: { "2": 3 } }]} /></QueryClientProvider>)
  expect(await screen.findByText("1 bidder was connected from outside the US")).toBeTruthy()
  const rows = screen.getAllByRole("listitem").filter(item => item.classList.contains("lt-row"))
  expect(rows.map(row => row.getAttribute("aria-label"))).toEqual(["Sam", "Alex", "EW"])
  expect(within(rows[0]).getByText("Nigeria 1h 30m")).toBeTruthy()
  expect(within(rows[0]).getByTitle(/3 confirmed at 2:15 AM/)).toBeTruthy()
  expect(within(rows[1]).getByText("US 2h")).toBeTruthy()
  expect(within(rows[2]).getByText("Not opened")).toBeTruthy()
})
