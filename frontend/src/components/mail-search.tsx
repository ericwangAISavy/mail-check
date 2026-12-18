import {Fragment, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type Ref} from "react"
import {AtSign, Clock3, FileText, LoaderCircle, Search, Type, X} from "lucide-react"
import {getWorkspaceIdentity} from "@/lib/api"
import {Button} from "@/components/ui/button"
import "./mail-search.css"

/** Results follow typing after this pause, the way Outlook searches as you type. */
export const SEARCH_PAUSE_MS = 250
const HISTORY_LIMIT = 8
const OPERATORS = [
  {token: "from:", label: "from:", hint: "Search by sender", icon: AtSign},
  {token: "subject:", label: "subject:", hint: "Search the subject line", icon: Type},
  {token: "body:", label: "body:", hint: "Search the message text", icon: FileText},
]

function historyKey() {
  const workspace = getWorkspaceIdentity()
  return `${workspace && workspace !== "legacy" ? `offerpath:${workspace}:` : ""}mailcheck:search-history`
}
function loadHistory(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(historyKey()) || "[]")
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).slice(0, HISTORY_LIMIT) : []
  } catch { return [] }
}
function saveHistory(list: string[]) {
  try { if (list.length) localStorage.setItem(historyKey(), JSON.stringify(list)); else localStorage.removeItem(historyKey()) } catch { /* Storage can be unavailable in private browsing. */ }
}

/** Words to mark in results: operators and quotes are syntax, everything else is a hit. */
export function searchTerms(query: string) {
  const terms: string[] = []
  const text = query.replace(/"([^"]+)"/g, (_, phrase: string) => { terms.push(phrase.trim()); return " " })
  for (const word of text.split(/\s+/)) {
    const bare = word.replace(/^(?:from|subject|body):/i, "")
    if (bare) terms.push(bare)
  }
  const useful = terms.filter(term => term.length >= 2 || terms.length === 1)
  return [...new Set(useful.map(term => term.toLowerCase()))].sort((a, b) => b.length - a.length)
}

/** Text with every search hit marked, as Outlook highlights matches in its list. */
export function Highlight({text, terms}: {text: string; terms: string[]}): ReactNode {
  const pattern = useMemo(() => terms.length ? new RegExp(`(${terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi") : null, [terms])
  if (!pattern || !text) return text
  const lowered = new Set(terms)
  return <>{text.split(pattern).map((part, index) => lowered.has(part.toLowerCase()) ? <mark className="search-hit" key={index}>{part}</mark> : <Fragment key={index}>{part}</Fragment>)}</>
}

type Row = {kind: "recent"; text: string} | {kind: "operator"; token: string; label: string; hint: string; icon: typeof AtSign}

export function MailSearch({value, busy, onSearch, inputRef}: {value: string; busy: boolean; onSearch: (query: string, options?: {replace?: boolean}) => void; inputRef: Ref<HTMLInputElement>}) {
  const [text, setText] = useState(value)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const [history, setHistory] = useState<string[]>(loadHistory)
  const composing = useRef(false)
  const field = useRef<HTMLInputElement | null>(null)
  const listId = useId()
  const committed = useRef(value)
  committed.current = value
  const latest = useRef(onSearch)
  latest.current = onSearch

  // The address bar, Back and "Clear filters" can change the query from outside.
  useEffect(() => { setText(current => current.trim() === value ? current : value) }, [value])

  const run = (next: string, replace = false) => {
    const query = next.trim()
    if (query !== committed.current) latest.current(query, {replace: replace && Boolean(query) && Boolean(committed.current)})
  }
  // Search while typing, after a short pause. Clearing the box restores the list at once.
  useEffect(() => {
    const query = text.trim()
    if (query === committed.current || composing.current) return
    if (!query) { run(""); return }
    const timer = window.setTimeout(() => run(query, true), SEARCH_PAUSE_MS)
    return () => window.clearTimeout(timer)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text])

  const remember = (next: string) => {
    const query = next.trim()
    if (!query) return
    const list = [query, ...history.filter(item => item.toLowerCase() !== query.toLowerCase())].slice(0, HISTORY_LIMIT)
    setHistory(list); saveHistory(list)
  }
  const forget = (item: string) => { const list = history.filter(entry => entry !== item); setHistory(list); saveHistory(list) }

  const needle = text.trim().toLowerCase()
  const rows: Row[] = useMemo(() => {
    const recent: Row[] = history.filter(item => !needle || (item.toLowerCase().includes(needle) && item.toLowerCase() !== needle)).slice(0, needle ? 5 : HISTORY_LIMIT).map(item => ({kind: "recent", text: item}))
    const operators: Row[] = needle ? [] : OPERATORS.map(operator => ({kind: "operator", ...operator}))
    return [...recent, ...operators]
  }, [history, needle])
  const showing = open && rows.length > 0
  useEffect(() => { setActive(-1) }, [needle, open])

  const choose = (row: Row) => {
    if (row.kind === "operator") { setText(row.token); setOpen(true); field.current?.focus(); return }
    setText(row.text); remember(row.text); run(row.text); setOpen(false); field.current?.focus()
  }
  const clear = () => { setText(""); run(""); setOpen(false); field.current?.focus() }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!rows.length) return
      event.preventDefault()
      if (!open) { setOpen(true); return }
      setActive(index => event.key === "ArrowDown" ? (index + 1) % rows.length : (index <= 0 ? rows.length - 1 : index - 1))
    } else if (event.key === "Enter" && showing && active >= 0) {
      event.preventDefault(); choose(rows[active])
    } else if (event.key === "Escape") {
      // Like Outlook: Esc leaves the search and brings the full list back.
      if (text || value) { event.preventDefault(); clear() } else if (open) { event.preventDefault(); setOpen(false) }
    }
  }
  const rowId = (index: number) => `${listId}-${index}`
  return <form className="triage-mail-search" role="search" aria-label="Mail search" onSubmit={event => {
    event.preventDefault()
    setText(text.trim()); remember(text); run(text); setOpen(false)
  }} onBlur={event => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setOpen(false); if (text.trim() && text.trim() === committed.current) remember(text)
  }}>
    <Button type="submit" variant="ghost" size="icon" aria-label="Search" title="Search">{busy ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : <Search size={16} aria-hidden="true" />}</Button>
    <input ref={node => { field.current = node; if (typeof inputRef === "function") inputRef(node); else if (inputRef) inputRef.current = node }} type="search" role="combobox" aria-label="Search mail" aria-autocomplete="list" aria-expanded={showing} aria-controls={listId} aria-activedescendant={showing && active >= 0 ? rowId(active) : undefined}
      title={'Search by keyword, "exact phrase", from:, subject:, or body:'} placeholder="Search mail…" maxLength={200} autoComplete="off" spellCheck={false}
      value={text} onChange={event => { setText(event.target.value); setOpen(true) }} onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
      onCompositionStart={() => { composing.current = true }} onCompositionEnd={event => { composing.current = false; setText(event.currentTarget.value) }}
      onKeyDown={onKeyDown} />
    {(text || value) && <Button type="button" variant="ghost" size="icon" aria-label="Clear search" title="Clear search" onClick={clear}><X size={15} aria-hidden="true" /></Button>}
    {showing && <div className="search-suggestions" id={listId} role="listbox" aria-label={needle ? "Search suggestions" : "Recent searches and filters"} onMouseDown={event => event.preventDefault()}>
      {rows.map((row, index) => <Fragment key={`${row.kind}-${row.kind === "recent" ? row.text : row.token}`}>
        {index === 0 && <div className="search-suggestions-heading" role="presentation"><span>{row.kind === "recent" ? "Recent searches" : "Narrow your search"}</span>{row.kind === "recent" && !needle && <button type="button" onClick={() => { setHistory([]); saveHistory([]) }}>Clear history</button>}</div>}
        {index > 0 && row.kind === "operator" && rows[index - 1].kind === "recent" && <div className="search-suggestions-heading" role="presentation"><span>Narrow your search</span></div>}
        <div id={rowId(index)} role="option" aria-selected={active === index} className={`search-suggestion${active === index ? " active" : ""}`} onClick={() => choose(row)} onMouseMove={() => active !== index && setActive(index)}>
          {row.kind === "recent" ? <><Clock3 size={14} aria-hidden="true" /><span className="search-suggestion-text">{row.text}</span>
            <button type="button" tabIndex={-1} className="search-suggestion-remove" aria-label={`Remove ${row.text} from recent searches`} onClick={event => { event.stopPropagation(); forget(row.text) }}><X size={13} aria-hidden="true" /></button></>
            : <><row.icon size={14} aria-hidden="true" /><span className="search-suggestion-text"><strong>{row.label}</strong><span>{row.hint}</span></span></>}
        </div>
      </Fragment>)}
    </div>}
  </form>
}
