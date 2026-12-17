// Trials Agent
// Fetches clinical trials via two parallel paths:
//  1. Trials linked to topically-relevant projects (via project_number)
//  2. Trials whose own title semantically matches the topic (vector search
//     over study_embedding, gated by TRIAL_INCLUSION_THRESHOLD)
//
// Path 2 catches trials linked through institutional umbrella grants
// (P30 cancer centers, etc.) whose underlying projects don't semantically
// match the topic — but the trials themselves are clearly about the topic.
// Their existence is reported; their umbrella-grant funding is not rolled
// into the report's funding totals (see FUNDING_ATTRIBUTION_THRESHOLD).
//
// Path 2 uses the same embedding-based mechanism as the projects agent
// rather than keyword ilike, so the picker's Narrow/Standard/Broad scope
// shapes trial recall coherently with project recall instead of swamping
// the section with any trial whose title contains a single common term.
//
// Enriches data from ClinicalTrials.gov if needed.

import Anthropic from '@anthropic-ai/sdk'
import { supabaseAdmin } from '@/lib/supabase'
import { generateEmbedding } from '@/lib/openai'
import type { TrialsAgentOutput, TrialItem } from '../types'
import { TRIAL_INCLUSION_THRESHOLD } from '../thresholds'
import { expandProjectNumberVariants } from '@/lib/project-number-utils'
import { extractTopicMesh, type TopicMesh } from '@/lib/search/mesh-extraction'

/**
 * Run the Trials Agent.
 *
 * @param projectNumbers - NIH project numbers of topically-relevant projects
 *   (path 1 source). All trials linked to these projects are included.
 * @param topicQuery - Optional natural-language phrase (typically the user's
 *   chosen interpretation's semanticQuery, or the raw topic). When provided,
 *   additionally surfaces trials whose study_title embedding clears
 *   TRIAL_INCLUSION_THRESHOLD against this phrase (path 2). Dedupes by NCT.
 */
export async function runTrialsAgent(
  projectNumbers: string[],
  topicQuery?: string
): Promise<TrialsAgentOutput> {
  console.log(
    `[Trials Agent] Path 1: fetching trials linked to ${projectNumbers.length} projects`
  )

  // Build diagnostics object up-front so every exit path records what happened.
  // Persisted via agent_outputs JSON column so we don't need ephemeral function
  // logs to verify production behavior.
  const diagnostics: NonNullable<TrialsAgentOutput['diagnostics']> = {
    topicQueryProvided: Boolean(topicQuery && topicQuery.trim().length > 0),
    topicQueryLength: topicQuery?.trim().length ?? 0,
    path1Count: 0,
    path2CandidateCount: 0,
    path2FetchedRowCount: 0,
    path2Status: 'skipped_no_query',
  }

  // Path 1 — trials linked to topically-relevant projects
  let linkedTrials: RawTrialResult[] = []
  if (projectNumbers.length > 0) {
    const { data, error } = await supabaseAdmin
      .from('clinical_studies')
      // Trial-quality pack + MeSH + audit fields pulled here so downstream
      // aggregates (industry engagement, rigor callout, terminated trials,
      // MeSH cross-linking) actually see them. The enrichment-triggered
      // refetch below only runs when enrichment is needed; with CT.gov
      // enrichment fully deployed that branch is now rarely hit, so this
      // SELECT is the only place the trial-quality pack is loaded for
      // Path 1 trials.
      .select(
        'nct_id, project_number, study_title, study_status, phase, ' +
        'study_type, enrollment_count, lead_sponsor, conditions, brief_summary, ' +
        'primary_purpose, lead_sponsor_class, allocation, masking, has_dmc, ' +
        'is_fda_regulated_drug, is_fda_regulated_device, why_stopped, ' +
        'condition_mesh, intervention_mesh, collaborators, overall_officials, ' +
        'primary_outcomes, secondary_outcomes'
      )
      .in('project_number', expandProjectNumberVariants(projectNumbers))
      .order('start_date', { ascending: false })

    if (error) {
      console.error('[Trials Agent] Path 1 error:', error)
    } else if (data) {
      // Cast via unknown — supabase generated types don't yet know about
      // the trial-quality pack columns we added in 2026-09.
      linkedTrials = (data as unknown) as RawTrialResult[]
    }
  }
  diagnostics.path1Count = linkedTrials.length

  // Path 2 — trials matched semantically by study_title embedding.
  // The search_clinical_studies RPC returns id/nct/title/status + similarity
  // but not the richer fields we need (phase, enrollment, sponsor, etc.), so
  // we use it as a candidate filter and then re-fetch full rows by NCT id.
  //
  // The RPC uses an HNSW index over the clinical_studies study_embedding
  // column (see 20260609_hnsw_clinical_studies.sql), so this query
  // typically returns in well under 1 second. The retry-with-degraded-
  // match_count below is defense in depth: if a transient connection or
  // network issue causes the first call to time out, we fall back to a
  // smaller match_count that costs less work, so the report never silently
  // ends up with zero semantic trials.
  let semanticTrials: RawTrialResult[] = []
  if (topicQuery && topicQuery.trim().length > 0) {
    console.log(
      `[Trials Agent] Path 2: semantic title search at threshold ${TRIAL_INCLUSION_THRESHOLD}`
    )
    try {
      const queryEmbedding = await generateEmbedding(topicQuery)

      const callRpc = async (matchCount: number) => {
        return supabaseAdmin.rpc('search_clinical_studies', {
          query_embedding: queryEmbedding,
          match_threshold: TRIAL_INCLUSION_THRESHOLD,
          match_count: matchCount,
        })
      }

      const isTimeoutError = (msg: string | undefined | null) => {
        if (!msg) return false
        return /statement timeout|canceling statement/i.test(msg)
      }

      let { data: candidates, error: rpcError } = await callRpc(150)

      // Retry once with degraded match_count if the first call hit a
      // statement timeout. 60 is well under the index-probe cost of 150
      // and reliably finishes under 8s in practice.
      if (rpcError && isTimeoutError(rpcError.message)) {
        console.warn(
          '[Trials Agent] Path 2 RPC timed out at match_count=150; retrying with match_count=60'
        )
        const retry = await callRpc(60)
        candidates = retry.data
        rpcError = retry.error
        diagnostics.path2ErrorMessage = `Initial call timed out; retried at match_count=60 (${
          rpcError ? 'still failed' : 'succeeded'
        })`
      }

      if (rpcError) {
        console.error('[Trials Agent] Path 2 RPC error:', rpcError)
        diagnostics.path2Status = 'rpc_error'
        diagnostics.path2ErrorMessage =
          diagnostics.path2ErrorMessage ?? rpcError.message ?? String(rpcError)
      } else if (!candidates || candidates.length === 0) {
        diagnostics.path2Status = 'no_candidates'
      } else {
        diagnostics.path2CandidateCount = candidates.length
        const nctIds = Array.from(
          new Set(candidates.map((c: { nct_id: string }) => c.nct_id))
        )
        const { data: fullRows, error: fetchError } = await supabaseAdmin
          .from('clinical_studies')
          // Full trial-quality pack — see Path 1 SELECT comment.
          .select(
            'nct_id, project_number, study_title, study_status, phase, ' +
            'study_type, enrollment_count, lead_sponsor, conditions, brief_summary, ' +
            'primary_purpose, lead_sponsor_class, allocation, masking, has_dmc, ' +
            'is_fda_regulated_drug, is_fda_regulated_device, why_stopped, ' +
            'condition_mesh, intervention_mesh, collaborators, overall_officials, ' +
            'primary_outcomes, secondary_outcomes'
          )
          .in('nct_id', nctIds)

        if (fetchError) {
          console.error('[Trials Agent] Path 2 fetch error:', fetchError)
          diagnostics.path2Status = 'fetch_error'
          diagnostics.path2ErrorMessage = fetchError.message ?? String(fetchError)
        } else if (fullRows) {
          // See Path 1 comment — cast for the trial-quality pack columns.
          semanticTrials = (fullRows as unknown) as RawTrialResult[]
          diagnostics.path2FetchedRowCount = fullRows.length
          diagnostics.path2Status = 'ok'
        }
      }
    } catch (err) {
      console.error('[Trials Agent] Path 2 embedding error:', err)
      diagnostics.path2Status = 'embedding_error'
      diagnostics.path2ErrorMessage = err instanceof Error ? err.message : String(err)
    }
  }

  console.log(
    `[Trials Agent] Path 1: ${linkedTrials.length} rows | Path 2: ${semanticTrials.length} rows (status: ${diagnostics.path2Status})`
  )

  // Path 3 — MeSH rescue. Extract MeSH descriptors from the topic
  // (LLM, cached) and add any trials whose condition_mesh or
  // intervention_mesh overlaps. Additive by design: never removes
  // Path 1 / Path 2 results, only adds trials semantic embedding
  // may have missed because vocabulary drifted from the topic.
  //
  // Failure mode is silent — MeSH extraction returning [] just means
  // Path 3 finds nothing, same as if the topic weren't MeSH-tagged.
  let meshTrials: RawTrialResult[] = []
  let path3Mesh: TopicMesh = { condition_mesh: [], intervention_mesh: [] }
  if (topicQuery && topicQuery.trim().length > 0) {
    try {
      const anthropic = new Anthropic()
      path3Mesh = await extractTopicMesh(topicQuery, supabaseAdmin, anthropic)
      if (
        path3Mesh.condition_mesh.length > 0 ||
        path3Mesh.intervention_mesh.length > 0
      ) {
        // Query trials whose condition_mesh OR intervention_mesh
        // overlaps any of the extracted terms. Cap at 200 to bound
        // work in case of an over-broad topic.
        console.log(
          `[Trials Agent] Path 3: MeSH rescue with ${path3Mesh.condition_mesh.length} condition + ${path3Mesh.intervention_mesh.length} intervention terms`,
        )
        const alreadySeen = new Set<string>([
          ...linkedTrials.map((t) => t.nct_id),
          ...semanticTrials.map((t) => t.nct_id),
        ])
        // Two queries — one per side — because Supabase's or() syntax
        // is fussy with GIN array overlap operators. Union in code.
        const collected = new Map<string, RawTrialResult>()
        if (path3Mesh.condition_mesh.length > 0) {
          const { data: byCondition } = await supabaseAdmin
            .from('clinical_studies')
            .select(
              'nct_id, project_number, study_title, study_status, phase, ' +
              'study_type, enrollment_count, lead_sponsor, conditions, brief_summary, ' +
              'primary_purpose, lead_sponsor_class, allocation, masking, has_dmc, ' +
              'is_fda_regulated_drug, is_fda_regulated_device, why_stopped, ' +
              'condition_mesh, intervention_mesh, collaborators, overall_officials, ' +
              'primary_outcomes, secondary_outcomes'
            )
            .overlaps('condition_mesh', path3Mesh.condition_mesh)
            .limit(200)
          for (const r of ((byCondition as unknown) as RawTrialResult[] | null) ?? []) {
            if (!alreadySeen.has(r.nct_id) && !collected.has(r.nct_id)) {
              collected.set(r.nct_id, r)
            }
          }
        }
        if (path3Mesh.intervention_mesh.length > 0) {
          const { data: byIntervention } = await supabaseAdmin
            .from('clinical_studies')
            .select(
              'nct_id, project_number, study_title, study_status, phase, ' +
              'study_type, enrollment_count, lead_sponsor, conditions, brief_summary, ' +
              'primary_purpose, lead_sponsor_class, allocation, masking, has_dmc, ' +
              'is_fda_regulated_drug, is_fda_regulated_device, why_stopped, ' +
              'condition_mesh, intervention_mesh, collaborators, overall_officials, ' +
              'primary_outcomes, secondary_outcomes'
            )
            .overlaps('intervention_mesh', path3Mesh.intervention_mesh)
            .limit(200)
          for (const r of ((byIntervention as unknown) as RawTrialResult[] | null) ?? []) {
            if (!alreadySeen.has(r.nct_id) && !collected.has(r.nct_id)) {
              collected.set(r.nct_id, r)
            }
          }
        }
        meshTrials = Array.from(collected.values())
        console.log(
          `[Trials Agent] Path 3: added ${meshTrials.length} MeSH-rescued trials`,
        )
      }
    } catch (err) {
      // Non-fatal. The path is best-effort augmentation.
      console.warn('[Trials Agent] Path 3 failed:', err)
    }
  }

  if (
    linkedTrials.length === 0 &&
    semanticTrials.length === 0 &&
    meshTrials.length === 0
  ) {
    console.log('[Trials Agent] No trials found from any path')
    const empty = emptyOutput()
    empty.diagnostics = diagnostics
    return empty
  }

  // Union all paths, dedupe by NCT ID. Path 1 wins on conflict because its
  // project-link metadata is what enriches narrative coherence in the report.
  // Path 3 (MeSH rescue) is added last so it never displaces Path 1/2
  // rows on the same NCT.
  const seenTrials = new Map<string, RawTrialResult>()
  for (const trial of linkedTrials) {
    if (!seenTrials.has(trial.nct_id)) {
      seenTrials.set(trial.nct_id, trial)
    }
  }
  for (const trial of semanticTrials) {
    if (!seenTrials.has(trial.nct_id)) {
      seenTrials.set(trial.nct_id, trial)
    }
  }
  for (const trial of meshTrials) {
    if (!seenTrials.has(trial.nct_id)) {
      seenTrials.set(trial.nct_id, trial)
    }
  }

  const uniqueTrials = Array.from(seenTrials.values())
  console.log(
    `[Trials Agent] ${uniqueTrials.length} unique trials after union (path1 + path2)`
  )

  // Check if any trials need enrichment
  const needsEnrichment = uniqueTrials.filter(
    (t) => !t.phase || !t.enrollment_count || !t.lead_sponsor
  )

  if (needsEnrichment.length > 0 && needsEnrichment.length <= 15) {
    console.log(`[Trials Agent] ${needsEnrichment.length} trials need enrichment`)
    await enrichTrials(needsEnrichment.map((t) => t.nct_id))

    // Refetch enriched data
    const nctIds = uniqueTrials.map((t) => t.nct_id)
    const { data: refreshed } = await supabaseAdmin
      .from('clinical_studies')
      // Extended 2026-09-18 to pull the trial-quality pack + MeSH +
      // audit fields so downstream aggregates can use them.
      .select(
        'nct_id, project_number, study_title, study_status, phase, ' +
        'study_type, enrollment_count, lead_sponsor, conditions, brief_summary, ' +
        'primary_purpose, lead_sponsor_class, allocation, masking, has_dmc, ' +
        'is_fda_regulated_drug, is_fda_regulated_device, why_stopped, ' +
        'condition_mesh, intervention_mesh, collaborators, overall_officials, ' +
        'primary_outcomes, secondary_outcomes'
      )
      .in('nct_id', nctIds)

    if (refreshed) {
      // Supabase's generated types don't yet know about the trial-quality
      // pack columns we added in 2026-09; cast through unknown so the
      // select shape (which is authoritative at runtime) is trusted.
      const out = processResults((refreshed as unknown) as RawTrialResult[])
      out.diagnostics = diagnostics
      return out
    }
  }

  const out = processResults(uniqueTrials)
  out.diagnostics = diagnostics
  return out
}

/**
 * Process raw results into agent output
 */
function processResults(rawResults: RawTrialResult[]): TrialsAgentOutput {
  // Dedup by NCT ID. clinical_studies has one row per (nct_id, project_number),
  // so a multi-linked trial fetched via .in('nct_id', ...) returns duplicates.
  // Making this idempotent lets every caller (including the post-enrichment
  // refetch) share the same processing path safely.
  // While deduping we also accumulate the project_numbers each trial was
  // linked to — this is what powers the Key Organizations attribution
  // downstream (a trial is credited to its funded project's org, not to the
  // trial's listed sponsor, since those strings don't match across sources).
  const seen = new Map<string, RawTrialResult>()
  const projectNumbersByNct = new Map<string, Set<string>>()
  for (const t of rawResults) {
    if (!seen.has(t.nct_id)) seen.set(t.nct_id, t)
    if (t.project_number) {
      if (!projectNumbersByNct.has(t.nct_id)) projectNumbersByNct.set(t.nct_id, new Set())
      projectNumbersByNct.get(t.nct_id)!.add(t.project_number)
    }
  }
  const deduped = Array.from(seen.values())

  // Map to TrialItem format. New audit-cycle fields are propagated as-is
  // so downstream consumers (narrative synthesis, trial cards, rigor
  // callout) can read them without a second query.
  const items: TrialItem[] = deduped.map((t) => ({
    nct_id: t.nct_id,
    study_title: t.study_title,
    phase: t.phase || null,
    study_type: t.study_type || null,
    study_status: t.study_status || null,
    lead_sponsor: t.lead_sponsor || null,
    conditions: t.conditions || null,
    enrollment_count: t.enrollment_count || null,
    project_numbers: Array.from(projectNumbersByNct.get(t.nct_id) ?? []),
    primary_purpose: t.primary_purpose ?? null,
    lead_sponsor_class: t.lead_sponsor_class ?? null,
    allocation: t.allocation ?? null,
    masking: t.masking ?? null,
    has_dmc: t.has_dmc ?? null,
    is_fda_regulated_drug: t.is_fda_regulated_drug ?? null,
    is_fda_regulated_device: t.is_fda_regulated_device ?? null,
    why_stopped: t.why_stopped ?? null,
    condition_mesh: t.condition_mesh ?? null,
    intervention_mesh: t.intervention_mesh ?? null,
    collaborators: t.collaborators ?? null,
    overall_officials: t.overall_officials ?? null,
    primary_outcomes: t.primary_outcomes ?? null,
    secondary_outcomes: t.secondary_outcomes ?? null,
  }))

  console.log(`[Trials Agent] Processed ${items.length} trials`)
  return { items, ...aggregateTrials(items) }
}

/**
 * Compute every trial roll-up (byPhase, byStatus, byPurpose,
 * byLeadSponsorClass, byAllocation, byMasking, rigorCounts, terminated)
 * over a given trial set. Each roll-up is over the passed items ONLY.
 *
 * Extracted so synthesis can recompute ALL aggregates over the kept
 * subset after the topical-relevance filter trims trials — previously the
 * filter reassigned items/byPhase/byStatus but left rigorCounts/masking/
 * purpose/allocation/sponsor/terminated frozen at the pre-filter
 * population. That mismatch produced narrative like "109 randomized of 30
 * trials" and "8 of 180 terminated" when the displayed sample was 30.
 * One function, called at ingest and after the filter, keeps the
 * denominator coherent across every section.
 */
export function aggregateTrials(
  items: TrialItem[],
): Pick<
  TrialsAgentOutput,
  | 'byPhase'
  | 'byStatus'
  | 'byPurpose'
  | 'byLeadSponsorClass'
  | 'byAllocation'
  | 'byMasking'
  | 'rigorCounts'
  | 'terminated'
> {
  // Group by phase
  const byPhase: Record<string, number> = {}
  items.forEach((t) => {
    const phase = normalizePhase(t.phase, t.study_type, t.study_title)
    byPhase[phase] = (byPhase[phase] || 0) + 1
  })

  // Group by status. Raw study_status is UPPER_CASE from ClinicalTrials.gov
  // ("COMPLETED", "ACTIVE, NOT RECRUITING"); title-case it so table + chart
  // labels read cleanly and match what the narrative references.
  const byStatus: Record<string, number> = {}
  items.forEach((t) => {
    const raw = (t.study_status || 'Unknown').trim()
    const label = raw
      .replace(/_/g, ' ')
      .toLowerCase()
      .replace(/\b\w/g, (c) => c.toUpperCase())
    byStatus[label] = (byStatus[label] || 0) + 1
  })

  // Consumption push (2026-09-18) aggregates. Every roll-up is over the
  // surfaced trial set only, not the full DB.
  const byPurpose: Record<string, number> = {}
  const byLeadSponsorClass: Record<string, number> = {}
  const byAllocation: Record<string, number> = {}
  const byMasking: Record<string, number> = {}
  const rigorCounts = {
    total: items.length,
    randomized: 0,
    doubleBlindedOrHigher: 0,
    withDmc: 0,
    fdaRegulatedDrug: 0,
    fdaRegulatedDevice: 0,
    industryCollaborator: 0,
    earlyTerminated: 0,
  }
  const terminated: NonNullable<TrialsAgentOutput['terminated']> = []
  for (const t of items) {
    if (t.primary_purpose) {
      byPurpose[t.primary_purpose] = (byPurpose[t.primary_purpose] || 0) + 1
    }
    if (t.lead_sponsor_class) {
      byLeadSponsorClass[t.lead_sponsor_class] =
        (byLeadSponsorClass[t.lead_sponsor_class] || 0) + 1
    }
    if (t.allocation) {
      byAllocation[t.allocation] = (byAllocation[t.allocation] || 0) + 1
    }
    if (t.masking) {
      byMasking[t.masking] = (byMasking[t.masking] || 0) + 1
    }
    if (t.allocation === 'RANDOMIZED') rigorCounts.randomized++
    if (t.masking && ['DOUBLE', 'TRIPLE', 'QUADRUPLE'].includes(t.masking)) {
      rigorCounts.doubleBlindedOrHigher++
    }
    if (t.has_dmc === true) rigorCounts.withDmc++
    if (t.is_fda_regulated_drug === true) rigorCounts.fdaRegulatedDrug++
    if (t.is_fda_regulated_device === true) rigorCounts.fdaRegulatedDevice++
    if (t.collaborators && t.collaborators.some((c) => c.class === 'INDUSTRY')) {
      rigorCounts.industryCollaborator++
    }
    if (t.why_stopped && t.why_stopped.trim().length > 0) {
      rigorCounts.earlyTerminated++
      terminated.push({
        nct_id: t.nct_id,
        study_title: t.study_title,
        lead_sponsor: t.lead_sponsor,
        why_stopped: t.why_stopped,
        study_status: t.study_status,
      })
    }
  }
  // Stable, readable ordering for narrative consumption.
  terminated.sort((a, b) => {
    const s = (a.lead_sponsor || '').localeCompare(b.lead_sponsor || '')
    if (s !== 0) return s
    return a.nct_id.localeCompare(b.nct_id)
  })

  return {
    byPhase,
    byStatus,
    byPurpose,
    byLeadSponsorClass,
    byAllocation,
    byMasking,
    rigorCounts,
    terminated,
  }
}

/**
 * Recover an explicit trial phase stated in the study title (e.g. "...in
 * Severe TBI, Phase 3"). Highest phase wins. Requires PHASE immediately
 * followed by the number/roman numeral as a word so stray prose doesn't
 * match. Used only as a fallback when the structured phase field is
 * missing/NA — see normalizePhase.
 */
function phaseFromTitle(title: string | null | undefined): string | null {
  if (!title) return null
  const t = title.toUpperCase()
  if (/\bPHASE\s*(?:IV|4)\b/.test(t)) return 'Phase 4'
  if (/\bPHASE\s*(?:III|3)\b/.test(t)) return 'Phase 3'
  if (/\bPHASE\s*(?:II|2)\b/.test(t)) return 'Phase 2'
  if (/\bPHASE\s*(?:I|1)\b/.test(t)) return 'Phase 1'
  return null
}

/**
 * Normalize phase values for grouping. Observational studies don't have
 * phases — ClinicalTrials.gov inconsistently returns `phases: ["NA"]` or
 * omits the array entirely. Without the study_type hint, the omitted case
 * collapsed to "Unknown" and the explicit-NA case to "N/A", splitting the
 * same kind of study across two chart bars. Routing observational → N/A
 * keeps "Unknown" reserved for genuine data gaps (interventional with
 * missing phase).
 *
 * When the structured phase is missing/NA on an INTERVENTIONAL trial, fall
 * back to the phase stated in the title. ClinicalTrials.gov sometimes
 * leaves the phase field blank on trials whose title names it outright
 * (e.g. BOOST-3, "...in Severe TBI, Phase 3"); without this such a trial
 * lands in the N/A bucket and the aggregate reports "no Phase 3 trials"
 * while the trial card and narrative correctly call it Phase 3 — the
 * exact contradiction flagged in review. Observational trials have no
 * phase by definition, so a stray title mention there stays N/A.
 */
function normalizePhase(
  phase: string | null,
  studyType: string | null,
  title?: string | null,
): string {
  const p = (phase || '').toUpperCase().trim()
  const isMissing = !p || p === 'NA' || p === 'N/A'
  if (isMissing) {
    const isObservational = studyType?.toUpperCase() === 'OBSERVATIONAL'
    if (!isObservational) {
      const fromTitle = phaseFromTitle(title)
      if (fromTitle) return fromTitle
    }
    if (isObservational) return 'N/A'
    // Interventional with no recoverable phase: preserve the prior split
    // — a truly absent field reads as a data gap ("Unknown"), an explicit
    // "NA" value reads as "N/A".
    return p === '' ? 'Unknown' : 'N/A'
  }

  if (p.includes('PHASE1') || p === 'PHASE 1') return 'Phase 1'
  if (p.includes('PHASE2') || p === 'PHASE 2') return 'Phase 2'
  if (p.includes('PHASE3') || p === 'PHASE 3') return 'Phase 3'
  if (p.includes('PHASE4') || p === 'PHASE 4') return 'Phase 4'
  if (p.includes('EARLY')) return 'Early Phase 1'

  return phase as string
}

/**
 * Enrich trials by fetching from ClinicalTrials.gov API
 * Saves enriched data back to DB for future use
 */
async function enrichTrials(nctIds: string[]): Promise<void> {
  console.log(`[Trials Agent] Enriching ${nctIds.length} trials from ClinicalTrials.gov`)

  const batchSize = 5
  for (let i = 0; i < nctIds.length; i += batchSize) {
    const batch = nctIds.slice(i, i + batchSize)

    await Promise.all(
      batch.map(async (nctId) => {
        try {
          const response = await fetch(
            `https://clinicaltrials.gov/api/v2/studies/${nctId}?fields=protocolSection`
          )

          if (!response.ok) {
            console.warn(`[Trials Agent] Failed to fetch ${nctId}: ${response.status}`)
            return
          }

          const data = await response.json()
          const protocol = data.protocolSection

          // Extract fields
          const phase = protocol?.designModule?.phases?.[0] || null
          const enrollmentCount = protocol?.designModule?.enrollmentInfo?.count || null
          const leadSponsor = protocol?.sponsorCollaboratorsModule?.leadSponsor?.name || null
          const conditions = protocol?.conditionsModule?.conditions || null
          const briefSummary = protocol?.descriptionModule?.briefSummary || null

          // Save to database
          await supabaseAdmin
            .from('clinical_studies')
            .update({
              phase,
              enrollment_count: enrollmentCount,
              lead_sponsor: leadSponsor,
              conditions,
              brief_summary: briefSummary,
              api_last_updated: new Date().toISOString(),
            })
            .eq('nct_id', nctId)
        } catch (error) {
          console.warn(`[Trials Agent] Error enriching ${nctId}:`, error)
        }
      })
    )

    // Rate limiting
    if (i + batchSize < nctIds.length) {
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
}

function emptyOutput(): TrialsAgentOutput {
  return {
    items: [],
    byPhase: {},
    byStatus: {},
    byPurpose: {},
    byLeadSponsorClass: {},
    byAllocation: {},
    byMasking: {},
    rigorCounts: {
      total: 0,
      randomized: 0,
      doubleBlindedOrHigher: 0,
      withDmc: 0,
      fdaRegulatedDrug: 0,
      fdaRegulatedDevice: 0,
      industryCollaborator: 0,
      earlyTerminated: 0,
    },
    terminated: [],
  }
}

interface RawTrialResult {
  nct_id: string
  // project_number is one of the natural keys for clinical_studies — a single
  // trial can be linked to multiple NIH projects, and the table has one row
  // per (nct_id, project_number) pair. Capture it so the org rollup can
  // attribute trials back to the funded org rather than to the trial's
  // listed sponsor (which is a different string).
  project_number?: string | null
  study_title: string
  study_status?: string | null
  phase?: string | null
  study_type?: string | null
  enrollment_count?: number | null
  lead_sponsor?: string | null
  conditions?: string[] | null
  brief_summary?: string | null
  // Trial-quality pack + MeSH (2026-09-18). All optional — the RPC-only
  // path (semantic search response) doesn't return them, only the
  // post-search re-fetch does.
  primary_purpose?: string | null
  lead_sponsor_class?: string | null
  allocation?: string | null
  masking?: string | null
  has_dmc?: boolean | null
  is_fda_regulated_drug?: boolean | null
  is_fda_regulated_device?: boolean | null
  why_stopped?: string | null
  condition_mesh?: string[] | null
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
