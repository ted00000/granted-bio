// Types for Intelligence Reports feature

export type ReportType = 'topic' | 'portfolio'
export type ReportStatus = 'generating' | 'complete' | 'failed'
export type ReportPersona = 'researcher' | 'investor'

export interface ReportMetadata {
  id: string
  user_id: string
  title: string
  report_type: ReportType
  topic: string | null
  status: ReportStatus
  data_limited: boolean
  project_count: number | null
  error_message: string | null
  created_at: string
  updated_at: string
}

export interface FundingStats {
  total: number
  projectCount: number
  orgCount: number
  piCount: number
  /**
   * Funding aggregated by NIH fiscal year. Each entry sums total_cost across
   * all matching budget-period rows for that year (NOT just the latest
   * budget period per project — which is what we show on individual project
   * cards). isPartial = true when the year hasn't ended at report time.
   */
  byYear: Array<{ year: number; projects: number; funding: number; isPartial?: boolean }>
  byCategory: Array<{ category: string; projects: number; funding: number }>
  byOrg: Array<{ org: string; projects: number; funding: number }>
  /** Current NIH fiscal year at report-generation time. */
  currentFY?: number
  /** Footnote text for the partial current FY (e.g. "Through May 2026; FY2026 ends Sep 30, 2026."). */
  partialFYNote?: string
}

export interface ProjectItem {
  application_id: string
  project_number: string | null
  title: string
  abstract: string | null
  pi_names: string | null
  org_name: string | null
  total_cost: number | null
  fiscal_year: number | null
  primary_category: string | null
  similarity: number | null  // Semantic similarity score (0-1)
  match_tier: 'precise' | 'balanced' | 'broad' | null  // Match quality tier
  // 3-way topical-relevance verdict from the AI relevance pass. Set only
  // on the top-by-similarity candidates that feed the "Top Projects by
  // Relevance" list (see annotateProjectsByRelevance). Undefined on
  // projects not judged. Guards against embedding similarity surfacing
  // methodology-adjacent but off-topic work in the top list: cosine
  // similarity alone rates e.g. in-vivo Neuropixels recording as "near"
  // brain-organoid electrophysiology because they share recording
  // vocabulary, even though it lacks the organoid anchor.
  topicalRelevance?: 'relevant' | 'tangential' | 'unrelated'
  // RePORTER audit fields (2026-09 audit + 2026-09-18 consumption push).
  // Populated on new/updated projects; NULL for legacy rows loaded
  // before the audit columns were added.
  contact_pi_name?: string | null
  admin_ic?: string | null              // NCI / NIAID / NIMH / ...
  foa_number?: string | null            // funding opportunity announcement
  direct_cost_amt?: number | null
  indirect_cost_amt?: number | null
  study_section?: string | null         // NIH review body name
  spending_categories?: string[] | null // NIH RCDC topic tags
}

export interface TrialItem {
  nct_id: string
  study_title: string
  phase: string | null
  study_type: string | null
  study_status: string | null
  lead_sponsor: string | null
  conditions: string[] | null
  enrollment_count: number | null
  /**
   * NIH project_numbers this trial is linked to via clinical_studies.
   * Empty for semantic-only matches (Path 2) where the trial has no
   * NIH grant linkage. Used by Key Organizations rollup to attribute
   * trials to the funded org rather than to the trial's listed sponsor
   * (which is a different string and won't match across sources).
   */
  project_numbers: string[]
  // ------------------------------------------------------------------
  // Consumption push (2026-09-18) — new source-truth fields from the
  // trial-quality pack and MeSH ships. Present on every enriched row
  // (~90%+ coverage per the 2026-09 backfills); null for un-enriched
  // trials or observational studies that don't have the field.
  // ------------------------------------------------------------------
  primary_purpose?: string | null       // TREATMENT / DIAGNOSTIC / SCREENING / ...
  lead_sponsor_class?: string | null    // INDUSTRY / NIH / NETWORK / OTHER / ...
  allocation?: string | null            // RANDOMIZED / NON_RANDOMIZED / NA
  masking?: string | null               // NONE / SINGLE / DOUBLE / TRIPLE / QUADRUPLE
  has_dmc?: boolean | null
  is_fda_regulated_drug?: boolean | null
  is_fda_regulated_device?: boolean | null
  why_stopped?: string | null           // termination reason (early-stopped trials only)
  condition_mesh?: string[] | null      // canonical NIH MeSH descriptors
  intervention_mesh?: string[] | null
  collaborators?: Array<{ name: string | null; class: string | null }> | null
  overall_officials?: Array<{
    name: string | null
    role: string | null
    affiliation: string | null
  }> | null
  primary_outcomes?: Array<{
    measure: string | null
    time_frame: string | null
    description: string | null
  }> | null
  secondary_outcomes?: Array<{
    measure: string | null
    time_frame: string | null
    description: string | null
  }> | null
}

export interface PatentItem {
  patent_id: string
  patent_title: string | null
  patent_abstract: string | null
  assignee: string | null
  patent_date: string | null
  inventors: string | null
  /**
   * NIH project_numbers this patent is linked to via project_patents.
   * One patent can link to multiple projects. Used by Key Organizations
   * rollup to attribute patents to the funded org (assignee strings are
   * USPTO-formatted and don't match NIH org_name).
   */
  project_numbers: string[]
}

export interface PublicationItem {
  pmid: string
  publication_title: string | null
  journal: string | null
  publication_date: string | null
  /**
   * Year from publications.pub_year. Frequently populated when
   * publication_date is NULL — PubMed esummary's pubdate format
   * ("2024 Spring" / "Mar-Apr" / etc.) sometimes fails our date
   * parser but yields a clean year. Renderer should prefer this
   * over deriving from publication_date.
   */
  pub_year: number | null
  authors: string | null
  abstract: string | null
  /**
   * MajorTopic MeSH descriptors from PubMed efetch. Backfilled 2026-09-18
   * across ~317K NIH-linked publications (62% coverage). Enables cross-
   * source topic matching (pub descriptor ∩ trial condition_mesh /
   * intervention_mesh) so reports can surface research → translation
   * alignment or gaps. Empty array on rows not yet backfilled.
   */
  mesh_terms: string[] | null
}

export interface OrgStats {
  org_name: string
  projects: number
  funding: number
  trials: number
  patents: number
  /**
   * Distinct linked publications for this org's in-sample project_numbers.
   * Counted from project_publications join, deduped by pmid across the org's
   * projects. Included so the "translation gap" heuristic in the Surprising
   * Findings section can distinguish "publishing but not patenting/trialing"
   * (real research happening, hasn't crossed into IP or clinical validation)
   * from "no visible research output at all" — very different signals for
   * a reader.
   *
   * Optional to preserve backward compat with legacy reports in the DB that
   * were generated before this field was tracked. New reports always
   * populate it (default 0 if the linkage query fails).
   */
  publications?: number
}

export interface ResearcherStats {
  pi_name: string
  projects: number
  funding: number
  org: string | null
}

export interface MarketContext {
  overview: string
  marketSize: string | null
  /**
   * Optional structured market-sizing data — parallel to the prose in
   * `marketSize`, used to render stat tiles + range visuals on the
   * Market Context page instead of just a paragraph. Emitted by the
   * market agent when a reputable direct or adjacent-market sizing is
   * available. Null for topics with no reliable figures (matches
   * `marketSize: null`) OR for legacy reports generated before the
   * structured field shipped (2026-08-23) — the renderer falls back
   * to prose-only in that case.
   */
  marketSizing?: MarketSizingStructured | null
  keyPlayers: string[]
  recentDevelopments: string[]
  competitiveLandscape: string
  sources: string[]
}

export interface MarketSizeScenario {
  /** Human-facing label (e.g. "Multi-Cancer Early Detection (MCED)"
   *  or "Broader liquid biopsy market"). */
  label: string
  /** Start-of-window value in USD BILLIONS (float). $2.48B → 2.48. */
  startValue: number
  startYear: number
  /** End-of-window projected value in USD BILLIONS (float). */
  endValue: number
  endYear: number
  /** Compound annual growth rate as a percentage (12.1 not 0.121). */
  cagr: number
  /** Attribution — "DataM Intelligence, 2026" etc. */
  source: string
}

export interface MarketSizingStructured {
  scenarios: MarketSizeScenario[]
  /** Optional cross-firm range for a single year (context on how
   *  much estimates vary by definition/scope). USD billions. */
  firmRange?: {
    min: number
    max: number
    year: number
  } | null
}

// Agent outputs
export interface ProjectsAgentOutput {
  items: ProjectItem[]
  totalFunding: number
  byYear: Array<{ year: number; projects: number; funding: number; isPartial?: boolean }>
  byCategory: Array<{ category: string; projects: number; funding: number }>
  byOrg: Array<{ org: string; projects: number; funding: number }>
  // All project_number variants (before deduplication) for linked data lookup
  // This ensures we find trials/patents linked to any variant of a deduplicated project
  allProjectNumbers: string[]
}

export interface TrialsAgentOutput {
  items: TrialItem[]
  byPhase: Record<string, number>
  byStatus: Record<string, number>
  // Consumption push (2026-09-18) aggregates. Each is a { value: count }
  // map computed from the surfaced trials only (not the full DB). Zero
  // for un-enriched trials so downstream consumers can distinguish
  // "no data" from "affirmatively that value".
  byPurpose?: Record<string, number>            // TREATMENT: 12, DIAGNOSTIC: 3, etc.
  byLeadSponsorClass?: Record<string, number>   // INDUSTRY: 4, NIH: 8, etc.
  byAllocation?: Record<string, number>         // RANDOMIZED: 15, NON_RANDOMIZED: 3, NA: 4
  byMasking?: Record<string, number>            // NONE: 8, DOUBLE: 6, ...
  // Aggregate flags — count of surfaced trials meeting each condition.
  rigorCounts?: {
    total: number
    randomized: number
    doubleBlindedOrHigher: number     // masking ∈ {DOUBLE, TRIPLE, QUADRUPLE}
    withDmc: number
    fdaRegulatedDrug: number
    fdaRegulatedDevice: number
    industryCollaborator: number       // any collaborator with class = INDUSTRY
    earlyTerminated: number            // why_stopped populated
  }
  // Full list of surfaced trials that terminated early, with reason.
  // Ordered by lead_sponsor + status for readable rendering.
  terminated?: Array<{
    nct_id: string
    study_title: string
    lead_sponsor: string | null
    why_stopped: string
    study_status: string | null
  }>
  /**
   * Diagnostic counters from each lookup path. Persisted via agent_outputs
   * so production runs leave durable evidence of how trials were sourced,
   * independently of ephemeral function logs.
   */
  diagnostics?: {
    topicQueryProvided: boolean
    topicQueryLength: number
    path1Count: number
    path2CandidateCount: number
    path2FetchedRowCount: number
    path2Status:
      | 'ok'
      | 'skipped_no_query'
      | 'embedding_error'
      | 'rpc_error'
      | 'no_candidates'
      | 'fetch_error'
    path2ErrorMessage?: string
  }
}

export interface PatentsAgentOutput {
  items: PatentItem[]
  byAssignee: Array<{ assignee: string; count: number }>
  recentCount: number
}

export interface PublicationsAgentOutput {
  items: PublicationItem[]
  byJournal: Array<{ journal: string; count: number }>
  byYear: Array<{ year: number; count: number }>
  /**
   * Total unique journals across all items, BEFORE byJournal's top-10 slice.
   * Renderer should use this in the "Unique journals: N" summary line —
   * otherwise byJournal.length surfaces (capped at 10) and makes the
   * publication base look unrealistically narrow on large samples.
   */
  totalUniqueJournals: number
  /**
   * Top MeSH descriptors across the surfaced publications, sorted by
   * frequency. Aggregated in processResults from the MajorTopic MeSH
   * captured on each item. Sliced to top 15. Empty when no items carry
   * MeSH data (legacy sample or non-NIH-linked pubs).
   */
  topMeshTerms: Array<{ term: string; count: number }>
  /**
   * Count of items with at least one MeSH descriptor — coverage indicator
   * for downstream renderers ("N of M pubs carry MeSH tags"). Distinct
   * from the sum of topMeshTerms counts (which multi-counts pubs across
   * their tags).
   */
  meshCoverage: { withMesh: number; total: number }
}

export interface MarketAgentOutput {
  context: MarketContext
}

export interface AllAgentOutputs {
  projects: ProjectsAgentOutput
  trials: TrialsAgentOutput
  patents: PatentsAgentOutput
  publications: PublicationsAgentOutput
  market: MarketAgentOutput
}

// Structured investor risk factors
export interface InvestorRiskFactors {
  scientific: string | null     // Scientific/technical risks
  regulatory: string | null     // Regulatory pathway risks
  competitive: string | null    // Competitive/market timing risks
  execution: string | null      // Execution/team/capability risks
  overall: string               // Summary of most critical risk
}

// Signals analysis for persona-aware interpretation
export interface SignalsAnalysis {
  // Researcher-focused signals
  positioningMap: string        // Who's doing what approach
  collaborationSignals: string  // Co-PI patterns, institutional links
  methodologicalTrends: string  // Emerging techniques, declining approaches
  // gapAnalysis was removed once the dedicated White Space Analysis section
  // shipped — that section replaces this field with a quantified,
  // data-grounded multi-dimensional gap audit. Legacy reports may still
  // have a value in this field on the JSONB blob; readers should ignore it.

  // Investor-focused signals
  trlAssessment: string         // Technology readiness breakdown
  commercialReadiness: string   // How close to market
  ipConcentration: string       // Who owns the IP landscape
  riskFactors: string | InvestorRiskFactors  // Key risks (string for legacy, structured for new)
  comparables: string           // Similar technologies/companies
}

// Curated publication with explanation
export interface CuratedPublication {
  pmid: string
  title: string
  journal: string | null
  year: number | null
  significance: string          // Why this paper matters
  keyFinding: string            // One sentence takeaway
}

// Field Maturity Assessment - synthesizes preprint ratio, trial phases, patent activity
export interface FieldMaturityAssessment {
  trlEstimate: string           // e.g., "TRL 3-4" or "Early Research (TRL 1-3)"
  maturityNarrative: string     // 2-3 sentence explanation (embeds confidence+evidence tags inline)
  /** Concrete historical reference point for this TRL — e.g. "roughly where CRISPR was in 2015-2017". */
  benchmarkComparison?: string
  evidenceSummary: {
    preprintRatio: string       // e.g., "35% preprints signals emerging field"
    trialProgression: string    // e.g., "No late-stage trials observed"
    patentActivity: string      // e.g., "0 patents in last 2 years"
  }
  /** Persona-appropriate "so what" advice tied to this maturity assessment. */
  strategicImplications?: string
  overallAssessment: 'nascent' | 'emerging' | 'maturing' | 'established'
}

// Competitive Topology - methodological clusters
export interface CompetitiveTopologyCluster {
  approach: string              // e.g., "MEA-based recording"
  keyPlayers: string[]          // Academic + commercial
  maturityLevel: string         // e.g., "Mature", "Emerging", "Nascent"
  commercialReadiness: string   // Brief assessment
}

export interface CompetitiveTopology {
  clusters: CompetitiveTopologyCluster[]
  narrative: string             // Brief synthesis
  /** Persona-appropriate "so what" advice tied to the cluster landscape. */
  strategicImplications?: string
}

// White Space Analysis — quantified coverage-gap audit across topic-specific
// dimensions. Grounded in the actual analyzed project sample (deterministic
// keyword counting) with an LLM-authored narrative layer that MUST agree
// with the counts. Cross-referenced against the broader NIH RePORTER
// projects table so a "gap in the topic slice" can be distinguished from
// "not relevant to NIH funding at all."
export interface CoverageCategory {
  name: string                    // e.g., "Lung", "Pancreatic", "cfDNA methylation"
  keywords: string[]              // keywords used to identify matching projects
  projectCount: number            // matched projects in the analyzed sample
  fundingTotal: number            // sum of total_cost across matched projects
  broaderNihCount: number         // matched projects across ALL NIH RePORTER (not just topic slice)
  projectExamples: string[]       // up to 3 project_numbers for provenance
}

export interface CoverageDimension {
  name: string                    // e.g., "Cancer Type"
  description: string             // one-sentence explanation of this dimension for the topic
  categories: CoverageCategory[]
  totalMatched: number            // projects matching at least one category
  totalUnclassified: number       // projects matching none
  narrative: string               // LLM-authored 2-3 sentences on what stands out
}

export interface WhiteSpaceOpportunity {
  dimensionName: string
  categoryName: string
  sampleCount: number             // count in analyzed sample
  sampleShare: number             // % of sample projects (0-1)
  broaderNihCount: number         // count in broader NIH data
  gapSignal: 'sparse-in-topic' | 'absent-in-topic' | 'sample-under-broader' // categorization
  rationale: string               // LLM narrative — why this white space might matter
}

export interface WhiteSpaceAnalysis {
  overview: string                // 3-4 sentences framing the coverage picture
  scopeNote: string               // Standing caveat about NIH RePORTER scope
  dimensions: CoverageDimension[]
  topOpportunities: WhiteSpaceOpportunity[]
  totalProjects: number           // for chart/table denominators
  totalFunding: number
  /** Persona-appropriate "so what" — grant strategy for researchers,
   *  investment thesis framing for investors. Tied to the top opportunities. */
  strategicImplications?: string
  /**
   * Label describing the broader-NIH scope filter applied to
   * cross-reference counts (e.g., "cancer research"). Rendered in
   * table headers + scope note so the reader knows the ratio is
   * scope-filtered, not raw NIH-wide keyword prevalence.
   */
  broaderNihScopeLabel?: string
  /**
   * Total number of NIH RePORTER projects matching the topic-scope
   * filter (independent of any category keywords). This is the effective
   * "universe" that broader-NIH counts are drawn from — surfacing it
   * gives readers a base rate so a category count of, say, 82 reads as
   * "82 out of ~4,000 scope-matching projects" rather than "82 out of
   * 154K NIH projects," which is the concern the raw number implies.
   * Null when the scope filter is inactive or the count failed.
   */
  scopeUniverseCount?: number | null
  /**
   * Deterministic signal describing how much of the sample explicitly
   * carries the topic's core vocabulary vs. how much is adjacent-topic
   * work returned by broader semantic matching.
   *
   * r53 audit rationale: for niche intersection topics like "cell-free
   * antibody engineering", the semantic project retrieval returns
   * mostly ADJACENT projects (mainstream antibody engineering) because
   * that's what the NIH portfolio actually contains. The White Space
   * unclassified rates come back at 80-90% not because the taxonomy is
   * bad but because the sample is mostly off-topic. Surfacing this
   * signal explicitly turns a confusing high-unclassified rate into an
   * actual insight: "your topic is niche in NIH-funded work; here's
   * what the adjacent field looks like."
   *
   * Populated by computeTopicRelevanceSignal() in white-space.ts.
   * Consumed by the White Space renderer as a callout above the
   * dimension tables when tier is 'weak' or 'off-topic'.
   */
  topicRelevance?: TopicRelevanceSignal
}

// Commercial Opportunity Map — a scored view of the White Space
// opportunities. Every rating is DETERMINISTIC (computed in code from the
// opportunity's own numbers), so each cell traces to a figure. The only
// LLM-authored fields are the per-row `rationale` and the top-level
// `strategicImplications`, which may add no new numbers. See
// generateOpportunityMap in opportunity-map.ts.
export type OpportunityRating = 'High' | 'Medium' | 'Low'

export interface OpportunityMapRow {
  dimensionName: string
  categoryName: string
  gapSignal: WhiteSpaceOpportunity['gapSignal']
  sampleCount: number
  sampleShare: number             // 0-1, share of the analyzed sample
  broaderNihCount: number
  // Deterministic ordinals, computed from the figures above.
  fieldScale: OpportunityRating   // from broaderNihCount — how established the broader area is
  topicOpenness: OpportunityRating // from gapSignal + sampleShare — how uncrowded the topic slice is
  attractiveness: OpportunityRating // transparent rollup of the two above + gap type
  attractivenessInputs: string    // human-readable inputs behind the rollup
  // LLM-authored, grounded in the figures above (no new numbers).
  rationale: string               // one line, tagged observed vs hypothesis
}

export interface OpportunityMap {
  // Topic-level context band — applies to every row, shown once. These are
  // NOT per-opportunity signals, so they are deliberately kept out of the
  // row columns to avoid fabricating per-row differentiation.
  context: {
    maturity: string              // from FieldMaturityAssessment (TRL + overall)
    marketSize: string | null     // from MarketContext.marketSize
    fundingTrend: string          // from fundingStats.byYear, sourced
  }
  rows: OpportunityMapRow[]
  strategicImplications?: string  // persona-tuned "so what"
  note: string                    // standing caveat (sample scope + evidence vs hypothesis)
}

export interface TopicRelevanceSignal {
  /** Projects whose title or abstract explicitly mentions at least one
   *  of the topic's core tokens. */
  onTopicCount: number
  /** totalSampleCount - onTopicCount. */
  adjacentCount: number
  /** onTopicCount / totalSampleCount. */
  onTopicRatio: number
  /**
   * Bucketed strength:
   * - 'strong': >= 50% of sample explicitly on-topic
   * - 'moderate': 20-50%
   * - 'weak': 5-20%
   * - 'off-topic': < 5%
   */
  tier: 'strong' | 'moderate' | 'weak' | 'off-topic'
  /** The topic core tokens the check ran against (for debugging + report copy). */
  coreTokens: string[]
}

// IP Landscape Assessment
export interface IPLandscapeAssessment {
  // 'insufficient_sample' when patent count < 10 — the Patent section refuses
  // to label concentration below that threshold on principled grounds
  // (a "concentrated" or "fragmented" label needs a real distribution to
  // count against). Downstream consumers (Next Steps, dashboards) must
  // respect this state and not backfill a label.
  concentration:
    | 'fragmented'
    | 'moderately_concentrated'
    | 'highly_concentrated'
    | 'insufficient_sample'
  dominantAssignees: string[]
  freedomToOperate: string      // Assessment of FTO concerns
  recentActivityTrend: string   // e.g., "Declining - 0 patents in 2 years"
  narrative: string             // 2-3 sentences
  /** Persona-appropriate "so what" advice tied to the IP finding. */
  strategicImplications?: string
}

/**
 * Surprising Findings — flags what's UNEXPECTED in the data, not just
 * what's present. Detected algorithmically first (translation-gap orgs,
 * publication-vs-trial imbalances, broader-NIH gaps, etc.) then narrated
 * by an LLM. See src/lib/reports/surprising.ts for detector definitions.
 */
export interface SurprisingFindingItem {
  headline: string
  interpretation: string
  evidence: string
  category: string
}

export interface ReportData {
  executiveSummary: string
  marketContext: MarketContext
  fundingStats: FundingStats
  projects: ProjectItem[]
  clinicalTrials: TrialItem[]
  patents: PatentItem[]
  publications: PublicationItem[]
  topOrganizations: OrgStats[]
  topResearchers: ResearcherStats[]
  markdownContent: string
  // New persona-aware fields
  persona?: ReportPersona
  signalsAnalysis?: SignalsAnalysis
  curatedPublications?: CuratedPublication[]
  // New assessment fields
  fieldMaturity?: FieldMaturityAssessment
  competitiveTopology?: CompetitiveTopology
  ipLandscape?: IPLandscapeAssessment
  whiteSpace?: WhiteSpaceAnalysis
  surprisingFindings?: SurprisingFindingItem[]
  /** Persona-specific actionable next-steps checklist, generated at the end of synthesis. */
  nextSteps?: string
  /** Scored view of the White Space opportunities. Null when no opportunities qualify. */
  opportunityMap?: OpportunityMap | null
}

export interface GenerateReportOptions {
  type: ReportType
  topic?: string
  userId: string
  dataLimited?: boolean
  persona?: ReportPersona  // Defaults to 'researcher'
}
