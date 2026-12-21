import { afterEach, expect, it, vi } from "vitest"
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { DesktopAppSettings, compareVersions, desktopVersion, type DesktopRelease } from "./desktop-app-settings"

const release: DesktopRelease = {
  version: "1.4.0", file: "OfferPath-Setup-1.4.0.exe", size: 115665026, sha512: null, released: "2026-12-21T03:10:00.000Z",
  url: "https://github.com/ericwangAISavy/mail-check/releases/download/desktop-v1.4.0/OfferPath-Setup-1.4.0.exe",
  release_page: "https://github.com/ericwangAISavy/mail-check/releases/tag/desktop-v1.4.0", platform: "Windows 10 and 11 (64-bit)",
}
const request = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api", () => ({ request }))

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><DesktopAppSettings /></QueryClientProvider>)
}
afterEach(() => { cleanup(); request.mockReset(); vi.unstubAllGlobals() })

it("offers the latest installer as a download", async () => {
  request.mockResolvedValue(release)
  show()
  const link = await screen.findByRole("link", { name: "Download OfferPath 1.4.0 for Windows" })
  expect(link.getAttribute("href")).toBe(release.url)
  expect(request).toHaveBeenCalledWith("/api/desktop/latest", expect.anything())
  expect(screen.getByText(/Version 1\.4\.0 · 110 MB/)).toBeTruthy()
  expect(screen.getByText(/Windows protected your PC/)).toBeTruthy()
  expect(screen.getByRole("link", { name: /What’s new in 1\.4\.0/ }).getAttribute("target")).toBe("_blank")
})

it("says so when the release server cannot be reached, and offers the releases page", async () => {
  request.mockRejectedValue(new Error("Could not reach the release server."))
  show()
  expect(await screen.findByRole("alert", undefined, { timeout: 5000 })).toBeTruthy()
  expect(screen.getByRole("button", { name: /Try again/ })).toBeTruthy()
  expect(screen.queryByRole("link", { name: /Download OfferPath/ })).toBeNull()
  expect(screen.getByRole("link", { name: /releases page/ }).getAttribute("href")).toContain("/releases")
})

it("inside the desktop app it says which version is running", async () => {
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 OfferPath/1.3.2 Chrome/140 Electron/45.2.2 Safari/537.36" })
  request.mockResolvedValue(release)
  show()
  await waitFor(() => expect(screen.getByText(/This app is on 1\.3\.2\. It downloads 1\.4\.0 by itself/)).toBeTruthy())
  expect(screen.getByText("Using 1.3.2")).toBeTruthy()
})

it("reads the desktop app's version only from an OfferPath Electron user agent", () => {
  expect(desktopVersion("Mozilla/5.0 OfferPath/1.4.0 Chrome/140 Electron/45.2.2")).toBe("1.4.0")
  expect(desktopVersion("Mozilla/5.0 Chrome/140 Safari/537.36")).toBeNull()
  expect(desktopVersion("Mozilla/5.0 Something/2.0.0 Electron/45.2.2")).toBeNull()
  expect(compareVersions("1.3.2", "1.4.0")).toBe(-1)
  expect(compareVersions("1.10.0", "1.9.9")).toBe(1)
  expect(compareVersions("1.4.0", "1.4.0")).toBe(0)
})
