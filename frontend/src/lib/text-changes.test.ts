import { expect, it } from "vitest"
import { textChanges } from "./text-changes"

it("marks only the lines that changed", () => {
  expect(textChanges("Jamie\nPhone 1\nUS\nLinkedIn", "Jamie\nPhone 2\nUS\nEmail\nLinkedIn").map(line => `${line.change[0]}:${line.text}`))
    .toEqual(["s:Jamie", "r:Phone 1", "a:Phone 2", "s:US", "a:Email", "s:LinkedIn"])
  expect(textChanges("a\nb", "a\nb").every(line => line.change === "same")).toBe(true)
  expect(textChanges("a\nb\na", "a").map(line => line.change)).toEqual(["same", "removed", "removed"])
})
