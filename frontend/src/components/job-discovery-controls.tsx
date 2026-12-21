import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react"
import { Check, ChevronDown, X } from "lucide-react"

/** Keyword chips: Enter or comma adds, Backspace on an empty field removes the last chip. */
export function ChipInput({ label, values, onChange, placeholder, tone = "include", max = 50 }: {
  label: string; values: string[]; onChange: (values: string[]) => void; placeholder: string; tone?: "include" | "exclude" | "neutral"; max?: number
}) {
  const [draft, setDraft] = useState("")
  const id = useId()
  const add = (raw: string) => {
    const parts = raw.split(",").map(part => part.trim().replace(/\s+/g, " ").slice(0, 60)).filter(Boolean)
    if (!parts.length) return
    const next = [...values]
    for (const part of parts) if (!next.some(value => value.toLowerCase() === part.toLowerCase()) && next.length < max) next.push(part)
    onChange(next)
    setDraft("")
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" || event.key === ",") { event.preventDefault(); add(draft) }
    else if (event.key === "Backspace" && !draft && values.length) onChange(values.slice(0, -1))
  }
  return <div className="jd-chip-field" data-tone={tone}>
    <label htmlFor={id} className="jd-chip-label">{label}</label>
    <div className="jd-chip-box" onClick={event => (event.currentTarget.querySelector("input") as HTMLInputElement | null)?.focus()}>
      {values.map(value => <span className="jd-chip" key={value}>
        <span>{value}</span>
        <button type="button" aria-label={`Remove ${label.toLowerCase()} ${value}`} onClick={() => onChange(values.filter(item => item !== value))}><X size={11} aria-hidden="true" /></button>
      </span>)}
      <input id={id} value={draft} placeholder={values.length ? "" : placeholder} maxLength={60}
        onChange={event => event.target.value.includes(",") ? add(event.target.value) : setDraft(event.target.value)}
        onKeyDown={onKeyDown} onBlur={() => add(draft)} />
    </div>
  </div>
}

/** A compact dropdown of checkboxes for multi-value filters. */
export function MultiSelect<T extends string | number>({ label, options, values, onChange, emptyLabel, searchable = false }: {
  label: string; options: { value: T; label: string; hint?: string }[]; values: T[]; onChange: (values: T[]) => void; emptyLabel: string; searchable?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const ref = useRef<HTMLDivElement>(null)
  const id = useId()
  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false) }
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") setOpen(false) }
    document.addEventListener("mousedown", close)
    document.addEventListener("keydown", escape)
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", escape) }
  }, [open])
  const selected = options.filter(option => values.includes(option.value))
  const summary = !selected.length ? emptyLabel : selected.length === 1 ? selected[0].label : `${selected.length} selected`
  const visible = query ? options.filter(option => option.label.toLowerCase().includes(query.toLowerCase())) : options
  const toggle = (value: T) => onChange(values.includes(value) ? values.filter(item => item !== value) : [...values, value])
  return <div className="jd-multi" ref={ref}>
    <button type="button" className="jd-select-button" aria-haspopup="true" aria-expanded={open} aria-controls={id}
      data-active={selected.length > 0} onClick={() => setOpen(!open)}>
      <span className="jd-select-label">{label}</span><span className="jd-select-value">{summary}</span><ChevronDown size={13} aria-hidden="true" />
    </button>
    {open && <div className="jd-popover" id={id} role="group" aria-label={label}>
      {searchable && <input className="jd-popover-search" autoFocus placeholder={`Search ${label.toLowerCase()}`} value={query} onChange={event => setQuery(event.target.value)} />}
      <div className="jd-popover-options">
        {visible.map(option => <label key={String(option.value)} className="jd-option">
          <input type="checkbox" checked={values.includes(option.value)} onChange={() => toggle(option.value)} />
          <span className="jd-option-check" aria-hidden="true">{values.includes(option.value) && <Check size={11} />}</span>
          <span className="jd-option-label">{option.label}</span>{option.hint && <span className="jd-option-hint">{option.hint}</span>}
        </label>)}
        {!visible.length && <p className="jd-popover-empty">No matches</p>}
      </div>
      {values.length > 0 && <button type="button" className="jd-popover-clear" onClick={() => onChange([])}>Clear</button>}
    </div>}
  </div>
}
