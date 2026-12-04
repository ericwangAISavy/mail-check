import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { appearanceIdentity, getAppearance, getResolvedDark, initAppearance, resetAppearance, setAppearanceIdentity, setMode, setTheme, subscribeAppearance } from "./appearance"

const root = document.documentElement
beforeEach(() => { localStorage.clear(); initAppearance() })
afterEach(() => { localStorage.clear(); setAppearanceIdentity(undefined) })

it("uses global admin IDs and workspace-local bidder IDs", () => {
  expect(appearanceIdentity({ role: "admin", user_id: 7 })).toBe("admin:7")
  expect(appearanceIdentity({ role: "admin" })).toBe("admin:local")
  expect(appearanceIdentity({ role: "bidder", bidder_id: 4 })).toBe("bidder:4")
  expect(appearanceIdentity({ role: "bidder", bidder_id: 4, workspace_id: "legacy" })).toBe("bidder:4")
  expect(appearanceIdentity({ role: "bidder", bidder_id: 4, workspace_id: "team-2" })).toBe("bidder:team-2:4")
  expect(appearanceIdentity({ role: null })).toBeUndefined()
})

it("uses dark Midnight at sign-in and for new users despite older device preferences", () => {
  localStorage.setItem("mailcheck.theme", "light")
  localStorage.setItem("offerpath.appearance.v1:sign-in", JSON.stringify({ theme: "forest", mode: "light" }))
  initAppearance()
  expect(getAppearance()).toEqual({ theme: "midnight", mode: "dark" })
  expect(root.dataset.palette).toBe("midnight")
  expect(root.dataset.theme).toBe("dark")
  for (const identity of ["admin:12", "bidder:12"]) {
    setAppearanceIdentity(identity)
    expect(getAppearance()).toEqual({ theme: "midnight", mode: "dark" })
  }
})

it("keeps each administrator's choice separate across sign-ins", () => {
  setAppearanceIdentity("admin:1"); setTheme("iris"); setMode("dark")
  setAppearanceIdentity("admin:2"); setTheme("midnight"); setMode("light")
  setAppearanceIdentity("admin:9"); setTheme("monograph")
  setAppearanceIdentity(undefined)
  expect(root.dataset.palette).toBe("midnight")
  setAppearanceIdentity("admin:1")
  expect(getAppearance()).toEqual({ theme: "iris", mode: "dark" })
  expect(root.dataset.palette).toBe("iris")
  expect(root.dataset.theme).toBe("dark")
  setAppearanceIdentity("admin:2")
  expect(getAppearance()).toEqual({ theme: "midnight", mode: "light" })
  expect(root.dataset.theme).toBe("light")
  setAppearanceIdentity("admin:9")
  expect(getAppearance().theme).toBe("monograph")
})

it("ignores invalid or corrupted saved values and falls back to Midnight", () => {
  localStorage.setItem("offerpath.appearance.v1:admin:3", JSON.stringify({ theme: "neon", mode: "sepia" }))
  setAppearanceIdentity("admin:3")
  expect(getAppearance()).toEqual({ theme: "midnight", mode: "dark" })
  localStorage.setItem("offerpath.appearance.v1:admin:4", "{not json")
  setAppearanceIdentity("admin:4")
  expect(getAppearance().theme).toBe("midnight")
  expect(setTheme("neon" as never)).toBe(false)
  expect(getAppearance().theme).toBe("midnight")
})

it("keeps sign-in in Midnight after administrators and bidders change themes", () => {
  setAppearanceIdentity("admin:1"); setTheme("forest"); setMode("light")
  setAppearanceIdentity("bidder:4"); setTheme("iris"); setMode("dark")
  setAppearanceIdentity(undefined)
  expect(getAppearance()).toEqual({ theme: "midnight", mode: "dark" })
  expect(root.dataset.palette).toBe("midnight")
  expect(root.dataset.theme).toBe("dark")
})

it("resets only the signed-in person's appearance", () => {
  setAppearanceIdentity("admin:1"); setTheme("iris")
  setAppearanceIdentity("admin:2"); setTheme("forest"); setMode("light")
  localStorage.setItem("mailcheck.sidebar", "collapsed")
  setAppearanceIdentity("admin:1"); resetAppearance()
  expect(getAppearance()).toEqual({ theme: "midnight", mode: "dark" })
  expect(root.dataset.palette).toBe("midnight")
  expect(localStorage.getItem("mailcheck.sidebar")).toBe("collapsed")
  setAppearanceIdentity("admin:2")
  expect(getAppearance()).toEqual({ theme: "forest", mode: "light" })
})

it("reports when this browser cannot remember a choice but still applies it", () => {
  setAppearanceIdentity("admin:5")
  const original = Storage.prototype.setItem
  Storage.prototype.setItem = () => { throw new Error("blocked") }
  try { expect(setTheme("cobalt")).toBe(false) } finally { Storage.prototype.setItem = original }
  expect(root.dataset.palette).toBe("cobalt")
})

it("notifies appearance previews when the system switches between light and dark", () => {
  const media = Object.assign(new EventTarget(), {matches: false})
  vi.stubGlobal("matchMedia", () => media)
  const previewModes: boolean[] = []
  const unsubscribe = subscribeAppearance(() => previewModes.push(getResolvedDark()))
  try {
    setMode("system")
    expect(root.dataset.theme).toBe("light")
    media.matches = true
    media.dispatchEvent(new Event("change"))
    expect(root.dataset.theme).toBe("dark")
    expect(previewModes).toEqual([false,true])
  } finally {
    unsubscribe()
    setMode("dark")
    vi.unstubAllGlobals()
  }
})
