// Bespoke render for the Commercial Opportunity Map page. Uses the
// structured agent_outputs.opportunityMap shape (see types.ts
// OpportunityMap). Every rating is computed upstream from the
// opportunity's own counts; this view only presents them.

import { MarkdownRenderer } from '../MarkdownRenderer'
import { Target, AlertTriangle } from 'lucide-react'

type Rating = 'High' | 'Medium' | 'Low'

interface Row {
  dimensionName: string
  categoryName: string
  gapSignal: 'sparse-in-topic' | 'absent-in-topic' | 'sample-under-broader'
  sampleCount: number
  sampleShare: number
  broaderNihCount: number
  fieldScale: Rating
  topicOpenness: Rating
  attractiveness: Rating
  attractivenessInputs: string
  rationale: string
}

interface OpportunityMap {
  context: { maturity: string; marketSize: string | null; fundingTrend: string }
  rows: Row[]
  strategicImplications?: string
  note: string
}

const RATING_STYLES: Record<Rating, string> = {
  High: 'bg-emerald-50 text-emerald-800',
  Medium: 'bg-amber-50 text-amber-800',
  Low: 'bg-slate-100 text-slate-600',
}

function GAP_LABEL(signal: Row['gapSignal']): string {
  return signal === 'absent-in-topic'
    ? 'absent in topic'
    : signal === 'sample-under-broader'
      ? 'under-represented'
      : 'sparse in topic'
}

function RatingChip({ rating }: { rating: Rating }) {
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${RATING_STYLES[rating]}`}>
      {rating}
    </span>
  )
}

export function OpportunityMapView({ map }: { map: OpportunityMap | null }) {
  if (!map || map.rows.length === 0) {
    return (
      <div className="bg-white rounded-lg border border-gray-200 p-8 text-center">
        <Target className="w-6 h-6 text-gray-300 mx-auto mb-3" strokeWidth={1.5} />
        <p className="text-sm text-gray-500 max-w-md mx-auto">
          No qualifying opportunities to map for this topic — typically because the White Space
          analysis surfaced no coverage gaps above the broader-NIH significance floor.
        </p>
      </div>
    )
  }

  return (
    <div className="space-y-5">
      {/* Framing */}
      <p className="text-sm text-gray-500 leading-relaxed">
        A scored view of the White Space opportunities. <strong>Attractiveness</strong> is a
        transparent rollup of the two columns to its left plus gap type — not a separate judgment —
        so every rating traces to the counts shown. &ldquo;Why it matters&rdquo; tags each takeaway
        as <em>(observed)</em> or <em>(hypothesis)</em>.
      </p>

      {/* Topic-level context band */}
      <div className="bg-gray-50 rounded-lg border border-gray-200 px-5 py-4">
        <div className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider mb-2">
          Field context — applies to every row
        </div>
        <dl className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
          <div>
            <dt className="text-gray-400 text-xs">Maturity</dt>
            <dd className="text-gray-800">{map.context.maturity}</dd>
          </div>
          <div>
            <dt className="text-gray-400 text-xs">Market</dt>
            <dd className="text-gray-800">{map.context.marketSize || 'Not separately sized'}</dd>
          </div>
          <div>
            <dt className="text-gray-400 text-xs">NIH funding</dt>
            <dd className="text-gray-800">{map.context.fundingTrend}</dd>
          </div>
        </dl>
      </div>

      {/* Scored table */}
      <div className="bg-white rounded-lg border border-gray-200 overflow-x-auto">
        <table className="w-full text-sm border-collapse">
          <thead>
            <tr className="border-b border-gray-200 bg-gray-50/60">
              {['Opportunity', 'Gap & topic coverage', 'Broader NIH field', 'Attractiveness', 'Why it matters'].map((h) => (
                <th key={h} className="px-4 py-3 text-left text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {map.rows.map((r) => (
              <tr key={`${r.dimensionName}:${r.categoryName}`} className="border-b border-gray-100 last:border-b-0 align-top">
                <td className="px-4 py-3">
                  <div className="text-[14px] text-gray-900 font-medium">{r.categoryName}</div>
                  <div className="text-[12px] text-gray-400">{r.dimensionName}</div>
                </td>
                <td className="px-4 py-3 text-[13px] text-gray-700">
                  {GAP_LABEL(r.gapSignal)}
                  <span className="text-gray-400">
                    {' '}· {r.sampleCount} of sample ({(r.sampleShare * 100).toFixed(1)}%)
                  </span>
                </td>
                <td className="px-4 py-3 text-[13px] text-gray-700">
                  <RatingChip rating={r.fieldScale} />
                  <span className="text-gray-400 ml-1.5 tabular-nums">{r.broaderNihCount} broader-NIH</span>
                </td>
                <td className="px-4 py-3">
                  <RatingChip rating={r.attractiveness} />
                </td>
                <td className="px-4 py-3 text-[13px] text-gray-700 leading-relaxed min-w-[220px]">
                  {r.rationale || '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Persona-tuned strategic implications */}
      {map.strategicImplications && (
        <div className="bg-white rounded-lg border border-gray-200 px-6 py-5">
          <div className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider mb-2">
            Strategic implications
          </div>
          <div className="[&_p:first-child]:mt-0 [&_p:last-child]:mb-0">
            <MarkdownRenderer content={map.strategicImplications} compact />
          </div>
        </div>
      )}

      {/* Standing caveat */}
      <div className="flex items-start gap-2 text-xs text-gray-500 leading-relaxed">
        <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0 text-gray-400" strokeWidth={1.5} />
        <p>{map.note}</p>
      </div>
    </div>
  )
}
