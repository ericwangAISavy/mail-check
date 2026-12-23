export type TextLine = { text: string; change: "same" | "added" | "removed" }

/** Line-by-line comparison, so a changed phone number stands out in a long profile. */
export function textChanges(before: string, after: string): TextLine[] {
  const old = before.split(/\r?\n/), now = after.split(/\r?\n/)
  let start = 0, end = 0
  while (start < old.length && start < now.length && old[start] === now[start]) start++
  while (end < old.length - start && end < now.length - start && old[old.length - 1 - end] === now[now.length - 1 - end]) end++
  const a = old.slice(start, old.length - end), b = now.slice(start, now.length - end)
  const lines = (values: string[], change: TextLine["change"]) => values.map(text => ({ text, change }))
  const middle: TextLine[] = []
  if (a.length * b.length > 400_000) middle.push(...lines(a, "removed"), ...lines(b, "added"))
  else {
    // Longest common run of lines, filled from the end.
    const width = b.length + 1, size = new Uint16Array((a.length + 1) * width)
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
      size[i * width + j] = a[i] === b[j] ? size[(i + 1) * width + j + 1] + 1 : Math.max(size[(i + 1) * width + j], size[i * width + j + 1])
    let i = 0, j = 0
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { middle.push({ text: a[i], change: "same" }); i++; j++ }
      else if (size[(i + 1) * width + j] >= size[i * width + j + 1]) middle.push({ text: a[i++], change: "removed" })
      else middle.push({ text: b[j++], change: "added" })
    }
    middle.push(...lines(a.slice(i), "removed"), ...lines(b.slice(j), "added"))
  }
  return [...lines(now.slice(0, start), "same"), ...middle, ...lines(end ? now.slice(now.length - end) : [], "same")]
}
