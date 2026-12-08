import { formatTrend } from '../format.ts'

export const WEEK_TREND_HINT = "The last day's typical cheapest price against the same day a week ago"

// Change over a week; a move of 10% or more is coloured.
export function WeekTrend({ trend }: { trend: number | null }) {
  if (trend === null) return <span className="text-zinc-600" title="Less than a week of prices">–</span>
  const style = trend <= -0.1 ? 'text-red-400' : trend >= 0.1 ? 'text-emerald-400' : 'text-zinc-400'
  return <span className={`tabular ${style}`}>{formatTrend(1 + trend)}</span>
}
