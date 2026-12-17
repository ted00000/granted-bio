// Commercial Opportunity Map
//
// A scored, scannable view of the White Space opportunities. The guiding
// rule: every rating is DETERMINISTIC, computed in code from the
// opportunity's own figures, so each cell traces to a number and cannot be
// a model's free-form guess. The LLM authors only the per-row "why it
// matters" line and the persona-tuned strategic implications, and is
// forbidden from introducing new numbers.
//
// Design note on columns: field maturity (TRL), market size, and overall
// funding momentum are TOPIC-level signals (identical for every row), so
// they live in a context band, not in per-row columns — putting them in
// rows would fabricate differentiation the data doesn't support. The
// per-row columns use only signals that actually vary per opportunity:
// broader-NIH field scale, topic coverage/openness, and gap type.

import Anthropic from '@anthropic-ai/sdk'
import { generateStructured } from './llm-json'
import { sanitizeText } from './sanitize'
import { normalizeConfidenceTagSpacing } from './confidence-tags'
import type {
  OpportunityMap,
  OpportunityMapRow,
  OpportunityRating,
  WhiteSpaceAnalysis,
  WhiteSpaceOpportunity,
  FieldMaturityAssessment,
  MarketContext,
  FundingStats,
  ReportPersona,
} from './types'

const anthropic = new Anthropic()

const BROADER_NIH_FLOOR = 30 // mirrors rankOpportunities — below this is noise

function gapLabel(signal: WhiteSpaceOpportunity['gapSignal']): string {
  switch (signal) {
    case 'absent-in-topic':
      return 'absent in topic'
    case 'sample-under-broader':
      return 'under-represented'
    default:
      return 'sparse in topic'
  }
}

/** Broader-NIH activity → how established the adjacent field is. */
function fieldScaleRating(broaderNihCount: number): OpportunityRating {
  if (broaderNihCount >= 120) return 'High'
  if (broaderNihCount >= 50) return 'Medium'
  return 'Low'
}

/** Gap type + topic coverage → how uncrowded the topic slice is. */
function topicOpennessRating(
  signal: WhiteSpaceOpportunity['gapSignal'],
  sampleShare: number,
): OpportunityRating {
  if (signal === 'absent-in-topic') return 'High'
  if (sampleShare < 0.02) return 'Medium'
  return 'Low'
}

const SCORE: Record<OpportunityRating, number> = { High: 2, Medium: 1, Low: 0 }

/**
 * Attractiveness is a transparent rollup: gap weight + field scale +
 * topic openness. Not an independent judgment — the inputs are surfaced
 * alongside so a reader can audit the rating.
 */
function attractivenessRollup(
  signal: WhiteSpaceOpportunity['gapSignal'],
  fieldScale: OpportunityRating,
  openness: OpportunityRating,
): OpportunityRating {
  const gapWeight = signal === 'absent-in-topic' ? 2 : 1
  const total = gapWeight + SCORE[fieldScale] + SCORE[openness] // 0-6
  if (total >= 4) return 'High'
  if (total >= 2) return 'Medium'
  return 'Low'
}

/** Build the sourced funding-trend string for the context band. */
function fundingTrendString(fundingStats: FundingStats): string {
  const years = (fundingStats.byYear || [])
    .slice()
    .sort((a, b) => a.year - b.year)
  if (years.length === 0) return 'No year-by-year funding data available.'
  const parts = years.map((y) => `FY${y.year} $${(y.funding / 1_000_000).toFixed(1)}M`)
  let direction = ''
  if (years.length >= 2) {
    const a = years[years.length - 2].funding
    const b = years[years.length - 1].funding
    const latestYear = years[years.length - 1].year
    const lagged = typeof fundingStats.currentFY === 'number' && latestYear < fundingStats.currentFY
    if (lagged) {
      direction = ' (most recent year is an ingestion-lag undercount — treat as a floor)'
    } else if (b > a * 1.1) {
      direction = ' (rising)'
    } else if (b < a * 0.9) {
      direction = ' (declining)'
    } else {
      direction = ' (roughly flat)'
    }
  }
  return parts.join(' → ') + direction
}

interface RationaleEntry {
  categoryName: string
  rationale: string
}

/**
 * Generate the Commercial Opportunity Map. Deterministic ratings are
 * computed here; a single LLM call fills the per-row rationale + the
 * persona-tuned strategic implications. Fails soft — on any LLM error the
 * map still returns with computed ratings and empty rationales.
 */
export async function generateOpportunityMap(
  topic: string,
  whiteSpace: WhiteSpaceAnalysis,
  fieldMaturity: FieldMaturityAssessment,
  marketContext: MarketContext,
  fundingStats: FundingStats,
  persona: ReportPersona,
  usageTracker: { inputTokens: number; outputTokens: number },
): Promise<OpportunityMap | null> {
  const opportunities = (whiteSpace.topOpportunities || []).filter(
    (o) => o.broaderNihCount >= BROADER_NIH_FLOOR,
  )

  const context = {
    maturity: `${fieldMaturity.trlEstimate} (${fieldMaturity.overallAssessment})`,
    marketSize: marketContext.marketSize ?? null,
    fundingTrend: fundingTrendString(fundingStats),
  }

  const note =
    'Ratings are computed deterministically from each opportunity\'s own counts; ' +
    'broader-NIH counts are scope-filtered and directional at low sample sizes. ' +
    'The "why it matters" column distinguishes observed facts from hypotheses — ' +
    'treat hypotheses as leads to investigate, not established opportunities.'

  if (opportunities.length === 0) {
    return { context, rows: [], note }
  }

  // Deterministic ratings per row.
  const rows: OpportunityMapRow[] = opportunities.map((o) => {
    const fieldScale = fieldScaleRating(o.broaderNihCount)
    const topicOpenness = topicOpennessRating(o.gapSignal, o.sampleShare)
    const attractiveness = attractivenessRollup(o.gapSignal, fieldScale, topicOpenness)
    const sharePct = (o.sampleShare * 100).toFixed(1)
    return {
      dimensionName: o.dimensionName,
      categoryName: o.categoryName,
      gapSignal: o.gapSignal,
      sampleCount: o.sampleCount,
      sampleShare: o.sampleShare,
      broaderNihCount: o.broaderNihCount,
      fieldScale,
      topicOpenness,
      attractiveness,
      attractivenessInputs: `${gapLabel(o.gapSignal)}; broader-NIH ${o.broaderNihCount} (${fieldScale} field scale); ${sharePct}% topic coverage (${topicOpenness} openness)`,
      rationale: '',
    }
  })

  // Single grounded LLM call for the prose. The model sees the computed
  // numbers + ratings and may ONLY explain them — no new figures.
  const rowsForPrompt = rows
    .map(
      (r, i) =>
        `${i + 1}. [${r.categoryName}] dimension="${r.dimensionName}", gap=${gapLabel(r.gapSignal)}, ` +
        `sample=${r.sampleCount} (${(r.sampleShare * 100).toFixed(1)}%), broader-NIH=${r.broaderNihCount}, ` +
        `fieldScale=${r.fieldScale}, openness=${r.topicOpenness}, attractiveness=${r.attractiveness}`,
    )
    .join('\n')

  const prompt = `You are writing the "Commercial Opportunity Map" section of a research-intelligence report on "${topic}".

READER PERSONA: **${persona}** — tune the wording (researchers care about grant positioning / differentiation; investors care about thesis signals and timing).

Below are white-space opportunities with their ALREADY-COMPUTED figures and ratings. Topic-level context (applies to all rows): maturity ${context.maturity}; market ${context.marketSize ?? 'not separately sized'}; NIH funding ${context.fundingTrend}.

OPPORTUNITIES:
${rowsForPrompt}

For EACH opportunity, write a single-sentence "why it matters" (max ~30 words). Rules:
- Ground it ONLY in the figures shown. Do NOT introduce any new number, percentage, dollar figure, company, or institution.
- Prefix the sentence with "(observed)" if it only restates what the counts show, or "(hypothesis)" if it draws an inference beyond the counts. Most should be "(hypothesis)".
- No em dashes. No "clear gap", "structural", "poised to", "inflection point", or bare future-tense absolutes.

Then write 2-3 sentences of persona-tuned strategicImplications tied to the highest-attractiveness opportunities (refer to them by category name, not by institution). End with a "**Confidence: High/Medium/Low** - Evidence: [counts already shown]" tag.

Return via the record_opportunity_prose tool: one rationale per opportunity (exact categoryName) plus strategicImplications.`

  const result = await generateStructured<{
    rationales?: RationaleEntry[]
    strategicImplications?: string
  }>({
    client: anthropic,
    model: 'claude-sonnet-4-6',
    prompt,
    maxTokens: 2000,
    timeoutMs: 90_000,
    usageTracker,
    toolName: 'record_opportunity_prose',
    toolDescription:
      'Record the per-opportunity rationale and the persona-tuned strategic implications for the opportunity map.',
    schema: {
      type: 'object',
      properties: {
        rationales: {
          type: 'array',
          description: 'One entry per opportunity. categoryName must match the input exactly.',
          items: {
            type: 'object',
            properties: {
              categoryName: { type: 'string' },
              rationale: { type: 'string' },
            },
            required: ['categoryName', 'rationale'],
          },
        },
        strategicImplications: { type: 'string' },
      },
      required: ['rationales'],
    },
  })

  if (result?.rationales) {
    const byName = new Map(result.rationales.map((r) => [r.categoryName, r.rationale]))
    for (const row of rows) {
      const r = byName.get(row.categoryName)
      if (typeof r === 'string' && r.trim()) {
        row.rationale = sanitizeText(r.trim(), 'opportunity-map:rationale')
      }
    }
  } else {
    console.warn('[Opportunity Map] prose call failed; shipping computed ratings without rationale')
  }

  return {
    context,
    rows,
    strategicImplications:
      typeof result?.strategicImplications === 'string'
        ? normalizeConfidenceTagSpacing(
            sanitizeText(result.strategicImplications, 'opportunity-map:strategicImplications'),
          )
        : undefined,
    note,
  }
}
