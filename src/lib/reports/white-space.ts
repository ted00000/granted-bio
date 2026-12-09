/**
 * White Space Analysis — the report section that identifies coverage gaps
 * within the topic scope of NIH-funded research.
 *
 * Design principle: DATA IS SOURCE. Counts and coverage numbers are
 * computed deterministically from the actual project abstracts (keyword
 * matching). The LLM only writes narrative around numbers it cannot
 * change. This eliminates the class of bug where the LLM says "only
 * one pancreatic cancer project" when there are actually eight in the
 * analyzed sample.
 *
 * Flow:
 *   1. Ask Claude Sonnet for 5 coverage dimensions + keyword sets that
 *      matter for this specific topic (topic-adaptive — different
 *      dimensions for liquid biopsy vs. brain organoids).
 *   2. Deterministically count projects in the analyzed sample matching
 *      each dimension×category via keyword scan of title+abstract.
 *   3. Cross-reference broader NIH RePORTER: for each category, count
 *      matching projects across the ENTIRE projects table. This
 *      distinguishes "sparse in topic slice" from "not an NIH funding
 *      area at all" — the former is the actionable opportunity.
 *   4. Rank white space opportunities algorithmically.
 *   5. Ask Claude Sonnet to write narrative wrapping the fixed numbers.
 *
 * NIH RePORTER scope caveat is a first-class citizen of the section
 * output — it's not an appendix note, it's rendered up front.
 */

import Anthropic from '@anthropic-ai/sdk'
import { supabaseAdmin } from '@/lib/supabase'
import { normalizeConfidenceTagSpacing } from './confidence-tags'
import { sanitizeText } from './sanitize'
import { generateStructured, recordModelUsage } from './llm-json'
import { getMinFiscalYear } from './fiscal-year'
import type {
  CoverageCategory,
  CoverageDimension,
  ProjectItem,
  TopicRelevanceSignal,
  WhiteSpaceAnalysis,
  WhiteSpaceOpportunity,
} from './types'

// Sonnet is fine here — the narrative task rewards writing quality.
const MODEL = 'claude-sonnet-4-6'

// Cap categories per dimension. Wider than the earlier 8 because
// liquid-biopsy and other broad topics have genuine long tails of
// cancer sites, methodologies, and biofluids — under-covering them was
// producing >70% "unclassified" tails and hiding real gaps.
const MAX_CATEGORIES_PER_DIMENSION = 12

// Cap total broader-NIH keyword lookups. 5 dimensions × 12 categories =
// 60 queries. Each is a single count query against the projects table
// (indexed on project_title). Runs in a second or two aggregate.
const MAX_BROADER_QUERIES = 65

// Reject keywords shorter than this — anything 2 chars or less is
// almost always a false-positive magnet (e.g., "ev" matches "level",
// "development", "several", "evaluate" and inflates coverage 5x).
const MIN_KEYWORD_LENGTH = 3

// Stopwords stripped from topic-token extraction. Keep this list tight —
// we want to catch "cell-free antibody engineering" → ["cell-free",
// "antibody", "engineering"] but tolerate small connector words.
const TOPIC_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'of', 'in', 'on', 'at', 'to',
  'for', 'with', 'by', 'from', 'as', 'is', 'are', 'be', 'this', 'that',
  'these', 'those', 'its', 'their', 'our', 'into', 'using', 'based',
  'via', 'through', 'about', 'over', 'under', 'per',
])

/**
 * Extract the meaningful "core tokens" from a topic phrase. A core
 * token is a substantive word or hyphenated compound that MUST be
 * represented in the taxonomy for the topic to be well-covered.
 *
 * Examples:
 *   "cell-free antibody engineering" → ["cell-free", "antibody", "engineering"]
 *   "liquid biopsy for early cancer detection" → ["liquid", "biopsy", "early", "cancer", "detection"]
 *   "3D spatial multiomics platform" → ["3d", "spatial", "multiomics", "platform"]
 *   "brain organoid electrophysiology" → ["brain", "organoid", "electrophysiology"]
 *
 * Hyphenated compounds (cell-free, high-throughput, in-vivo) are
 * preserved as one token — they're usually a defining lens that the
 * taxonomy must respect. Splitting them ("cell", "free") produces
 * garbage matches.
 *
 * Why deterministic extraction is needed: the taxonomy classifier is
 * generative and can produce a plausible-looking category set that
 * silently omits the query's defining modifier. A "cell-free antibody
 * engineering" topic can end up with a Production dimension of "CHO",
 * "E. coli", "Yeast", "HEK293" — every mammalian and microbial host
 * bucket but no "Cell-Free Expression" bucket, because the classifier
 * read the topic as generically about antibody engineering and dropped
 * the modifier. Surfacing the core tokens deterministically lets
 * downstream checks (see `evaluateScopeCollapse`) catch that miss
 * without depending on the classifier to notice its own omission.
 */
function topicCoreTokens(topic: string): string[] {
  return topic
    .toLowerCase()
    .split(/[\s,;/()]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !TOPIC_STOPWORDS.has(t))
}

/**
 * Extract the expanded keyword set the retrieval step actually used.
 *
 * The interpretation step (Claude) turns a user query like "cell-free
 * antibody engineering" into a keywordQuery of the form
 *   "cell-free antibody engineering | cell-free protein synthesis | CFPS | IVTT | ..."
 * — a `|`-separated list of synonyms and variants that broaden retrieval
 * beyond the literal user phrase.
 *
 * Returns lowercased, deduped tokens/phrases. Very short entries are
 * dropped (they'd match arbitrary substrings and inflate the on-topic
 * count).
 */
function parseExpandedKeywordQuery(keywordQuery: string | undefined): string[] {
  if (!keywordQuery) return []
  return Array.from(new Set(
    keywordQuery
      .split(/\||;|,/)
      .map((k) => k.trim().toLowerCase())
      .filter((k) => k.length >= MIN_KEYWORD_LENGTH)
  ))
}

/**
 * Compute the topic-relevance signal for the analyzed project sample.
 *
 * For each project, check whether title + abstract explicitly contains
 * at least one of the topic's core tokens OR any of the expanded
 * keywords from the interpretation step. Projects that do are
 * "on-topic"; those that don't are "adjacent" (matched by broader
 * semantic search but don't foreground the topic's vocabulary).
 *
 * Buckets the ratio into tier labels the White Space renderer uses to
 * decide whether to surface a "Sample Coverage Note" callout above the
 * dimension tables.
 *
 * Why check against the EXPANDED keyword set, not just the raw topic
 * tokens: for niche intersection topics, semantic retrieval can return
 * a sample dominated by projects that use synonym vocabulary rather
 * than the raw user phrase. A "cell-free antibody engineering" query
 * whose interpretation step expands to include CFPS, IVTT, in-vitro-
 * transcription-translation, PURE system, etc. will retrieve projects
 * titled with those synonyms — legitimately on-topic — but a check
 * against the raw phrase "cell-free" alone would score them off-topic
 * and produce wildly divergent on-topic ratios across otherwise
 * equivalent runs of the same query. Unioning the raw core tokens
 * with the interpretation's keywordQuery fixes that under-counting;
 * falls back to raw tokens only when no interpretation is available.
 */
export function computeTopicRelevanceSignal(
  topic: string,
  projects: ProjectItem[],
  expandedKeywordQuery?: string,
): TopicRelevanceSignal {
  const coreTokens = topicCoreTokens(topic)
  const expandedTokens = parseExpandedKeywordQuery(expandedKeywordQuery)
  // Union: prefer the expanded set when available. When no expansion
  // exists (portfolio reports, tests) fall back to raw tokens.
  const matchTokens = expandedTokens.length > 0
    ? Array.from(new Set([...coreTokens, ...expandedTokens]))
    : coreTokens
  const totalSample = projects.length
  if (totalSample === 0 || matchTokens.length === 0) {
    return {
      onTopicCount: 0,
      adjacentCount: 0,
      onTopicRatio: 0,
      tier: 'off-topic',
      coreTokens,
    }
  }
  let onTopicCount = 0
  for (const p of projects) {
    const text = `${p.title || ''} ${p.abstract || ''}`.toLowerCase()
    if (matchTokens.some((t) => text.includes(t))) onTopicCount++
  }
  const adjacentCount = totalSample - onTopicCount
  const onTopicRatio = totalSample > 0 ? onTopicCount / totalSample : 0
  let tier: TopicRelevanceSignal['tier']
  if (onTopicRatio >= 0.5) tier = 'strong'
  else if (onTopicRatio >= 0.2) tier = 'moderate'
  else if (onTopicRatio >= 0.05) tier = 'weak'
  else tier = 'off-topic'
  return { onTopicCount, adjacentCount, onTopicRatio, tier, coreTokens }
}

/**
 * Given the parsed dimensions and the topic's core tokens, return the
 * tokens that are NOT represented anywhere in the taxonomy.
 *
 * "Represented" = the token appears (case-insensitive) in at least one
 * category name, category keyword, or dimension name/description. This
 * is intentionally generous — we only flag a token as missing if the
 * taxonomy is entirely blind to it, not if it's under-emphasized.
 */
interface TaxonomyValidation {
  missing: string[]
  coveredCount: number
}
function validateTaxonomyCoverage(
  dimensions: Array<{ name: string; description: string; categories: Array<{ name: string; keywords: string[] }> }>,
  coreTokens: string[],
): TaxonomyValidation {
  // Build a searchable haystack from every string in the taxonomy.
  const haystackParts: string[] = []
  for (const dim of dimensions) {
    haystackParts.push(dim.name.toLowerCase())
    haystackParts.push(dim.description.toLowerCase())
    for (const cat of dim.categories) {
      haystackParts.push(cat.name.toLowerCase())
      for (const kw of cat.keywords) {
        haystackParts.push(kw.toLowerCase())
      }
    }
  }
  const haystack = haystackParts.join(' | ')

  const missing: string[] = []
  let covered = 0
  for (const token of coreTokens) {
    // Substring match so "cell-free" matches "cell-free expression",
    // "antibody" matches "antibody format", etc.
    if (haystack.includes(token)) {
      covered++
    } else {
      missing.push(token)
    }
  }
  return { missing, coveredCount: covered }
}

/**
 * Wrap inferCoverageDimensions with a validate + regenerate loop.
 *
 * If the first taxonomy misses one or more of the topic's core tokens,
 * re-invoke the taxonomy generator once with explicit feedback naming
 * the missing tokens. This attacks the class of failure where the LLM
 * generalizes past the topic's defining lens (cell-free, high-
 * throughput, in-vivo, single-cell, 3D-spatial, etc.).
 *
 * Bounded to MAX_ATTEMPTS to prevent infinite loops when a topic
 * genuinely has no category anchor (e.g., "AI" is too generic).
 */
const MAX_TAXONOMY_ATTEMPTS = 2

async function inferCoverageDimensionsWithSelfCheck(
  topic: string,
  projects: ProjectItem[],
  client: Anthropic,
  usageTracker: UsageTracker,
  expandedKeywordQuery?: string,
): Promise<{ dimensions: DimensionSchema[]; scope: TopicScope }> {
  const coreTokens = topicCoreTokens(topic)
  console.log(`[White Space] Topic core tokens: [${coreTokens.join(', ')}]`)

  let feedback = ''
  for (let attempt = 1; attempt <= MAX_TAXONOMY_ATTEMPTS; attempt++) {
    const result = await inferCoverageDimensions(topic, projects, client, usageTracker, feedback, expandedKeywordQuery)
    if (result.dimensions.length === 0) return result // upstream error, bail
    const validation = validateTaxonomyCoverage(result.dimensions, coreTokens)
    if (validation.missing.length === 0) {
      if (attempt > 1) {
        console.log(`[White Space] Taxonomy self-check passed on attempt ${attempt}. All ${validation.coveredCount} core tokens covered.`)
      }
      return result
    }
    console.warn(
      `[White Space] Taxonomy self-check FAILED on attempt ${attempt}/${MAX_TAXONOMY_ATTEMPTS}. ` +
      `Missing topic core token(s): [${validation.missing.join(', ')}]. ` +
      `${attempt < MAX_TAXONOMY_ATTEMPTS ? 'Regenerating with explicit feedback.' : 'Shipping best-effort taxonomy.'}`,
    )
    if (attempt < MAX_TAXONOMY_ATTEMPTS) {
      feedback = `**Your previous taxonomy for "${topic}" MISSED the following topic core tokens: [${validation.missing.join(', ')}].** These are the defining lens of the topic — a taxonomy that omits them cannot audit coverage of what the topic is about. Regenerate the taxonomy so at least one dimension has a category anchored on each missing token. For example, if the missing token is "cell-free", the Production/Manufacturing dimension needs a "Cell-Free Expression" category with keywords like "cell-free protein synthesis", "CFPS", "IVTT", "in vitro transcription translation", "PURE system", "S30 extract".`
    }
  }
  // Fallback — shouldn't reach here given the return inside the loop,
  // but satisfies the type checker and returns whatever the last
  // attempt produced.
  return await inferCoverageDimensions(topic, projects, client, usageTracker, feedback, expandedKeywordQuery)
}

// Threshold used to classify "sparse-in-topic" opportunities. If a
// category has <8% sample share AND the broader NIH portfolio has
// >5× the count, that's a candidate white space.
const SPARSE_SHARE_THRESHOLD = 0.08
const BROADER_TO_SAMPLE_RATIO_THRESHOLD = 5

interface DimensionSchema {
  name: string
  description: string
  categories: Array<{
    name: string
    keywords: string[]
  }>
}

/**
 * Topic scope for broader-NIH cross-reference. Broader-NIH counts used
 * to be raw keyword prevalence across the whole projects table — for
 * "machine learning" this yielded 1,700+ matches spanning ALL of NIH
 * biomedical research, and comparing that against 6 liquid-biopsy
 * projects was an apples-to-oranges category error (Fable 5 audit,
 * 2026-07-09). To make the comparison meaningful, we AND the keyword
 * search with a topic-scope filter: the broader-NIH search now only
 * counts projects that also match at least one topic-scope term.
 *
 * The LLM produces the scope terms during dimension inference — they
 * define the topic frame ("cancer", "tumor", "oncology" for a cancer
 * topic; "drug discovery", "small molecule", "screening" for a drug
 * discovery topic, etc.).
 */
interface TopicScope {
  scopeKeywords: string[]
  scopeLabel: string // e.g., "cancer research" for a cancer topic
}

/**
 * Word-boundary keyword match against pre-lowercased text.
 *
 * Multi-word phrases and hyphenated tokens use substring match (they're
 * already specific enough — "extracellular vesicle" or "ev-based" won't
 * accidentally match inside another word). Single-token keywords require
 * a word boundary on both sides so short acronyms like "ngs" or "cfdna"
 * don't hit substrings of unrelated words.
 *
 * Keywords shorter than MIN_KEYWORD_LENGTH are silently rejected —
 * they're always false-positive magnets.
 */
function matchesKeyword(loweredText: string, keyword: string): boolean {
  if (!keyword || keyword.length < MIN_KEYWORD_LENGTH) return false
  const hasSeparator = /[\s\-/]/.test(keyword)
  if (hasSeparator) {
    return loweredText.includes(keyword)
  }
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`\\b${escaped}\\b`)
  return re.test(loweredText)
}

/** Escape a keyword for use in a Postgres regex (~* operator). */
function escapeForPgRegex(kw: string): string {
  return kw.replace(/[.^$*+?()[\]{}|\\]/g, '\\$&')
}

/**
 * Attempt to fix a JSON string that was truncated by the LLM hitting
 * max_tokens mid-generation. Common truncation patterns:
 *   - Cut inside a string literal: '"lung can|<cut>'
 *   - Cut inside an array of keywords: '["a", "b", |<cut>'
 *   - Cut inside a category object: '{"name": "X", |<cut>'
 *   - Cut inside the dimensions array: '{"dimensions": [ {...}, {..|<cut>'
 *
 * Strategy: walk backwards from the end, trimming until we're at a
 * clean boundary (closing brace/bracket followed by comma or another
 * closer), then append whatever closing brackets we need to balance
 * the structure. Never perfect — we may lose the last dimension or
 * category — but produces valid JSON we can parse instead of nothing.
 */
function trySalvageTruncatedJson(str: string): string | null {
  if (!str || str.length < 100) return null
  // Trim any trailing garbage after the last comma-terminated element
  // in the outermost array/object we can find.
  const stack: string[] = []
  let inString = false
  let escaped = false
  let lastCleanCut = -1
  for (let i = 0; i < str.length; i++) {
    const c = str[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (c === '\\') {
      escaped = true
      continue
    }
    if (c === '"') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (c === '{' || c === '[') stack.push(c)
    else if (c === '}') {
      if (stack[stack.length - 1] === '{') stack.pop()
      if (stack.length === 1) lastCleanCut = i
    } else if (c === ']') {
      if (stack[stack.length - 1] === '[') stack.pop()
      if (stack.length === 1) lastCleanCut = i
    } else if (c === ',' && stack.length === 2) {
      // comma at depth 2 means "we just closed an item in the outer array"
      lastCleanCut = i
    }
  }
  if (lastCleanCut < 0) return null
  // Truncate to the last clean cut point.
  let candidate = str.slice(0, lastCleanCut + 1)
  // Remove trailing comma if present (invalid JSON before closing bracket).
  candidate = candidate.replace(/,\s*$/, '')
  // Rebuild the closing brackets from the stack we tracked.
  stack.length = 0
  inString = false
  escaped = false
  for (let i = 0; i < candidate.length; i++) {
    const c = candidate[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (c === '\\') {
      escaped = true
      continue
    }
    if (c === '"') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (c === '{' || c === '[') stack.push(c)
    else if (c === '}' && stack[stack.length - 1] === '{') stack.pop()
    else if (c === ']' && stack[stack.length - 1] === '[') stack.pop()
  }
  // Close remaining open brackets in reverse order.
  while (stack.length > 0) {
    const open = stack.pop()
    candidate += open === '{' ? '}' : ']'
  }
  return candidate
}

interface UsageTracker {
  inputTokens: number
  outputTokens: number
}

/**
 * Public entry point. Given the analyzed set of projects and the report
 * topic, produce a full WhiteSpaceAnalysis ready for rendering.
 */
export async function generateWhiteSpaceAnalysis(
  topic: string,
  projects: ProjectItem[],
  usageTracker: UsageTracker,
  persona: 'researcher' | 'investor' = 'researcher',
  // r53 Move 1a-fix: optional expansion of the topic. When present,
  // used as the on-topic match set for computeTopicRelevanceSignal
  // (see that function's rationale). Falls back to raw topic tokens
  // when not provided (portfolio reports, tests, older callers).
  expandedKeywordQuery?: string,
): Promise<WhiteSpaceAnalysis> {
  const totalProjects = projects.length
  const totalFunding = projects.reduce((sum, p) => sum + (p.total_cost || 0), 0)

  if (totalProjects === 0) {
    return emptyAnalysis()
  }

  const client = new Anthropic()

  // Compute the topic-relevance signal upfront (deterministic, cheap).
  // Used both by the narrator to reframe coverage findings and by the
  // renderer to decide whether to surface a "Sample Coverage Note"
  // callout. r53 Move 1a fix + 08-03 fix.
  const topicRelevance = computeTopicRelevanceSignal(topic, projects, expandedKeywordQuery)
  const expandedTokenCount = expandedKeywordQuery ? parseExpandedKeywordQuery(expandedKeywordQuery).length : 0
  console.log(
    `[White Space] Topic-relevance signal: ${topicRelevance.onTopicCount}/${totalProjects} on-topic ` +
    `(${(topicRelevance.onTopicRatio * 100).toFixed(1)}%), tier=${topicRelevance.tier}, ` +
    `raw core tokens=[${topicRelevance.coreTokens.join(', ')}]` +
    (expandedTokenCount > 0 ? ` + ${expandedTokenCount} expanded synonyms from interpretation` : ' (no interpretation expansion available)'),
  )

  // Step 1: topic-adaptive dimensions + topic scope for broader-NIH filtering.
  // Wrapped in a self-check + regenerate loop (r53 audit fix): if the
  // first taxonomy misses any of the topic's core tokens (e.g., taxonomy
  // for "cell-free antibody engineering" builds only cell-based
  // production categories), re-invoke once with explicit feedback
  // naming the missing tokens.
  //
  // r54 fix: also pass the interpretation.keywordQuery so the generator
  // knows what vocabulary the user's query was already expanded to
  // include and can distribute those synonyms to the right categories.
  const { dimensions: schema, scope } = await inferCoverageDimensionsWithSelfCheck(
    topic,
    projects,
    client,
    usageTracker,
    expandedKeywordQuery,
  )
  if (schema.length === 0) {
    return emptyAnalysis(totalProjects, totalFunding)
  }

  // Step 2: Haiku classifier per dimension (2026-09-21 ship). Reads
  // for inferential meaning ("Lutetium Therapy" → Lu-177 bucket, "PSMA
  // RPT" → radioligand therapy) instead of the strict-keyword match the
  // prior version used. Falls back to computeSampleCoverage per-dimension
  // on any Haiku failure so a partial outage never breaks report
  // generation. See the Step 2 classifier block above for the full
  // rationale and cost estimate (~$0.09 per report with prompt caching).
  const step2Results = await classifySampleViaHaiku(
    schema,
    projects,
    client,
    usageTracker,
  )

  // Step 2b: second-pass category expansion runs ONLY on dimensions
  // that used the deterministic fallback in Step 2. When Haiku ran
  // successfully, its inferential reading already captures the projects
  // an expansion pass would try to catch — running expansion after Haiku
  // would re-classify with keyword-only matching and OVERWRITE Haiku's
  // better semantic assignments (verified 2026-09-21: on the test report,
  // Step 2b took Targeting Vector from 65 matched → 32 matched when run
  // over Haiku output because its final keyword-match recount doesn't
  // know about Haiku's per-project decisions). Skipping expansion for
  // Haiku-classified dimensions preserves the lift.
  const haikuDims = step2Results.filter((r) => r.usedHaiku).map((r) => r.dimension)
  const fallbackDims = step2Results.filter((r) => !r.usedHaiku).map((r) => r.dimension)
  const expandedFallback = fallbackDims.length > 0
    ? await expandUnclassifiedCategories(
        topic,
        fallbackDims,
        projects,
        client,
        usageTracker,
      )
    : []
  const dimensionsRefined = [...haikuDims, ...expandedFallback]

  // Step 3: broader NIH cross-reference (deterministic keyword count
  // against the full projects table), scope-filtered to the topic frame
  // so we're comparing apples-to-apples (e.g., "metabolomics IN cancer
  // research" not "metabolomics anywhere in biomedicine").
  const dimensionsWithBroader = await addBroaderNihCounts(dimensionsRefined, scope)

  // Step 3b: compute the scope-universe count — the total number of
  // NIH projects matching the topic-scope filter, independent of any
  // category. Surfaces the base rate: a category count of 82 out of
  // ~4,000 scope-matching projects means something different than 82
  // out of 154K raw NIH projects, and readers should see the
  // denominator up front. See user feedback 2026-07-10 for the concern.
  const scopeUniverseCount = await countScopeUniverse(scope)

  // Step 4: algorithmic ranking of top opportunities before we ask the
  // LLM to interpret. Ranking is deterministic — the LLM cannot invent
  // an opportunity that wasn't identified from the data.
  const opportunities = rankOpportunities(dimensionsWithBroader, projects, totalProjects, scopeUniverseCount)

  // Step 5: LLM narrative for overview + per-dimension + per-opportunity.
  // Narrative is grounded in the fixed data structure — the LLM sees
  // the counts and is instructed to reference them, not invent them.
  const withNarrative = await narrateCoverage(
    topic,
    dimensionsWithBroader,
    opportunities,
    totalProjects,
    totalFunding,
    client,
    usageTracker,
    persona,
    topicRelevance,
  )

  return {
    overview: withNarrative.overview,
    scopeNote: buildScopeNote(scope.scopeLabel),
    dimensions: withNarrative.dimensions,
    topOpportunities: withNarrative.opportunities,
    totalProjects,
    totalFunding,
    strategicImplications: withNarrative.strategicImplications,
    broaderNihScopeLabel: scope.scopeLabel || undefined,
    scopeUniverseCount,
    topicRelevance,
  }
}

/**
 * Count the NIH projects matching just the topic-scope filter. This is
 * the denominator for every "Broader NIH" cell in the coverage tables.
 * Returns null when the scope filter is inactive or the query fails —
 * callers should render the number only when it's non-null.
 */
async function countScopeUniverse(scope: TopicScope): Promise<number | null> {
  const scopePatterns: string[] = []
  for (const kwRaw of scope.scopeKeywords) {
    const kw = kwRaw.replace(/,/g, ' ').trim()
    if (kw.length < MIN_KEYWORD_LENGTH) continue
    const escaped = escapeForPgRegex(kw)
    const hasSeparator = /[\s\-/]/.test(kw)
    const regex = hasSeparator ? escaped : `\\m${escaped}\\M`
    scopePatterns.push(`title.imatch.${regex}`)
  }
  if (scopePatterns.length === 0) return null
  try {
    // Apply the same rolling FY window the sample is bounded by. Sample side
    // is windowed via the projects agent; broader-NIH denominator must match
    // or the ratio compares two universes and manufactures opportunities.
    const { count, error } = await supabaseAdmin
      .from('projects')
      .select('*', { count: 'exact', head: true })
      .or(scopePatterns.join(','))
      .gte('fiscal_year', getMinFiscalYear())
    if (error) {
      console.warn('[White Space] Scope-universe count error:', JSON.stringify(error))
      return null
    }
    return count ?? null
  } catch (err) {
    console.warn('[White Space] Scope-universe count exception:', err)
    return null
  }
}

/**
 * Step 1 — ask the LLM to identify what dimensions make sense for THIS
 * topic. Different topics need different audit axes (cancer type +
 * biofluid for liquid biopsy; disease target + platform for organoids;
 * mechanism + assay for drug discovery).
 */
async function inferCoverageDimensions(
  topic: string,
  projects: ProjectItem[],
  client: Anthropic,
  usageTracker: UsageTracker,
  regenerationFeedback: string = '',
  expandedKeywordQuery?: string,
): Promise<{ dimensions: DimensionSchema[]; scope: TopicScope }> {
  // Send a sample of project titles for topic-flavor context.
  const titleSample = projects
    .slice(0, 25)
    .map((p, i) => `[${i + 1}] ${p.title || '(untitled)'}`)
    .join('\n')

  // If this is a retry after a self-check failure, prepend the explicit
  // feedback so the LLM sees exactly which tokens it must anchor on.
  const feedbackBlock = regenerationFeedback
    ? `## REGENERATION FEEDBACK (read this FIRST — this is your second attempt)\n\n${regenerationFeedback}\n\n---\n\n`
    : ''

  // r54 fix (2026-08-04): pass the interpretation.keywordQuery through
  // as authoritative synonym signal for the taxonomy generator. Prior
  // to this the interpretation was only used by retrieval + the on-
  // topic relevance check, but NOT by the taxonomy generator — so
  // category keyword lists were being built without awareness of the
  // vocabulary the user's query had already been expanded to include.
  // Result: for cell-free antibody engineering, the Cell-Free Expression
  // category shipped with correct keywords (CFPS/IVTT/PURE system) but
  // the OTHER categories weren't tuned to the topic's actual vocabulary
  // — leaving 65-85% unclassified rates that the LLM could have
  // pre-empted if it saw the interpretation.
  const expandedTokens = parseExpandedKeywordQuery(expandedKeywordQuery)
  const expansionBlock = expandedTokens.length > 0
    ? `## AUTHORITATIVE VOCABULARY EXPANSION FOR THIS TOPIC (use this)

The user's query "${topic}" was already expanded by our interpretation step to include the following synonym set. This is AUTHORITATIVE signal about what vocabulary the topic covers in real NIH-funded work — you MUST use these terms to anchor category keywords where they fit semantically. Terms in this expansion should NOT be left as assumed matches; each one should live inside the specific category it belongs to.

Expansion: [${expandedTokens.join(', ')}]

Concrete example: if the expansion contains "CFPS", "IVTT", "PURE system", "cell-free protein synthesis", these are exactly the keywords a "Cell-Free Expression" category needs — put them there. Don't force the LLM (or later keyword matching) to guess. Similarly if the expansion contains disease-specific terms, methodology-specific terms, or platform-specific terms, distribute them to the categories they actually describe.

Categories whose subject matter clearly falls under one of these expansion terms MUST include that term in their keyword list.

---

`
    : ''

  const prompt = `${feedbackBlock}${expansionBlock}You are designing a coverage-gap audit for a research intelligence report on:

  "${topic}"

Your task: identify exactly 5 coverage DIMENSIONS along which we can meaningfully audit what NIH-funded research covers vs. what's underrepresented within this topic scope. For each dimension, list 8-${MAX_CATEGORIES_PER_DIMENSION} CATEGORIES with keyword variants we'll use to match projects.

## TOPIC-DEFINING LENS — MANDATORY

The topic phrase itself is a signal. Every meaningful noun / adjective / hyphenated compound in the topic ("cell-free", "antibody", "engineering" in "cell-free antibody engineering") IS a lens the taxonomy MUST respect. Before finalizing, verify that every core term from the topic phrase appears as either a dimension focus OR a category anchor somewhere. If the topic contains a defining modifier (cell-free, single-cell, 3D, high-throughput, in-vivo, ex-vivo, MRD, MCED), at least one dimension MUST include a category built around that modifier.

Concrete example: for "cell-free antibody engineering", the Production/Manufacturing dimension MUST include a "Cell-Free Expression" category with keywords like "cell-free protein synthesis", "CFPS", "IVTT", "in vitro transcription translation", "PURE system", "S30 extract". A taxonomy that lists CHO, E. coli, yeast, HEK293 as the production categories without cell-free has failed — it ignored the topic's core lens.

Same rule for other compound topics:
- "single-cell transcriptomics" → the Methodology dimension needs a "Single-Cell" category, not just "Bulk RNA-seq" variants
- "3D spatial multiomics" → at least one dimension needs a "3D / Volumetric" category anchor
- "MRD detection in solid tumors" → the Assay dimension needs an MRD-specific category, not just "ctDNA generic"

## SAMPLE PROJECT TITLES from the analyzed set (for context on what this topic actually covers in the NIH-funded portfolio)
${titleSample}

## GUIDELINES

- Dimensions should be ORTHOGONAL and MEANINGFUL for THIS topic. Not generic — topic-appropriate.
  - For cancer detection topics: cancer type, biofluid/sample, analyte class, methodology, translational stage, population — pick 5.
  - For organoid topics: source cell type, target disease, platform architecture, application, readout — pick 5.
  - For drug discovery topics: target class, therapeutic modality, disease area, screening approach, development stage — pick 5.
- Categories within a dimension should be MUTUALLY EXCLUSIVE-ISH (a project might match 2, but not 6).
- BE EXHAUSTIVE within each dimension. Aim for 10-12 categories, not 5-6. If a dimension is "Cancer Type" for an oncology topic, include the full common set: Lung, Breast, Prostate, Colorectal, Pancreatic, Ovarian, Bladder, Head and Neck, Liver/Hepatocellular, Glioma/Brain, Lymphoma, Leukemia/Myeloma, Melanoma, Cervical, Endometrial, Kidney/Renal, Gastric — not just the top 5-8. Missing categories create false "unclassified" bins that hide real coverage.
- Categories should be SPECIFIC ENOUGH to reveal gaps. "Solid tumors" is too broad; "colorectal cancer", "pancreatic cancer", "gastric cancer" are useful.
- **CATEGORY NAMING — NO AMBIGUOUS "GENERAL" / "MULTI-X" / "OTHER" LABELS.** A category name must clearly describe what its keyword set actually catches, not sound like a superset. Bad name: "Non-plasma Biofluids (general / multi-fluid)" — reads to a reader as "all non-plasma work" (superset) when the keyword set only catches meta-framed cross-fluid studies. Good name: "Multi-Fluid Panel Studies" or "Cross-Fluid Meta-Framing." Similarly avoid "Cancer Type (general)," "Methodology (other)," or any name using the words "general," "generic," "misc," or "other" as the primary descriptor. If the category catches meta-framed work, name it after the meta-framing directly. If it truly is a "leftover" bucket you can't name specifically, DROP IT — leftover buckets don't produce actionable opportunities.

## KEYWORD RULES (critical for accurate counting)

- Provide 5-10 keyword variants per category. INCLUDE synonyms, common abbreviations, disease subtypes, and adjective/noun variants.
- MINIMUM keyword length: ${MIN_KEYWORD_LENGTH} characters. Never give a 2-character keyword like "ev" or "ai" — they match unrelated words ("level", "development", "brain") and inflate counts by 5x or more. Even for genuine 2-letter acronyms, use the expanded form or a 3+ char variant ("evs", "ev-based", "extracellular vesicle").
- Keywords are matched with WORD BOUNDARIES for single tokens, so include the FULL specific term. "cfdna" as a keyword will match "cfdna" or "cfDNA" but not "cell-free DNA" — include both variants explicitly.
- For hyphenated or multi-word keywords, they match as substrings — that's fine since they're already specific.
- AVOID overly-common words. "cancer" alone in a cancer-detection topic matches everything and reveals nothing.
- DO NOT rely on partial matches. If a category needs to catch "hepatocellular carcinoma" write out "hepatocellular", "hcc", "liver cancer", "hepatoma" as separate keywords — don't rely on "hep" matching all of them.

## TOPIC SCOPE (REQUIRED) — define the field boundary

Also return a "topicScope" object with:
- scopeKeywords: 10-16 keywords that define the OVERALL topic frame (not category-specific — topic-wide). These will be used to filter broader-NIH cross-reference queries. CRITICAL: NIH project titles for topic-relevant work often DON'T repeat the canonical topic word. A cancer cfDNA project might be titled "Circulating Cell-Free DNA as a Personalized Biomarker for Glioblastoma" — no "cancer" in the title, but clearly cancer-relevant. To capture these, include disease-name surrogates AND topic-adjacent methodology terms that co-appear in relevant titles.
- scopeLabel: 2-4 word human-readable label for the scope, used in report copy (e.g., "cancer research" for a cancer topic, "drug discovery" for a drug-discovery topic).

Scope keywords should be broad enough to include work in the general area but narrow enough to exclude clearly-unrelated research. Aim for 10-16 keywords covering: canonical topic terms, MAJOR disease-name surrogates (specific cancer types for a cancer topic; specific brain regions for a neuroscience topic), and topic-adjacent methodology terms that consistently appear in relevant titles.

For:
- "liquid biopsy for early cancer detection" → scopeKeywords: ["cancer", "tumor", "oncology", "neoplasm", "carcinoma", "malignant", "leukemia", "lymphoma", "melanoma", "sarcoma", "glioma", "adenoma", "liquid biopsy", "biomarker", "ctdna", "circulating tumor"], scopeLabel: "cancer research"
- "brain organoid electrophysiology" → scopeKeywords: ["organoid", "brain", "neural", "neuron", "cerebral", "cortical", "hippocampal", "cortex", "neurodevelopment", "synapse", "ipsc", "stem cell"], scopeLabel: "neural/organoid research"
- "monoclonal antibody production" → scopeKeywords: ["antibody", "antibodies", "immunoglobulin", "mab", "monoclonal", "igg", "biologics", "adc", "bispecific", "fc-region"], scopeLabel: "antibody research"

Use word-boundary-safe terms (≥${MIN_KEYWORD_LENGTH} chars).

## RESPONSE FORMAT — JSON only, no markdown code fences:

{
  "topicScope": {
    "scopeKeywords": ["cancer", "tumor", "oncology", "neoplasm"],
    "scopeLabel": "cancer research"
  },
  "dimensions": [
    {
      "name": "Cancer Type",
      "description": "Primary cancer target of the project",
      "categories": [
        { "name": "Lung", "keywords": ["lung cancer", "NSCLC", "SCLC", "lung tumor", "lung adenocarcinoma"] },
        { "name": "Pancreatic", "keywords": ["pancreatic cancer", "PDAC", "pancreatic ductal", "pancreatic adenocarcinoma"] }
      ]
    }
  ]
}`

  try {
    const response = await client.messages.create({
      model: MODEL,
      // 10000: r26 hit exactly the 6500 ceiling and truncated mid-array,
      // dropping the entire White Space section to empty. Once the LLM
      // is producing 6500 tokens the response is likely to be even
      // higher next time (Sonnet's outputs are variance-prone at scale).
      // Real headroom of 10K keeps the ceiling from being the limiting
      // factor. Sonnet still only generates what's needed.
      max_tokens: 10000,
      messages: [{ role: 'user', content: prompt }],
    }, {
      timeout: 90_000,
    })
    usageTracker.inputTokens += response.usage.input_tokens
    usageTracker.outputTokens += response.usage.output_tokens

    const text = response.content.find((c) => c.type === 'text')
    if (!text || text.type !== 'text') return { dimensions: [], scope: { scopeKeywords: [], scopeLabel: '' } }
    let raw = text.text.trim()
    if (raw.startsWith('```')) {
      raw = raw.replace(/```json?\n?/g, '').replace(/```$/g, '').trim()
    }
    const jsonMatch = raw.match(/\{[\s\S]*\}/)
    if (!jsonMatch) return { dimensions: [], scope: { scopeKeywords: [], scopeLabel: '' } }

    // Salvage parse — if the JSON is truncated (r26 hit exactly the
    // 6500 max_tokens cap and lost the entire section), extract what
    // we can via regex rather than dropping the whole result. Better
    // to render a partial White Space section than none at all.
    let parsed: {
      topicScope?: { scopeKeywords?: unknown; scopeLabel?: unknown }
      dimensions?: unknown[]
    } = {}
    try {
      parsed = JSON.parse(jsonMatch[0])
    } catch (parseErr) {
      console.warn('[White Space] Dimension JSON parse failed, attempting salvage:', parseErr)
      // Attempt to close the JSON by trimming trailing incomplete tokens
      // and appending closing brackets. Common truncation pattern: cut
      // inside a keyword string, inside a category object, or inside
      // the dimensions array.
      const salvaged = trySalvageTruncatedJson(jsonMatch[0])
      if (salvaged) {
        try {
          parsed = JSON.parse(salvaged)
          console.warn('[White Space] Salvage parse succeeded — some dimensions may be missing')
        } catch {
          console.warn('[White Space] Salvage attempt also failed')
        }
      }
    }
    if (!parsed || !Array.isArray(parsed.dimensions)) return { dimensions: [], scope: { scopeKeywords: [], scopeLabel: '' } }

    // Extract topic scope from LLM response, sanitize to min-length keywords
    const rawScope = parsed.topicScope as { scopeKeywords?: unknown; scopeLabel?: unknown } | undefined
    const scope: TopicScope = {
      scopeKeywords: Array.isArray(rawScope?.scopeKeywords)
        ? (rawScope.scopeKeywords as unknown[])
            .map((k) => (typeof k === 'string' ? k.trim().toLowerCase() : ''))
            .filter((k) => k.length >= MIN_KEYWORD_LENGTH)
        : [],
      scopeLabel: typeof rawScope?.scopeLabel === 'string' ? rawScope.scopeLabel.trim() : '',
    }

    // Sanitize — enforce keyword min-length here as a defensive filter
    // in case the LLM ignores the prompt instruction. Anything <3 chars
    // gets dropped, and we log the drops so we can tune the prompt.
    const droppedKeywords: string[] = []
    const dimensions = parsed.dimensions
      .slice(0, 5)
      .map((d: unknown) => {
        const dim = d as { name?: string; description?: string; categories?: unknown }
        return {
          name: (dim.name || '').trim(),
          description: (dim.description || '').trim(),
          categories: Array.isArray(dim.categories)
            ? dim.categories
                .slice(0, MAX_CATEGORIES_PER_DIMENSION)
                .map((c: unknown) => {
                  const cat = c as { name?: string; keywords?: unknown }
                  const raw = Array.isArray(cat.keywords)
                    ? cat.keywords
                        .map((k: unknown) => (typeof k === 'string' ? k.trim().toLowerCase() : ''))
                        .filter((k: string) => k.length > 0)
                    : []
                  const kept: string[] = []
                  for (const k of raw) {
                    if (k.length < MIN_KEYWORD_LENGTH) {
                      droppedKeywords.push(`${cat.name}:${k}`)
                    } else {
                      kept.push(k)
                    }
                  }
                  return {
                    name: (cat.name || '').trim(),
                    keywords: kept,
                  }
                })
                .filter((c: { name: string; keywords: string[] }) => c.name && c.keywords.length > 0)
            : [],
        }
      })
      .filter((d: DimensionSchema) => d.name && d.categories.length > 0)

    if (droppedKeywords.length > 0) {
      console.warn(
        `[White Space] Dropped ${droppedKeywords.length} too-short keywords:`,
        droppedKeywords.slice(0, 10).join(', '),
      )
    }
    return { dimensions, scope }
  } catch (err) {
    console.error('[White Space] Failed to infer dimensions:', err)
    return { dimensions: [], scope: { scopeKeywords: [], scopeLabel: '' } }
  }
}

// ------------------------------------------------------------------
// Step 2 classifier — Haiku pass with deterministic fallback.
//
// The prior deterministic-only Step 2 matched projects to categories via
// exact keyword substring hits. Empirically that recovers only the
// fraction of projects whose title/abstract commits to a specific
// vocabulary — for dimensions like Radionuclide, coverage sat at ~22%
// even though the true text-ceiling was ~44% (audited 2026-09-21 on
// report 7359b4bb, radioligand-prostate). The gap is projects using
// inferential language: "Lutetium Therapy" without the "-177" suffix,
// "PSMA RPT" implying radioligand work, "theranostic" implying
// isotope-based, and so on. Haiku can read those; keyword patterns
// can't.
//
// Design:
//   - One Haiku call per dimension (fires in parallel via Promise.all),
//     classifying every project in the sample against that dimension's
//     categories plus two escape hatches: "other" (dimension applies
//     but no listed category fits) and "out_of_scope" (dimension does
//     not apply to this project).
//   - generateStructured with a tool_use schema whose enum forces the
//     model to return only allowed category names — no invented buckets.
//   - Prompt-cached prefix: the fixed instructions + project list are
//     identical across all 5 dimension calls, so we mark them for cache
//     and pay the write once, then read four times.
//   - Deterministic fallback: if Haiku returns null (network / timeout
//     / schema violation), fall through to computeSampleCoverage for
//     that dimension only. Never lose a report to this pass.
//
// Cost (Haiku 4.5, 120 projects × 200-char abstracts, 5 dimensions):
//   ~$0.09 per report with prompt caching, ~$0.17 without.
// ------------------------------------------------------------------
const CLASSIFIER_MODEL = 'claude-haiku-4-5-20251001'
const CLASSIFIER_ABSTRACT_MAX_CHARS = 200
const CLASSIFIER_TIMEOUT_MS = 90_000
const CLASSIFIER_MAX_TOKENS = 4000
// Sentinel category values Haiku may return. Both are treated as
// "did not match a specific category" for downstream metrics.
const CAT_OTHER = 'other'
const CAT_OUT_OF_SCOPE = 'out_of_scope'

/**
 * Build the compact per-project payload the classifier reads. Uses
 * application_id as the identifier (short, unique, stable across the
 * report). Truncates abstract to CLASSIFIER_ABSTRACT_MAX_CHARS to keep
 * token cost proportional; 200 chars almost always includes the isotope
 * hint, targeting-vector cue, or scope signal.
 */
function formatProjectForClassifier(p: ProjectItem): string {
  const title = (p.title || '(untitled)').trim()
  const abstract = (p.abstract || '').replace(/\s+/g, ' ').trim()
  const snippet = abstract.length > CLASSIFIER_ABSTRACT_MAX_CHARS
    ? abstract.substring(0, CLASSIFIER_ABSTRACT_MAX_CHARS).trimEnd() + '…'
    : abstract || '(no abstract)'
  return `[${p.application_id}]\nTitle: ${title}\nAbstract: ${snippet}`
}

interface ClassifierAssignment {
  app_id: string
  category: string
}

// The fixed instruction prefix. Identical across all dimension calls
// within a report, so it gets marked cacheable — pay the ~1.25× write
// on the first dimension, pay ~0.1× reads on the remaining four.
const CLASSIFIER_SYSTEM_PROMPT = `You are classifying NIH-funded research projects for a coverage analysis. For each project you will be given a title and a short abstract snippet. You will assign each project to exactly one category from a supplied list, or to one of two sentinels:
- "other": The dimension applies to the project, but none of the specific listed categories fits (novel approach, edge case, unusual combination).
- "out_of_scope": The project's work does not discuss this dimension at all (for example, a targeting-vector chemistry project is out_of_scope for a Radionuclide dimension because it does not commit to a specific isotope).

CLASSIFICATION RULES:
1. Read for meaning, not just literal keyword presence. "PSMA RPT" implies radioligand therapy; "Lutetium Therapy" implies Lu-177 (the clinically-dominant lutetium isotope); "theranostic" implies isotope-based work.
2. When two specific categories overlap, choose the more specific one.
3. Use "out_of_scope" liberally. An isotope-agnostic targeting or delivery project genuinely does not fit any Radionuclide bucket — do not force it.
4. Use "other" only when the dimension DOES apply but no listed specific category fits.
5. Return an assignment for every project. Do not skip any. Every application_id from the input list must appear exactly once in the assignments array.`

/**
 * Run Haiku classification for ONE dimension. Returns null on failure
 * so callers can fall back to the deterministic matcher.
 *
 * Uses client.messages.create directly (not the generateStructured
 * helper) so we can place explicit cache_control markers on the fixed
 * prefix. Structure of the API call:
 *
 *   system:   CLASSIFIER_SYSTEM_PROMPT (cacheable, ~500 tokens)
 *   messages: [
 *     user: content blocks:
 *       - text (cacheable): the project list (~21K tokens per report,
 *         identical across all dimension calls within one report)
 *       - text (not cached): the dimension name + category list + ask
 *         (~1K tokens, varies per dimension)
 *   ]
 *
 * Cache write happens on the first dimension call (~1.25× base input
 * cost on ~21.5K tokens); cache reads on the remaining four (~0.1×
 * base cost on ~21.5K each). Cache TTL is 5 min (Anthropic default);
 * all 5 dimension calls fire within seconds via Promise.all, so the
 * cache is always warm.
 */
async function classifyDimensionViaHaiku(
  schema: DimensionSchema,
  projects: ProjectItem[],
  projectListText: string,
  client: Anthropic,
  usageTracker: UsageTracker,
): Promise<ClassifierAssignment[] | null> {
  const allowedCategories = [
    ...schema.categories.map((c) => c.name),
    CAT_OTHER,
    CAT_OUT_OF_SCOPE,
  ]

  // Categories are keyword-list-shaped in the DimensionSchema — the
  // Sonnet-generated names are usually descriptive on their own (e.g.
  // "Lutetium-177 (Beta Emitter)"). Include the top few keywords as a
  // hint so Haiku sees the vocabulary Sonnet had in mind.
  const categoryListText = schema.categories
    .map((c) => {
      const kwHint = c.keywords.slice(0, 4).join(', ')
      return `- ${c.name}${kwHint ? `  (indicative vocabulary: ${kwHint})` : ''}`
    })
    .join('\n')

  const perDimensionAsk = `DIMENSION: ${schema.name}
DEFINITION: ${schema.description}

CATEGORIES (pick exactly one per project):
${categoryListText}
- ${CAT_OTHER}
- ${CAT_OUT_OF_SCOPE}

Return one classification per project via the return_classifications tool.`

  // Category is a plain string (not enum) so this tool schema is
  // identical across every dimension call, letting Anthropic's prompt
  // cache actually match. If the enum were dimension-specific, every
  // request would have a different tool prefix and cache reads would
  // always miss (verified experimentally 2026-09-21). We enforce the
  // allowed-category list defensively in code below instead.
  const schemaJson = {
    type: 'object' as const,
    properties: {
      assignments: {
        type: 'array',
        description: 'One entry per project. Every project in the list must be assigned exactly one category.',
        items: {
          type: 'object',
          properties: {
            app_id: {
              type: 'string',
              description: 'The application_id in square brackets at the start of each project entry.',
            },
            category: {
              type: 'string',
              description: 'Exactly one category name from the allowed list shown in the user message.',
            },
          },
          required: ['app_id', 'category'],
        },
      },
    },
    required: ['assignments'],
  }

  let response
  try {
    response = await client.messages.create(
      {
        model: CLASSIFIER_MODEL,
        max_tokens: CLASSIFIER_MAX_TOKENS,
        system: [
          {
            type: 'text',
            text: CLASSIFIER_SYSTEM_PROMPT,
            cache_control: { type: 'ephemeral' },
          },
        ],
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `PROJECTS TO CLASSIFY:\n\n${projectListText}`,
                // Cache boundary: everything above this point is
                // identical across the report's 5 dimension calls, so
                // 4 of the 5 calls will get cache-read pricing on it.
                cache_control: { type: 'ephemeral' },
              },
              {
                type: 'text',
                text: perDimensionAsk,
              },
            ],
          },
        ],
        tools: [
          {
            name: 'return_classifications',
            // Generic description — same string across every dimension
            // call so the tool block doesn't invalidate the prompt cache.
            description: 'Return one category assignment per project, using the category names shown in the user message.',
            input_schema: schemaJson,
          },
        ],
        tool_choice: { type: 'tool', name: 'return_classifications' },
      },
      { timeout: CLASSIFIER_TIMEOUT_MS },
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn(
      `[White Space] Haiku classifier call failed for "${schema.name}": ${msg}. Falling back to keyword matcher.`,
    )
    return null
  }

  // Track usage. The Anthropic SDK returns cache metrics on the usage
  // object when caching is active; log them so we can verify caching
  // is working from prod logs.
  const usage = response.usage
  recordModelUsage(usageTracker, CLASSIFIER_MODEL, usage)
  const cacheWrite = (usage as unknown as { cache_creation_input_tokens?: number }).cache_creation_input_tokens ?? 0
  const cacheRead = (usage as unknown as { cache_read_input_tokens?: number }).cache_read_input_tokens ?? 0
  if (cacheWrite > 0 || cacheRead > 0) {
    console.log(
      `[White Space] Dimension "${schema.name}" cache tokens: write=${cacheWrite}, read=${cacheRead}`,
    )
  }

  const toolUse = response.content.find((c) => c.type === 'tool_use')
  if (!toolUse || toolUse.type !== 'tool_use') {
    console.warn(
      `[White Space] Haiku returned no tool_use block for "${schema.name}". Falling back.`,
    )
    return null
  }

  const input = toolUse.input as { assignments?: ClassifierAssignment[] }
  if (!input || !Array.isArray(input.assignments)) {
    console.warn(
      `[White Space] Haiku tool_use missing assignments array for "${schema.name}". Falling back.`,
    )
    return null
  }

  // Sanity-check: filter out assignments referencing app_ids not in the
  // input (Haiku hallucinated an ID) or categories not in the enum (the
  // SDK's schema validation should have rejected these already, but be
  // defensive).
  const validAppIds = new Set(projects.map((p) => p.application_id))
  const validCategories = new Set(allowedCategories)
  const clean = input.assignments.filter(
    (a) => a && validAppIds.has(a.app_id) && validCategories.has(a.category),
  )
  const dropped = input.assignments.length - clean.length
  if (dropped > 0) {
    console.warn(
      `[White Space] Dimension "${schema.name}": dropped ${dropped} malformed assignments`,
    )
  }
  return clean
}

/**
 * Aggregate a set of per-project assignments into a CoverageDimension
 * shape matching what the deterministic matcher produces. The returned
 * dimension's categories carry the same `keywords` from the schema so
 * downstream code (Step 2b expansion pass, broader-NIH cross-reference)
 * that reads `cat.keywords` keeps working unchanged.
 */
function aggregateAssignments(
  schema: DimensionSchema,
  projects: ProjectItem[],
  assignments: ClassifierAssignment[],
): CoverageDimension {
  const projectByAppId = new Map(projects.map((p) => [p.application_id, p]))
  // Group assignments by category. A project can appear at most once
  // in `assignments` (the classifier is single-label), so no need to
  // dedup here.
  const byCategory = new Map<string, ProjectItem[]>()
  for (const a of assignments) {
    const p = projectByAppId.get(a.app_id)
    if (!p) continue
    const arr = byCategory.get(a.category) ?? []
    arr.push(p)
    byCategory.set(a.category, arr)
  }

  const categories: CoverageCategory[] = schema.categories.map((cat) => {
    const matched = byCategory.get(cat.name) ?? []
    return {
      name: cat.name,
      keywords: cat.keywords,
      projectCount: matched.length,
      fundingTotal: matched.reduce((sum, p) => sum + (p.total_cost || 0), 0),
      broaderNihCount: 0, // filled in step 3
      projectExamples: matched
        .slice(0, 3)
        .map((p) => p.project_number || p.application_id)
        .filter((v): v is string => !!v),
    }
  })

  // A project matches the dimension if the classifier assigned it to
  // any specific category OR to "other". `out_of_scope` counts as
  // unclassified — the dimension does not apply.
  const matchedIds = new Set(
    assignments
      .filter((a) => a.category !== CAT_OUT_OF_SCOPE)
      .map((a) => a.app_id),
  )
  const totalMatched = matchedIds.size

  return {
    name: schema.name,
    description: schema.description,
    categories,
    totalMatched,
    totalUnclassified: projects.length - totalMatched,
    narrative: '', // filled in step 5
  }
}

/**
 * Result of the Haiku classifier for one dimension. Includes whether
 * this dimension used Haiku or fell back to the deterministic matcher
 * so downstream Step 2b can skip expansion for Haiku-classified
 * dimensions (see rationale in generateWhiteSpaceAnalysis).
 */
interface Step2Result {
  dimension: CoverageDimension
  usedHaiku: boolean
}

/**
 * Step 2 orchestrator — Haiku pass across every dimension.
 *
 * Fires the FIRST dimension sequentially and awaits its response before
 * launching the remaining dimensions in parallel. Reason: Anthropic's
 * prompt cache is populated by the first request that includes the
 * cached prefix. If we fire all 5 dimensions in Promise.all
 * simultaneously, all 5 requests race to write the same cache key and
 * end up paying the ~1.25× cache-write price on the shared 10K-token
 * project list five times over. Verified empirically 2026-09-21 —
 * initial parallel implementation showed cache_creation_input_tokens
 * ≈10K on every call and cache_read_input_tokens = 0 across the board.
 *
 * With the sequential-then-parallel pattern:
 *   - Call 1 pays the cache write (~10K tokens × $1.25/M = $0.013)
 *   - Calls 2-5 pay cache reads (~10K each × $0.10/M = $0.001 each)
 * Total prefix cost drops from ~$0.063 to ~$0.017.
 *
 * Falls back to computeSampleCoverage per-dimension on any Haiku
 * failure. usedHaiku flag on each result lets Step 2b know whether to
 * skip category expansion — Haiku's inferential reading already
 * captures the categories keyword-match misses.
 */
async function classifySampleViaHaiku(
  dimensionSchema: DimensionSchema[],
  projects: ProjectItem[],
  client: Anthropic,
  usageTracker: UsageTracker,
): Promise<Step2Result[]> {
  const projectListText = projects.map(formatProjectForClassifier).join('\n\n')

  const runOne = async (schema: DimensionSchema): Promise<Step2Result> => {
    try {
      const assignments = await classifyDimensionViaHaiku(
        schema,
        projects,
        projectListText,
        client,
        usageTracker,
      )
      if (assignments === null) {
        return { dimension: computeSampleCoverage(schema, projects), usedHaiku: false }
      }
      return { dimension: aggregateAssignments(schema, projects, assignments), usedHaiku: true }
    } catch (err) {
      console.warn(
        `[White Space] Haiku classifier threw for dimension "${schema.name}"; falling back:`,
        err,
      )
      return { dimension: computeSampleCoverage(schema, projects), usedHaiku: false }
    }
  }

  const started = Date.now()
  const [firstSchema, ...restSchemas] = dimensionSchema
  if (!firstSchema) return []

  // Sequential first call — populates the prompt cache with the project
  // list prefix. Subsequent parallel calls read from that cache.
  const firstResult = await runOne(firstSchema)
  const restResults = restSchemas.length > 0
    ? await Promise.all(restSchemas.map(runOne))
    : []
  const results = [firstResult, ...restResults]
  const elapsed = ((Date.now() - started) / 1000).toFixed(1)

  for (const { dimension: dim, usedHaiku } of results) {
    const rate = dim.totalMatched + dim.totalUnclassified > 0
      ? ((dim.totalMatched / (dim.totalMatched + dim.totalUnclassified)) * 100).toFixed(1)
      : '0.0'
    console.log(
      `[White Space] Step 2 (${usedHaiku ? 'Haiku' : 'fallback keyword'}) "${dim.name}": ${dim.totalMatched}/${dim.totalMatched + dim.totalUnclassified} classified (${rate}%)`,
    )
  }
  console.log(`[White Space] Step 2 total wall-time: ${elapsed}s across ${results.length} dimensions`)

  return results
}

/**
 * Step 2 (fallback) — deterministic keyword count against the analyzed
 * set. A project matches a category if ANY of the category's keywords
 * appears in the project's title or abstract (case-insensitive). A
 * project can match multiple categories — we treat that as multi-topical
 * reality.
 *
 * Retained as the safety net for classifySampleViaHaiku above. Do NOT
 * remove — this is the code path that runs when Haiku fails.
 */
function computeSampleCoverage(
  schema: DimensionSchema,
  projects: ProjectItem[],
): CoverageDimension {
  // Build searchable text once per project — lowercased title + abstract.
  const searchables = projects.map((p) => ({
    project: p,
    text: `${p.title || ''} ${p.abstract || ''}`.toLowerCase(),
  }))

  const categories: CoverageCategory[] = schema.categories.map((cat) => {
    const matched = searchables.filter((s) =>
      cat.keywords.some((kw) => matchesKeyword(s.text, kw)),
    )
    const projectCount = matched.length
    const fundingTotal = matched.reduce((sum, s) => sum + (s.project.total_cost || 0), 0)
    const projectExamples = matched
      .slice(0, 3)
      .map((s) => s.project.project_number || s.project.application_id)
      .filter((v): v is string => !!v)
    return {
      name: cat.name,
      keywords: cat.keywords,
      projectCount,
      fundingTotal,
      broaderNihCount: 0, // filled in step 3
      projectExamples,
    }
  })

  // Count projects that match at least one category (matched) vs. none
  // (unclassified — the "other" bucket for this dimension). A project
  // matches the dimension if it matches any category within it.
  const anyMatched = searchables.filter((s) =>
    schema.categories.some((cat) => cat.keywords.some((kw) => matchesKeyword(s.text, kw))),
  ).length

  return {
    name: schema.name,
    description: schema.description,
    categories,
    totalMatched: anyMatched,
    totalUnclassified: projects.length - anyMatched,
    narrative: '', // filled in step 5
  }
}

/**
 * Step 2b — second-pass category expansion.
 *
 * The initial LLM proposal often misses categories present in the data
 * (r18 audit showed "Cancer Type" had no Ovarian/Bladder/Glioma buckets
 * despite ~19 projects mentioning those in titles). We fix this by
 * showing the LLM the actual unclassified titles for each dimension
 * with a high unclassified rate and asking it to propose additional
 * categories. Adds ~1 LLM call per high-unclassified dimension (~$0.02).
 *
 * A dimension skips second-pass if its unclassified rate is below the
 * threshold — a lot of methodology projects genuinely don't state a
 * platform in title/abstract, and forcing categories on them would
 * introduce noise rather than signal.
 */
const SECOND_PASS_UNCLASSIFIED_THRESHOLD = 0.2 // 20%+

async function expandUnclassifiedCategories(
  topic: string,
  dimensions: CoverageDimension[],
  projects: ProjectItem[],
  client: Anthropic,
  usageTracker: UsageTracker,
): Promise<CoverageDimension[]> {
  // Kick off ALL second-pass LLM calls in parallel. The prior version
  // ran them sequentially in a for-loop — with 3-5 dimensions each
  // hitting a 30-60s LLM call, that alone could exceed the Vercel
  // 300s function budget and cause the report to hang silently.
  const secondPassPromises = dimensions.map(async (dim) => {
    const total = dim.totalMatched + dim.totalUnclassified
    const unclassifiedRate = total > 0 ? dim.totalUnclassified / total : 0
    if (
      unclassifiedRate < SECOND_PASS_UNCLASSIFIED_THRESHOLD ||
      dim.categories.length >= MAX_CATEGORIES_PER_DIMENSION
    ) {
      return { dim, proposals: [] as Array<{ name: string; keywords: string[] }> }
    }
    const unclassifiedProjects = projects.filter((p) => {
      const text = `${p.title || ''} ${p.abstract || ''}`.toLowerCase()
      return !dim.categories.some((c) => c.keywords.some((kw) => matchesKeyword(text, kw)))
    })
    if (unclassifiedProjects.length === 0) {
      return { dim, proposals: [] as Array<{ name: string; keywords: string[] }> }
    }
    const proposals = await proposeAdditionalCategories(
      topic,
      dim,
      unclassifiedProjects,
      client,
      usageTracker,
    )
    return { dim, proposals }
  })

  const secondPassResults = await Promise.all(secondPassPromises)

  const refined: CoverageDimension[] = []
  for (const { dim, proposals } of secondPassResults) {
    if (proposals.length === 0) {
      refined.push(dim)
      continue
    }

    // Compute coverage for each new category against ALL projects (not
    // just unclassified) — the LLM's proposed category might match some
    // already-classified projects too, and that's fine (a project can
    // belong to multiple categories).
    const merged: CoverageDimension = {
      ...dim,
      categories: [...dim.categories],
    }
    for (const newCat of proposals) {
      if (merged.categories.length >= MAX_CATEGORIES_PER_DIMENSION) break
      const matched = projects.filter((p) => {
        const text = `${p.title || ''} ${p.abstract || ''}`.toLowerCase()
        return newCat.keywords.some((kw) => matchesKeyword(text, kw))
      })
      if (matched.length === 0) continue // drop categories with no actual hits
      merged.categories.push({
        name: newCat.name,
        keywords: newCat.keywords,
        projectCount: matched.length,
        fundingTotal: matched.reduce((s, p) => s + (p.total_cost || 0), 0),
        broaderNihCount: 0, // filled in step 3
        projectExamples: matched
          .slice(0, 3)
          .map((p) => p.project_number || p.application_id)
          .filter((v): v is string => !!v),
      })
    }

    // Recompute dimension totals from the expanded category set.
    const searchables = projects.map((p) => ({
      project: p,
      text: `${p.title || ''} ${p.abstract || ''}`.toLowerCase(),
    }))
    const anyMatched = searchables.filter((s) =>
      merged.categories.some((cat) => cat.keywords.some((kw) => matchesKeyword(s.text, kw))),
    ).length
    merged.totalMatched = anyMatched
    merged.totalUnclassified = projects.length - anyMatched

    console.log(
      `[White Space] Second-pass for "${dim.name}": added ${merged.categories.length - dim.categories.length} categories, unclassified ${dim.totalUnclassified} → ${merged.totalUnclassified}`,
    )
    refined.push(merged)
  }

  return refined
}

async function proposeAdditionalCategories(
  topic: string,
  dim: CoverageDimension,
  unclassifiedProjects: ProjectItem[],
  client: Anthropic,
  usageTracker: UsageTracker,
): Promise<Array<{ name: string; keywords: string[] }>> {
  const titleSample = unclassifiedProjects
    .slice(0, 40)
    .map((p) => `- ${p.title || '(untitled)'}`)
    .join('\n')
  const existing = dim.categories.map((c) => c.name).join(', ')
  const slotsLeft = MAX_CATEGORIES_PER_DIMENSION - dim.categories.length

  const prompt = `We are auditing NIH-funded projects on "${topic}" along the coverage dimension:

  Dimension: ${dim.name} — ${dim.description}
  Existing categories in this dimension: ${existing}

The following ${unclassifiedProjects.length} projects did NOT match any existing category. Propose ADDITIONAL categories (max ${slotsLeft}) along the SAME dimension that would classify these unclassified projects.

## Unclassified project titles (up to 40 shown)
${titleSample}

## RULES
- New categories must be along the SAME dimension "${dim.name}".
- Do NOT duplicate any existing category (${existing}).
- Some projects may genuinely be platform/methods work with no specific ${dim.name} — that's OK; don't force categories on them.
- Each new category needs 4-8 keyword variants (synonyms, common abbreviations, disease subtypes).
- Every keyword MUST be at least ${MIN_KEYWORD_LENGTH} characters. Never propose "ev", "ai", or similar 2-char tokens — they match unrelated words and inflate counts.
- **NO SUPERSET-SOUNDING NAMES.** Do not use "general", "other", "misc", "generic", or "multi-X" as the primary descriptor in the category name. If the projects share a meta-framing (cross-fluid, multi-modality), name it directly: "Multi-Fluid Panel Studies" not "Non-plasma Biofluids (general)". If a leftover bucket has no coherent specific name, return no category for it.
- If the unclassified projects are genuinely dimension-agnostic (e.g., cfDNA biogenesis work for a Cancer Type dimension), return an empty categories array.

Return JSON only:
{
  "categories": [
    { "name": "Head and Neck", "keywords": ["head and neck cancer", "oropharyngeal", "hpv-associated", "hnsc"] }
  ]
}`

  try {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 2000,
      messages: [{ role: 'user', content: prompt }],
    }, {
      timeout: 90_000,
    })
    usageTracker.inputTokens += response.usage.input_tokens
    usageTracker.outputTokens += response.usage.output_tokens

    const text = response.content.find((c) => c.type === 'text')
    if (!text || text.type !== 'text') return []
    let raw = text.text.trim()
    if (raw.startsWith('```')) {
      raw = raw.replace(/```json?\n?/g, '').replace(/```$/g, '').trim()
    }
    const jsonMatch = raw.match(/\{[\s\S]*\}/)
    if (!jsonMatch) return []
    const parsed = JSON.parse(jsonMatch[0])
    if (!parsed || !Array.isArray(parsed.categories)) return []

    return parsed.categories
      .map((c: unknown) => {
        const cat = c as { name?: string; keywords?: unknown }
        return {
          name: (cat.name || '').trim(),
          keywords: Array.isArray(cat.keywords)
            ? cat.keywords
                .map((k: unknown) => (typeof k === 'string' ? k.trim().toLowerCase() : ''))
                .filter((k: string) => k.length >= MIN_KEYWORD_LENGTH)
            : [],
        }
      })
      .filter((c: { name: string; keywords: string[] }) => c.name && c.keywords.length > 0)
  } catch (err) {
    console.error('[White Space] Second-pass proposal failed:', err)
    return []
  }
}

/**
 * Step 3 — for each category, count matching projects across the FULL
 * projects table (not just the topic slice). Uses PostgREST OR filter
 * with word-boundary regex patterns on `title`. `\m` / `\M` are the
 * Postgres word-boundary markers (\m = start of word, \M = end).
 * Without those, a 3-char keyword like "hcc" matches inside "hccp",
 * "phccc" etc, and short tokens balloon into tens of thousands of
 * false hits.
 *
 * Titles only (not abstracts). abstract_text isn't trigram-indexed on
 * this database, so an ilike/regex against it silently statement-times-
 * out. Instead we lean on the LLM to produce comprehensive keyword
 * synonym sets — "cell-free DNA", "cfdna", "circulating cell-free DNA"
 * are all listed so we catch titles regardless of how the PI phrased it.
 *
 * This makes broader-NIH counts a CONSERVATIVE FLOOR (some abstracts
 * mention a concept the title omits). That's why the scope note frames
 * them as a floor rather than exact counts.
 */
async function addBroaderNihCounts(
  dimensions: CoverageDimension[],
  scope: TopicScope,
): Promise<CoverageDimension[]> {
  // Build the topic-scope OR filter once. The broader-NIH count for
  // each category will be constrained to projects whose title ALSO
  // matches at least one scope keyword. This fixes the audit finding
  // that "1,768 broader machine-learning projects" was raw keyword
  // prevalence across all of NIH — meaningless when comparing to a
  // narrow topical slice. Now the comparator is topically-filtered.
  //
  // If no scope keywords were produced (edge case), fall back to
  // unfiltered search and mark counts as unscoped so the render
  // can label them differently.
  const scopePatterns: string[] = []
  for (const kwRaw of scope.scopeKeywords) {
    const kw = kwRaw.replace(/,/g, ' ').trim()
    if (kw.length < MIN_KEYWORD_LENGTH) continue
    const escaped = escapeForPgRegex(kw)
    const hasSeparator = /[\s\-/]/.test(kw)
    const regex = hasSeparator ? escaped : `\\m${escaped}\\M`
    scopePatterns.push(`title.imatch.${regex}`)
  }
  const scopeIsActive = scopePatterns.length > 0

  const workItems: Array<{ cat: CoverageCategory; patterns: string[] }> = []
  const overflow: CoverageCategory[] = []
  for (const dim of dimensions) {
    for (const cat of dim.categories) {
      if (workItems.length >= MAX_BROADER_QUERIES) {
        overflow.push(cat)
        continue
      }
      const patterns: string[] = []
      for (const kwRaw of cat.keywords) {
        const kw = kwRaw.replace(/,/g, ' ').trim()
        if (kw.length < MIN_KEYWORD_LENGTH) continue
        const escaped = escapeForPgRegex(kw)
        const hasSeparator = /[\s\-/]/.test(kw)
        const regex = hasSeparator ? escaped : `\\m${escaped}\\M`
        patterns.push(`title.imatch.${regex}`)
      }
      if (patterns.length === 0) {
        cat.broaderNihCount = 0
        continue
      }
      workItems.push({ cat, patterns })
    }
  }
  for (const cat of overflow) cat.broaderNihCount = -1

  // Fire all count queries in parallel. Each query ANDs the category's
  // keyword OR-filter with the topic-scope OR-filter — PostgREST chains
  // multiple .or() calls with AND semantics. Also windowed by the rolling
  // FY floor to match the sample side (see ../fiscal-year.ts).
  const minFiscalYear = getMinFiscalYear()
  await Promise.all(
    workItems.map(async ({ cat, patterns }) => {
      try {
        let query = supabaseAdmin
          .from('projects')
          .select('*', { count: 'exact', head: true })
          .or(patterns.join(','))
          .gte('fiscal_year', minFiscalYear)
        if (scopeIsActive) {
          query = query.or(scopePatterns.join(','))
        }
        const { count, error } = await query
        if (error) {
          console.warn(
            `[White Space] Broader count error for ${cat.name}:`,
            JSON.stringify(error),
          )
          cat.broaderNihCount = 0
        } else {
          cat.broaderNihCount = count ?? 0
        }
      } catch (err) {
        console.warn(`[White Space] Broader count exception for ${cat.name}:`, err)
        cat.broaderNihCount = 0
      }
    }),
  )

  return dimensions
}

/**
 * Step 4 — deterministic ranking of opportunities.
 *
 * A category qualifies as an "opportunity" if it meets one of these
 * rule-based signals. The LLM writes rationale for the top 5, but
 * cannot invent opportunities not surfaced by these rules.
 */
/**
 * Count how many sample projects literally mention a category — by its
 * display name or any of its keywords — in title+abstract.
 *
 * This reconciles a computed projectCount===0 against the project set the
 * report actually retrieved. Project inclusion is embedding-driven
 * (semantic), while category scoring runs through a Haiku/keyword path;
 * the two can disagree. When they do, a category can read as having zero
 * sample projects even though a project the report lists plainly uses it
 * (e.g. an iPSC-based organoid project classified under a different cell
 * source). Shipping "absent-in-topic" in that state contradicts the
 * report's own project list and reads as a classifier artifact in
 * diligence. A single literal match is enough to prove the category is
 * NOT absent.
 */
function literalSampleMatchCount(
  cat: CoverageCategory,
  searchables: string[],
): number {
  const terms = [cat.name, ...cat.keywords]
    .map((t) => t.toLowerCase())
    .filter((t) => t.length >= MIN_KEYWORD_LENGTH)
  if (terms.length === 0) return 0
  let n = 0
  for (const text of searchables) {
    if (terms.some((t) => matchesKeyword(text, t))) n++
  }
  return n
}

function rankOpportunities(
  dimensions: CoverageDimension[],
  projects: ProjectItem[],
  totalProjects: number,
  scopeUniverseCount: number | null,
): WhiteSpaceOpportunity[] {
  const candidates: WhiteSpaceOpportunity[] = []

  // Lowercased title+abstract per project, built once, for the
  // absent-in-topic reconciliation guard below.
  const searchables = projects.map(
    (p) => `${p.title || ''} ${p.abstract || ''}`.toLowerCase(),
  )

  // BASE-RATE NORMALIZATION (r31 audit fix). Prior logic compared raw
  // counts: broader_count / sample_count >= 5 flagged a gap. That's
  // wrong when the two universes are different sizes. If sample=122
  // and scope-universe=1,026 (8.4x ratio), then a category showing 39
  // broader vs 4 sample looks like "10x more broader" but is actually
  // 3.8% broader-share vs 3.3% sample-share — parity, not a gap.
  //
  // Correct signal: compare SHARES.
  //   sampleShare = cat.sampleCount / totalProjects
  //   broaderShare = cat.broaderCount / scopeUniverseCount
  //   Gap exists when broaderShare / sampleShare >= SHARE_RATIO_THRESHOLD.
  //
  // When scopeUniverseCount isn't available, we can't normalize, so we
  // fall back to raw ratio but flag lower-confidence.
  const SHARE_RATIO_THRESHOLD = 2 // broader-share must be >= 2x sample-share
  const MIN_BROADER_SHARE = 0.02 // broader-share >= 2% to be meaningful
  const canNormalize = typeof scopeUniverseCount === 'number' && scopeUniverseCount > 0

  for (const dim of dimensions) {
    for (const cat of dim.categories) {
      const broaderCount = cat.broaderNihCount
      const broaderShare = canNormalize && broaderCount > 0 ? broaderCount / scopeUniverseCount! : 0

      // Effective sample count/share. Starts from the computed count, but
      // the absent-in-topic reconciliation below may raise it off zero
      // when the retrieved sample literally contains the category. It is
      // only ever raised, never lowered, so this cannot suppress a real
      // gap — it only prevents a provably-false "absent" claim.
      let effectiveCount = cat.projectCount
      let effectiveShare = totalProjects > 0 ? effectiveCount / totalProjects : 0

      let signal: WhiteSpaceOpportunity['gapSignal'] | null = null

      // Hard floor: broader-NIH < 30 disqualifies from ranked list.
      if (broaderCount < 30 && broaderCount !== -1) continue

      // Reconcile an apparent absence against the actual project sample
      // before trusting it. See literalSampleMatchCount for why the two
      // can disagree.
      if (cat.projectCount === 0) {
        const literal = literalSampleMatchCount(cat, searchables)
        if (literal > 0) {
          console.warn(
            `[White Space] Reconciliation: "${dim.name} / ${cat.name}" ` +
            `scored 0 but ${literal} retrieved project(s) literally match — ` +
            `suppressing absent-in-topic (scoring artifact, not a true absence).`,
          )
          effectiveCount = literal
          effectiveShare = totalProjects > 0 ? literal / totalProjects : 0
        }
      }

      if (canNormalize) {
        // Share-normalized signals — the correct math.
        // absent-in-topic: 0 sample projects but broader-share is
        // meaningful (>=2% of the scope universe). effectiveCount (not the
        // raw count) gates this so a reconciled category can't be called
        // absent.
        if (effectiveCount === 0 && broaderShare >= MIN_BROADER_SHARE) {
          signal = 'absent-in-topic'
        }
        // sample-under-broader: sample-share materially below broader-
        // share. broaderShare must be at least MIN_BROADER_SHARE AND
        // broaderShare / sampleShare must exceed the threshold. This is
        // the ONLY correct way to identify underrepresentation. A
        // reconciled category (effectiveCount raised off zero) falls
        // through to here and can still surface as underrepresented.
        else if (
          broaderShare >= MIN_BROADER_SHARE &&
          effectiveShare > 0 &&
          broaderShare / effectiveShare >= SHARE_RATIO_THRESHOLD
        ) {
          signal = 'sample-under-broader'
        }
        // sparse-in-topic path removed. Being sparse in the topic slice
        // is NOT by itself a gap — it might just be a sparse category
        // in the field. A true gap requires broader-share to exceed
        // sample-share, which is the sample-under-broader path.
      } else {
        // Fallback for when scope filter isn't available (rare edge
        // case). Use the old raw-ratio logic but this branch is
        // unlikely to fire in production.
        const BROADER_FLOOR = 30
        if (effectiveCount === 0 && broaderCount >= BROADER_FLOOR) {
          signal = 'absent-in-topic'
        } else if (
          effectiveShare < SPARSE_SHARE_THRESHOLD &&
          broaderCount >= BROADER_FLOOR &&
          broaderCount / Math.max(effectiveCount, 1) >= BROADER_TO_SAMPLE_RATIO_THRESHOLD
        ) {
          signal = 'sample-under-broader'
        }
      }

      if (signal) {
        candidates.push({
          dimensionName: dim.name,
          categoryName: cat.name,
          sampleCount: effectiveCount,
          sampleShare: effectiveShare,
          broaderNihCount: broaderCount,
          gapSignal: signal,
          rationale: '', // filled in step 5
        })
      }
    }
  }

  // Sort by share-normalized signal strength when possible.
  candidates.sort((a, b) => {
    const priority = (s: WhiteSpaceOpportunity['gapSignal']) =>
      s === 'absent-in-topic' ? 3 : s === 'sample-under-broader' ? 2 : 1
    const pDiff = priority(b.gapSignal) - priority(a.gapSignal)
    if (pDiff !== 0) return pDiff
    if (canNormalize) {
      const shareRatioA =
        a.broaderNihCount / scopeUniverseCount! / Math.max(a.sampleShare, 1e-6)
      const shareRatioB =
        b.broaderNihCount / scopeUniverseCount! / Math.max(b.sampleShare, 1e-6)
      if (shareRatioA !== shareRatioB) return shareRatioB - shareRatioA
    } else {
      const ratioA = a.broaderNihCount / Math.max(a.sampleCount, 1)
      const ratioB = b.broaderNihCount / Math.max(b.sampleCount, 1)
      if (ratioA !== ratioB) return ratioB - ratioA
    }
    return b.broaderNihCount - a.broaderNihCount
  })

  return candidates.slice(0, 5)
}

/**
 * Step 5 — LLM narrates around the fixed data. It receives the exact
 * counts and is instructed to reference them. It cannot invent new
 * counts or categories — the data structure is passed back verbatim
 * except for the narrative fields.
 */
async function narrateCoverage(
  topic: string,
  dimensions: CoverageDimension[],
  opportunities: WhiteSpaceOpportunity[],
  totalProjects: number,
  totalFunding: number,
  client: Anthropic,
  usageTracker: UsageTracker,
  persona: 'researcher' | 'investor',
  topicRelevance: TopicRelevanceSignal,
): Promise<{
  overview: string
  dimensions: CoverageDimension[]
  opportunities: WhiteSpaceOpportunity[]
  strategicImplications?: string
}> {
  const dimensionSummaries = dimensions
    .map((dim) => {
      const catRows = dim.categories
        .map((c) => {
          const share = totalProjects > 0 ? (c.projectCount / totalProjects) * 100 : 0
          return `  - ${c.name}: ${c.projectCount} project${c.projectCount === 1 ? '' : 's'} (${share.toFixed(1)}% of sample), $${(c.fundingTotal / 1_000_000).toFixed(1)}M, broader NIH: ${c.broaderNihCount === -1 ? 'n/a' : c.broaderNihCount}`
        })
        .join('\n')
      return `### ${dim.name} (${dim.description})
Matched: ${dim.totalMatched} of ${totalProjects} projects. Unclassified: ${dim.totalUnclassified}.
${catRows}`
    })
    .join('\n\n')

  const opportunitySummaries = opportunities
    .map((op, i) => {
      return `${i + 1}. ${op.categoryName} (${op.dimensionName})
   sample: ${op.sampleCount} projects (${(op.sampleShare * 100).toFixed(1)}%)
   broader NIH: ${op.broaderNihCount}
   signal: ${op.gapSignal}`
    })
    .join('\n\n')

  // Build a tier-appropriate framing block that pre-loads the narrator
  // with the honest read on sample composition. When tier is weak/off-
  // topic, the coverage numbers are dominated by adjacent-topic noise
  // and the narrator must reframe accordingly (not pretend the low
  // matches are a taxonomy failure).
  const tr = topicRelevance
  const topicRelevanceBlock = `## TOPIC-RELEVANCE OF THE ANALYZED SAMPLE (READ FIRST)

Deterministic check: ${tr.onTopicCount} of ${totalProjects} projects (${(tr.onTopicRatio * 100).toFixed(1)}%) explicitly mention at least one of the topic's core tokens [${tr.coreTokens.join(', ')}] in their title or abstract. The remaining ${tr.adjacentCount} are ADJACENT — matched by broader semantic retrieval but don't foreground the topic's core vocabulary.

Sample-composition tier: **${tr.tier}**.

${tr.tier === 'off-topic' ? `
**CRITICAL — off-topic sample (${(tr.onTopicRatio * 100).toFixed(1)}% on-topic).** The semantic retrieval returned a sample dominated by adjacent work. High unclassified rates in the dimension tables are NOT taxonomy failures — they reflect the sample being off the topic's core lens. Your overview MUST open by acknowledging this: something like "Only ${tr.onTopicCount} of ${totalProjects} projects in this NIH-linked sample explicitly foreground [topic core lens]. The remaining ${tr.adjacentCount} are adjacent work in the broader [scope] field, retrieved because the semantic search matched conceptually related projects. Read the dimension coverage below as a picture of the ADJACENT field — the topic itself appears to be sparsely represented in current NIH-funded work, which is itself a finding." Do not narrate high unclassified rates as if they were a data quality problem. Do not invent gap opportunities within the topic that the sample can't support.
` : tr.tier === 'weak' ? `
**Weak sample match (${(tr.onTopicRatio * 100).toFixed(1)}% on-topic).** Most of the sample is adjacent work. Your overview MUST acknowledge this in the first two sentences: reader needs to know upfront that the coverage picture is heavily shaped by adjacent projects rather than direct topic matches. Frame the dimension narratives with appropriate humility ("of the ${tr.onTopicCount} on-topic projects" when a claim is specific to on-topic work vs "across the ${totalProjects}-project adjacent-plus-on-topic sample" when the claim spans both).
` : tr.tier === 'moderate' ? `
Moderate sample match (${(tr.onTopicRatio * 100).toFixed(1)}% on-topic). A meaningful minority of projects are adjacent. Note this briefly in the overview so the reader can calibrate ("of the ${totalProjects}-project sample, ${tr.onTopicCount} explicitly foreground the topic; the remainder are adjacent"). No need to reframe every dimension.
` : `
Strong sample match (${(tr.onTopicRatio * 100).toFixed(1)}% on-topic). No reframing needed — the sample is genuinely on-topic and standard coverage narration applies.
`}

## SCOPE
- ${totalProjects} projects analyzed, $${(totalFunding / 1_000_000).toFixed(1)}M in NIH funding
- "Broader NIH" counts reflect NIH RePORTER matches on project title only (not abstracts) — a conservative floor. Actual broader NIH activity may be higher.`

  const prompt = `You are writing the White Space Analysis section for an intelligence report on:

  "${topic}"

The COVERAGE DATA below was computed deterministically from the actual project titles and abstracts in the analyzed sample. These numbers are FACTS — reference them exactly, do NOT round or approximate in ways that change the story, and do NOT invent counts that aren't shown.

${topicRelevanceBlock}

## COVERAGE DATA
${dimensionSummaries}

## RANKED WHITE SPACE OPPORTUNITIES
${opportunitySummaries || '(no strong opportunities identified from the data)'}

## YOUR TASK

Write narrative text that will be paired with the numbers above. Return JSON only.

For the OVERVIEW field: 3-4 sentences that:
- Frame the coverage picture across the ${dimensions.length} dimensions (what's densely funded, what's thin).
- Reference specific numbers (e.g., "45 of ${totalProjects} projects target lung cancer while pancreatic appears in 10").
- Acknowledge the NIH RePORTER scope — this is publicly-searchable federal funding, the largest portion of non-dilutive US biomedical grants, but not the full R&D universe (private industry, international, non-NIH federal are excluded).
- MUST END WITH a Confidence+Evidence tag: '**Confidence: High/Medium/Low** - Evidence: [total projects, dimension count, any notable data-quality caveats]'.

For each DIMENSION's narrative field: 2-3 sentences interpreting THAT dimension's distribution. Call out concentration (top category share), meaningful clusters, and any striking absences. Reference actual category counts from the data. MUST END WITH a Confidence+Evidence tag ('**Confidence: High/Medium/Low** - Evidence: [category counts, top concentration ratio]').

**TAXONOMY LABEL REQUIRED (Dimension 7).** Whenever you cite a project count or share in this narrative, you MUST name the dimension explicitly - the reader has to be able to tell which taxonomy your count comes from. Example: "48 projects (39.0%)" alone is ambiguous - could be a funding-category count from the Executive Summary or an analyte-class count from this dimension. WRITE INSTEAD: "48 projects (39.0%) in the [Dimension Name] dimension" or "48 projects in this dimension (39.0% of the sample)". The dimension name is the header of the section you're writing narrative for (e.g., "Analyte Class dimension", "Cancer Type dimension", "Detection Methodology dimension"). Every count must be attributable to its taxonomy source. This rule holds for share ratios ("2.5x sample-share") as well as absolute counts.

**CRITICAL — Do NOT draw underrepresentation or "gap" conclusions from broader-NIH counts below 30.** A category with (sample=0, broaderNIH=7) is too sparse to distinguish a real gap from vocabulary drift or keyword-matching noise. If you MUST mention such a category in the dimension narrative, describe the raw counts only ("population disparities appears in 0 projects with 7 broader NIH matches, too sparse to draw a coverage conclusion") — do NOT write "underrepresented", "gap", or "opportunity" for those rows. The Coverage Gap Signals list is where opportunity-language belongs, and it applies its own >=30 floor. This constraint applies to strategicImplications TOO - do not surface sub-30 categories as "strongest differentiation opportunities" or "least-covered intersections." Only the ranked opportunities passed to you in the RANKED WHITE SPACE OPPORTUNITIES section are eligible for that framing.

**CRITICAL — NEVER SUM NON-EXCLUSIVE CATEGORY COUNTS.** Rows within a dimension are non-exclusive: a project can appear in multiple categories. If category A has 31 projects and category B has 23, you MUST NOT write "A and B collectively represent 54 projects" or "collectively 44% of the sample" - those projects overlap, so 31+23 double-counts. Similarly, do NOT compute "top 3 categories hold N/M matched projects" where N is a sum across categories - it's arithmetically wrong. Rules:
- To describe "how much of the sample" a category represents, cite ONE category's count and its share (e.g. "cfDNA/ctDNA appears in 31 of ${totalProjects} projects, 25.2%").
- To describe multiple leading categories, cite each separately ("cfDNA at 25.2%, methylation at 18.7%, EV proteomics at 16.3% - rows overlap").
- Never write "collectively represent X% of the sample" from a sum of non-exclusive row counts. This is the single most common statistical mistake in coverage narratives and readers spot it immediately.

**KEYWORD-ARTIFACT WATCH.** If any single category in a dimension has a broader-NIH count that is more than 10x the median broader-NIH count of other categories in the SAME dimension, flag it in your narrative as a likely keyword-matching artifact (e.g., generic terms like "methylation" or "exosome" match across all of cancer biology). Write something like "the broader NIH count of X for this category is anomalous relative to peer categories in this dimension and likely reflects generic keyword prevalence rather than topic-specific activity — treat as directional only." Do NOT anchor coverage conclusions on these outlier counts.

For each OPPORTUNITY's rationale field: 2-3 sentences answering "why might this white space matter." Consider:
- If sample count is zero or near-zero but broader NIH count is substantial: the topic slice has a gap that the broader research community is exploring — potential opportunity to bring adjacent methodology.
- If sample count is nonzero but small: underserved within the topic focus specifically.
- Reference actual counts. Do not overstate — say "underrepresented" not "abandoned."
- MUST END WITH a Confidence+Evidence tag ('**Confidence: High/Medium/Low** - Evidence: [sample count vs broader count, ratio]'). At low sample counts (<=2), confidence must be Low.

**CRITICAL: Share-normalized language, not raw count ratios.** The gap is identified by comparing SHARES (sample-share of the ${totalProjects}-project sample vs broader-share of the scope universe), NOT by raw count ratios. A category showing "broader=39 vs sample=4" is NOT "10x more activity in the broader community" - if the scope universe is 8x the sample size, that ratio is basically parity. The rendered signal card shows the share ratio (e.g. "broader-share is 2.3x sample-share"). Your rationale MUST refer to shares or the share ratio, not to raw count multiples. WRONG: "10x more broader activity". RIGHT: "broader-share (X% of Y-project scope) is 2.3x sample-share (Z% of ${totalProjects}), suggesting the topic slice has less representation than the broader scope would predict."

FORMATTING: Do NOT use em dashes (—). Use regular hyphens or rewrite sentences.
BANNED FIELD-LEVEL ABSOLUTES: Do not use "clear gap", "clear methodological gap", "clear point-of-care gap", "clear [any word] gap", "a clear gap exists", "structural underfunding", "structurally underfunded", "will pressure/force/drive/require/shift/increase/accelerate" (any bare future-tense absolute). Rewrite as "within the analyzed sample, X is sparse" or "is likely to Y".
BANNED AI-TELL PHRASES: Do not use "inflection point", "step-change", "poised to", "underscores", "landscape reveals", "perhaps most critically", or the "genuine [noun]" pattern (any construction where "genuine" modifies a claim-noun — e.g. "genuine opportunity", "genuine gap", "genuine bottleneck", "genuine differentiation"). Say what the thing IS, not that it is "genuine".

DESCRIPTIVE vs PRESCRIPTIVE — critical rule for narrative + strategicImplications fields:
- Naming institutions is FINE when describing factual concentration ("methylation work concentrates at UCLA, Johns Hopkins, Stanford").
- Naming institutions is NOT FINE when prescribing action toward them ("engage with UCLA researchers", "the Johns Hopkins cluster is an obvious collaboration target"). Rewrite as pattern-level observations.
- Do NOT name individual PIs by name in any narrative or rationale field. PI-level detail belongs in the Key Researchers table, not the narrative.

STRATEGIC IMPLICATIONS (REQUIRED):
Produce a persona-appropriate strategicImplications paragraph tied EXCLUSIVELY to the RANKED WHITE SPACE OPPORTUNITIES listed above. Reader persona is: **${persona}**.

**CRITICAL: RANKED-ONLY.** strategicImplications may ONLY reference categories that appear in the RANKED WHITE SPACE OPPORTUNITIES list at the top of this prompt. Categories from the COVERAGE DATA that are NOT in the ranked list are ineligible - do NOT surface them as "R21 anchors", "strongest differentiation opportunities", "least-covered intersections", or any opportunity framing. If the ranked list is empty or has fewer than 3 items, you may say "the sample does not surface strong quantitative gap signals; strategic implications are limited" - do NOT invent opportunities from sub-30 broader-NIH categories.

- Researcher persona: frame around grant strategy. "For a researcher writing an R01 or SBIR in this space, the strongest differentiation opportunities are..." Reference specific opportunity names and counts FROM THE RANKED LIST. Mention concrete grant mechanisms where relevant (R01, R21, U01, SBIR/STTR). Speak to patterns and mechanisms, not "approach X institution."
- Investor persona: frame around investment thesis. "For a seed-stage or Series A investor evaluating this space, the highest-signal bets among under-served categories are..." Reference specific opportunity names and counts FROM THE RANKED LIST. Mention what technical or clinical milestones would validate a bet. Do not name specific companies or PIs as targets.

3-4 sentences. Concrete and actionable, not hand-wavy. MUST END WITH a Confidence+Evidence tag ('**Confidence: High/Medium/Low** - Evidence: [top opportunity counts + ratios that anchor the implications]'). At low sample counts across the top opportunities, confidence should be Medium or Low.

Call record_white_space_narrative with an overview, one narrative per dimension, one rationale per ranked opportunity, and a strategicImplications paragraph.`

  interface DimensionNarrative {
    name: string
    narrative: string
  }
  interface OpportunityRationale {
    categoryName: string
    dimensionName: string
    rationale: string
  }
  interface NarrateToolInput {
    overview?: string
    dimensionNarratives?: DimensionNarrative[]
    opportunityRationales?: OpportunityRationale[]
    strategicImplications?: string
  }

  const parsed = await generateStructured<NarrateToolInput>({
    client,
    model: MODEL,
    prompt,
    // 3800 covers overview + 5 dimension narratives + up to 5
    // opportunity rationales + strategicImplications with headroom.
    maxTokens: 3800,
    timeoutMs: 120_000,
    usageTracker,
    toolName: 'record_white_space_narrative',
    toolDescription:
      'Record the White Space narrative fields: overview, per-dimension narratives, per-opportunity rationales, and a strategic-implications paragraph.',
    schema: {
      type: 'object',
      properties: {
        overview: {
          type: 'string',
          description:
            '3-4 sentences framing coverage across dimensions. MUST end with a **Confidence: High/Medium/Low** - Evidence: ... tag on its own line.',
        },
        dimensionNarratives: {
          type: 'array',
          description: 'One narrative per dimension. Use the exact dimension name from the input.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              narrative: {
                type: 'string',
                description:
                  '2-3 sentences interpreting this dimension. MUST end with a Confidence + Evidence tag.',
              },
            },
            required: ['name', 'narrative'],
          },
        },
        opportunityRationales: {
          type: 'array',
          description:
            'One rationale per ranked opportunity. Only rank-listed categories are eligible.',
          items: {
            type: 'object',
            properties: {
              categoryName: { type: 'string' },
              dimensionName: { type: 'string' },
              rationale: {
                type: 'string',
                description:
                  '2-3 sentences answering "why might this white space matter." MUST end with a Confidence + Evidence tag.',
              },
            },
            required: ['categoryName', 'dimensionName', 'rationale'],
          },
        },
        strategicImplications: {
          type: 'string',
          description:
            '3-4 sentence persona-specific paragraph tied to the top ranked opportunities. MUST end with a Confidence + Evidence tag.',
        },
      },
      required: [
        'overview',
        'dimensionNarratives',
        'opportunityRationales',
        'strategicImplications',
      ],
    },
  })

  if (!parsed) {
    return { overview: '', dimensions, opportunities }
  }

  // Merge narrative back into the fixed data structure. The LLM cannot
  // change the numbers; it only fills in narrative fields. Every
  // narrative field runs through normalizeConfidenceTagSpacing so the
  // inline "**Confidence:**" tags land on their own paragraph — Fable
  // r28 audit flagged pervasive inline tags across White Space fields.
  const dimNarrativeMap = new Map<string, string>()
  if (Array.isArray(parsed.dimensionNarratives)) {
    for (const dn of parsed.dimensionNarratives) {
      if (dn?.name && typeof dn.narrative === 'string') {
        dimNarrativeMap.set(dn.name.toLowerCase(), normalizeConfidenceTagSpacing(dn.narrative))
      }
    }
  }
  const dimensionsOut = dimensions.map((d) => ({
    ...d,
    narrative: dimNarrativeMap.get(d.name.toLowerCase()) || '',
  }))

  const rationaleMap = new Map<string, string>()
  if (Array.isArray(parsed.opportunityRationales)) {
    for (const or of parsed.opportunityRationales) {
      if (or?.categoryName && or?.dimensionName && typeof or.rationale === 'string') {
        const key = `${or.dimensionName.toLowerCase()}|${or.categoryName.toLowerCase()}`
        rationaleMap.set(key, normalizeConfidenceTagSpacing(or.rationale))
      }
    }
  }
  const opportunitiesOut = opportunities.map((op) => ({
    ...op,
    rationale:
      rationaleMap.get(`${op.dimensionName.toLowerCase()}|${op.categoryName.toLowerCase()}`) || '',
  }))

  return {
    overview:
      typeof parsed.overview === 'string' ? normalizeConfidenceTagSpacing(parsed.overview) : '',
    dimensions: dimensionsOut,
    opportunities: opportunitiesOut,
    strategicImplications:
      typeof parsed.strategicImplications === 'string'
        ? normalizeConfidenceTagSpacing(parsed.strategicImplications)
        : undefined,
  }
}

function buildScopeNote(scopeLabel?: string): string {
  // Trimmed 2026-08-03 to reduce disclaimer bloat. Prior version was a
  // 6-topic paragraph on scope + matching methods + ratio caveats. The
  // founder-persona grade flagged this class of note as "too much
  // disclaimer text — excessive." Kept: what's out-of-scope + the
  // sample-vs-broader-NIH matching-method distinction (both actually
  // affect how a reader interprets the numbers). The plain-language
  // "how to read matched vs unclassified" guide moved to a separate
  // blockquote in renderWhiteSpace — that's the piece readers were
  // missing per the 2026-08-03 user question.
  const broaderComparator = scopeLabel
    ? `Broader-NIH counts are filtered to ${scopeLabel} scope so comparisons are topically apples-to-apples.`
    : 'Broader-NIH counts are keyword title-match across NIH RePORTER.'
  return (
    `This section maps what NIH-funded research covers vs. what's underrepresented within the topic scope. Private R&D, international research, and non-NIH federal funding (DoD, DARPA, industry) are not captured here. ${broaderComparator} **Sample counts** match against title AND abstract for the analyzed project set; **broader-NIH counts** match against title ONLY (abstracts aren't full-text-indexed at query time), so broader counts are directional lower bounds.`
  )
}

function emptyAnalysis(totalProjects: number = 0, totalFunding: number = 0): WhiteSpaceAnalysis {
  return {
    overview: '',
    scopeNote: buildScopeNote(),
    dimensions: [],
    topOpportunities: [],
    totalProjects,
    totalFunding,
    strategicImplications: undefined,
  }
}
