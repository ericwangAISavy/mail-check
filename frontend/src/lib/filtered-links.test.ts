import { expect, it } from "vitest"
import { filteredSummary, refusedReason } from "./sourcing"

it("names only what was left out", () => {
  expect(filteredSummary(undefined)).toBe("")
  expect(filteredSummary({ duplicates: 0, blocked_companies: 0 })).toBe("")
  expect(filteredSummary({ duplicates: 1, blocked_companies: 2 })).toBe("1 duplicate link, 2 from blocked companies")
  expect(filteredSummary({ duplicates: 0, blocked_companies: 0, interviewing: 3, completed: 1 })).toBe("3 where the profile is interviewing, 1 over the completed-link limit")
})

it("says why a company is refused and when links are accepted again", () => {
  expect(refusedReason({ company: "Acme", reason: "interviewing", links: 1, until: "2027-01-22" })).toMatch(/^this profile is interviewing there\. New links are accepted after .*22/)
  expect(refusedReason({ company: "Acme", reason: "completed", completed: 3, links: 1, until: "2027-01-22" })).toMatch(/already completed 3 links there/)
  expect(refusedReason({ company: "Acme", reason: "completed", completed: 3, links: 1, until: null })).toMatch(/completed 3 links there\. This limit is permanent/)
})
