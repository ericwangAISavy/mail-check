import { afterEach, expect, it } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { LocationAlert, LocationBadge, locationStatus, type BidderPlace } from "./bidder-location"

const place = (over: Partial<BidderPlace> = {}): BidderPlace => ({ bidder_id: 1, ip: "203.0.113.7", country: "US", region: "Texas", city: "Austin", vpn: "no", last_seen: 1796200000, recent_foreign: [], ...over })
afterEach(cleanup)

it("treats the United States as normal and anywhere else as an alert", () => {
  expect(locationStatus(place())).toMatchObject({ level: "ok", label: "US" })
  expect(locationStatus(place({ country: "NG" }))).toMatchObject({ level: "danger", label: "Nigeria" })
  expect(locationStatus(place({ vpn: "yes" })).level).toBe("warn")
  expect(locationStatus(place({ recent_foreign: ["NG"] })).level).toBe("warn")
  expect(locationStatus(place({ country: "" })).level).toBe("unknown")
  expect(locationStatus(undefined)).toMatchObject({ level: "unknown", label: "—" })
})

it("names bidders outside the United States in one alert", () => {
  const byId = new Map([[1, place()], [2, place({ bidder_id: 2, country: "NG" })]])
  render(<MemoryRouter><LocationBadge name="Alex" place={byId.get(1)} /><LocationAlert bidders={[{ id: 1, name: "Alex" }, { id: 2, name: "Sam" }]} byId={byId} /></MemoryRouter>)
  expect(screen.getByLabelText("Alex location: US").className).toContain("is-ok")
  expect(screen.getByRole("alert").textContent).toContain("1 bidder is connecting from outside the United States")
  expect(screen.getByRole("alert").textContent).toContain("Sam (Nigeria)")
  expect(screen.getByRole("link", { name: /Review sign-ins/ }).getAttribute("href")).toBe("/accounts#bidder-management")
})

it("shows VPN status beside the location", () => {
  render(<MemoryRouter><LocationBadge name="Alex" place={place({ vpn: "yes" })} /><LocationBadge name="Sam" place={place()} /><LocationBadge name="EW" place={undefined} /></MemoryRouter>)
  expect(screen.getByLabelText("Alex VPN: detected").className).toContain("is-on")
  expect(screen.queryByLabelText(/Sam VPN/)).toBeNull()
  expect(screen.getByLabelText("EW location: no sign-in yet")).toBeTruthy()
  expect(screen.queryByLabelText(/EW VPN/)).toBeNull()
})

it("explains how to turn the VPN check on when no network number arrives", () => {
  render(<MemoryRouter><LocationAlert bidders={[{ id: 1, name: "Alex" }]} byId={new Map([[1, place({ vpn: "" })]])} /></MemoryRouter>)
  expect(screen.getByRole("alert").textContent).toContain("VPN check is not set up")
  expect(screen.queryByText("x-visitor-asn")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: /Turn on/ }))
  expect(screen.getByText("x-visitor-asn")).toBeTruthy()
})
