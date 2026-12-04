import { afterEach, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import * as api from "@/lib/api"
import { BidderVisits } from "./bidder-visits"

const visit = (over: Record<string, unknown>) => ({ ip: "203.0.113.7", browser: "Chrome on Android", country: "NG", region: "", city: "", local: false, vpn: "", first_seen: 1795000000, last_seen: 1795000600, sign_ins: 1, ...over })
afterEach(() => { cleanup(); vi.restoreAllMocks() })

it("shows every address openly with its VPN status and flags risky patterns", async () => {
  vi.spyOn(api, "request").mockResolvedValue({ visits: [visit({ ip: "198.51.100.9", country: "NL", vpn: "yes" }), visit({ vpn: "no" }), visit({ ip: "192.0.2.4" })] })
  render(<QueryClientProvider client={new QueryClient()}><BidderVisits bidderId={1} name="Alex" /></QueryClientProvider>)
  expect(await screen.findByText("203.0.113.7")).toBeTruthy()
  expect(screen.queryByRole("button")).toBeNull()
  expect(screen.getByText("VPN").className).toContain("is-vpn-yes")
  expect(screen.getByText("Non-VPN")).toBeTruthy()
  expect(screen.getByText("VPN not checked")).toBeTruthy()
  expect(screen.getByText(/2 countries: Netherlands, Nigeria\. VPN or hosting network used on 1 address\./)).toBeTruthy()
})
