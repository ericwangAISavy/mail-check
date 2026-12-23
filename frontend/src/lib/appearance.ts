import { readBrowserPreference, writeBrowserPreference } from "./browser-preferences"

/** Curated theme families. Colors live in design/themes.css; only these ids are stored. */
export const THEMES = [
  { id: "classic", name: "Classic Cyan", note: "The original OfferPath look" },
  { id: "iris", name: "Iris", note: "Warm ink and iris" },
  { id: "midnight", name: "Midnight", note: "Midnight and periwinkle" },
  { id: "forest", name: "Forest", note: "Forest and porcelain" },
  { id: "champagne", name: "Champagne", note: "Espresso and champagne" },
  { id: "bordeaux", name: "Bordeaux", note: "Burgundy and rose quartz" },
  { id: "monograph", name: "Monograph", note: "Obsidian and silver" },
  { id: "cobalt", name: "Cobalt", note: "Slate and porcelain cobalt" },
  { id: "terracotta", name: "Terracotta", note: "Clay and copper" },
  { id: "lichen", name: "Citron Graphite", note: "Graphite and citron" },
  { id: "patina", name: "Petrol Glass", note: "Petroleum and jade" },
  { id: "ember-slate", name: "Ember Slate", note: "Slate and copper" },
] as const
export type ThemeId = (typeof THEMES)[number]["id"]
export type AppearanceMode = "system" | "light" | "dark"
export type Appearance = { theme: ThemeId; mode: AppearanceMode }

export const DEFAULT_THEME: ThemeId = "midnight"
export const DEFAULT_MODE: AppearanceMode = "dark"
const PREFIX = "offerpath.appearance.v1:"
const defaultAppearance = (): Appearance => ({ theme: DEFAULT_THEME, mode: DEFAULT_MODE })

export const isThemeId = (value: unknown): value is ThemeId => THEMES.some(theme => theme.id === value)
export const isMode = (value: unknown): value is AppearanceMode => value === "system" || value === "light" || value === "dark"

/** Admin IDs are global. Bidder IDs are local to their workspace. */
export function appearanceIdentity(session?: { role?: string | null; user_id?: number; bidder_id?: number; workspace_id?: string } | null): string | undefined {
  if (session?.role === "admin") return `admin:${session.user_id ?? "local"}`
  if (session?.role === "bidder" && session.bidder_id != null) {
    const workspace = session.workspace_id
    return workspace && workspace !== "legacy" ? `bidder:${encodeURIComponent(workspace)}:${session.bidder_id}` : `bidder:${session.bidder_id}`
  }
  return undefined
}

function loadAppearance(key: string): Appearance {
  let saved: Partial<Appearance> = {}
  try { const raw = readBrowserPreference(key); if (raw) saved = JSON.parse(raw) ?? {} } catch { saved = {} }
  return { theme: isThemeId(saved.theme) ? saved.theme : DEFAULT_THEME, mode: isMode(saved.mode) ? saved.mode : DEFAULT_MODE }
}

let identity: string | undefined
let state: Appearance = defaultAppearance()
const listeners = new Set<() => void>()
let media: MediaQueryList | undefined

export function resolvedDark(mode: AppearanceMode) {
  return mode === "dark" || (mode === "system" && typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches)
}

function apply() {
  const root = document.documentElement, dark = resolvedDark(state.mode)
  root.classList.toggle("dark", dark)
  root.dataset.theme = dark ? "dark" : "light"
  root.style.colorScheme = dark ? "dark" : "light"
  if (state.theme === "classic") delete root.dataset.palette
  else root.dataset.palette = state.theme
  // Browsers and the desktop app's title bar match this color.
  const background = getComputedStyle(root).getPropertyValue("--background").trim()
  if (background) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", background)
}
function emit() { apply(); listeners.forEach(listener => listener()) }
function watchSystem() {
  if (typeof matchMedia !== "function") return
  media ??= matchMedia("(prefers-color-scheme: dark)")
  media?.removeEventListener?.("change", emit)
  if (state.mode === "system") media?.addEventListener?.("change", emit)
}
function persist(): boolean {
  return identity ? writeBrowserPreference(PREFIX + identity, JSON.stringify(state)) : true
}

/** Sign-in always starts in dark Midnight. */
export function initAppearance() { state = defaultAppearance(); identity = undefined; watchSystem(); emit() }

/** Switches to the signed-in person's own appearance. */
export function setAppearanceIdentity(next?: string) {
  if (next === identity) return
  identity = next
  state = next ? loadAppearance(PREFIX + next) : defaultAppearance()
  watchSystem(); emit()
}

/** Each change applies at once and returns whether it was remembered on this device. */
export function setTheme(theme: ThemeId): boolean {
  if (!isThemeId(theme)) return false
  state = { ...state, theme }; emit(); return persist()
}
export function setMode(mode: AppearanceMode): boolean {
  if (!isMode(mode)) return false
  state = { ...state, mode }; watchSystem(); emit(); return persist()
}
export function resetAppearance(): boolean {
  state = defaultAppearance(); watchSystem(); emit()
  if (!identity) return true
  try { localStorage.removeItem(PREFIX + identity); return true } catch { return false }
}

export const getAppearance = () => state
export const getResolvedDark = () => resolvedDark(state.mode)
export function subscribeAppearance(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } }
