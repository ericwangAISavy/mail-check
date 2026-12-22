import {useEffect, useId, useRef, useState, type KeyboardEvent} from "react"
import {Check, ChevronDown, UserRound} from "lucide-react"
import type {Book} from "@/lib/sourcing"
import {ScreenshotReviewCount} from "./sourcing-review-counts"

export default function SourcingBidderPicker({books, selected, counts, disabled, onSelect}: {
  books: Book[]; selected?: Book; counts?: Record<number, number>; disabled: boolean; onSelect: (id: number) => void
}) {
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const typeahead = useRef({text:"", time:0})
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  useEffect(() => {
    if (!open) return
    const dismiss = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener("pointerdown", dismiss)
    return () => document.removeEventListener("pointerdown", dismiss)
  }, [open])
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])
  useEffect(() => {
    if (open) list.current?.querySelectorAll<HTMLElement>('[role="option"]')[active]?.focus()
  }, [open, active, books.length])

  const toggle = () => {
    if (!open) {
      setActive(Math.max(0, books.findIndex(book => book.id === selected?.id)))
      typeahead.current = {text:"", time:0}
    }
    setOpen(!open)
  }
  const close = () => {
    setOpen(false)
    trigger.current?.focus()
  }
  const choose = (book: Book) => {
    close()
    if (book.id !== selected?.id) onSelect(book.id)
  }
  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case "Escape": event.preventDefault(); close(); return
      case "ArrowDown": event.preventDefault(); setActive(index => Math.min(index + 1, books.length - 1)); return
      case "ArrowUp": event.preventDefault(); setActive(index => Math.max(index - 1, 0)); return
      case "Home": event.preventDefault(); setActive(0); return
      case "End": event.preventDefault(); setActive(books.length - 1); return
    }
    if (event.key.length !== 1 || event.key === " " || event.ctrlKey || event.metaKey || event.altKey) return
    event.preventDefault()
    const now = performance.now()
    const text = (now - typeahead.current.time < 700 ? typeahead.current.text : "") + event.key.toLowerCase()
    typeahead.current = {text, time:now}
    const offset = Array.from({length:books.length}, (_, index) => (active + (text.length === 1 ? 1 : 0) + index) % books.length)
      .find(index => books[index].name.toLowerCase().startsWith(text))
    if (offset !== undefined) setActive(offset)
  }

  return <div ref={root} className="sourcing-bidder-picker" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
  }}>
    <button ref={trigger} type="button" className="sourcing-select sourcing-bidder-trigger"
      aria-labelledby={`${id}-label ${id}-selected ${id}-count`}
      aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined} disabled={disabled || !books.length}
      onClick={toggle} onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); if (!open) toggle() }
      }}>
      <UserRound size={14} aria-hidden="true"/>
      <span id={`${id}-label`} className="sourcing-select-label">Bidder</span>
      <strong id={`${id}-selected`} className="sourcing-bidder-name">{selected?.name ?? "Job sourcing"}{selected?.removed_at ? " (Deleted)" : ""}</strong>
      <span id={`${id}-count`} className="sourcing-bidder-count"><ScreenshotReviewCount count={counts?.[selected?.id ?? 0] ?? 0}/></span>
      <ChevronDown size={14} aria-hidden="true"/>
    </button>
    {open && <div ref={list} id={id} className="sourcing-bidder-options" role="listbox" aria-label="Bidder workbook" onKeyDown={navigate}>
      {books.map(book => <button key={book.id} type="button" role="option" tabIndex={-1}
        aria-selected={book.id === selected?.id} data-deleted={!!book.removed_at} onClick={() => choose(book)}>
        <span className="sourcing-bidder-option-name">{book.name}{book.removed_at ? " (Deleted)" : ""}</span>
        <ScreenshotReviewCount count={counts?.[book.id] ?? 0}/>
        <span className="sourcing-bidder-option-check">{book.id === selected?.id && <Check size={14} aria-hidden="true"/>}</span>
      </button>)}
    </div>}
  </div>
}
