import {File as FileIcon, FileArchive, FileImage, FileSpreadsheet, FileText, LoaderCircle, Presentation, X} from "lucide-react"
import type {ReactNode} from "react"

/** Limits mirror mailcheck/reply_attachments.py, which enforces them. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024
export const MAX_FILES = 25

export type ReplyFile = {key: string; id?: string; name: string; size: number; type: string; state: "uploading" | "ready"}
export type StoredFile = {id: string; name: string; size: number; type: string}

/** Sizes read the way Outlook shows them: 15 KB, 1.2 MB. */
export function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} bytes`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  const megabytes = bytes / (1024 * 1024)
  return `${megabytes < 10 ? megabytes.toFixed(1) : Math.round(megabytes)} MB`
}

type Kind = "pdf" | "word" | "excel" | "powerpoint" | "image" | "archive" | "text" | "other"
function kindOf(name: string, type: string): Kind {
  const extension = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ""
  if (extension === "pdf" || type === "application/pdf") return "pdf"
  if (["doc", "docx", "dot", "dotx", "rtf", "odt"].includes(extension)) return "word"
  if (["xls", "xlsx", "xlsm", "csv", "ods"].includes(extension)) return "excel"
  if (["ppt", "pptx", "pps", "ppsx", "odp"].includes(extension)) return "powerpoint"
  if (["zip", "rar", "7z", "gz", "tar", "tgz"].includes(extension)) return "archive"
  if (type.startsWith("image/") || ["png", "jpg", "jpeg", "gif", "bmp", "webp", "svg", "heic", "tif", "tiff"].includes(extension)) return "image"
  if (["txt", "md", "log", "json", "xml", "html", "htm"].includes(extension)) return "text"
  return "other"
}
const GLYPHS: Record<Kind, ReactNode> = {
  pdf: <FileText size={16} aria-hidden="true" />, word: <FileText size={16} aria-hidden="true" />, text: <FileText size={16} aria-hidden="true" />,
  excel: <FileSpreadsheet size={16} aria-hidden="true" />, powerpoint: <Presentation size={16} aria-hidden="true" />,
  image: <FileImage size={16} aria-hidden="true" />, archive: <FileArchive size={16} aria-hidden="true" />, other: <FileIcon size={16} aria-hidden="true" />,
}

export function FileGlyph({name, type}: {name: string; type: string}) {
  const kind = kindOf(name, type)
  return <span className={`attachment-glyph attachment-${kind}`}>{GLYPHS[kind]}</span>
}

export function AttachmentTray({files, disabled, onRemove}: {files: ReplyFile[]; disabled: boolean; onRemove: (key: string) => void}) {
  if (!files.length) return null
  const total = files.reduce((sum, file) => sum + file.size, 0)
  return <div className="reply-attachments" role="group" aria-label="Attached files">
    <span className="reply-attachments-label">Attached</span>
    <ul>{files.map(file => <li key={file.key} className="attachment-chip" data-state={file.state} title={`${file.name} (${formatSize(file.size)})`}>
      {file.state === "uploading" ? <span className="attachment-glyph"><LoaderCircle size={16} className="spin" aria-hidden="true" /></span> : <FileGlyph name={file.name} type={file.type} />}
      <span className="attachment-name">{file.name}</span><span className="attachment-size">{file.state === "uploading" ? "Attaching…" : formatSize(file.size)}</span>
      <button type="button" className="attachment-remove" aria-label={`Remove ${file.name}`} title="Remove attachment" disabled={disabled} onClick={() => onRemove(file.key)}><X size={14} aria-hidden="true" /></button>
    </li>)}</ul>
    {files.length > 1 && <span className="reply-attachments-total" role="status">{files.length} files · {formatSize(total)}</span>}
  </div>
}

/** Outlook's reminder fires on these words when nothing is attached. */
const MENTIONS_ATTACHMENT = /\b(attach(?:ed|ment|ments|ing)?|enclosed|enclosing)\b/i
export function mentionedAttachment(text: string) {
  return text.match(MENTIONS_ATTACHMENT)?.[1].toLowerCase() ?? null
}

/** Names of the files recorded with a sent reply (the ledger keeps them beside the recipients). */
export function sentAttachments(recipients: string): {name: string; size: number}[] {
  try {
    const list = JSON.parse(recipients)?.attachments
    return Array.isArray(list) ? list.filter(item => typeof item?.name === "string" && typeof item?.size === "number") : []
  } catch { return [] }
}
