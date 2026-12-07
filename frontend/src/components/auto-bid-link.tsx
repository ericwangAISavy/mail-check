import {useRef, useState} from "react"
import {useQueryClient} from "@tanstack/react-query"
import {request} from "@/lib/api"
import type {AutoBidRow} from "@/lib/sourcing"

const labels: Record<AutoBidRow["status"], string> = {
  queued: "Waiting", claimed: "Claimed", exposed: "In progress", submitting: "Submitting",
  needs_verification: "Needs verification", submitted: "Submitted", cancelled: "Cancelled",
}

export function AutoBidLink({tabId, rowId, createdAt, job, admin = false}: {
  tabId: number; rowId: string; createdAt?: number | null; job: AutoBidRow; admin?: boolean;
}) {
  const client = useQueryClient()
  const operation = useRef<string | null>(null)
  const active = useRef(false)
  const [attempt,setAttempt] = useState(job.attemptId)
  const [status,setStatus] = useState(job.status)
  const [message,setMessage] = useState("")
  const base = `/api/sourcing/tabs/${tabId}`
  async function openApplication() {
    if (active.current || createdAt == null) return
    const tab = window.open("about:blank", "_blank")
    if (!tab) {
      setMessage("Allow pop-ups for OfferPath to open the application.")
      return
    }
    tab.opener = null
    active.current = true
    operation.current ??= crypto.randomUUID()
    setMessage("")
    try {
      const result = await request<{applyUrl: string; attemptId: string}>(base + "/opened", {
        method: "POST", body: JSON.stringify({row_id: rowId, job_created_at: createdAt, operationId: operation.current}),
      })
      const url = new URL(result.applyUrl)
      if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid application destination.")
      tab.location.replace(url.href)
      operation.current = null
      setAttempt(result.attemptId)
      setStatus("exposed")
      void client.invalidateQueries()
    } catch (error) {
      tab.close()
      setMessage(error instanceof Error ? error.message : "Could not open this application.")
    } finally {
      active.current = false
    }
  }

  async function resolve(outcome: "submitted" | "not_submitted") {
    const confirmed = outcome === "submitted" ?
      "Confirm that the employer received this application?" :
      "Confirm that the original employer tab is closed and the application was never submitted?"
    if (!attempt || active.current || !window.confirm(confirmed)) return
    active.current = true
    try {
      const result = await request<{status: AutoBidRow["status"]}>(base + "/application-outcome", {
        method: "POST", body: JSON.stringify({row_id: rowId, operationId: crypto.randomUUID(), attemptId: attempt,
          outcome, evidence: admin ? "operator_reconciliation" : "no_click_tab_closed"}),
      })
      setStatus(result.status)
      setMessage("")
      void client.invalidateQueries()
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not reconcile this application.")
    } finally {
      active.current = false
    }
  }

  const currentStatus = job.status === "queued" ? status : job.status
  return <span onClick={event => event.stopPropagation()}>
    {currentStatus === "queued" ? <button type="button" onClick={() => void openApplication()} disabled={createdAt == null}>Open application</button> :
      <span>{labels[currentStatus]}</span>}
    {attempt && (currentStatus === "exposed" && job.mode === "manual" || admin && ["exposed","submitting","needs_verification"].includes(currentStatus)) &&
      <button type="button" onClick={() => void resolve("not_submitted")}>Return to queue</button>}
    {admin && attempt && ["exposed","submitting","needs_verification"].includes(currentStatus) &&
      <button type="button" onClick={() => void resolve("submitted")}>Record submission</button>}
    {message && <span role="status">{message}</span>}
  </span>
}
