import { useCountUp } from "@/lib/motion"

/** Drop-in replacement for a plain formatted number: glides to each new value with
 * `useCountUp` instead of jumping, using the caller's own formatter so separators,
 * currency, decimals and "N/A" fallbacks are unaffected. See lib/motion.ts. */
export function CountUp({ value, format = (n) => Math.round(n).toLocaleString() }: { value: number; format?: (n: number) => string }) {
  const display = useCountUp(value)
  return <>{format(display ?? value)}</>
}
