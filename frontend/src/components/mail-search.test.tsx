import {afterEach, beforeEach, expect, it, vi} from "vitest"
import {act, cleanup, fireEvent, render, screen} from "@testing-library/react"
import {Highlight, MailSearch, SEARCH_PAUSE_MS, searchTerms} from "./mail-search"

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers() })
const settle = (ms = SEARCH_PAUSE_MS) => act(() => { vi.advanceTimersByTime(ms) })
const box = () => screen.getByLabelText("Search mail") as HTMLInputElement
const type = (value: string) => fireEvent.change(box(), {target: {value}})
function mount(value = "") {
  const onSearch = vi.fn()
  const view = render(<MailSearch value={value} busy={false} onSearch={onSearch} inputRef={{current: null}} />)
  return {onSearch, rerender: (next: string) => view.rerender(<MailSearch value={next} busy={false} onSearch={onSearch} inputRef={{current: null}} />)}
}

it("searches while typing, without Enter, after a short pause", () => {
  const {onSearch} = mount()
  type("Ac"); settle(SEARCH_PAUSE_MS - 50)
  expect(onSearch).not.toHaveBeenCalled()
  type("Acme "); settle()
  expect(onSearch).toHaveBeenCalledTimes(1)
  expect(onSearch).toHaveBeenCalledWith("Acme", {replace: false})
})

it("replaces the history entry for later edits so Back leaves the search in one step", () => {
  const {onSearch} = mount("Acme")
  type("Acme Corp"); settle()
  expect(onSearch).toHaveBeenLastCalledWith("Acme Corp", {replace: true})
})

it("clears at once when the box is emptied and on Escape", () => {
  const {onSearch} = mount("Acme")
  type(""); expect(onSearch).toHaveBeenLastCalledWith("", {replace: false})
  onSearch.mockClear()
  const second = mount("Acme"); fireEvent.keyDown(screen.getAllByLabelText("Search mail")[1], {key: "Escape"})
  expect(second.onSearch).toHaveBeenCalledWith("", {replace: false})
})

it("waits for IME composition to finish", () => {
  const {onSearch} = mount()
  fireEvent.compositionStart(box()); type("日本"); settle(1000)
  expect(onSearch).not.toHaveBeenCalled()
  fireEvent.compositionEnd(box(), {target: {value: "日本語"}}); settle()
  expect(onSearch).toHaveBeenCalledWith("日本語", {replace: false})
})

it("Enter searches immediately and the search is offered again from recent searches", () => {
  const {onSearch} = mount()
  type("  Acme  "); fireEvent.submit(box().closest("form")!)
  expect(onSearch).toHaveBeenCalledWith("Acme", {replace: false})
  expect(box().value).toBe("Acme")
  type(""); fireEvent.focus(box())
  expect(screen.getByText("Recent searches")).toBeTruthy()
  fireEvent.keyDown(box(), {key: "ArrowDown"})
  expect(screen.getByRole("option", {name: /Acme/}).getAttribute("aria-selected")).toBe("true")
  onSearch.mockClear()
  fireEvent.keyDown(box(), {key: "Enter"})
  expect(onSearch).toHaveBeenCalledWith("Acme", {replace: false})
  expect(box().value).toBe("Acme")
})

it("suggests matching recent searches while typing and lets one be forgotten", () => {
  localStorage.setItem("mailcheck:search-history", JSON.stringify(["Acme offer", "Beta interview"]))
  mount()
  fireEvent.focus(box()); type("acm")
  expect(screen.getByRole("option", {name: /Acme offer/})).toBeTruthy()
  expect(screen.queryByRole("option", {name: /Beta interview/})).toBeNull()
  fireEvent.click(screen.getByRole("button", {name: "Remove Acme offer from recent searches"}))
  expect(JSON.parse(localStorage.getItem("mailcheck:search-history")!)).toEqual(["Beta interview"])
})

it("offers search operators and inserts one without searching", () => {
  const {onSearch} = mount()
  fireEvent.focus(box())
  fireEvent.click(screen.getByRole("option", {name: /from:/}))
  expect(box().value).toBe("from:")
  settle(); expect(onSearch).toHaveBeenCalledWith("from:", expect.anything())
})

it("follows the query when it changes from outside", () => {
  const {rerender} = mount("Acme")
  rerender("")
  expect(box().value).toBe("")
})

it("marks every hit, ignoring operators and keeping quoted phrases whole", () => {
  expect(searchTerms('from:ana "phone screen" offer')).toEqual(["phone screen", "offer", "ana"])
  const {container} = render(<Highlight text="Phone screen with Ana about your Offer" terms={searchTerms('from:ana "phone screen" offer')} />)
  expect([...container.querySelectorAll("mark")].map(mark => mark.textContent)).toEqual(["Phone screen", "Ana", "Offer"])
})
