import {expect, it} from "vitest"
import source from "../confirmation/public/worker.js?raw"

// Load the extension's real service worker with a stubbed Chrome so its navigation rules are tested as shipped.
function loadWorker() {
  const listener = {addListener: () => {}}
  const chrome = new Proxy({}, {get: () => new Proxy({}, {get: () => listener})})
  return new Function("chrome", `${source}\nreturn {judge, safePage}`)(chrome) as {
    judge: (context: Record<string, unknown>, details: Record<string, unknown>) => {verdict: string; path?: string; unverified?: boolean; reason?: string}
  }
}
const {judge} = loadWorker()
const job = "https://boards.greenhouse.io/acme/jobs/123456"
const context = (extra = {}) => ({url: job, path: job, documentId: "doc-1", offerPathOrigin: "https://app.offerpath.bid", ...extra})
const move = (url: string, extra = {}) => ({url, documentId: "doc-2", transitionType: "link", transitionQualifiers: [], ...extra})

it("follows a redirect to another site without losing the job", () => {
  const result = judge(context({documentId: null, path: null}), move("https://acme.com/careers/apply", {transitionQualifiers: ["server_redirect"]}))
  expect(result).toMatchObject({verdict: "accept", path: "https://acme.com/careers/apply", unverified: false})
})

it("keeps the job when the bidder goes forward or back across sites, flagging it for a check", () => {
  const result = judge(context({path: "https://acme.com/careers"}), move("https://boards.greenhouse.io/embed/job_app", {transitionType: "auto_bookmark", transitionQualifiers: ["forward_back"]}))
  expect(result).toMatchObject({verdict: "accept", unverified: false})
  const typed = judge(context(), move("https://other-ats.example/apply", {transitionType: "typed", transitionQualifiers: ["from_address_bar"]}))
  expect(typed).toMatchObject({verdict: "accept", unverified: true, reason: "unusual-navigation"})
})

it("ignores error pages and non-https pages instead of forgetting the job", () => {
  expect(judge(context(), move("chrome-error://chromewebdata/")).verdict).toBe("ignore")
  expect(judge(context(), move("http://tracker.example/hop")).verdict).toBe("ignore")
  expect(judge(context(), move("https://user:pw@acme.com/x")).verdict).toBe("ignore")
  expect(judge(context(), move("https://app.offerpath.bid/sourcing")).verdict).toBe("ignore")
})

it("drops the job only for a different posting, and strips queries from what it records", () => {
  const other = judge(context(), move("https://boards.greenhouse.io/acme/jobs/999999"))
  expect(other.verdict).toBe("invalid")
  const same = judge(context(), move("https://boards.greenhouse.io/acme/jobs/123456/apply?token=secret#top"))
  expect(same).toMatchObject({verdict: "accept", path: "https://boards.greenhouse.io/acme/jobs/123456/apply"})
})

it("trusts the first page of a tab opened from the job tab", () => {
  const opened = judge(context({documentId: null, path: null, followed: true}), move("https://careers.acme.com/apply/start", {transitionType: "typed"}))
  expect(opened).toMatchObject({verdict: "accept", unverified: false})
})
