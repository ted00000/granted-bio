// Synthesis Agent
// Combines all agent outputs into a cohesive markdown report

import type {
  AllAgentOutputs,
  ReportData,
  ReportPersona,
  FundingStats,
  OrgStats,
  ResearcherStats,
  ProjectItem,
  PatentItem,
  PublicationItem,
  MarketContext,
  SignalsAnalysis,
  InvestorRiskFactors,
  CuratedPublication,
  FieldMaturityAssessment,
  CompetitiveTopology,
  IPLandscapeAssessment,
  WhiteSpaceAnalysis,
  OpportunityMap,
} from './types'
import { logApiUsage } from '@/lib/billing/usage'
import { generateWhiteSpaceAnalysis, computeTopicRelevanceSignal } from './white-space'
import type { TopicRelevanceSignal } from './types'
import { filterTrialsAndPatentsByRelevance, annotateProjectsByRelevance } from './relevance-filter'
import { aggregateTrials } from './agents/trials'
import { generateOpportunityMap } from './opportunity-map'
import { detectSurprisingFindings, type SurprisingFinding } from './surprising'
import { normalizeConfidenceTagSpacing } from './confidence-tags'
import { sanitizeText } from './sanitize'
import { applyPostRenderSubstitutions, stripPiPossessives } from './post-render'
import {
  UNIVERSAL_BAN_BLOCK,
  TWO_POINT_TREND_HEDGE_BLOCK,
  categoryAttributionBlock,
  ipShapeBanBlock,
  HUB_ENTRY_POINT_BAN_BLOCK,
  NAMED_PRODUCT_SYMMETRY_BLOCK,
  trialStatusEnumerationBlock,
  PI_CALLOUT_BAN_BLOCK,
  PRESCRIPTIVE_ORG_BAN_BLOCK,
  noManufacturedRelevanceBlock,
} from './ban-catalog'
import { normalizeOrgName, normalizeJournalName } from '@/lib/format-names'

interface SynthesisContext {
  userId: string
  fundingStats: FundingStats
  topOrganizations: OrgStats[]
  topResearchers: ResearcherStats[]
  dataLimited?: boolean
  persona?: ReportPersona
  /** Human-chosen search interpretation, if the report was generated through the picker UI. */
  interpretation?: { semanticQuery: string; keywordQuery: string; label: string }
  /**
   * ISO timestamp when the report row was created (report.created_at).
   * Used as the "Generated:" date in markdown so it matches whatever the
   * UI / PDF header renders from the DB row — otherwise the synthesis-end
   * timestamp can cross midnight UTC and the two surfaces show different
   * dates on a paid product (r26 audit finding).
   */
  generatedAt?: string
}

// Use the shared UsageTracker interface so per-model tracking + the
// recordModelUsage helper are available uniformly across synthesis,
// classifiers, and audit-agent (2026-09-21 model-accurate billing ship).
import type { UsageTracker } from './llm-json'
import { recordModelUsage } from './llm-json'
import Anthropic from '@anthropic-ai/sdk'

interface SectionInsights {
  funding: string
  clinicalPipeline: string
  patents: string
  publications: string
}

/**
 * Synthesize all agent outputs into a complete report
 */
export async function synthesizeReport(
  topic: string,
  agentOutputs: AllAgentOutputs,
  context: SynthesisContext
): Promise<ReportData> {
  const persona = context.persona || 'researcher'
  console.log(`[Synthesis Agent] Generating ${persona} report for "${topic}"`)

  // Initialize usage tracker for all API calls
  const usageTracker: UsageTracker = { inputTokens: 0, outputTokens: 0 }

  const synthStart = Date.now()
  const stageTiming = (label: string) => {
    const elapsed = ((Date.now() - synthStart) / 1000).toFixed(1)
    console.log(`[Synthesis Agent] +${elapsed}s: ${label}`)
  }

  // Pre-flight scope-integrity check (CellFreeGroup review 2026-08-11).
  // Detect the failure mode where retrieval collapsed the query onto a
  // broader concept — e.g., "cell-free antibody engineering" retrieved
  // 118 projects but 0 of them explicitly mentioned "cell-free" in
  // title or abstract. Left undetected, downstream synthesis then
  // invents cell-free framing for antibody-engineering projects. We
  // compute the on-topic ratio against the interpretation's expanded
  // keyword set (so synonyms count as on-topic — CFPS, IVTT, PURE
  // system, etc. all match a cell-free query) and inject a scope
  // warning at the top of the report when the tier is 'off-topic'.
  // The report still generates — the user paid — but the reader knows
  // upfront that the sample missed the topic.
  const topicRelevance = computeTopicRelevanceSignal(
    topic,
    agentOutputs.projects.items,
    context.interpretation?.keywordQuery,
  )
  if (topicRelevance.tier === 'off-topic' || topicRelevance.tier === 'weak') {
    console.warn(
      `[Synthesis Agent] SCOPE WARNING for "${topic}": on-topic ratio ` +
        `${(topicRelevance.onTopicRatio * 100).toFixed(1)}% (${topicRelevance.onTopicCount}/${agentOutputs.projects.items.length}), tier=${topicRelevance.tier}. ` +
        `Report will be generated with a scope-warning banner.`,
    )
  }

  // Trial + patent topical relevance filter — runs first so downstream
  // synthesis steps (section insights, IP landscape, field maturity) see
  // only the topic-relevant subset instead of items that were pulled in
  // via NIH project linkage but are off-topic (e.g., a T-cell mediation
  // patent linked to a cancer biomarker project). Fails open — on error
  // all items are kept.
  stageTiming('start relevance filter')
  const relevanceResult = await filterTrialsAndPatentsByRelevance(
    topic,
    agentOutputs.trials.items,
    agentOutputs.patents.items,
    usageTracker,
  )
  stageTiming('relevance filter done')
  // Replace items with the filtered/sorted list and recompute EVERY trial
  // roll-up over the kept set — not just byPhase/byStatus. The filter can
  // trim trials substantially (e.g. 180 candidates -> 30 topic-relevant),
  // and rigorCounts/byMasking/byPurpose/byAllocation/byLeadSponsorClass/
  // terminated must track the same denominator the reader sees. Leaving
  // them at the pre-filter population produced incoherent narrative like
  // "109 randomized of 30 trials" and "8 of 180 terminated". aggregateTrials
  // is the same roll-up used at ingest, so ingest and post-filter agree.
  agentOutputs.trials = {
    ...agentOutputs.trials,
    items: relevanceResult.trials,
    ...aggregateTrials(relevanceResult.trials),
  }
  agentOutputs.patents.items = relevanceResult.patents
  // Rebuild byAssignee from the kept patents so counts match what's
  // shown in the Key Patents list and IP Concentration section.
  agentOutputs.patents.byAssignee = recomputePatentsByAssignee(relevanceResult.patents)

  // Topical-relevance verdicts for the top-by-similarity projects. Runs
  // in place, annotating only the candidates that can reach the "Top
  // Projects by Relevance" list (topRelevantProjects ranks by verdict
  // then similarity). Does NOT trim or reorder the full project array —
  // white space, funding stats, and every other consumer still see all
  // projects. Fails open. See annotateProjectsByRelevance for why pure
  // cosine similarity surfaces off-topic methodology-adjacent work.
  await annotateProjectsByRelevance(topic, agentOutputs.projects.items, usageTracker)

  // Generate all LLM content in parallel (first batch)
  stageTiming('start main synthesis batch')
  const [executiveSummary, sectionInsights, signalsAnalysis, curatedPublications, enhancedMarketContext, fieldMaturity, competitiveTopology, ipLandscape, whiteSpace] = await Promise.all([
    generateExecutiveSummary(topic, agentOutputs, context, usageTracker),
    generateSectionInsights(topic, agentOutputs, context, usageTracker),
    generateSignalsAnalysis(topic, agentOutputs, context, usageTracker),
    generateCuratedPublications(topic, agentOutputs, context, usageTracker),
    enhanceMarketContext(topic, agentOutputs.market.context, context, usageTracker),
    generateFieldMaturityAssessment(topic, agentOutputs, context, usageTracker),
    generateCompetitiveTopology(topic, agentOutputs, context, usageTracker),
    generateIPLandscapeAssessment(topic, agentOutputs, context, usageTracker),
    generateWhiteSpaceAnalysis(topic, agentOutputs.projects.items, usageTracker, persona, context.interpretation?.keywordQuery),
  ])
  stageTiming('main synthesis batch done')

  // Replace raw market context with enhanced version
  agentOutputs.market.context = enhancedMarketContext

  // Second batch — three post-batch synthesis steps in parallel. They
  // all depend on the first batch's outputs (executiveSummary for
  // project insights; whiteSpace + ipLandscape for surprising + next
  // steps) but not on each other, so we fire them concurrently.
  // Previously project insights ran sequentially, adding ~30s to the
  // critical path unnecessarily.
  stageTiming('start post-batch synthesis (project insights + surprising + next steps + opportunity map)')
  const [projectInsights, surprisingFindings, nextSteps, opportunityMap] = await Promise.all([
    generateProjectInsights(
      topic,
      topRelevantProjects(agentOutputs.projects.items, 10),
      executiveSummary,
      context,
      usageTracker,
    ).catch((err) => {
      console.warn('[Synthesis Agent] project insights failed, returning empty:', err)
      return {} as Record<string, string>
    }),
    detectSurprisingFindings(
      {
        topic,
        agentOutputs,
        fundingStats: context.fundingStats,
        topOrganizations: context.topOrganizations,
        topResearchers: context.topResearchers,
        whiteSpace,
      },
      usageTracker,
    ).catch((err) => {
      console.warn('[Synthesis Agent] surprising findings failed, returning empty:', err)
      return [] as SurprisingFinding[]
    }),
    generateNextSteps(topic, agentOutputs, context, whiteSpace, ipLandscape, usageTracker).catch((err) => {
      console.warn('[Synthesis Agent] next steps failed, returning empty:', err)
      return ''
    }),
    // Opportunity Map derives from already-generated whiteSpace +
    // fieldMaturity + enhanced market + fundingStats — no new agent/fetch,
    // one prose-only LLM call. Fails soft to null (section omitted).
    generateOpportunityMap(
      topic,
      whiteSpace,
      fieldMaturity,
      agentOutputs.market.context,
      context.fundingStats,
      context.persona || 'researcher',
      usageTracker,
    ).catch((err) => {
      console.warn('[Synthesis Agent] opportunity map failed, returning null:', err)
      return null
    }),
  ])
  stageTiming('post-batch synthesis done')

  // Combine substring + taxonomy signals into a single scope-collapse
  // decision now that White Space has computed (needed for the head-term
  // bucket check). Async because it may invoke the agent gate on
  // suppression candidates. Log every scope-collapse fire AND every
  // suppression — the fire log lets us confirm the banner ships when it
  // should; the suppression log (emitted inside evaluateScopeCollapse)
  // lets us audit whether the gate is over-suppressing without needing
  // to review every generated report.
  const scopeCollapse = await evaluateScopeCollapse(
    topicRelevance,
    whiteSpace,
    agentOutputs.projects.items.length,
    topic,
    usageTracker,
  )
  if (scopeCollapse.fired) {
    console.warn(
      `[Synthesis Agent] SCOPE COLLAPSE detected for "${topic}": reason=${scopeCollapse.reason}, ` +
        `substring-on-topic=${scopeCollapse.onTopicCount}/${scopeCollapse.totalSample}, ` +
        `zero-buckets=[${scopeCollapse.zeroBuckets.map((b) => b.category).join(', ')}]. ` +
        `Banner will render at top of report.`,
    )
  }

  // Assemble markdown report with persona-aware structure
  const markdownContent = assembleMarkdown(topic, agentOutputs, context, executiveSummary, sectionInsights, signalsAnalysis, curatedPublications, fieldMaturity, competitiveTopology, ipLandscape, projectInsights, whiteSpace, surprisingFindings, nextSteps, scopeCollapse, opportunityMap)

  // Run the deterministic report linter against the assembled markdown.
  // If critical violations fire and any are retry-eligible, attempt one
  // LLM correction pass (section-scoped) to fix them, then re-lint. If
  // violations remain after retry, log and ship. See ./lint-retry.ts
  // for correction machinery and ./lint-report.ts for the rule set.
  let finalMarkdown = markdownContent
  try {
    const { lintReport, formatViolations, partitionViolations } = await import('./lint-report')
    const { applyLintCorrections } = await import('./lint-retry')
    let violations = lintReport({
      markdown: finalMarkdown,
      agentOutputs,
      fundingStats: context.fundingStats,
      topResearchers: context.topResearchers,
      whiteSpace,
    })
    if (violations.length > 0) {
      const { critical, warnings } = partitionViolations(violations)
      console.warn(formatViolations(violations))
      console.warn(
        `[Report Linter] Initial pass: ${critical.length} critical, ${warnings.length} warning(s).`,
      )
      // If any critical violations fired, attempt a single retry pass.
      // applyLintCorrections rewrites section-scoped violations via
      // targeted LLM calls; body-wide violations already handled by
      // post-render substitution are skipped.
      //
      // Re-enabled (r38) now that synthesis runs on Inngest. The Vercel
      // 300s ceiling no longer applies to background functions - Inngest
      // functions can run as long as needed, and the retry pass's 60s
      // budget fits comfortably alongside base synthesis (~180-240s)
      // within a single Inngest step. AbortController still enforces
      // per-call timeouts inside lint-retry, so a hung request can't
      // stall the whole run.
      const retryEnabled = process.env.LINT_RETRY_ENABLED !== 'false'
      if (critical.length > 0 && retryEnabled) {
        const corrected = await applyLintCorrections(
          finalMarkdown,
          violations,
          topic,
          usageTracker,
        )
        if (corrected !== finalMarkdown) {
          finalMarkdown = corrected
          // Re-lint against the corrected markdown. Log the delta.
          const post = lintReport({
            markdown: finalMarkdown,
            agentOutputs,
            fundingStats: context.fundingStats,
            topResearchers: context.topResearchers,
            whiteSpace,
          })
          const postPart = partitionViolations(post)
          console.log(
            `[Report Linter] After retry: ${postPart.critical.length} critical (was ${critical.length}), ${postPart.warnings.length} warning(s) (was ${warnings.length}).`,
          )
          if (post.length > 0) {
            console.warn(formatViolations(post))
          }
          violations = post
        }
      }
    } else {
      console.log('[Report Linter] All rules passed on first pass.')
    }

    // Opus audit-agent pass (r44+). Runs on every report by default -
    // AUDIT_AGENT_ENABLED=false disables in emergency. Adds ~$0.83
    // per report. Catches semantic patterns the regex linter and
    // Sonnet retry can't.
    //
    // EMERGENCY DISABLE (r44): the initial deployment wiped tables
    // in the generated report because Opus's offendingText boundaries
    // spanned into markdown tables. Hardened + kept default OFF until
    // safety guards are proven; opt back in with
    // AUDIT_AGENT_ENABLED=true on Vercel.
    const auditAgentEnabled = process.env.AUDIT_AGENT_ENABLED === 'true'
    if (auditAgentEnabled) {
      const { runAuditAgent } = await import('./audit-agent')
      const result = await runAuditAgent(finalMarkdown, topic, usageTracker)
      if (result.markdown !== finalMarkdown) {
        finalMarkdown = result.markdown
        console.log(
          `[Audit Agent] Applied ${result.violationsApplied}/${result.violationsFound} corrections.`,
        )
        // Post-audit lint. Audit-agent sometimes swaps one banned word
        // for another (r47 pattern: "distributed across" → "consolidat";
        // r49 pattern: banned shape word → "rather than converging"). If
        // it introduces critical violations, run one more retry pass
        // targeted at those specifically. r49 audit rationale: without
        // this second pass, audit-agent regressions ship silently.
        let postAuditPass = lintReport({
          markdown: finalMarkdown,
          agentOutputs,
          fundingStats: context.fundingStats,
          topResearchers: context.topResearchers,
          whiteSpace,
        })
        let postAuditPart = partitionViolations(postAuditPass)
        console.log(
          `[Report Linter] After Opus audit-agent: ${postAuditPart.critical.length} critical, ${postAuditPart.warnings.length} warning(s).`,
        )
        if (postAuditPart.critical.length > 0) {
          console.log(
            `[Lint Retry #2] ${postAuditPart.critical.length} critical remaining post-audit — attempting second retry pass.`,
          )
          const corrected2 = await applyLintCorrections(
            finalMarkdown,
            [...postAuditPart.critical, ...postAuditPart.warnings],
            topic,
            usageTracker,
          )
          if (corrected2 !== finalMarkdown) {
            finalMarkdown = corrected2
            postAuditPass = lintReport({
              markdown: finalMarkdown,
              agentOutputs,
              fundingStats: context.fundingStats,
              topResearchers: context.topResearchers,
              whiteSpace,
            })
            postAuditPart = partitionViolations(postAuditPass)
            console.log(
              `[Report Linter] After retry #2: ${postAuditPart.critical.length} critical, ${postAuditPart.warnings.length} warning(s).`,
            )
          }
        }
      } else if (result.violationsFound > 0) {
        console.log(
          `[Audit Agent] Opus surfaced ${result.violationsFound} violation(s) but none were applicable as corrections.`,
        )
      } else {
        console.log('[Audit Agent] Opus found no violations.')
      }
    }
  } catch (err) {
    // Linter should never break report generation. Log and continue.
    console.warn('[Report Linter] Failed to run:', err)
  }
  // Rebind markdownContent to the corrected version for downstream
  // consumers (DB write, return value).
  const finalMarkdownContent = finalMarkdown

  // Completeness gate. r51 audit: the 3D Spatial Multiomics report
  // shipped with a Market Context section that had only its Overview
  // paragraph — every structured sub-section was silently empty because
  // web_search returned no external results and the renderer drops
  // empty sub-sections. This gate runs before persistence and throws
  // if ANY expected section falls below content thresholds. The Inngest
  // wrapper retries on error so the user sees a clean regeneration,
  // never a truncated report.
  const { assertReportComplete } = await import('./validate-completeness')
  assertReportComplete({
    markdown: finalMarkdownContent,
    agentOutputs,
    fundingStats: context.fundingStats,
    reportPersona: persona,
  })

  // Log cumulative API usage for billing. When per-model tracking has
  // been populated (report gen fires Sonnet synthesis + Haiku classifier
  // + Opus audit), write one row per model so Anthropic-side per-model
  // billing matches api_usage row-by-row. When no per-model breakdown
  // exists (e.g. only Sonnet Callsites still using the legacy
  // `tracker.inputTokens += ...` pattern), fall through to a single
  // Sonnet-priced row from the cumulative totals.
  console.log(`[Synthesis Agent] Total API usage: ${usageTracker.inputTokens} input, ${usageTracker.outputTokens} output tokens`)
  const byModel = usageTracker.byModel || {}
  const perModelEntries = Object.entries(byModel).filter(
    ([, counts]) => counts.inputTokens > 0 || counts.outputTokens > 0,
  )
  if (perModelEntries.length > 0) {
    // Compute the residual — tokens accumulated via the legacy path
    // (untracked callsites still incrementing tracker.inputTokens
    // directly). Log as a Sonnet row so the total matches. Once every
    // callsite migrates to recordModelUsage this residual goes to zero
    // and the branch below drops out naturally.
    const perModelInputSum = perModelEntries.reduce((s, [, c]) => s + c.inputTokens, 0)
    const perModelOutputSum = perModelEntries.reduce((s, [, c]) => s + c.outputTokens, 0)
    const residualInput = Math.max(0, usageTracker.inputTokens - perModelInputSum)
    const residualOutput = Math.max(0, usageTracker.outputTokens - perModelOutputSum)
    for (const [model, counts] of perModelEntries) {
      await logApiUsage({
        userId: context.userId,
        endpoint: 'report',
        persona,
        model,
        inputTokens: counts.inputTokens,
        outputTokens: counts.outputTokens,
        cacheReadTokens: counts.cacheReadTokens,
        cacheWriteTokens: counts.cacheWriteTokens,
      })
    }
    if (residualInput > 0 || residualOutput > 0) {
      await logApiUsage({
        userId: context.userId,
        endpoint: 'report',
        persona,
        model: 'claude-sonnet-4-6',
        inputTokens: residualInput,
        outputTokens: residualOutput,
      })
    }
  } else {
    await logApiUsage({
      userId: context.userId,
      endpoint: 'report',
      persona,
      inputTokens: usageTracker.inputTokens,
      outputTokens: usageTracker.outputTokens,
    })
  }

  return {
    executiveSummary,
    marketContext: agentOutputs.market.context,
    fundingStats: context.fundingStats,
    projects: agentOutputs.projects.items.slice(0, 20),
    clinicalTrials: agentOutputs.trials.items,
    patents: agentOutputs.patents.items,
    publications: agentOutputs.publications.items,
    topOrganizations: context.topOrganizations,
    topResearchers: context.topResearchers,
    markdownContent: finalMarkdownContent,
    persona,
    signalsAnalysis,
    curatedPublications,
    surprisingFindings,
    nextSteps,
    fieldMaturity,
    competitiveTopology,
    ipLandscape,
    whiteSpace,
    opportunityMap,
  }
}

/**
 * Generate executive summary using LLM
 * Focused on STRATEGIC insights, not data repetition
 */
async function generateExecutiveSummary(
  topic: string,
  agentOutputs: AllAgentOutputs,
  context: SynthesisContext,
  usageTracker: UsageTracker
): Promise<string> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const client = new Anthropic()
  const persona = context.persona || 'researcher'

  // Count precise matches for Claude's context
  const preciseCount = agentOutputs.projects.items.filter(p => p.match_tier === 'precise').length
  const balancedCount = agentOutputs.projects.items.filter(p => p.match_tier === 'balanced').length

  // Determine dominant category for context
  const topCategory = context.fundingStats.byCategory[0]?.category || 'research'

  // Pre-compute trial status split so the Exec Summary can't overstate
  // "N active or completed" by including terminated/suspended/withdrawn.
  // r29 audit flagged the Exec Summary saying "60 clinical trials are
  // active or completed" when the status table showed 14 were
  // terminated/suspended/withdrawn (only 46 were actually active or
  // completed).
  // 3-way trial status split. r34 audit caught the previous 2-way split
  // dropping "Not Yet Recruiting" into activeOrCompleted, which made
  // "N are active or completed" numerically wrong (a NYR trial hasn't
  // started, so it isn't active). Now split into: active/completed
  // (running or done), not-yet-started (approved but not open),
  // terminated (failed/withdrawn/suspended), other (unknown/available/
  // etc). Prompt hard-forces all four to sum to the total.
  const trialStatusCounts = {
    activeOrCompleted: 0,
    notYetStarted: 0,
    terminated: 0,
    other: 0,
  }
  const ACTIVE_STATUSES = new Set([
    'active, not recruiting',
    'recruiting',
    'enrolling by invitation',
    'completed',
  ])
  const NOT_YET_STATUSES = new Set(['not yet recruiting', 'approved for marketing'])
  const TERMINATED_STATUSES = new Set(['terminated', 'suspended', 'withdrawn'])
  for (const t of agentOutputs.trials.items) {
    const s = (t.study_status || '').toLowerCase().trim()
    if (ACTIVE_STATUSES.has(s)) trialStatusCounts.activeOrCompleted++
    else if (NOT_YET_STATUSES.has(s)) trialStatusCounts.notYetStarted++
    else if (TERMINATED_STATUSES.has(s)) trialStatusCounts.terminated++
    else trialStatusCounts.other++
  }
  const totalTrialsForSummary = agentOutputs.trials.items.length

  const trialSummaries = agentOutputs.trials.items
    .slice(0, 15)
    .map((t) => `- ${t.study_title} (${t.phase || 'Phase N/A'}, ${t.study_status || 'Status N/A'}) - ${t.lead_sponsor || 'Sponsor N/A'}`)
    .join('\n')

  const patentSummaries = agentOutputs.patents.items
    .slice(0, 10)
    .map((p) => `- ${p.patent_title} (${p.assignee || 'Unknown'})`)
    .join('\n')

  // Persona-specific framing
  const personaContext = persona === 'investor'
    ? `You are writing for an INVESTOR evaluating commercial opportunity. Focus on:
- Market opportunity signals (where is money flowing, what's being protected)
- Technology readiness (how close to commercialization)
- Competitive dynamics (who's ahead, who's differentiated)
- Risk factors (what could prevent success)`
    : `You are writing for a RESEARCHER understanding the competitive landscape. Focus on:
- Scientific positioning (what approaches exist, where are gaps)
- Collaboration opportunities (who's doing complementary work)
- Methodological trends (what techniques are emerging)
- Field momentum (accelerating, maturing, or stalling)`

  const prompt = `${personaContext}

## TOPIC: ${topic}
${partialFYPromptDirective(context.fundingStats)}

## FUNDING BY YEAR (most recent first)
${formatYearTrendForPrompt(context.fundingStats.byYear)}

## DATA SUMMARY — VERBATIM NUMBERS (use these EXACT figures when writing percentages; do NOT approximate)
- Total projects: ${context.fundingStats.projectCount} (${preciseCount} Precise-tier, ${balancedCount} Balanced-tier)
- Total funding: ${formatCurrency(context.fundingStats.total)} across ${context.fundingStats.orgCount} organizations
- **Trial status split (use the itemized status counts below verbatim; do NOT collapse them into a "N active or completed" bucket):**
  - Recruiting: ${agentOutputs.trials.byStatus?.['Recruiting'] || 0}
  - Active, not recruiting: ${agentOutputs.trials.byStatus?.['Active, not recruiting'] || 0}
  - Enrolling by invitation: ${agentOutputs.trials.byStatus?.['Enrolling by invitation'] || 0}
  - Completed: ${agentOutputs.trials.byStatus?.['Completed'] || 0}
  - Not yet recruiting: ${agentOutputs.trials.byStatus?.['Not yet recruiting'] || 0}
  - Terminated: ${agentOutputs.trials.byStatus?.['Terminated'] || 0}
  - Suspended: ${agentOutputs.trials.byStatus?.['Suspended'] || 0}
  - Withdrawn: ${agentOutputs.trials.byStatus?.['Withdrawn'] || 0}
  - Total: ${totalTrialsForSummary}
- **Trial primary purpose split (source-truth from ClinicalTrials.gov's designModule.designInfo.primaryPurpose; use these EXACT counts):**${formatTrialPurposeSplitForPrompt(agentOutputs.trials)}
- **Lead sponsor mix (source-truth from CT.gov's sponsorCollaboratorsModule; use these EXACT counts):**${formatTrialSponsorClassForPrompt(agentOutputs.trials)}
- **Trial rigor evidence (deterministic counts over the surfaced trial set; use verbatim when writing about study rigor):**${formatTrialRigorForPrompt(agentOutputs.trials)}
- **Purpose framing rule.** If you cite "N therapeutic trials" or "trials dominated by therapeutics", you MUST use the TREATMENT count from the purpose split above — NOT the legacy is_therapeutic_trial boolean, which defaulted to TRUE on ambiguous titles and biased every therapeutic count upward. When cross-cutting purpose with phase, cite BOTH: e.g., "189 TREATMENT (117 Phase 1, 42 Phase 2, ...), 42 DIAGNOSTIC (mostly N/A phase), 18 SCREENING".
- **NIH Institute administering the grants (source-truth from RePORTER agency_ic_admin.abbreviation):**${formatAdminIcSplitForPrompt(agentOutputs.projects)}
- **Framing rule for admin_ic.** When one IC administers ≥40% of surfaced grants, cite the concentration explicitly ("Predominantly NCI-administered: 68 of 123 grants") — that's a strong signal about who owns the funding decision at NIH. Do NOT collapse multiple ICs into "NIH" — the IC layer is the actionable segmentation.
- **FOA (Funding Opportunity Announcement) clustering — grants under the same NIH call (3+ threshold):**${formatFoaClusteringForPrompt(agentOutputs.projects)}
- **Framing rule for FOA clustering.** When you see 3+ grants under the same FOA, mention it: it indicates a coordinated NIH funding push (RFA/PAR/PA) rather than scattered R01 activity. Example framing: "12 of 123 grants issued under RFA-CA-21-056, signaling a coordinated NCI call for this technology". Do NOT invent FOA-specific narrative for calls not listed above.
- **NIH RCDC spending category tags (top 10 across surfaced projects; NIH's own topic taxonomy, distinct from our internal primary_category):**${formatSpendingCategoriesForPrompt(agentOutputs.projects)}
- **PubMed MeSH descriptors on the surfaced publications (MajorTopic tags, backfilled 2026-09; top 10):**${formatPubMeshForPrompt(agentOutputs.publications)}
- **Framing rule for pub MeSH.** These are MajorTopic descriptors — the tags PubMed indexers judged central to the paper (not incidental mentions). When one descriptor dominates the pub sample, cite it as evidence of research-base concentration. Do NOT list more than 3-4 descriptors in narrative form; itemization gets tedious.
- **Cross-source MeSH overlap (descriptors appearing on BOTH surfaced trials AND surfaced publications):**${formatPubTrialMeshOverlap(agentOutputs.trials, agentOutputs.publications)}
- **Framing rule for cross-source overlap.** Shared MeSH between the trial pipeline and the publication base is a strong signal of research-to-translation alignment on that axis. When shared descriptors are absent despite both sides having MeSH data, cite that gap — it suggests the research base and trial pipeline are addressing different problems within the topic. Use verbatim counts when citing.
- **Framing rule for spending_categories.** These are NIH-emitted tags at project ingest. When primary_category (our classifier) and top spending_categories agree, cite the agreement as validation. When they disagree, note the mismatch as a caveat rather than a contradiction.
- **STRONGLY PREFERRED: COMPACT FRAMING.** Cite trial status using this exact compact template: "${totalTrialsForSummary - trialStatusCounts.terminated} trials in progress, planned, or completed vs ${trialStatusCounts.terminated} terminated/suspended/withdrawn (${totalTrialsForSummary} total)". This form uses the terminated bucket as the anchor (unambiguous negative counts) and always sums correctly to the total. Every audit finds a new way that itemized enumeration goes wrong (dropped categories, incorrect negations, arithmetic slips), so USE THIS COMPACT FORM unless you have a strong specific reason not to.
- **IF you must itemize instead of using the compact form**: enumerate ALL non-zero status categories such that the cited counts sum to ${totalTrialsForSummary} EXACTLY. Sum before writing. If your itemization doesn't sum to ${totalTrialsForSummary}, use the compact form instead. Do NOT partially itemize (citing 4-5 categories but missing 2-3). Do NOT negate absent categories ("with no trials in X") - readers understand unlisted = absent. Every itemization must sum exactly to ${totalTrialsForSummary}.
- **NO PHRASE "N ACTIVE OR COMPLETED".** That label is ambiguous; readers disagree on whether "recruiting" counts as "active".
- **NO OVERLAPPING SUBTOTALS.** Do NOT cite two different subtotals of the same base in the same passage. Example of what's banned: "15 terminated, suspended, or withdrawn (69 total)... terminated and suspended trials (12 combined)." Even if both numbers are correct in isolation (T+S+W=15 AND T+S=12), citing both in one passage makes readers see contradiction. Pick ONE framing per passage (either "15 terminated/suspended/withdrawn" OR "10 terminated + 2 suspended + 3 withdrawn" broken out) and stay with it.
- Do NOT attribute the terminated count to any specific cause ("assay attrition", "assay failure", "clinical failure") without corroborating evidence. If you mention terminations, frame as "worth monitoring" or "warrants investigation."
- Clinical trials: ${agentOutputs.trials.items.length} | Patents: ${agentOutputs.patents.items.length}
- **Category breakdown** (project count and funding by category — CellFreeGroup review 2026-08-11 caught a report that cited "$3.4M" for a category whose actual funding was $7.9M; Sonnet read the "3.4%" share into the dollar slot. Fields are named explicitly to make this impossible). Use the exact numbers below when citing category counts, shares, or funding:
${context.fundingStats.byCategory
  .slice(0, 6)
  .map((c) => {
    const share = ((c.projects / Math.max(context.fundingStats.projectCount, 1)) * 100).toFixed(1)
    return `  - ${formatCategory(c.category)}: projects=${c.projects} | share=${share}% of ${context.fundingStats.projectCount} projects | funding=${formatCurrency(c.funding)}`
  })
  .join('\n')}
- Dominant category: ${formatCategory(topCategory)}

## FULL PROJECT LIST (all ${agentOutputs.projects.items.length} projects — title + org + category, one per line)
${formatAllProjectsCompact(agentOutputs.projects.items)}

## RESEARCH ABSTRACTS (top ${Math.min(30, agentOutputs.projects.items.length)} by funding — scan for patterns, don't describe individual projects)
${formatProjectsWithTiers(agentOutputs.projects.items.slice(0, 30))}

## CLINICAL DEVELOPMENT
${trialSummaries || 'No trials identified'}

## IP ACTIVITY
${patentSummaries || 'No patents identified'}

## MARKET CONTEXT
${agentOutputs.market.context.overview}

---

## YOUR TASK: Write a TIGHT, 3-paragraph strategic executive summary

Rules of thumb (from a critical reviewer):
- **Lead with 2-3 hard quantitative findings**, not with narrative abstraction. Numbers first, interpretation second. The reader has a data-rich report below — the summary should previews the hardest findings, not float above them.
- **Concise. ~250 words total across all three paragraphs.**
- **NO AI tell-tale phrases.** Banned list — do not use, ever:
  - "at a strategic inflection point" / "inflection point"
  - "step-change" / "methodological step-change"
  - "genuine scientific opportunity" / "genuine opportunity" / "genuine methodological opportunity" / "genuine biological differentiation" / any "genuine [noun]" pattern where "genuine" is a modifier on a claim about the field
  - "perhaps most critically"
  - "underscores"
  - "poised to"
  - "landscape reveals"
  These phrases mark AI-generated prose immediately and destroy credibility. "Genuine X" in particular reads as puffery — say what X actually is instead.
- **Ban vague qualifiers.** Replace "significantly", "substantially", "meaningfully" with actual numbers or drop the sentence.
- **Frame observations as observations, not verdicts.** "5 of the top 10 orgs are academic" - good. "The field is accelerating" from a two-point FY trend - hedge: "FY2025 funding was higher than FY2024, but a two-point trend is not by itself proof of acceleration."
- **TWO-POINT TREND HEDGE - REQUIRED, not optional.** If you cite two years of funding side-by-side (e.g. FY2024 $Xm and FY2025 $Ym), you MUST append the hedge "though two data points do not establish a trend" (or equivalent) in the SAME sentence or paragraph. Do NOT write "suggests growing NIH commitment", "suggests accelerating investment", "signals sustained growth", or any trend verb ("rose", "grew", "climbed", "up") without the hedge attached. This rule applies to Exec Summary paragraph 1 (data facts) as much as anywhere else - the hedge is not narrative flourish, it's a factual constraint on what 2 points can show.
- **NUMERIC RIGOR — CRITICAL.** Any percentage or share claim you write MUST come from the "Category shares" list in the DATA SUMMARY above (VERBATIM), or from a table shown below in the report. NEVER approximate. If you want to say "diagnostics-heavy," write "diagnostics account for 60.2% of projects (74 of 123)" not "roughly 70%." If the exact figure isn't in the DATA SUMMARY or a body table, do not write the percentage — describe the pattern qualitatively instead ("diagnostics-dominant"). Loose approximations get spotted in ten seconds by a reader who checks the byCategory table.
- **TAXONOMY SOURCE — name it every time.** The "Category shares" numbers above come from ONE specific taxonomy (the project **funding category** classifier — e.g. "Diagnostics", "Basic Research", "Biotools", "Medical Device"). The White Space section (rendered later in the report) uses a DIFFERENT taxonomy — dimension-based coverage classes like "Biomarker Discovery / Mechanistic Biology". A reader cross-referencing sections will see similar-sounding categories with DIFFERENT counts and reasonably ask "which is which." When you cite a category count in the Executive Summary, you MUST name the taxonomy source in the same sentence. Concrete examples: "5 projects (4.1%) fall in the Basic Research funding category" — GOOD. "5 projects on basic research into cfDNA biogenesis mechanisms" — BAD (invites the reader to compare against the White Space "Biomarker Discovery" count of 4 projects and find a contradiction that isn't one — they're different taxonomies). Rules: (a) use the phrase "funding category" whenever citing byCategory counts; (b) do NOT describe a byCategory count as "the mechanistic gap", "the discovery gap", or any concept-based framing that overlaps with a White Space dimension; (c) if you want to describe a mechanistic/discovery gap, either cite the White Space count directly (once White Space is rendered below) OR use language that doesn't collide with the byCategory names.
- **CROSS-TAXONOMY COLLISION.** Do NOT invoke both taxonomies' counts on the same conceptual gap ("mechanistic", "basic research", "discovery") in the same paragraph. If the funding-category shows Basic Research = 5 and the White Space shows Biomarker Discovery / Mechanistic Biology = 1, DO NOT cite both without an explicit disambiguation sentence. Concrete rule: if you say "5 projects in the Basic Research funding category" and later invoke "the mechanistic gap", the reader will scroll to White Space, see "1 project", and think the report contradicts itself. Fix: either restrict yourself to ONE taxonomy per gap-related claim, or explicitly write "the Basic Research funding category (5 projects) and the White Space Biomarker Discovery / Mechanistic Biology dimension (1 project) measure different things — one is the NIH activity code, the other is a translational-stage classifier." Never let two counts float unattributed.

Three paragraphs, in this order:

**Paragraph 1 - What the data actually shows.** Two or three hardest quantitative facts (funding total + project count + phase distribution + top org concentration). Structure: "Of X projects totaling $YM, Z% cluster around approach A, W trials are in Phase B or later, top P orgs hold Q% of total funding." Concrete.

**Paragraph 2 - Where the interesting cleavages are.** Point at 2-3 concrete positioning observations from the data (specific approaches, specific institutional strategies, specific gaps). Reference actual project numbers or org names where the observation IS about institutional concentration (that's factual signal). Do NOT abstract to "the field is..." — say "Of the 5 methodological clusters identified, X and Y dominate; Z is present but thin."

**Paragraph 3 - What a ${persona} should take away.** 2-3 concrete watchpoints, not generic advice. Tie each to something specific in the data. For researcher: which grant mechanisms and collaborators to consider given the funded landscape. For investor: what technical/clinical milestones matter and what commercial signals to watch.

---

${UNIVERSAL_BAN_BLOCK}

${TWO_POINT_TREND_HEDGE_BLOCK}

${categoryAttributionBlock(context.fundingStats.projectCount, context.fundingStats.total / 1000000)}

${NAMED_PRODUCT_SYMMETRY_BLOCK}

${PI_CALLOUT_BAN_BLOCK}

${PRESCRIPTIVE_ORG_BAN_BLOCK}

${trialStatusEnumerationBlock(agentOutputs.trials.items.length)}

---

**DESCRIPTIVE vs PRESCRIPTIVE — critical rule for how you use organization names.** Named orgs are FINE when you're describing factual concentration ("Johns Hopkins, UCLA, Stanford together hold 40% of large awards"). Named orgs are NOT fine when you're prescribing action toward them ("Johns Hopkins is an obvious collaboration target", "UCLA would be receptive to outreach", "engage with the MGH cluster"). The report is read by the same community it describes — telling readers who to approach reads as calling those orgs out. Rewrite prescriptive framing as pattern-level observations: "the concentration of MCED work in a small set of nodes means differentiation requires a genuinely novel angle" (pattern), not "researchers should approach the JH/UCLA/Mayo cluster" (targeting). Never name individual PIs in the summary at all — PI names belong in the Key Researchers table, not the executive narrative.

OUTPUT FORMAT: Three paragraphs, no headings, no bullet points. Do NOT start with a heading.

SAMPLE-BASED LANGUAGE (still required):
- "Among the projects analyzed..." not "The field has..."
- Prefer "the sample shows" over "the field is"
- Acknowledge NIH-linked scope where it materially affects the reading

**BANNED FIELD-LEVEL ABSOLUTES.** These phrases assert facts about the whole field that the NIH-linked sample cannot support (private industry cfDNA work, ex-US research, and non-NIH federal funding are structurally invisible). Do NOT use:
- "a clear gap exists" / "clear gap in X" / "clear methodological gap" / "clear point-of-care gap" / any "clear [adjective] gap" or "clear gap in [X]" construction. Rewrite as "within the analyzed sample, X is sparse" or "the sample shows thin representation of X"
- "structural underfunding" / "structurally underfunded"
- "the field has abandoned X" / "X is neglected in the field"
- "unmet need" as a field-level claim (fine inside a quoted clinical unmet-need reference)
- Any construction where the sample share (e.g. "4.1% of project share") is used to argue a "structural" or "field-wide" fact.

Rewrite as observation-in-sample language: "Within the analyzed sample, non-plasma biofluids are sparse relative to their biological rationale" or "represents a low share of sample projects (X of Y); whether this reflects true underfunding or NIH-linked scope is not resolvable from this dataset." The observation is fine; the field-level verdict is not.

**BANNED FORWARD-LOOKING ABSOLUTES on market/regulatory/scientific dynamics.** Do NOT write "will pressure", "will force", "will drive", "will increase", "will accelerate", "will require", "will shift", or any similar future-tense absolute for outcomes derived from current events. Use "is likely to", "may pressure", "could shift", "creates pressure for" - matching the same hedge convention the report applies to funding trends and clinical readouts. Rule: any bare future-tense verb ("will ...") applied to an outcome not yet observed = fail. If you must write about a future state, use "is likely to" or "may" as the modal.

**NAMED-PRODUCT CLINICAL HONESTY (Dimension 2 — critical).** If you cite a named clinical program by name in the Executive Summary (GRAIL, Galleri, NHS-Galleri, PATHFINDER 2, Signatera, Shield, DELFI, MRDetect, etc), you MUST present the full picture:
- If a program has both positive AND negative readouts (like GRAIL's Galleri: NHS-Galleri missed primary endpoint AND PATHFINDER 2 showed 7-fold detection increase), cite BOTH in the same paragraph. Do NOT invoke only the miss as the "pivotal watchpoint" without also acknowledging the positive - single-sided framing on a mixed-result program is a Dimension 2 fail.
- If you're using the program as a strategic anchor (e.g., "post-Galleri recalibration toward earlier interception"), the anchor is invalid unless both sides are on the page.
- The Market Context section carries the full both-sides framing; the Executive Summary must not truncate it to just the negative.

FORMATTING: Do NOT use em dashes (—). Use regular hyphens (-) or rewrite sentences.`

  const response = await client.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 2000,
    messages: [
      {
        role: 'user',
        content: prompt,
      },
    ],
  }, {
    // Hard per-call timeout — Anthropic SDK default is 10 min, which
    // stalled Phase 4 synthesis for the full 15-min Vercel budget on
    // report 776acdd0 (2026-09-18). 90s matches the pattern used by
    // every other Sonnet call in this file.
    timeout: 90_000,
  })

  // Track usage
  usageTracker.inputTokens += response.usage.input_tokens
  usageTracker.outputTokens += response.usage.output_tokens

  const textContent = response.content.find((c) => c.type === 'text')
  if (!textContent || textContent.type !== 'text') {
    return 'Executive summary could not be generated.'
  }

  return textContent.text
}

/**
 * Generate insights for each major section
 * Analyzes actual research content from abstracts for substantive insights
 */
async function generateSectionInsights(
  topic: string,
  agentOutputs: AllAgentOutputs,
  context: SynthesisContext,
  usageTracker: UsageTracker
): Promise<SectionInsights> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const client = new Anthropic()

  // Prepare ALL patent abstracts for substantive analysis (full throttle: 25)
  const patentAbstracts = agentOutputs.patents.items
    .slice(0, 25)
    .map((p, i) => {
      const dateLine = p.patent_date ? `\nDate: ${p.patent_date}` : ''
      return `[${i + 1}] "${p.patent_title}" (${p.assignee || 'Unknown assignee'})${dateLine}\n${p.patent_abstract || 'No abstract available'}`
    })
    .join('\n\n---\n\n')

  // Prepare ALL publication abstracts for substantive analysis (full throttle: 25)
  const pubAbstracts = agentOutputs.publications.items
    .slice(0, 25)
    .map((p, i) => {
      const year = p.publication_date ? new Date(p.publication_date).getFullYear() : 'N/A'
      return `[${i + 1}] "${p.publication_title}" (${p.journal || 'Unknown journal'}, ${year})\n${p.abstract || 'No abstract available'}`
    })
    .join('\n\n---\n\n')

  // Prepare ALL trial details for clinical insights (full throttle: 25)
  const trialDetails = agentOutputs.trials.items
    .slice(0, 25)
    .map((t, i) => {
      const conditions = t.conditions?.join(', ') || 'N/A'
      return `[${i + 1}] "${t.study_title}"\nPhase: ${t.phase || 'N/A'} | Status: ${t.study_status || 'N/A'} | Sponsor: ${t.lead_sponsor || 'N/A'}\nConditions: ${conditions} | Enrollment: ${t.enrollment_count?.toLocaleString() || 'N/A'}`
    })
    .join('\n\n')

  const prompt = `You are analyzing research data for "${topic}" to generate substantive section insights for a research intelligence report.
${partialFYPromptDirective(context.fundingStats)}
CRITICAL FRAMING: This data represents a CURATED SAMPLE of ${context.fundingStats.projectCount} high-confidence NIH-funded projects (balanced+ match threshold), not the complete population. Use sample-appropriate language.

MATCH QUALITY TIERS:
- [PRECISE] (similarity ≥50%): Highly relevant to "${topic}" - weight these most heavily
- [BALANCED] (similarity ≥35%): Relevant - standard weight
Projects are ranked by relevance. Give more emphasis to insights from [PRECISE] and early-numbered projects.
When referring to tiers in your narrative output, use title case ("Precise", "Balanced") — the ALL-CAPS bracket form ([PRECISE] / [BALANCED]) is an internal tag only, do not echo it in prose.

---

## FULL PROJECT LIST (all ${agentOutputs.projects.items.length} projects — title + org + category, one per line)
${formatAllProjectsCompact(agentOutputs.projects.items)}

## PROJECT ABSTRACTS (top ${Math.min(25, agentOutputs.projects.items.length)} by funding — analyze for funding insight)

${formatProjectsWithTiers(agentOutputs.projects.items.slice(0, 25)) || 'No project abstracts available'}

**Sample Statistics:**
- Projects: ${context.fundingStats.projectCount} (${agentOutputs.projects.items.filter(p => p.match_tier === 'precise').length} precise, ${agentOutputs.projects.items.filter(p => p.match_tier === 'balanced').length} balanced)
- Total Funding in Sample: ${formatCurrency(context.fundingStats.total)}
- Organizations: ${context.fundingStats.orgCount} | PIs: ${context.fundingStats.piCount}
- Top Categories: ${context.fundingStats.byCategory.slice(0, 3).map(c => `${c.category.replace(/_/g, ' ')} (${c.projects})`).join(', ')}
- Top Orgs: ${context.fundingStats.byOrg.slice(0, 3).map((o) => `${o.org}: ${formatCurrency(o.funding)}`).join(', ')}
- Funding by year: ${formatYearTrendForPrompt(context.fundingStats.byYear)}

---

## CLINICAL TRIALS (analyze for pipeline insight)

${trialDetails || 'No trials identified'}

**Trial Distribution:**
- By Phase: ${JSON.stringify(agentOutputs.trials.byPhase)}
- By Status: ${JSON.stringify(agentOutputs.trials.byStatus)}

---

## PATENT ABSTRACTS (analyze for IP insight)

${patentAbstracts || 'No patents identified'}

**Patent Statistics:**
- Total: ${agentOutputs.patents.items.length} | Recent (2yr): ${agentOutputs.patents.recentCount}
- Top Assignees: ${agentOutputs.patents.byAssignee.slice(0, 3).map((a) => `${a.assignee} (${a.count})`).join(', ') || 'N/A'}

---

## PUBLICATION ABSTRACTS (analyze for academic insight)

${pubAbstracts || 'No publications identified'}

**Publication Statistics:**
- Total: ${agentOutputs.publications.items.length}
- Top Journals: ${agentOutputs.publications.byJournal.slice(0, 3).map(j => `${j.journal} (${j.count})`).join(', ') || 'N/A'}

---

## YOUR TASK

Generate substantive insights for each section by analyzing the ACTUAL CONTENT above. Focus on:

1. **Funding**: What scientific approaches and methodologies are being funded? What therapeutic targets or mechanisms dominate? What does the research focus reveal about priorities?

2. **Clinical Pipeline**: What conditions are being targeted? What's the progression from early to late phase? What sponsors are advancing what types of interventions?

3. **Patents**: What innovations are being protected? What technical areas are generating IP? What does patent activity suggest about commercialization potential?

4. **Publications**: What scientific questions are being addressed? What methodological advances are being published? What journals suggest the field's maturity?

LANGUAGE REQUIREMENTS:
- Use "our analysis reveals", "among the examined projects", "the sample shows"
- AVOID definitive claims like "the field has X total" or "this proves"
- Use confident hedged language: "suggests", "indicates", "appears likely", "may reflect"
- "Among the linked patents..." not "The IP landscape is..."
- "This concentration pattern suggests..." not "Stanford controls..."
- Be SPECIFIC about observations but acknowledge this is a high-confidence sample, not complete census
- Each insight should be 3-4 sentences with real substance

CRITICAL DATA-GROUNDING RULE:
- If you make any claim about presence/absence or counting of specific topics (cancer types, diseases, biofluids, methodologies, organizations), verify against the FULL PROJECT LIST above — NOT the ABSTRACTS section, which is only a subset.
- Never say "no projects on X" or "only one project on Y" unless the FULL PROJECT LIST actually shows that. Prefer qualitative framing ("relatively underrepresented in the sample") when the count is nonzero but small.

${UNIVERSAL_BAN_BLOCK}

${TWO_POINT_TREND_HEDGE_BLOCK}

${ipShapeBanBlock(agentOutputs.patents.items.length)}

${trialStatusEnumerationBlock(agentOutputs.trials.items.length)}

${NAMED_PRODUCT_SYMMETRY_BLOCK}

CLINICAL PIPELINE — DO NOT CHERRY-PICK STATUSES:
When writing the clinicalPipeline insight, do NOT selectively narrate encouraging statuses (Recruiting, Active) while ignoring negative ones. If the trial list contains any Terminated, Withdrawn, or Suspended trials, mention that too — either explicitly ("N terminated trials also in the sample, suggesting the field has seen setbacks") or by using neutral framing ("mixed status distribution including several terminated trials"). Cherry-picking is exactly the failure a reader spots by scanning the list below the narrative.

**AGGREGATE ONLY - NO NAMED ILLUSTRATIVE TRIALS.** Do NOT name a specific trial's sponsor institution as an illustrative example when describing termination/suspension patterns. WRONG: "a suspended City of Hope ctDNA MRD trial in breast cancer illustrates that even well-motivated studies face execution challenges". RIGHT: "at least one suspended MRD trial in the sample illustrates that even well-motivated studies face execution challenges" - drop the institution and disease specifics. The Active Trials table below lists specifics for readers who want them; this narrative stays aggregate. Same rule for Terminated/Withdrawn examples.

**COMPLETE ENUMERATION OR COMPACT FORM — required.** If you cite two or more status counts (e.g. "10 terminated and 2 suspended, alongside 21 recruiting and 10 active-not-recruiting") the numbers you cite MUST sum to the total. Partial enumerations (43 cited of 69 total) fail the linter and mislead the reader. Preferred: use the compact form "N active/planned/completed vs M terminated/suspended/withdrawn (T total)". If you insist on itemizing, include EVERY non-zero status so the counts sum exactly to the total (add "Not yet recruiting", "Completed", "Withdrawn" etc. as needed). Do the arithmetic before writing the sentence.

Produce four insight strings — one per section — via the return_section_insights tool.`

  // Migrated 2026-09-18 from raw text→JSON parse to tool_use. The prior
  // implementation asked Sonnet to emit JSON in prose, then extracted it
  // with a regex fallback. On broad topics (radioligand cancer therapy
  // audit 2026-09-18 report 2c86dccc), Sonnet's output failed the regex,
  // fell back to defaultInsights() with all-empty strings, and the empty
  // funding insight collapsed the "NIH Funding Landscape" section body
  // under the 400-char completeness gate. The completeness gate then
  // threw, Inngest retried the whole synthesis, same failure, again ×3
  // — 45-min report loop. generateStructured uses Anthropic tool_use so
  // the SDK validates the JSON shape at the API layer; no regex, no
  // fallback path.
  const { generateStructured } = await import('./llm-json')
  const schema = {
    type: 'object' as const,
    properties: {
      funding: {
        type: 'string',
        description: '3-4 sentences analyzing what researchers are working on and what the funding patterns reveal about scientific priorities. Sample-hedged language.',
      },
      clinicalPipeline: {
        type: 'string',
        description: '3-4 sentences on what conditions are being targeted, intervention types, and progression through clinical development. MUST include Terminated/Withdrawn/Suspended trials if any are in the sample.',
      },
      patents: {
        type: 'string',
        description: '3-4 sentences on what innovations are being protected and what this indicates about translational potential. Aggregate; no institution names in prescriptive framing.',
      },
      publications: {
        type: 'string',
        description: '3-4 sentences on what scientific questions are being addressed and methodological advances observed.',
      },
    },
    required: ['funding', 'clinicalPipeline', 'patents', 'publications'],
  }
  const parsed = await generateStructured<{
    funding: string
    clinicalPipeline: string
    patents: string
    publications: string
  }>({
    client,
    model: 'claude-sonnet-4-6',
    maxTokens: 1500,
    toolName: 'return_section_insights',
    toolDescription:
      'Return four section-narrative strings (funding, clinicalPipeline, patents, publications) for the research intelligence report. Each 3-4 sentences, sample-hedged.',
    schema,
    prompt,
    timeoutMs: 90_000,
    usageTracker,
  })
  if (!parsed) {
    console.warn('[Synthesis Agent] section insights call returned null')
    return defaultInsights()
  }
  return {
    funding: sanitizeInsight(parsed.funding),
    clinicalPipeline: sanitizeInsight(parsed.clinicalPipeline),
    patents: sanitizeInsight(parsed.patents),
    publications: sanitizeInsight(parsed.publications),
  }
}

/**
 * (Docstring for sanitize logic — implementation now lives in
 * ./sanitize.ts. Kept here for context.)
 * Reject narrative text that appears to be LLM gibberish. Three signals,
 * any of which triggers rejection (returns empty string):
 *   1. All-consonant tokens >=5 chars — normal English words have vowels.
 *   2. Low unique-character ratio in a token >=6 chars — real words
 *      rarely have unique-char/length below 0.4. "ihihhiiliil" has
 *      3 unique / 11 length = 0.27 — clear gibberish signal.
 *   3. Tokens with 3+ consecutive identical characters ("thbdd" etc)
 *      or obvious alternating patterns.
 *
 * Applied via sanitizeText() to every LLM-generated narrative field
 * (not just section insights). r31 audit surfaced garbled tokens in
 * strategicImplications ("ihihhiiliil lidi") and IP narrative
 * ("tillif thk thliid dttibiltfhthbd") that the previous rules didn't
 * catch because they contained vowels and were <7 chars.
 */
function sanitizeInsight(raw: unknown): string {
  return sanitizeText(raw, 'insight')
}

function defaultInsights(): SectionInsights {
  return {
    funding: '',
    clinicalPipeline: '',
    patents: '',
    publications: '',
  }
}

/**
 * Generate persona-specific signals analysis
 */
async function generateSignalsAnalysis(
  topic: string,
  agentOutputs: AllAgentOutputs,
  context: SynthesisContext,
  usageTracker: UsageTracker
): Promise<SignalsAnalysis> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const client = new Anthropic()
  const persona = context.persona || 'researcher'

  // Prepare data summaries for analysis
  const topCategory = context.fundingStats.byCategory[0]?.category || 'research'

  const orgFundingList = context.fundingStats.byOrg
    .slice(0, 10)
    .map((o) => `${o.org}: ${formatCurrency(o.funding)} (${o.projects} projects)`)
    .join('\n')

  const patentAssignees = agentOutputs.patents.byAssignee
    .slice(0, 10)
    .map((a) => `${a.assignee}: ${a.count} patents`)
    .join('\n')

  const trialPhases = Object.entries(agentOutputs.trials.byPhase)
    .map(([phase, count]) => `${phase}: ${count}`)
    .join(', ')

  const yearTrend = formatYearTrendForPrompt(context.fundingStats.byYear)
  const partialDirective = partialFYPromptDirective(context.fundingStats)

  const prompt = persona === 'investor'
    ? `Analyze this research landscape for "${topic}" from an INVESTOR perspective.

## DATA CONTEXT
- ${context.fundingStats.projectCount} NIH projects, ${formatCurrency(context.fundingStats.total)} total funding
- Dominant category: ${formatCategory(topCategory)}
- Clinical trials: ${agentOutputs.trials.items.length} (${trialPhases || 'none'})
- Patents: ${agentOutputs.patents.items.length} (recent 2yr: ${agentOutputs.patents.recentCount})

## FUNDING BY ORG
${orgFundingList}

## FUNDING TREND
${yearTrend}

## IP CONCENTRATION
${patentAssignees || 'No patent assignee data'}

## FULL PROJECT LIST (all ${agentOutputs.projects.items.length} projects in the analyzed sample — title + org + category, one per line)
${formatAllProjectsCompact(agentOutputs.projects.items)}

## PROJECT ABSTRACTS (sample for technology assessment — top ${Math.min(20, agentOutputs.projects.items.length)} by funding)
${formatProjectsWithTiers(agentOutputs.projects.items.slice(0, 20))}

---

Generate INVESTOR-FOCUSED signals analysis.${partialDirective}

CRITICAL DATA-GROUNDING RULE:
- The FULL PROJECT LIST above enumerates every project in the analyzed sample. Use it as the authoritative reference when making claims about what topics, cancer types, diseases, biofluids, or approaches ARE or ARE NOT present in the sample.
- NEVER make a counting claim (e.g., "only one project on X", "no projects address Y") based on the ABSTRACTS section alone — that's only a fraction of the sample. Scan the FULL PROJECT LIST first.
- If you make a numerical claim, it must be verifiable against the FULL PROJECT LIST. When uncertain, use qualitative framing ("relatively underrepresented", "appears sparse") rather than specific counts.

PROJECT CITATIONS:
- When you reference a specific project, cite it by NIH project_number (the first field on each FULL PROJECT LIST line) or by a distinctive fragment of the title. DO NOT use bracket-index citations like "project [21]" — those numbers mean nothing to the reader and cannot be looked up.

SAMPLE-BASED LANGUAGE: This covers NIH-linked data only, not complete market IP/trials. Use confident but hedged language:
- "Among the linked patents..." not "The IP landscape is..."
- "This pattern suggests..." or "The concentration may indicate..."
- "Based on the NIH sample, freedom to operate appears..." not definitive FTO claims
- Acknowledge limitations while providing actionable insight

FORMATTING: Do NOT use em dashes (—). Use regular hyphens (-) or rewrite sentences to avoid them.
BANNED FIELD-LEVEL ABSOLUTES: Do not use "clear gap", "clear methodological gap", "clear point-of-care gap", "clear [any word] gap", "a clear gap exists", "structural underfunding", "structurally underfunded", "will pressure/force/drive/require/shift/increase/accelerate" (any bare future-tense absolute), or the sample-share-to-structural inference pattern where a low sample percentage is used to claim "limited investigation into X relative to translational volume" / "limited mechanistic work" / "underfunded relative to Y" (that turns a share into a field-level judgment), or the softer "N% suggesting X is thin in this sample" pattern (a share paired with "thin", "sparse", "scarce", "meager", "underrepresented" alongside "suggesting" or "indicating" reads as a field-level judgment - the "in this sample" scope word does NOT rescue it), or the sample-gap-may-constrain pattern where a sample-observed gap is cited as a cause of field-level limitations ("that mechanistic gap may constrain sensitivity improvements", "this discovery gap may limit specificity gains" - the "may" hedge does not fix this; the sample cannot support causal claims about what constrains the field). Rewrite as "within the analyzed sample, X is sparse" or "is likely to Y" or "represents a low share of sample projects; whether this reflects true underfunding or NIH-linked scope is not resolvable here".
BANNED AI-TELL PHRASES: Do not use "inflection point", "step-change", "poised to", "underscores", "landscape reveals", "perhaps most critically", or the "genuine [noun]" pattern (any construction where "genuine" modifies a claim-noun — e.g. "genuine opportunity", "genuine gap", "genuine bottleneck", "genuine differentiation", "genuine methodological opportunity"). Drop the modifier and say what the thing IS. Say what the thing IS, not that it is "genuine".

CONFIDENCE + EVIDENCE (REQUIRED FORMAT):
After each substantive claim (an assertion about TRL, commercial readiness, IP concentration, risk, or comparables), append a formatted confidence/evidence block. Use this exact markdown pattern INLINE within the narrative field, at the end of the relevant sentence or paragraph:

  **Confidence: High/Medium/Low** — Evidence: [concrete counts and references, e.g. "10 patents from 4 assignees, 0 in the last 2 years, indicating an aging IP position"]

Confidence scale:
- **High**: claim rests on ≥10 items or clear pattern with multiple corroborators.
- **Medium**: claim rests on 3-9 items OR a plausible pattern with one confounder.
- **Low**: claim rests on ≤2 items OR is a forward-looking inference not directly demonstrated.

Every claim MUST have a confidence tag + evidence line. Do not include claims you can't support with a count or specific reference.

Return JSON only:

{
  "trlAssessment": "2-3 sentences with confidence+evidence tags: Assess technology readiness. What percentage appears early-stage vs. clinical-ready? Are there clear paths to product?",
  "commercialReadiness": "2-3 sentences with confidence+evidence tags: How close to market? What's missing for commercialization? Any existing products?",
  "ipConcentration": "2-3 sentences with confidence+evidence tags: Who owns the IP landscape? Is it fragmented or concentrated? Freedom to operate concerns?",
  "riskFactors": {
    "scientific": "One sentence describing key scientific/technical risk (or null if none)",
    "regulatory": "One sentence describing regulatory pathway risk (or null if none)",
    "competitive": "One sentence describing competitive/market timing risk (or null if none)",
    "execution": "One sentence describing execution/team/capability risk (or null if none)",
    "overall": "One sentence summary of the most critical risk for investors"
  },
  "comparables": "2-3 sentences with confidence+evidence tags: What comparable technologies or companies exist? How have similar investments performed?"
}`
    : `Analyze this research landscape for "${topic}" from a RESEARCHER perspective.

## DATA CONTEXT
- ${context.fundingStats.projectCount} NIH projects, ${formatCurrency(context.fundingStats.total)} total funding
- Dominant category: ${formatCategory(topCategory)}
- Clinical trials: ${agentOutputs.trials.items.length}
- Publications: ${agentOutputs.publications.items.length}

## FUNDING BY ORG
${orgFundingList}

## FUNDING TREND
${yearTrend}

## FULL PROJECT LIST (all ${agentOutputs.projects.items.length} projects in the analyzed sample — title + org + category, one per line)
${formatAllProjectsCompact(agentOutputs.projects.items)}

## PROJECT ABSTRACTS (analyze for positioning — top ${Math.min(25, agentOutputs.projects.items.length)} by funding)
${formatProjectsWithTiers(agentOutputs.projects.items.slice(0, 25))}

---

Generate RESEARCHER-FOCUSED signals analysis.${partialDirective}

CRITICAL DATA-GROUNDING RULE:
- The FULL PROJECT LIST above enumerates every project in the analyzed sample. Use it as the authoritative reference when making claims about what topics, cancer types, diseases, biofluids, or approaches ARE or ARE NOT present in the sample.
- NEVER make a counting claim (e.g., "only one project on X", "no projects address Y") based on the ABSTRACTS section alone — that's only a fraction of the sample. Scan the FULL PROJECT LIST first.

PROJECT CITATIONS:
- When you reference a specific project, cite it by NIH project_number (e.g., "project R01CA123456") or by a distinctive fragment of the title (e.g., "the MAESTRO-Pool project"). The project_number is the first field on each FULL PROJECT LIST line.
- DO NOT use bracket-index citations like "project [21]" or "[15], [72]" — those numbers mean nothing to the reader and cannot be looked up.

DO NOT WRITE GAP OR WHITE SPACE ANALYSIS HERE. The dedicated "White Space Analysis" section (rendered separately) covers coverage gaps with a quantified, multi-dimensional data audit. Focus this section on positioning, collaboration, and methodological trends within what IS funded — leave gaps to the dedicated section.

SAMPLE-BASED LANGUAGE: This covers NIH-funded research, not all activity in this space. Use confident but hedged language:
- "Among the funded projects..." not "The field is..."
- "This pattern suggests..." or "The funding distribution indicates..."
- Acknowledge this represents publicly-funded academic research primarily

${UNIVERSAL_BAN_BLOCK}

${TWO_POINT_TREND_HEDGE_BLOCK}

${ipShapeBanBlock(agentOutputs.patents.items.length)}

${HUB_ENTRY_POINT_BAN_BLOCK}

${PI_CALLOUT_BAN_BLOCK}

${PRESCRIPTIVE_ORG_BAN_BLOCK}

DESCRIPTIVE vs PRESCRIPTIVE — read carefully.
- Naming organizations is FINE when you are describing factual concentration or activity ("methylation appears across UCLA, Johns Hopkins, Stanford").
- Naming organizations is NOT FINE when you are prescribing action toward them ("MGH is a productive collaboration partner", "align with the Johns Hopkins cluster", "engage with UCLA researchers"). Rewrite as pattern-level observations: "the concentration of methylation work in a small set of nodes suggests differentiation requires a genuinely novel angle" — not a directive to approach any specific institution.
- **BANNED "hub" / "entry point" / "access node" / "resource node" framing near an institution name.** Do NOT write "MGH functions as a hub", "X is a methodologically diverse hub", "Y is a collaboration entry point", "Z serves as an access node", or use "gateway", "on-ramp", "portal", "resource node" next to an institution name. That framing tells the reader that org is a good target to approach - same prescriptive read as "reach out to". Rewrite as raw factual concentration ("MGH holds 10 projects across 5 methodological categories") without the hub/entry-point/access-node modifier.
- **BANNED "target" NOUN FORMS pointed at institutions or research groups.** Do NOT write "partnership target", "collaboration target", "engagement target", "high-value partnership target", "high-value collaboration target", "partnership targets", "targets for collaboration", or any "[noun] target" construction that reads as "here's who to pursue." Same rule for verbs: "target [institution X]", "target the [X] cluster", "target this group". Rewrite as pattern-level observation: "the concentration of [approach] work in a small set of nodes means differentiation requires a genuinely novel angle" or drop the recommendation and let the reader decide. Neutral words like "candidate" (as in "candidate approach") are fine; "candidate partner" or "candidate collaborator" is not - same prescriptive read.
- **BANNED "cross-pollination" / "creates conditions where [X]" / "plausible" framings when applied to a named institution.** Do NOT write "MGH's 10 projects create conditions where methodological cross-pollination is plausible", "X's concentration creates favorable conditions for Y", or "the [institution] cluster makes multi-project synergy plausible". Even without directive verbs, this framing markets the named institution as a productive hub - same prescriptive drift as "collaboration target". Rewrite as pure factual concentration ("MGH's 10 projects span 5 methodological categories - a concentration pattern in the analyzed sample") with NO downstream inference about what that concentration enables or invites.
- NEVER name individual principal investigators (PIs) by name in the collaborationSignals, positioningMap, or methodologicalTrends fields. No "PI Zhou at UCLA", no "Dr. Chen's group." The Key Researchers table already carries specifics; narrative sections stay at pattern level so no individual is singled out.
- **DEDUP PROJECT REFERENCES.** If you cite the same project_number more than once in the same narrative field, a reader will notice - r46 audit caught 5R01CA260304-05 listed twice under different descriptions inside the MGH breakdown. Before finalizing each narrative field, scan for duplicate project_number citations and consolidate them into a single reference. Cite each project at most once per narrative field.
- Project numbers (5U01CA...) are fine to cite as provenance. Institution names are fine to cite as descriptors. PI names are OFF LIMITS in these narratives. Prescriptive framing toward named orgs is OFF LIMITS.
- **NAMED-PRODUCT SYMMETRY (clinical honesty).** If you cite a named commercial product by name (DELFI Diagnostics, GRAIL Galleri, Guardant Shield, Freenome, Exact/Cologuard, Natera Signatera, MRDetect, Foundation Medicine, Adaptive Biotech, etc), you MUST either (a) cite the negative or unresolved side of that product's evidence (specificity/PPV concerns, PMA delays, coverage denials, screening-population caveats) alongside any positive framing, or (b) restrict the mention to a factual description of what the product does. Do NOT write "DELFI's fragmentomics approach is well-timed" or "MRDetect's Phase results support X" without acknowledging that real-world / screening-population evidence for the same product is still developing. Single-sided named-product framing costs credibility with a domain reader who knows the landscape.

CONFIDENCE + EVIDENCE (REQUIRED FORMAT):
After each substantive claim (an assertion about position, collaboration pattern, or methodological trend), append a formatted confidence/evidence block. Use this exact markdown pattern INLINE within the narrative field, at the end of the relevant sentence or paragraph:

  **Confidence: High/Medium/Low** — Evidence: [concrete counts and references, e.g. "17 projects, $14.2M funding, methylation appears across UCLA, Johns Hopkins, and Stanford"]

Confidence scale:
- **High**: claim rests on ≥10 projects, clear pattern, corroborated by multiple orgs.
- **Medium**: claim rests on 3-9 projects OR a plausible pattern that has one meaningful confounder (e.g. small sample, single-org concentration).
- **Low**: claim rests on ≤2 projects OR is a forward-looking inference not directly demonstrated by the data.

Every claim MUST have a confidence tag + evidence line. Do not include claims you can't support with a count or specific project reference from the FULL PROJECT LIST.

Return JSON only:

{
  "positioningMap": "2-3 sentences with confidence+evidence tags: What distinct approaches exist in this space? How might a new entrant differentiate?",
  "collaborationSignals": "2-3 sentences with confidence+evidence tags describing multi-method concentration patterns in the sample. Frame descriptively: which institutions hold multiple projects across distinct methodological categories? What does that concentration look like? Do NOT frame as 'who might be good collaborators' or use action verbs - the rendered section header is 'Multi-Method Concentration Patterns', not 'Collaboration Opportunities'. Purely observational.",
  "methodologicalTrends": "2-3 sentences with confidence+evidence tags: What techniques are emerging vs. mature? What methodological pattern stands out among the funded work?"
}`

  try {
    const response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      // 2500 to leave real headroom for confidence+evidence tags —
      // investor persona has 5 fields × ~1000 tokens of added tag text,
      // and 2000 was landing tight enough that a chatty response would
      // truncate mid-JSON. Now that the sequential white-space bottleneck
      // is fixed, latency headroom exists; this only adds ~5s per call.
      max_tokens: 2500,
      messages: [{ role: 'user', content: prompt }],
    }, {
      // Hard per-call timeout so a slow LLM response can't consume the
      // entire serverless-function budget.
      timeout: 90_000,
    })

    // Track usage
    usageTracker.inputTokens += response.usage.input_tokens
    usageTracker.outputTokens += response.usage.output_tokens

    const textContent = response.content.find((c) => c.type === 'text')
    if (!textContent || textContent.type !== 'text') {
      return defaultSignals()
    }

    // Parse JSON from response (handle markdown code blocks)
    let jsonText = textContent.text.trim()
    if (jsonText.startsWith('```')) {
      jsonText = jsonText.replace(/```json?\n?/g, '').replace(/```$/g, '').trim()
    }
    const jsonMatch = jsonText.match(/\{[\s\S]*\}/)
    if (!jsonMatch) {
      console.warn('[Synthesis Agent] No JSON object found in signals response')
      return defaultSignals()
    }

    const parsed = JSON.parse(jsonMatch[0])

    if (persona === 'investor') {
      return {
        positioningMap: '',
        collaborationSignals: '',
        methodologicalTrends: '',
        trlAssessment: normalizeConfidenceTagSpacing(parsed.trlAssessment || ''),
        commercialReadiness: normalizeConfidenceTagSpacing(parsed.commercialReadiness || ''),
        ipConcentration: normalizeConfidenceTagSpacing(parsed.ipConcentration || ''),
        riskFactors: parsed.riskFactors || '',
        comparables: normalizeConfidenceTagSpacing(parsed.comparables || ''),
      }
    } else {
      return {
        positioningMap: normalizeConfidenceTagSpacing(parsed.positioningMap || ''),
        collaborationSignals: normalizeConfidenceTagSpacing(parsed.collaborationSignals || ''),
        methodologicalTrends: normalizeConfidenceTagSpacing(parsed.methodologicalTrends || ''),
        trlAssessment: '',
        commercialReadiness: '',
        ipConcentration: '',
        riskFactors: '',
        comparables: '',
      }
    }
  } catch (error) {
    console.warn('[Synthesis Agent] Failed to generate signals analysis:', error)
    return defaultSignals()
  }
}

function defaultSignals(): SignalsAnalysis {
  return {
    positioningMap: '',
    collaborationSignals: '',
    methodologicalTrends: '',
    trlAssessment: '',
    commercialReadiness: '',
    ipConcentration: '',
    riskFactors: '',
    comparables: '',
  }
}

/**
 * Enhance market context by integrating NIH funding data
 */
async function enhanceMarketContext(
  topic: string,
  rawContext: MarketContext,
  context: SynthesisContext,
  usageTracker: UsageTracker
): Promise<MarketContext> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const client = new Anthropic()

  const topCategory = context.fundingStats.byCategory[0]?.category || 'research'
  const topOrgs = context.fundingStats.byOrg.slice(0, 5).map(o => o.org).join(', ')
  const yearTrend = formatYearTrendForPrompt(context.fundingStats.byYear.slice(0, 3))
  const partialDirective = partialFYPromptDirective(context.fundingStats)

  const prompt = `You are integrating market research with NIH funding data for "${topic}".${partialDirective}

## EXISTING MARKET OVERVIEW (from general knowledge)
${rawContext.overview}

## NIH FUNDING CONTEXT (from our analysis)
- Total NIH funding in sample: ${formatCurrency(context.fundingStats.total)}
- Projects analyzed: ${context.fundingStats.projectCount}
- Primary research category: ${formatCategory(topCategory)}
- Top funded organizations: ${topOrgs}
- Recent funding trend: ${yearTrend}

## TASK

Rewrite the market overview to INTEGRATE the NIH funding data. The new overview should:
1. Connect public funding patterns to commercial activity
2. Note if academic vs. industry focus is apparent
3. Identify any gaps between research activity and commercial development
4. Keep the best insights from the original overview

SAMPLE-BASED LANGUAGE: NIH data represents publicly-funded academic research. Use hedged integration:
- "NIH funding patterns suggest..." not "The market is..."
- "This public investment may indicate..." or "appears to correlate with..."
- Acknowledge NIH sample doesn't capture private/industry R&D

FORMATTING: Do NOT use em dashes (—). Use regular hyphens (-) or rewrite sentences to avoid them.
BANNED FIELD-LEVEL ABSOLUTES: Do not use "clear gap", "clear methodological gap", "clear point-of-care gap", "clear [any word] gap", "a clear gap exists", "structural underfunding", "structurally underfunded", "will pressure/force/drive/require/shift/increase/accelerate" (any bare future-tense absolute), or the sample-share-to-structural inference pattern where a low sample percentage is used to claim "limited investigation into X relative to translational volume" / "limited mechanistic work" / "underfunded relative to Y" (that turns a share into a field-level judgment), or the softer "N% suggesting X is thin in this sample" pattern (a share paired with "thin", "sparse", "scarce", "meager", "underrepresented" alongside "suggesting" or "indicating" reads as a field-level judgment - the "in this sample" scope word does NOT rescue it), or the sample-gap-may-constrain pattern where a sample-observed gap is cited as a cause of field-level limitations ("that mechanistic gap may constrain sensitivity improvements", "this discovery gap may limit specificity gains" - the "may" hedge does not fix this; the sample cannot support causal claims about what constrains the field). Rewrite as "within the analyzed sample, X is sparse" or "is likely to Y" or "represents a low share of sample projects; whether this reflects true underfunding or NIH-linked scope is not resolvable here".
BANNED AI-TELL PHRASES: Do not use "inflection point", "step-change", "poised to", "underscores", "landscape reveals", "perhaps most critically", or the "genuine [noun]" pattern (any construction where "genuine" modifies a claim-noun — e.g. "genuine opportunity", "genuine gap", "genuine bottleneck", "genuine differentiation", "genuine methodological opportunity"). Drop the modifier and say what the thing IS. Say what the thing IS, not that it is "genuine".

Return JSON only:
{
  "overview": "2-3 paragraphs integrating market + NIH funding insights"
}

Keep existing key players, market size, and recent developments unchanged.`

  try {
    const response = await client.messages.create({
      model: 'claude-sonnet-4-6', // Use Sonnet for efficiency
      max_tokens: 1000,
      messages: [{ role: 'user', content: prompt }],
    }, {
      // Hard per-call timeout — see generateExecutiveSummary note.
      timeout: 90_000,
    })

    // Track usage
    usageTracker.inputTokens += response.usage.input_tokens
    usageTracker.outputTokens += response.usage.output_tokens

    const textContent = response.content.find((c) => c.type === 'text')
    if (!textContent || textContent.type !== 'text') {
      return rawContext
    }

    // Parse JSON
    let jsonText = textContent.text.trim()
    if (jsonText.startsWith('```')) {
      jsonText = jsonText.replace(/```json?\n?/g, '').replace(/```$/g, '').trim()
    }
    const jsonMatch = jsonText.match(/\{[\s\S]*\}/)
    if (!jsonMatch) {
      return rawContext
    }

    const parsed = JSON.parse(jsonMatch[0])

    return {
      ...rawContext,
      overview: parsed.overview || rawContext.overview,
      // Structured marketSizing is preserved as-is from the market
      // agent — this synthesis step only rewrites the `overview`
      // narrative; the sizing numbers stay put.
      marketSizing: rawContext.marketSizing ?? null,
      sources: [...rawContext.sources, 'NIH RePORTER funding analysis'],
    }
  } catch (error) {
    console.warn('[Synthesis Agent] Failed to enhance market context:', error)
    return rawContext
  }
}

/**
 * Generate curated publications with explanations
 */
async function generateCuratedPublications(
  topic: string,
  agentOutputs: AllAgentOutputs,
  context: SynthesisContext,
  usageTracker: UsageTracker
): Promise<CuratedPublication[]> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const { generateStructured } = await import('./llm-json')
  const client = new Anthropic()
  const persona = context.persona || 'researcher'

  if (agentOutputs.publications.items.length === 0) {
    return []
  }

  // Prepare publication details for curation. Bumped 25 → 50 so the
  // LLM has a wider pool to find landmark papers. Prompt still asks
  // for 3-5, so this doesn't inflate output count — just improves
  // recall on topics with many linked pubs where landmarks might
  // rank 25th-50th by relevance score.
  const pubDetails = agentOutputs.publications.items
    .slice(0, 50)
    .map((p, i) => {
      const year = p.publication_date ? new Date(p.publication_date).getFullYear() : 'N/A'
      return `[${i + 1}] PMID: ${p.pmid}
Title: ${p.publication_title}
Journal: ${p.journal || 'N/A'} | Year: ${year}
Authors: ${p.authors || 'N/A'}
Abstract: ${p.abstract || 'No abstract available'}`
    })
    .join('\n\n---\n\n')

  const prompt = `From these ${agentOutputs.publications.items.length} publications linked to "${topic}" research:

${pubDetails}

---

Select the 3-5 MOST SIGNIFICANT publications for a ${persona === 'investor' ? 'life science investor' : 'researcher entering this field'}.

For each, explain WHY it matters. Consider:
- Foundational papers that define the field
- Methodological advances that enabled new research
- Recent breakthroughs with translational potential
- Reviews that provide comprehensive understanding

SAMPLE-BASED LANGUAGE: These are publications linked to NIH-funded projects in our sample. Use language like "among the linked publications" rather than claiming these are the definitive papers in the field.

${noManufacturedRelevanceBlock(topic)}

FORMATTING: Do NOT use em dashes (—). Use regular hyphens (-) or rewrite sentences to avoid them.
BANNED FIELD-LEVEL ABSOLUTES: Do not use "clear gap", "clear methodological gap", "clear point-of-care gap", "clear [any word] gap", "a clear gap exists", "structural underfunding", "structurally underfunded", "will pressure/force/drive/require/shift/increase/accelerate" (any bare future-tense absolute), or the sample-share-to-structural inference pattern where a low sample percentage is used to claim "limited investigation into X relative to translational volume" / "limited mechanistic work" / "underfunded relative to Y" (that turns a share into a field-level judgment), or the softer "N% suggesting X is thin in this sample" pattern (a share paired with "thin", "sparse", "scarce", "meager", "underrepresented" alongside "suggesting" or "indicating" reads as a field-level judgment - the "in this sample" scope word does NOT rescue it), or the sample-gap-may-constrain pattern where a sample-observed gap is cited as a cause of field-level limitations ("that mechanistic gap may constrain sensitivity improvements", "this discovery gap may limit specificity gains" - the "may" hedge does not fix this; the sample cannot support causal claims about what constrains the field). Rewrite as "within the analyzed sample, X is sparse" or "is likely to Y" or "represents a low share of sample projects; whether this reflects true underfunding or NIH-linked scope is not resolvable here".
BANNED AI-TELL PHRASES: Do not use "inflection point", "step-change", "poised to", "underscores", "landscape reveals", "perhaps most critically", or the "genuine [noun]" pattern (any construction where "genuine" modifies a claim-noun — e.g. "genuine opportunity", "genuine gap", "genuine bottleneck", "genuine differentiation", "genuine methodological opportunity"). Drop the modifier and say what the thing IS. Say what the thing IS, not that it is "genuine".

Call record_curated_publications with an array of 3-5 items. Use the EXACT
PMID strings from the input above — do NOT invent PMIDs and do NOT reuse
the same PMID twice.

CRITICAL ANTI-HALLUCINATION CHECK — include an "abstractQuote" field per
item. This must be a 6-15 word DIRECT VERBATIM QUOTE copied exactly from
THAT specific pmid's abstract above. The system will programmatically
verify the quote appears in the source abstract for the pmid you chose.
If your significance/keyFinding is describing a DIFFERENT paper than the
pmid you cited (a common failure mode), your abstractQuote will not
match the pmid's actual abstract and the entry will be dropped. Copy
the quote character-for-character from the abstract text shown above.

The title, journal, and year will be filled in by the system from the source
data, so omit them from the tool call.`

  interface CuratedPubRaw {
    pmid: string
    significance: string
    keyFinding: string
    abstractQuote: string
  }

  const result = await generateStructured<{ items?: CuratedPubRaw[] }>({
    client,
    model: 'claude-sonnet-4-6',
    prompt,
    // Bumped from 1500 to cover the abstractQuote validation field.
    maxTokens: 2000,
    timeoutMs: 90_000,
    usageTracker,
    toolName: 'record_curated_publications',
    toolDescription:
      'Record 3-5 must-read publications from the input list, with per-item significance and a verbatim abstract quote for verification.',
    schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 3,
          maxItems: 5,
          items: {
            type: 'object',
            properties: {
              pmid: {
                type: 'string',
                description: 'EXACT PMID from the input list. Never invent.',
              },
              significance: {
                type: 'string',
                description: '1-2 sentences on why this paper matters for the field.',
              },
              keyFinding: {
                type: 'string',
                description: 'One-sentence key takeaway from the paper.',
              },
              abstractQuote: {
                type: 'string',
                description:
                  '6-15 word verbatim quote copied EXACTLY from THIS pmid\'s abstract above. Used to verify the LLM is describing the same paper as the pmid.',
              },
            },
            required: ['pmid', 'significance', 'keyFinding', 'abstractQuote'],
          },
        },
      },
      required: ['items'],
    },
  })

  if (!result) return []

  try {
    const parsedRaw = Array.isArray(result.items) ? result.items : []
    if (parsedRaw.length === 0) return []

    // Hydrate title/journal/year from the source data — the model only
    // returns pmid + significance + keyFinding now. This eliminates two
    // historical failure modes:
    //   1. Two entries returned with the same PMID but different titles
    //      (LLM duplicating a pick under different framings).
    //   2. PMIDs the model hallucinated that don't exist in our input.
    // We also dedupe by pmid (first occurrence wins) so a same-PMID
    // duplicate from the model collapses to one entry instead of rendering
    // twice.
    const sourceByPmid = new Map<string, PublicationItem>()
    for (const p of agentOutputs.publications.items) {
      if (p.pmid) sourceByPmid.set(String(p.pmid), p)
    }

    const seen = new Set<string>()
    const hydrated: CuratedPublication[] = []
    for (const raw of parsedRaw) {
      if (!raw || typeof raw !== 'object') continue
      const pmid = raw.pmid ? String(raw.pmid) : ''
      if (!pmid || seen.has(pmid)) continue
      const source = sourceByPmid.get(pmid)
      if (!source) {
        console.warn(`[Synthesis Agent] Curated PMID ${pmid} not in input set — skipping`)
        continue
      }
      // Verify the LLM's description actually matches THIS pmid's paper.
      // Failure mode from Fable 5 audit: LLM cites pmid X (meningioma
      // review) but writes significance/keyFinding about paper Y (lung
      // cfDNA methylation). The abstractQuote is our verification —
      // it must appear verbatim in the source abstract. If it doesn't,
      // the LLM's description is describing a different paper and
      // shipping it would render a title/interpretation mismatch that
      // discredits the whole publications section. Prefer to drop the
      // entry silently than to ship a hallucinated match.
      const quote = typeof raw.abstractQuote === 'string' ? raw.abstractQuote.trim() : ''
      const abstract = (source.abstract || '').trim()
      if (!quote || !abstract) {
        console.warn(`[Synthesis Agent] Curated PMID ${pmid} missing quote or abstract — skipping`)
        continue
      }
      // Case-insensitive, whitespace-tolerant containment check. The
      // LLM sometimes normalizes spacing so we normalize both sides.
      const normalizeForMatch = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()
      if (!normalizeForMatch(abstract).includes(normalizeForMatch(quote))) {
        console.warn(
          `[Synthesis Agent] Curated PMID ${pmid} abstractQuote NOT FOUND in source abstract — LLM likely described a different paper. Dropping.`,
        )
        console.warn(`  Quote: "${quote}"`)
        console.warn(`  Abstract prefix: "${abstract.slice(0, 200)}..."`)
        continue
      }
      seen.add(pmid)
      // Prefer pub_year (cleanly populated by the metadata fetcher's regex)
      // over deriving from publication_date — many rows have NULL date but
      // a valid year because PubMed's pubdate format ("Mar-Apr 2024",
      // "Spring 2024") doesn't parse to a date but the year regex still
      // succeeds. Falling back to publication_date and finally the LLM's
      // year guess keeps the path graceful.
      let year: number | null = source.pub_year ?? null
      if (year === null && source.publication_date) {
        const derived = new Date(source.publication_date).getFullYear()
        if (!isNaN(derived)) year = derived
      }
      hydrated.push({
        pmid,
        title: source.publication_title || 'Untitled',
        journal: source.journal || null,
        year,
        significance: typeof raw.significance === 'string' ? raw.significance : '',
        keyFinding: typeof raw.keyFinding === 'string' ? raw.keyFinding : '',
      })
    }
    return hydrated
  } catch (error) {
    console.warn('[Synthesis Agent] Failed to generate curated publications:', error)
    return []
  }
}

/**
 * Generate Field Maturity Assessment
 * Synthesizes preprint ratio, trial phases, and patent activity into TRL-style assessment
 */
async function generateFieldMaturityAssessment(
  topic: string,
  agentOutputs: AllAgentOutputs,
  context: SynthesisContext,
  usageTracker: UsageTracker
): Promise<FieldMaturityAssessment> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const client = new Anthropic()

  // Calculate preprint ratio (estimate - publications from preprint servers)
  const totalPubs = agentOutputs.publications.items.length
  const preprintKeywords = ['biorxiv', 'medrxiv', 'arxiv', 'preprint', 'ssrn']
  const preprintCount = agentOutputs.publications.items.filter(p => {
    const journal = (p.journal || '').toLowerCase()
    return preprintKeywords.some(kw => journal.includes(kw))
  }).length
  const preprintRatio = totalPubs > 0 ? preprintCount / totalPubs : 0

  // Analyze trial phases
  const trialPhases = agentOutputs.trials.byPhase
  const hasLatePhase = (trialPhases['Phase 3'] || 0) > 0 || (trialPhases['Phase 4'] || 0) > 0
  const hasMidPhase = (trialPhases['Phase 2'] || 0) > 0
  const hasEarlyPhase = (trialPhases['Phase 1'] || 0) > 0 || (trialPhases['Early Phase 1'] || 0) > 0
  const totalTrials = agentOutputs.trials.items.length
  // Pre-computed counts the LLM must use verbatim — prevents the r28
  // pattern where the model said "59 trials categorized as N/A or
  // unknown phase" and only counted N/A (missing Unknown=1), so the
  // narrative arithmetic contradicted the phase table.
  const naCount = trialPhases['N/A'] || 0
  const unknownCount = trialPhases['Unknown'] || 0
  const naOrUnknownCount = naCount + unknownCount
  const phaseLabeledCount = totalTrials - naOrUnknownCount
  const observationalCount = agentOutputs.trials.items.filter(
    (t) => (t.study_type || '').toUpperCase() === 'OBSERVATIONAL',
  ).length
  const interventionalCount = agentOutputs.trials.items.filter(
    (t) => (t.study_type || '').toUpperCase() === 'INTERVENTIONAL',
  ).length
  // Interventional trials with an actual phase label. The pattern the
  // r28 audit flagged: byPhase count of Phase 1+2+3+4 doesn't equal the
  // interventional count, because some interventional trials are
  // unphased. Narrative that says "phase-labeled = interventional" is
  // wrong; we want "phase-labeled = the phased subset of interventional."
  const interventionalWithPhase = agentOutputs.trials.items.filter((t) => {
    if ((t.study_type || '').toUpperCase() !== 'INTERVENTIONAL') return false
    const p = (t.phase || '').toLowerCase()
    return p.includes('phase') && !p.includes('n/a') && !p.includes('unknown')
  }).length

  // Analyze patent recency
  const recentPatents = agentOutputs.patents.recentCount
  const totalPatents = agentOutputs.patents.items.length
  const patentRecencyRatio = totalPatents > 0 ? recentPatents / totalPatents : 0

  const persona = context.persona || 'researcher'
  const prompt = `Assess the FIELD MATURITY / TECHNOLOGY READINESS for "${topic}" based on these quantitative signals.

READER PERSONA: **${persona}** — tailor the strategicImplications field accordingly.


## PUBLICATION SIGNALS
- Total linked publications: ${totalPubs}
- Preprint ratio: ${(preprintRatio * 100).toFixed(0)}% (${preprintCount} preprints)
- Note: Higher preprint ratio suggests emerging field; established fields have more peer-reviewed pubs

## CLINICAL TRIAL SIGNALS
- Total trials: ${totalTrials}
- **CRITICAL: DENOMINATOR DISCIPLINE.** The only valid trial-count denominator is ${totalTrials}. Do NOT invent smaller denominators ("25 reviewed trials", "the reviewed subset", "18 relevant trials", "the interventional cohort of X") - if you didn't compute the subset from the data provided above, don't cite a subset count. Any "N trials" claim in your output must map to a count derivable from the exact numbers above (${totalTrials} total, ${interventionalCount} interventional, ${observationalCount} observational, ${phaseLabeledCount} phase-labeled, ${naOrUnknownCount} N/A+Unknown phase). Do NOT write "among the 25 reviewed trials" or any similar orphan-denominator framing.
- Phase distribution: ${JSON.stringify(trialPhases)}
- N/A phase (observational + others by design): ${naCount}
- Unknown phase (data missing): ${unknownCount}
- **Use verbatim if you cite it:** N/A + Unknown combined = ${naOrUnknownCount} trials.
- Phase-labeled trials (Phase 1-4 combined): ${phaseLabeledCount}
- Observational trials: ${observationalCount}. Interventional trials: ${interventionalCount}. Of the ${interventionalCount} interventional, only ${interventionalWithPhase} carry an actual phase label - the remaining ${Math.max(0, interventionalCount - interventionalWithPhase)} interventional trials are unphased.

**CRITICAL - PHASE-LABELED / INTERVENTIONAL FRAMING (BANNED CONSTRUCTIONS):**
Do NOT write ANY of these constructions in maturityNarrative, evidenceSummary, or strategicImplications:
- "${interventionalWithPhase} phase-labeled interventional trials" (collapses "phase-labeled" and "interventional" into 1:1 identity - implies interventional=${interventionalWithPhase} when it's ${interventionalCount})
- "the phase-labeled interventional trials" (same collapse)
- "${interventionalWithPhase} interventional trials with phase labels" (borderline - still confuses the counts)

REQUIRED framing when citing phase-labeled counts (use these VERBATIM):
- "${interventionalWithPhase} phase-labeled trials (the phased subset of ${interventionalCount} interventional)"
- OR: "the ${interventionalWithPhase} trials carrying an actual phase label - a subset of the ${interventionalCount} interventional trials in the sample"
- OR the two counts listed separately: "${interventionalCount} interventional trials, of which ${interventionalWithPhase} carry a phase label"

The point: any mention of phase-labeled counts MUST also acknowledge the ${interventionalCount} interventional total in the same sentence, so a reader cannot conflate the two.
- Has late-stage (Phase 3/4): ${hasLatePhase ? 'Yes' : 'No'}
- Has mid-stage (Phase 2): ${hasMidPhase ? 'Yes' : 'No'}
- Has early-stage (Phase 1): ${hasEarlyPhase ? 'Yes' : 'No'}

## TRIAL RIGOR SIGNALS (source-truth from CT.gov protocolSection — 2026-09-18 audit)
${formatTrialRigorForPrompt(agentOutputs.trials)}
- **Rigor read for evidenceSummary:** cite these counts verbatim. Randomized + double-blinded + DMC is the statistical-rigor gold standard. Do NOT paraphrase counts. Sample framing you MAY use verbatim: "Of ${agentOutputs.trials.rigorCounts?.total ?? 0} trials, ${agentOutputs.trials.rigorCounts?.randomized ?? 0} are RANDOMIZED and ${agentOutputs.trials.rigorCounts?.doubleBlindedOrHigher ?? 0} carry DOUBLE-blinded or higher masking; ${agentOutputs.trials.rigorCounts?.withDmc ?? 0} have an explicit Data Monitoring Committee. Statistical rigor is [High/Medium/Low]."
- **Do NOT** collapse the rigor counts into a single "rigorous / not rigorous" binary — always cite the specific dimensions (randomization vs blinding vs DMC). They can diverge (e.g. a randomized trial without blinding).
- **Purpose framing rule.** Any "therapeutic" or "diagnostic" trial count in Field Maturity MUST come from primary_purpose (see the DATA SUMMARY block in the exec summary prompt) — not from is_therapeutic_trial, which biased upward on ambiguous titles.

## PATENT SIGNALS
- Total patents: ${totalPatents}
- Recent (last 2 years): ${recentPatents}
- Recency ratio: ${(patentRecencyRatio * 100).toFixed(0)}%
- Note: High recent activity = accelerating; low recent = established or stalling

## RESEARCH CONTEXT
- NIH projects: ${context.fundingStats.projectCount}
- Total funding: $${(context.fundingStats.total / 1000000).toFixed(1)}M
- Top category: ${context.fundingStats.byCategory[0]?.category || 'research'}
- Funding by year: ${formatYearTrendForPrompt(context.fundingStats.byYear)}
${partialFYPromptDirective(context.fundingStats)}
---

Based on these signals, provide a Technology Readiness Level (TRL) assessment.

TRL Reference:
- TRL 1-2: Basic research, phenomena observed
- TRL 3-4: Proof of concept, lab validation
- TRL 5-6: Technology demonstration, prototype
- TRL 7-8: System complete, operational
- TRL 9: Full deployment/commercialization

SAMPLE-BASED LANGUAGE: These metrics come from NIH-linked data. Use confident but hedged language:
- "Based on the linked trials and patents, the technology appears to be at..."
- "The sample suggests TRL..." not "The technology is at TRL..."
- "This pattern may indicate..." or "suggests maturity level of..."

CRITICAL — STATISTICAL HONESTY: When a denominator is small, the percentage is not reliably interpretable. Apply these rules strictly:
- If totalPubs (${totalPubs}) is below 10, do NOT lean on the preprint ratio as a meaningful signal. State explicitly that "with only ${totalPubs} linked publications, the ${(preprintRatio * 100).toFixed(0)}% preprint ratio is not statistically interpretable" or similar honest phrasing. Discuss what is observable about journal mix instead.
- If totalPatents (${totalPatents}) is below 5, do NOT treat the recency ratio as a trend. Say "with only ${totalPatents} linked patents, recency ratios are not interpretable as trend signals" or similar.
- If totalTrials (${totalTrials}) is below 3, treat phase distribution as descriptive, not statistical.
- Never imply "the field has X" or "the field is doing Y" based on a small absolute count. Frame as "the linked sample contains X" or "no Y was observed in the sample."
- **TWO-POINT FUNDING TREND HEDGE — applies to strategicImplications especially.** If you cite two years of funding side-by-side (e.g. FY2024 vs FY2025), you MUST NOT describe the change as "a clear upward trajectory", "accelerating funding", "sustained growth", or any other trend language. Two data points do not establish a trend. Say "FY2024 to FY2025 rose from $Xm to $Ym in the sample, though two data points do not establish a trend" or similar. This rule holds for every field in this response, INCLUDING strategicImplications — a single hedge in the narrative doesn't license a dropped hedge in the strategic take.

FORMATTING: Do NOT use em dashes (—). Use regular hyphens (-) or rewrite sentences to avoid them.
BANNED FIELD-LEVEL ABSOLUTES: Do not use "clear gap", "clear methodological gap", "clear point-of-care gap", "clear [any word] gap", "a clear gap exists", "structural underfunding", "structurally underfunded", "will pressure/force/drive/require/shift/increase/accelerate" (any bare future-tense absolute), or the sample-share-to-structural inference pattern where a low sample percentage is used to claim "limited investigation into X relative to translational volume" / "limited mechanistic work" / "underfunded relative to Y" (that turns a share into a field-level judgment), or the softer "N% suggesting X is thin in this sample" pattern (a share paired with "thin", "sparse", "scarce", "meager", "underrepresented" alongside "suggesting" or "indicating" reads as a field-level judgment - the "in this sample" scope word does NOT rescue it), or the sample-gap-may-constrain pattern where a sample-observed gap is cited as a cause of field-level limitations ("that mechanistic gap may constrain sensitivity improvements", "this discovery gap may limit specificity gains" - the "may" hedge does not fix this; the sample cannot support causal claims about what constrains the field). Rewrite as "within the analyzed sample, X is sparse" or "is likely to Y" or "represents a low share of sample projects; whether this reflects true underfunding or NIH-linked scope is not resolvable here".
BANNED AI-TELL PHRASES: Do not use "inflection point", "step-change", "poised to", "underscores", "landscape reveals", "perhaps most critically", or the "genuine [noun]" pattern (any construction where "genuine" modifies a claim-noun — e.g. "genuine opportunity", "genuine gap", "genuine bottleneck", "genuine differentiation", "genuine methodological opportunity"). Drop the modifier and say what the thing IS. Say what the thing IS, not that it is "genuine".

CONFIDENCE + EVIDENCE (REQUIRED FORMAT):
Append this exact markdown pattern inline at the end of each field's content. Tagging rules:
- **maturityNarrative**: ONE tag at the very end of the entire field, not one per paragraph. The narrative describes a single TRL judgment — one tag suffices. Do NOT add a second tag mid-narrative just because you introduce a supporting fact; a supporting fact is not a separate claim.
- **evidenceSummary**: one tag per bulleted item (preprintRatio, trialProgression, patentActivity) — these are three distinct claims about three independent evidence streams.
- **strategicImplications**: ONE tag at the very end of the field.

Pattern:

  **Confidence: High/Medium/Low** — Evidence: [concrete counts, e.g. "8 Phase 2 trials, 3 Phase 1, no Phase 3/4 across ${totalTrials} total linked trials"]

Confidence scale — apply these thresholds strictly:
- **High**: signal rests on ≥15 total items (pubs/trials/patents combined) AND is corroborated by at least two independent evidence streams (e.g., trial progression AND publication growth AND patent activity all agree).
- **Medium**: ≥5 items in one evidence stream, or moderate signals across two streams.
- **Low**: <5 items in the deciding stream. Explicitly state the sample size limitation.

For the trlEstimate itself: assign confidence based on whether ALL three signals (pubs, trials, patents) align on the same maturity band. Alignment = High. Disagreement or thin data = Medium/Low.

${UNIVERSAL_BAN_BLOCK}

${TWO_POINT_TREND_HEDGE_BLOCK}

${trialStatusEnumerationBlock(totalTrials)}

CATEGORY ATTRIBUTION - REQUIRED FORM:
When you cite a funding category (diagnostics, biotools, therapeutics, basic_research, etc.) in either maturityNarrative or strategicImplications, you MUST either:
(a) attach the category's OWN count in "(N of ${context.fundingStats.projectCount})" or "N%" form directly to the category — e.g. "diagnostics (74 of ${context.fundingStats.projectCount})" or "diagnostics account for 60.2%"; OR
(b) do not cite a category alongside the sample-total figures ($${(context.fundingStats.total / 1000000).toFixed(1)}M or ${context.fundingStats.projectCount} projects) at all.

**BANNED CONSTRUCTIONS** (r48 audit caught these):
- "$${(context.fundingStats.total / 1000000).toFixed(1)}M across ${context.fundingStats.projectCount} projects, concentrated in diagnostics" — WRONG. Diagnostics is a subset with its own count; the sample-total figures apply to the whole sample.
- "concentration of NIH funding in diagnostics ($${(context.fundingStats.total / 1000000).toFixed(1)}M across ${context.fundingStats.projectCount} projects)" — WRONG for same reason.

**CORRECT**:
- "diagnostics account for 60.2% of projects (74 of ${context.fundingStats.projectCount}) in the NIH-linked sample, reinforces that the technology sits in translational validation"
- "the diagnostics funding category (74 of ${context.fundingStats.projectCount}, 60.2%) dominates the sample"

The linter enforces this — sentences that cite sample-total figures alongside a category name without explicit subset attribution get flagged as no-sample-total-as-category critical violations.

BENCHMARK COMPARISON (REQUIRED):
Provide a concrete historical reference point for the estimated TRL. Format: one sentence naming a comparable technology at a similar development stage in the past, and roughly when. Examples of the shape (do not copy verbatim — pick a reference relevant to THIS topic):
- "TRL 5-6 is comparable to where CRISPR-based gene editing was in 2015-2017, before broad clinical adoption but with mounting Phase 1/2 activity."
- "TRL 3-4 is roughly where mRNA vaccines sat in 2010, with strong lab validation but limited clinical demonstration."
The benchmark should be specific and defensible — a real historical parallel, not a vague comparison.

Return JSON only:
{
  "trlEstimate": "TRL X-Y" or narrative like "Early Research (TRL 1-3)",
  "maturityNarrative": "2-3 sentences with confidence+evidence tags explaining the overall maturity assessment and what it means for someone entering this space",
  "benchmarkComparison": "One sentence comparing this TRL to a specific historical technology at the same stage",
  "evidenceSummary": {
    "preprintRatio": "One sentence with confidence+evidence tag interpreting the preprint ratio — apply small-N rule above when totalPubs < 10",
    "trialProgression": "One sentence with confidence+evidence tag interpreting the trial phase distribution — apply small-N rule above when totalTrials < 3",
    "patentActivity": "One sentence with confidence+evidence tag interpreting the patent recency — apply small-N rule above when totalPatents < 5"
  },
  "strategicImplications": "2-3 sentences of persona-appropriate 'so what' advice. For a researcher persona, frame around proposal strategy (what grant mechanisms make sense, what collaborators to pursue, what analytical gaps to fill). For an investor persona, frame around investment thesis (what stage of company to look for, what technical milestones matter, what to diligence). Reference specific numbers from the data. MUST END WITH a Confidence+Evidence tag using the same '**Confidence: High/Medium/Low** - Evidence: [counts]' format required elsewhere — this is an interpretive claim about what the reader should do, so it must be tagged.",
  "overallAssessment": "nascent" | "emerging" | "maturing" | "established"
}`

  try {
    const response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      // 1800 gives Field Maturity real room for confidence+evidence tags
      // on each of the 4 short fields, plus benchmarkComparison and
      // strategicImplications. Was 1500 which risked mid-JSON truncation
      // on a chatty response.
      max_tokens: 1800,
      messages: [{ role: 'user', content: prompt }],
    }, {
      timeout: 90_000,
    })

    // Track usage
    usageTracker.inputTokens += response.usage.input_tokens
    usageTracker.outputTokens += response.usage.output_tokens

    const textContent = response.content.find((c) => c.type === 'text')
    if (!textContent || textContent.type !== 'text') {
      return defaultFieldMaturity()
    }

    // Parse JSON from response
    let jsonText = textContent.text.trim()
    if (jsonText.startsWith('```')) {
      jsonText = jsonText.replace(/```json?\n?/g, '').replace(/```$/g, '').trim()
    }
    const jsonMatch = jsonText.match(/\{[\s\S]*\}/)
    if (!jsonMatch) {
      return defaultFieldMaturity()
    }

    const parsed = JSON.parse(jsonMatch[0])
    return {
      trlEstimate: parsed.trlEstimate || 'Unknown',
      maturityNarrative: normalizeConfidenceTagSpacing(parsed.maturityNarrative || ''),
      benchmarkComparison: typeof parsed.benchmarkComparison === 'string' ? parsed.benchmarkComparison : undefined,
      evidenceSummary: {
        preprintRatio: normalizeConfidenceTagSpacing(parsed.evidenceSummary?.preprintRatio || ''),
        trialProgression: normalizeConfidenceTagSpacing(parsed.evidenceSummary?.trialProgression || ''),
        patentActivity: normalizeConfidenceTagSpacing(parsed.evidenceSummary?.patentActivity || ''),
      },
      strategicImplications:
        typeof parsed.strategicImplications === 'string'
          ? normalizeConfidenceTagSpacing(sanitizeText(parsed.strategicImplications, "strategicImplications"))
          : undefined,
      overallAssessment: parsed.overallAssessment || 'emerging',
    }
  } catch (error) {
    console.warn('[Synthesis Agent] Failed to generate field maturity assessment:', error)
    return defaultFieldMaturity()
  }
}

function defaultFieldMaturity(): FieldMaturityAssessment {
  return {
    trlEstimate: 'Unknown',
    maturityNarrative: 'Field maturity assessment not available.',
    evidenceSummary: {
      preprintRatio: '',
      trialProgression: '',
      patentActivity: '',
    },
    overallAssessment: 'emerging',
  }
}

/**
 * Generate Competitive Topology
 * Identifies methodological clusters: Approach | Players | Maturity
 */
async function generateCompetitiveTopology(
  topic: string,
  agentOutputs: AllAgentOutputs,
  context: SynthesisContext,
  usageTracker: UsageTracker
): Promise<CompetitiveTopology> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const client = new Anthropic()
  const persona = context.persona || 'researcher'

  // Prepare project abstracts for analysis
  const projectSummaries = agentOutputs.projects.items
    .slice(0, 30)
    .map((p, i) => {
      const tier = p.match_tier === 'precise' ? '[PRECISE]' : '[BALANCED]'
      return `[${i + 1}] ${tier} ${p.title}\nOrg: ${p.org_name || 'N/A'}\nAbstract: ${p.abstract || 'N/A'}`
    })
    .join('\n\n')

  // Prepare patent info for commercial angle
  const patentSummaries = agentOutputs.patents.items
    .slice(0, 15)
    .map((p) => `${p.patent_title} (${p.assignee || 'Unknown'})`)
    .join('\n')

  // Prepare trial info
  const trialSummaries = agentOutputs.trials.items
    .slice(0, 10)
    .map((t) => `${t.study_title} - ${t.lead_sponsor || 'N/A'} (${t.phase || 'Phase N/A'})`)
    .join('\n')

  const prompt = `Analyze the competitive topology for "${topic}" research.

READER PERSONA: **${persona}** — tailor the strategicImplications field accordingly.

Your task: Identify 3-5 DISTINCT METHODOLOGICAL APPROACHES or technology clusters, NOT organizational groupings.

## FULL PROJECT LIST (all ${agentOutputs.projects.items.length} projects — title + org + category, one per line)
${formatAllProjectsCompact(agentOutputs.projects.items)}

## PROJECT ABSTRACTS (top ${Math.min(30, agentOutputs.projects.items.length)} by funding)
${projectSummaries}

## PATENT LANDSCAPE
${patentSummaries || 'No patents identified'}

## CLINICAL DEVELOPMENT
${trialSummaries || 'No trials identified'}

## TOP ORGANIZATIONS BY FUNDING
${context.fundingStats.byOrg.slice(0, 10).map(o => `${o.org}: $${(o.funding/1000000).toFixed(1)}M`).join('\n')}

---

Identify methodological clusters. Each cluster should represent a TECHNICAL APPROACH, not an organization.

Examples of good clusters:
- "MEA-based electrophysiology" (technique)
- "iPSC-derived organoids" (platform)
- "Optogenetic stimulation" (method)
- "Computational modeling" (approach)

For each cluster, list:
1. The approach/methodology
2. Key players (mix of academic institutions AND companies if applicable)
3. Maturity level (Nascent/Emerging/Maturing/Mature)
4. Brief commercial readiness note

CRITICAL DATA-GROUNDING RULE for keyPlayers:
- Every organization named in keyPlayers MUST appear as an "Org" in the FULL PROJECT LIST above. Do not invent organizations or infer them from prior knowledge.
- The FULL PROJECT LIST is the authoritative universe of institutions in the analyzed sample. Scan it (not just the top-30 ABSTRACTS) when deciding which organizations belong to a given approach cluster — an institution can have projects below the top-30 by funding but still be a meaningful player in a methodological area.
- When you cite a company or non-NIH commercial player as a "key player", flag it explicitly (e.g., "(commercial, not in NIH sample)") so downstream rendering can distinguish sample-derived vs external claims.

SAMPLE-BASED LANGUAGE: This analysis covers NIH-funded academic research. Use hedged language:
- "Among the funded projects, distinct approaches include..."
- "Based on the sample, key academic players appear to be..."
- Commercial players may exist outside NIH-linked data; acknowledge this limitation

FORMATTING: Do NOT use em dashes (—). Use regular hyphens (-) or rewrite sentences to avoid them.
BANNED FIELD-LEVEL ABSOLUTES: Do not use "clear gap", "clear methodological gap", "clear point-of-care gap", "clear [any word] gap", "a clear gap exists", "structural underfunding", "structurally underfunded", "will pressure/force/drive/require/shift/increase/accelerate" (any bare future-tense absolute), or the sample-share-to-structural inference pattern where a low sample percentage is used to claim "limited investigation into X relative to translational volume" / "limited mechanistic work" / "underfunded relative to Y" (that turns a share into a field-level judgment), or the softer "N% suggesting X is thin in this sample" pattern (a share paired with "thin", "sparse", "scarce", "meager", "underrepresented" alongside "suggesting" or "indicating" reads as a field-level judgment - the "in this sample" scope word does NOT rescue it), or the sample-gap-may-constrain pattern where a sample-observed gap is cited as a cause of field-level limitations ("that mechanistic gap may constrain sensitivity improvements", "this discovery gap may limit specificity gains" - the "may" hedge does not fix this; the sample cannot support causal claims about what constrains the field). Rewrite as "within the analyzed sample, X is sparse" or "is likely to Y" or "represents a low share of sample projects; whether this reflects true underfunding or NIH-linked scope is not resolvable here".
BANNED AI-TELL PHRASES: Do not use "inflection point", "step-change", "poised to", "underscores", "landscape reveals", "perhaps most critically", or the "genuine [noun]" pattern (any construction where "genuine" modifies a claim-noun — e.g. "genuine opportunity", "genuine gap", "genuine bottleneck", "genuine differentiation", "genuine methodological opportunity"). Drop the modifier and say what the thing IS. Say what the thing IS, not that it is "genuine".

CONFIDENCE + EVIDENCE (REQUIRED FORMAT):
For each cluster's commercialReadiness AND for the top-level narrative, append this exact markdown pattern inline at the end of each substantive claim:

  **Confidence: High/Medium/Low** — Evidence: [concrete counts, e.g. "18 projects across UCLA, Johns Hopkins, Stanford, with 4 companion patents"]

Confidence scale:
- **High**: cluster rests on ≥10 projects with multiple orgs and cross-source corroboration (linked patents or trials).
- **Medium**: 4-9 projects OR ≥10 projects concentrated at one org.
- **Low**: ≤3 projects OR forward-looking speculation.

STRATEGIC IMPLICATIONS (REQUIRED):
Produce a persona-appropriate strategicImplications paragraph tied to the cluster landscape.
- Researcher persona: which cluster is most competitive to enter vs. most differentiated? Which methodology should a new lab prioritize given the funded field, and what grant mechanisms (R01, R21, U01, SBIR) fit that positioning?
- Investor persona: which cluster is closest to commercial deployment vs. earliest-stage? Which cluster's IP/trial signals suggest first-mover risk vs. exit optionality? What technical or clinical milestones would validate a bet in each cluster?

Reference specific cluster names and their counts from the data. 3-4 sentences, concrete and actionable.

**CRITICAL: NO INSTITUTIONS-AS-ENTRY-POINTS.** In strategicImplications, do NOT name specific institutions as "entry points", "targets", "represent differentiated entry points", or attach institutional labels to methodology recommendations. Institution names are FINE inside the clusters[].keyPlayers list (that's factual data) and FINE when the cluster narrative describes concentration ("cfDNA methylation concentrates at UCLA, Johns Hopkins, Stanford"). Institution names are NOT FINE in the strategicImplications field even softened as "primarily UIUC and UConn" attached to a differentiation-target framing. That construction directs the reader toward those institutions. Rewrite: "The CRISPR-based amplification cluster (approximately 5 projects) is a differentiated entry point given its smaller footprint and technical distinctness" - NO institution names in the strategicImplications recommendation. Institution names in that field = fail.

**ADJACENCY RULE.** The strategicImplications field renders IMMEDIATELY BELOW the cluster listing (which shows Key Players by name). If your strategicImplications references "the most differentiated positioning for a new lab" or "the highest-competition cluster to enter", a reader sees the named-institution list right above and connects your recommendation to those specific institutions. Even without naming them in strategicImplications, that adjacency reads as prescriptive targeting. Fix: refer to APPROACHES not "clusters" in your recommendations. WRONG: "The most differentiated positioning for a new lab is in [cluster reference]." RIGHT: "Differentiation opportunities favor CRISPR-based point-of-care biosensors or nanoplasmonic single-molecule detection, both of which have thinner NIH-linked activity than cfDNA methylation." The reader gets the direction (methodology) without any implicit institution targeting.

Return JSON only:
{
  "clusters": [
    {
      "approach": "Name of the methodological approach",
      "keyPlayers": ["Stanford", "MIT", "Company X"],
      "maturityLevel": "Emerging",
      "commercialReadiness": "One sentence with confidence+evidence tag on commercialization status"
    }
  ],
  "narrative": "2-3 sentences with confidence+evidence tags synthesizing the competitive topology - what are the main competing approaches and how do they relate?",
  "strategicImplications": "3-4 sentences of persona-appropriate 'so what' advice tied to the cluster landscape. MUST END WITH a Confidence+Evidence tag using the same '**Confidence: High/Medium/Low** - Evidence: [counts]' format required elsewhere in the report."
}`

  try {
    const response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      // 3500 for 5 clusters with confidence+evidence tags + narrative
      // + strategicImplications. r21 tried 2500 and the JSON truncated
      // mid-array, throwing JSON.parse and dropping the entire section
      // to the empty-fallback default. Extra headroom prevents that.
      max_tokens: 3500,
      messages: [{ role: 'user', content: prompt }],
    }, {
      timeout: 90_000,
    })

    // Track usage
    usageTracker.inputTokens += response.usage.input_tokens
    usageTracker.outputTokens += response.usage.output_tokens

    const textContent = response.content.find((c) => c.type === 'text')
    if (!textContent || textContent.type !== 'text') {
      return defaultCompetitiveTopology()
    }

    // Parse JSON from response
    let jsonText = textContent.text.trim()
    if (jsonText.startsWith('```')) {
      jsonText = jsonText.replace(/```json?\n?/g, '').replace(/```$/g, '').trim()
    }
    const jsonMatch = jsonText.match(/\{[\s\S]*\}/)
    if (!jsonMatch) {
      return defaultCompetitiveTopology()
    }

    // Best-effort parse with graceful degradation. If the JSON is
    // truncated mid-array (LLM hit max_tokens), pull out whatever
    // clusters we can salvage rather than dropping the entire section.
    let parsed: {
      clusters?: unknown
      narrative?: unknown
      strategicImplications?: unknown
    } = {}
    try {
      parsed = JSON.parse(jsonMatch[0])
    } catch (parseErr) {
      console.warn('[Synthesis Agent] Competitive topology JSON parse failed, attempting salvage:', parseErr)
      // Try to salvage: extract clusters array manually
      const clustersMatch = jsonText.match(/"clusters"\s*:\s*(\[[\s\S]*?\])(?=\s*,\s*"|\s*})/)
      if (clustersMatch) {
        try {
          parsed.clusters = JSON.parse(clustersMatch[1])
        } catch {
          /* clusters unsalvageable */
        }
      }
      const narrativeMatch = jsonText.match(/"narrative"\s*:\s*"((?:[^"\\]|\\.)*)"/)
      if (narrativeMatch) parsed.narrative = narrativeMatch[1]
      const stratMatch = jsonText.match(/"strategicImplications"\s*:\s*"((?:[^"\\]|\\.)*)"/)
      if (stratMatch) parsed.strategicImplications = stratMatch[1]
    }
    // Normalize confidence-tag spacing on both cluster.commercialReadiness
    // (each cluster carries its own confidence tag) and the top-level
    // narrative. r25 audit caught a "viableConfidence:" concatenation
    // bug in the Competitive Positioning cluster row.
    type Cluster = { commercialReadiness?: string; [k: string]: unknown }
    const rawClusters: Cluster[] = Array.isArray(parsed.clusters)
      ? (parsed.clusters as Cluster[])
      : []
    const clusters = rawClusters.map((c) => ({
      ...c,
      commercialReadiness:
        typeof c.commercialReadiness === 'string'
          ? normalizeConfidenceTagSpacing(c.commercialReadiness)
          : '',
    }))
    return {
      clusters: clusters as never[],
      narrative: typeof parsed.narrative === 'string' ? normalizeConfidenceTagSpacing(parsed.narrative) : '',
      strategicImplications:
        typeof parsed.strategicImplications === 'string'
          ? normalizeConfidenceTagSpacing(sanitizeText(parsed.strategicImplications, "strategicImplications"))
          : undefined,
    }
  } catch (error) {
    console.warn('[Synthesis Agent] Failed to generate competitive topology:', error)
    return defaultCompetitiveTopology()
  }
}

function defaultCompetitiveTopology(): CompetitiveTopology {
  return {
    clusters: [],
    narrative: 'Competitive topology analysis not available.',
  }
}

/**
 * Generate IP Landscape Assessment
 * Analyzes patent concentration and freedom-to-operate signals
 */
async function generateIPLandscapeAssessment(
  topic: string,
  agentOutputs: AllAgentOutputs,
  context: SynthesisContext,
  usageTracker: UsageTracker
): Promise<IPLandscapeAssessment> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const client = new Anthropic()
  const persona = context.persona || 'researcher'

  const totalPatents = agentOutputs.patents.items.length
  const recentPatents = agentOutputs.patents.recentCount
  const topAssignees = agentOutputs.patents.byAssignee.slice(0, 10)

  // Calculate concentration metrics
  const topAssigneeCount = topAssignees.length > 0 ? topAssignees[0].count : 0
  const concentrationRatio = totalPatents > 0 ? topAssigneeCount / totalPatents : 0

  // Determine if academic or commercial dominant
  const academicKeywords = ['university', 'institute', 'college', 'research', 'foundation', 'hospital']
  const academicPatents = agentOutputs.patents.items.filter(p => {
    const assignee = (p.assignee || '').toLowerCase()
    return academicKeywords.some(kw => assignee.includes(kw))
  }).length
  const academicRatio = totalPatents > 0 ? academicPatents / totalPatents : 0

  // Prepare patent details for analysis
  const patentDetails = agentOutputs.patents.items
    .slice(0, 20)
    .map((p) => {
      const parts = [p.patent_title, p.assignee || 'Unknown']
      if (p.patent_date) parts.push(p.patent_date)
      return parts.join(' | ')
    })
    .join('\n')

  if (totalPatents === 0) {
    // r51 audit: match the clinical section's empty-state treatment —
    // explain both possibilities (genuine pre-IP state vs NIH-linkage
    // filter under-counting) and give the reader a concrete next step.
    return {
      concentration: 'fragmented',
      dominantAssignees: [],
      freedomToOperate:
        'No NIH-linked patents were identified for this topic. A zero-patent finding can reflect either (1) a genuinely early-stage field with no patent activity yet, or (2) patents that exist but do not cite an NIH project number in their filing (commercial patents, international filings, and industry-only IP are absent from this sample even when directly relevant). To disambiguate, run a targeted USPTO / Google Patents / PATENTSCOPE search using method-specific claim language; if commercial or international patents surface there, this report is under-counting.',
      recentActivityTrend:
        'No recent patent activity observed in the NIH-linked sample. USPTO filings can lag commercial activity by 18-24 months, and non-NIH-acknowledged filings are excluded here.',
      narrative:
        'The absence of NIH-linked patents in this sample is consistent with an early-stage platform-technology field where methods and instrumentation are still being validated in the academic setting before commercial IP wrapping. Alternatively, it can reflect the NIH-linkage filter under-counting when commercial developers do not cite an NIH grant number in their patent filings. A defensible IP read on this topic requires a full USPTO / Google Patents / PATENTSCOPE search against the specific technical methods under development.',
    }
  }

  const IP_LABEL_MIN_N = 10
  const insufficientSample = totalPatents < IP_LABEL_MIN_N
  const insufficientSampleRule = insufficientSample
    ? `\n**INSUFFICIENT-SAMPLE MODE - ${totalPatents} linked patents (below ${IP_LABEL_MIN_N} threshold).** In this mode you MUST NOT use ANY of these words, phrases, or construction patterns anywhere in narrative, freedomToOperate, or strategicImplications:
- Shape words: "fragmented", "concentrated", "moderately concentrated", "highly concentrated", "consolidated", "converged", "converging", "cluster", "clusters", "clustered", "clustering", "cluster around", and the phrasal verb "concentrate on" / "concentrates on" / "concentrating on" when used to describe what the patents cover (r47 audit caught "the protected innovations concentrate on nucleic acid detection" - use "cover", "focus on", "center on", or "address" instead)
- Distribution phrases: "distributed across", "spread across", "held across ... rather than", "diverse but institutionally", "diverse but", "diverse landscape", "wide range of"
- Breadth/multiplicity phrases: "breadth of methods", "breadth of approaches", "multiple independent patent families", "multiple independent technical approaches", "multiple approaches rather than", "pursued across multiple", "across multiple ... approaches", "no single [dominant/preferred] method"
- **PERCENTAGES on the ${totalPatents}-patent base.** DO NOT report distribution as percentages: no "63% academic", no "25% held by top assignee", no "60% of assignees are universities". A percentage on N=${totalPatents} is not a meaningful distribution claim - "5 of 8 are academic" is a raw count; "63% academic" implies a distribution shape the sample can't support. Cite raw counts only ("6 of ${totalPatents} assignee-on-record patents are academic"), never percentages.
- Any construction that INFERS a distribution SHAPE, BREADTH, CONVERGENCE state, or CLUSTERING pattern (fragmented vs consolidated is a spectrum; any point on that spectrum is off-limits when the sample can't support the read). Saying "the patents span multiple technical areas rather than converging on one method" is a shape claim about breadth, banned. Saying "these ${totalPatents} patents include methylation, EV proteomics, CRISPR, and CTC methods" is a factual list of what's in the sample, allowed. Saying "the innovations cluster around nucleic acid detection" is a shape claim ("cluster around"), banned.

The Patent section header will show "Insufficient sample to characterize"; any distribution/breadth/convergence/clustering claim directly contradicts that. Instead describe what the sample contains as literal descriptors of THIS SAMPLE ("the ${totalPatents} linked patents span N assignees across the following technical areas: ..."), NOT as a claim about how the field is organized.

Strategic implications must frame IP-related actions as "run a full USPTO/Google Patents/PATENTSCOPE search" - never as "align with the [shape] IP base" or "clear multiple independent families."\n`
    : ''

  const prompt = `Analyze the IP landscape for "${topic}" based on patent data.

READER PERSONA: **${persona}** - tailor the strategicImplications field accordingly.
${insufficientSampleRule}
## PATENT STATISTICS
- Total patents: ${totalPatents}
- Recent (last 2 years): ${recentPatents}
- Top assignee holds: ${topAssigneeCount} patents (${(concentrationRatio * 100).toFixed(0)}% of total)
- Academic vs commercial: ${(academicRatio * 100).toFixed(0)}% appear academic

## TOP ASSIGNEES
${topAssignees.map((a, i) => `${i + 1}. ${a.assignee}: ${a.count} patents`).join('\n')}

## PATENT SAMPLE
${patentDetails}

---

Assess the IP landscape. Consider:
1. Concentration: Is IP fragmented across many players or concentrated with few?
2. Dominant players: Who controls the key patents?
3. Freedom to operate: What are FTO concerns for a new entrant?
4. Recent activity: Is patenting accelerating or declining?

SAMPLE-BASED LANGUAGE: CRITICAL - These are only patents linked to NIH projects, NOT the complete IP landscape. Commercial patents (e.g., from Axion, MaxWell) may not appear. Use appropriately hedged language:
- "Among the NIH-linked patents..." not "The IP landscape is..."
- "This concentration pattern suggests..." not "Stanford controls the space"
- "Based on linked patents, FTO concerns may include..." not definitive FTO claims
- "The sample indicates..." or "appears to show..." not absolute statements
- Explicitly note that commercial/international patents may exist outside this sample

FORMATTING: Do NOT use em dashes (—). Use regular hyphens (-) or rewrite sentences to avoid them.
BANNED FIELD-LEVEL ABSOLUTES: Do not use "clear gap", "clear methodological gap", "clear point-of-care gap", "clear [any word] gap", "a clear gap exists", "structural underfunding", "structurally underfunded", "will pressure/force/drive/require/shift/increase/accelerate" (any bare future-tense absolute), or the sample-share-to-structural inference pattern where a low sample percentage is used to claim "limited investigation into X relative to translational volume" / "limited mechanistic work" / "underfunded relative to Y" (that turns a share into a field-level judgment), or the softer "N% suggesting X is thin in this sample" pattern (a share paired with "thin", "sparse", "scarce", "meager", "underrepresented" alongside "suggesting" or "indicating" reads as a field-level judgment - the "in this sample" scope word does NOT rescue it), or the sample-gap-may-constrain pattern where a sample-observed gap is cited as a cause of field-level limitations ("that mechanistic gap may constrain sensitivity improvements", "this discovery gap may limit specificity gains" - the "may" hedge does not fix this; the sample cannot support causal claims about what constrains the field). Rewrite as "within the analyzed sample, X is sparse" or "is likely to Y" or "represents a low share of sample projects; whether this reflects true underfunding or NIH-linked scope is not resolvable here".
BANNED AI-TELL PHRASES: Do not use "inflection point", "step-change", "poised to", "underscores", "landscape reveals", "perhaps most critically", or the "genuine [noun]" pattern (any construction where "genuine" modifies a claim-noun — e.g. "genuine opportunity", "genuine gap", "genuine bottleneck", "genuine differentiation", "genuine methodological opportunity"). Drop the modifier and say what the thing IS. Say what the thing IS, not that it is "genuine".

${UNIVERSAL_BAN_BLOCK}

${ipShapeBanBlock(totalPatents)}

${PRESCRIPTIVE_ORG_BAN_BLOCK}

CONFIDENCE + EVIDENCE (REQUIRED FORMAT):
Append this exact markdown pattern inline at the end of each substantive claim in freedomToOperate, recentActivityTrend, and narrative:

  **Confidence: High/Medium/Low** — Evidence: [concrete counts, e.g. "10 patents from 4 assignees, 0 in the last 2 years"]

Confidence scale:
- **High**: pattern rests on ≥15 linked patents across multiple assignees.
- **Medium**: 5-14 linked patents OR clear concentration among 2-3 assignees.
- **Low**: <5 linked patents. Explicitly state that with a small linked sample, the true commercial IP landscape is likely much larger.

STRATEGIC IMPLICATIONS (REQUIRED):
Add a persona-appropriate "so what" paragraph tied to the IP finding. Reader persona is provided at top of prompt. Reference specific counts.

**ENUMERATION-COUNT MATCH.** If you write "N distinct [technical areas / clusters / categories / assignees]" and then enumerate them, N must equal the count of items you enumerate. Do NOT write "four distinct technical areas" followed by five items. Before finalizing, count the items you list and update N to match, or drop the count entirely and let the enumeration speak for itself.

DESCRIPTIVE vs PRESCRIPTIVE (critical rule):
- Naming assignee institutions when describing IP concentration is FINE ("2 patents at Johns Hopkins, 2 at UConn — no single institution dominates").
- Naming assignee institutions when prescribing action toward them is NOT FINE ("align with the Johns Hopkins node for licensing", "engage with UConn for sponsored research", "collaborators at Cornell would be receptive"). Rewrite as pattern-level observations: "the presence of distinct technical clusters at a handful of academic assignees suggests foundational IP is accessible through standard academic licensing channels" — not a directive to approach any specific assignee.
- **NAMED INSTITUTION + "FIRST STEP" / "PRACTICAL FIRST STEP" / "STARTING POINT" (subtle prescriptive pattern).** Do NOT write "understanding which claims in the Johns Hopkins and UConn patents overlap with your research would be a practical first step" - the "first step" verb + institution names as the anchor makes the reader's own IP research start at those named institutions. Rewrite as method-anchored: "a practical first step is claim-level prior-art review against the specific technical methods present in this sample (nucleic acid preparation, isothermal amplification, electrochemical biosensing)" - name the METHODS, not the assignees. Same rule applies to "starting point", "diligence anchor", "prior-art starting point" when paired with institution names.
- Never name individual PIs in the IP narrative fields. Patent inventors as a list are fine only when the reader is looking at the Key Patents table; in the strategicImplications field, keep it at the pattern level.

Return JSON only. Do NOT include a list of patent holders — the system
fills that in from the actual byAssignee counts. Only return the
narrative fields below.
{
  "concentration": "fragmented" | "moderately_concentrated" | "highly_concentrated",
  "freedomToOperate": "2-3 sentences with confidence+evidence tags assessing potential FTO concerns based on the NIH-linked sample",
  "recentActivityTrend": "One sentence with confidence+evidence tag on patent activity trend within the linked sample",
  "narrative": "2-3 sentences with confidence+evidence tags on what the linked patent pattern may suggest for commercial development",
  "strategicImplications": "2-3 sentences of persona-appropriate 'so what' advice tied to the IP concentration and activity pattern. MUST END WITH a Confidence+Evidence tag using the same '**Confidence: High/Medium/Low** - Evidence: [counts]' format required elsewhere. Given IP samples are typically small (NIH-linked patents only), confidence will usually be Medium or Low — say so explicitly."
}`

  try {
    const response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      // 1800 gives IP Landscape's four narrative fields + strategic
      // implications real headroom for confidence+evidence tags.
      // Was 1500 which risked mid-JSON truncation.
      max_tokens: 1800,
      messages: [{ role: 'user', content: prompt }],
    }, {
      timeout: 90_000,
    })

    // Track usage
    usageTracker.inputTokens += response.usage.input_tokens
    usageTracker.outputTokens += response.usage.output_tokens

    const textContent = response.content.find((c) => c.type === 'text')
    if (!textContent || textContent.type !== 'text') {
      return defaultIPLandscape()
    }

    // Parse JSON from response
    let jsonText = textContent.text.trim()
    if (jsonText.startsWith('```')) {
      jsonText = jsonText.replace(/```json?\n?/g, '').replace(/```$/g, '').trim()
    }
    const jsonMatch = jsonText.match(/\{[\s\S]*\}/)
    if (!jsonMatch) {
      return defaultIPLandscape()
    }

    const parsed = JSON.parse(jsonMatch[0])
    // dominantAssignees is sourced from the actual patent assignee counts,
    // NOT from the LLM. The LLM produces interpretation; the data is the
    // source of truth for who holds the patents.
    //
    // Force concentration to 'insufficient_sample' when the linked patent
    // count is below the label-eligibility threshold (renderIPLandscape
    // uses the same threshold). Without this, the Patent section refuses
    // to characterize concentration but downstream consumers (Next Steps
    // prompt) still see 'moderately_concentrated' from the LLM and echo
    // it back — a direct self-contradiction Fable's r28 audit caught.
    const IP_LABEL_MIN_N = 10
    const concentrationLabel =
      totalPatents < IP_LABEL_MIN_N
        ? ('insufficient_sample' as const)
        : parsed.concentration || 'fragmented'
    return {
      concentration: concentrationLabel,
      dominantAssignees: topAssignees.slice(0, 5).map((a) => a.assignee),
      freedomToOperate: normalizeConfidenceTagSpacing(parsed.freedomToOperate || ''),
      recentActivityTrend: normalizeConfidenceTagSpacing(parsed.recentActivityTrend || ''),
      narrative: normalizeConfidenceTagSpacing(parsed.narrative || ''),
      strategicImplications:
        typeof parsed.strategicImplications === 'string'
          ? normalizeConfidenceTagSpacing(sanitizeText(parsed.strategicImplications, "strategicImplications"))
          : undefined,
    }
  } catch (error) {
    console.warn('[Synthesis Agent] Failed to generate IP landscape assessment:', error)
    return defaultIPLandscape()
  }
}

function defaultIPLandscape(): IPLandscapeAssessment {
  return {
    concentration: 'fragmented',
    dominantAssignees: [],
    freedomToOperate: 'IP landscape assessment not available.',
    recentActivityTrend: '',
    narrative: '',
  }
}

/**
 * Generate insights for each top project relative to the overall report narrative
 */
async function generateProjectInsights(
  topic: string,
  projects: ProjectItem[],
  executiveSummary: string,
  context: SynthesisContext,
  usageTracker: UsageTracker
): Promise<Record<string, string>> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const client = new Anthropic()

  // Only generate insights for top 10 projects
  const topProjects = projects.slice(0, 10)
  if (topProjects.length === 0) {
    return {}
  }

  const projectDetails = topProjects
    .map((p, i) => {
      const cleanedAbstract = cleanNarrative(p.abstract) || 'No abstract available'
      return `[${i + 1}] ID: ${p.application_id}
Title: ${p.title}
PI: ${p.pi_names?.split(';')[0]?.trim() || 'N/A'}
Organization: ${p.org_name || 'N/A'}
Category: ${p.primary_category || 'N/A'}
Funding: ${formatCurrency(p.total_cost || 0)}
Abstract: ${cleanedAbstract}`
    })
    .join('\n\n---\n\n')

  const prompt = `You are analyzing NIH-funded research projects for a report on "${topic}".

## REPORT CONTEXT (Executive Summary)
${executiveSummary}

## TOP PROJECTS TO ANALYZE
${projectDetails}

---

For each project, generate a 2-3 sentence insight explaining:
1. How this project contributes to or advances the field of "${topic}"
2. What makes this project noteworthy (unique approach, strategic positioning, or connection to broader trends)

Be specific and analytical. Reference the project's actual methods or focus when possible.

${noManufacturedRelevanceBlock(topic)}

**NO PI-POSSESSIVE PHRASES.** Do NOT write "Zhou's DELFI work", "Velculescu's approach", "Wang's platform", "Chen's group", or any "[PI Surname]'s [X]" construction. The PI field is displayed as structured metadata in the project card; the insight text must not reference the PI by name at all - not even as a possessive. WRONG: "Velculescu's DELFI work is among the more established fragmentomics programs." RIGHT: "the DELFI work here is among the more established fragmentomics programs" (or drop the reference entirely and describe the method). Same rule applies to first-name possessives ("David's assay") and to team labels ("the Zhou lab").

**NAMED-PRODUCT SYMMETRY** (r48 audit). If a project insight cites by name a named clinical product (PATHFINDER, PATHFINDER 2, NHS-Galleri, Galleri, Shield, DELFI, Signatera, Cologuard, Freenome, etc.), you MUST either:
(a) restrict the mention to a purely factual description (what the product IS, what analyte it uses) with NO evaluative framing about performance, positioning, or the "bar" it sets; OR
(b) cite BOTH a positive and a specificity/PPV/coverage/reimbursement/endpoint-miss concern in the same sentence.
WRONG: "aligning with the evidentiary bar informed by PATHFINDER 2" (positive framing without counter-balance).
RIGHT: "connects to the clinical evidence question raised by PATHFINDER 2 (mixed real-world PPV performance)" — or drop the PATHFINDER 2 reference entirely and describe the clinical question in method terms.

${UNIVERSAL_BAN_BLOCK}

${NAMED_PRODUCT_SYMMETRY_BLOCK}

Return JSON only (object mapping application_id to insight string):
{
  "application_id_1": "2-3 sentence insight for project 1",
  "application_id_2": "2-3 sentence insight for project 2",
  ...
}`

  try {
    const response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 2000,
      messages: [{ role: 'user', content: prompt }],
    }, {
      timeout: 90_000,
    })

    // Track usage
    usageTracker.inputTokens += response.usage.input_tokens
    usageTracker.outputTokens += response.usage.output_tokens

    const textContent = response.content.find((c) => c.type === 'text')
    if (!textContent || textContent.type !== 'text') {
      return {}
    }

    // Parse JSON from response
    let jsonText = textContent.text.trim()
    if (jsonText.startsWith('```')) {
      jsonText = jsonText.replace(/```json?\n?/g, '').replace(/```$/g, '').trim()
    }
    const jsonMatch = jsonText.match(/\{[\s\S]*\}/)
    if (!jsonMatch) {
      return {}
    }

    const parsed = JSON.parse(jsonMatch[0])
    // Validate that every key in the LLM's response is an actual
    // application_id from the input set. Hallucinated keys would silently
    // never match a project on render, but filtering keeps the contract
    // clean — only real application_ids survive.
    const validIds = new Set(topProjects.map((p) => String(p.application_id)))
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (validIds.has(k) && typeof v === 'string') out[k] = v
    }
    return out
  } catch (error) {
    console.warn('[Synthesis Agent] Failed to generate project insights:', error)
    return {}
  }
}

/**
 * Generate a persona-specific "Next Steps" checklist. Concrete, actionable
 * items tied to the specific data in this report — not generic advice.
 * Runs late in the synthesis so it can reference the full picture
 * (white space top opportunities, IP concentration, funding trend).
 */
async function generateNextSteps(
  topic: string,
  agentOutputs: AllAgentOutputs,
  context: SynthesisContext,
  whiteSpace: WhiteSpaceAnalysis,
  ipLandscape: IPLandscapeAssessment,
  usageTracker: UsageTracker,
): Promise<string> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const client = new Anthropic()
  const persona = context.persona || 'researcher'

  // Aggregate patterns from top orgs/PIs — no names passed to the LLM.
  // The Next Steps checklist should point to patterns and mechanisms, not
  // "reach out to Dr. X" or "target Org Y." Names live in the Key
  // Organizations and Key Researchers tables where readers can look up
  // specifics themselves. See callout audit 2026-07-10.
  //
  // IMPORTANT: use fundingStats.orgCount (total funded orgs in sample),
  // NOT topOrganizations.length (a top-N slice for the table). Passing
  // the top-N as if it were the total produced "$100.9M distributed
  // across 15 organizations" in r28 when the real total was 65 — Fable
  // audit flagged the wrong denominator.
  const totalOrgCount = context.fundingStats.orgCount
  const topFundedPIProjectCount = context.topResearchers
    .slice(0, 5)
    .reduce((sum, r) => sum + r.projects, 0)
  const topOpps = whiteSpace.topOpportunities
    .slice(0, 4)
    .map((o) => `${o.categoryName} (${o.dimensionName}, sample=${o.sampleCount}, broader NIH=${o.broaderNihCount})`)
    .join('; ')

  // IP concentration guidance — differs when the sample can support a
  // label vs. when it can't. Keeping the prompt honest about which
  // regime we're in prevents Next Steps from asserting a concentration
  // read that the Patent section explicitly declined to make.
  const ipConcentrationGuidance =
    ipLandscape.concentration === 'insufficient_sample'
      ? `IP concentration: CANNOT BE CHARACTERIZED — only ${agentOutputs.patents.items.length} linked patents in sample (label requires >=10). Do NOT assert a concentration read in the checklist; frame any IP action as "run a full USPTO/Google Patents/PATENTSCOPE search — the linked-patent sample is too small to characterize the landscape."`
      : `IP concentration: ${ipLandscape.concentration}`

  const prompt = `Write a persona-specific "Next Steps" checklist for a report on "${topic}".

READER PERSONA: **${persona}**

Reference the report's ACTUAL findings (don't produce generic advice):
- Analyzed sample: ${agentOutputs.projects.items.length} projects across ${totalOrgCount} funded organizations
- Top 5 PIs combined hold ${topFundedPIProjectCount} projects (see Key Researchers table for specific names)
- Top white-space signals: ${topOpps || 'none'}
- Total NIH funding: ${formatCurrency(context.fundingStats.total)}
- Total trials in sample (post relevance filter): ${agentOutputs.trials.items.length}
- Total patents in sample (post relevance filter): ${agentOutputs.patents.items.length}
- ${ipConcentrationGuidance}

Produce a checklist of 6-8 concrete NEXT ACTIONS the reader should take AFTER reading this report. Each item should:
- Be specific to a technology category, methodology, funding pattern, grant mechanism, gap signal, or research question surfaced in the data
- Point to a concrete action (search, read, review, apply for, verify, benchmark against)
- Reference where the reader should look (which NIH program, which section of THIS report — e.g. "see the Key Organizations table", "see the Coverage Gap Signals section")

**CRITICAL — NO NAMED ACTORS AS TARGETS AND NO PRESCRIPTIVE TARGETING OF SETS.** This checklist is read by the same community it describes. Do NOT:
- Name any principal investigator (PI) by name. Individual PIs are in the Key Researchers table; do not tell the reader to "examine Zhou's portfolio" or "assess Wong's work" — say "review the top-funded PIs (see Key Researchers table)" instead.
- **Use "their"/"them" as a possessive/pronoun referring back to a group of researchers.** Even after pointing the reader to "the Key Researchers table", do NOT write "read their funded abstracts", "review their publications", "study their approaches", or "benchmark against their trajectory". Downstream possessive references treat the researcher set as an action target - same Dimension 5 fail as naming a PI. Rewrite to point at the ARTIFACT not the people: "read the funded abstracts and publications in your methodological category" or "review projects in the [approach] cluster (see Key Research Projects table)".
- Name any institution as a target for outreach, collaboration, licensing, or benchmarking. Do NOT write "use Johns Hopkins as a target", "scout collaborators at MGH", "engage with UCLA researchers".
- **Also do NOT use "prescriptive targeting" verbs on the community as a group, even when no specific institution is named.** BANNED phrasings: "scout collaborator institutions", "scout collaborators", "identify potential (collaboration|consortium) partners", "identify (natural|potential) partners", "natural co-investigator (partners|candidates)", "natural consortium partners", "consortium partners", "reach out to institutions active in X", "engage with the leading nodes in Y". These read as telling the researcher to hunt for partners in the profiled community. Rewrite as self-directed research: "run a RePORTER search by analyte/cancer type to map the collaboration landscape yourself" or "review the Key Organizations table to see which institutions are active in [category]" (descriptive, not prescriptive).
- **BANNED "hub" / "entry point" / "access node" framing near a named institution.** Do NOT write "MGH functions as a hub", "X is a methodologically diverse hub", "Y is a collaboration entry point", "Z serves as an access node", or any infrastructure/collaboration verb ("resource node", "gateway", "on-ramp", "portal") next to an institution name. Naming an org that way tells the reader that org is a good target to approach - same prescriptive read as "reach out to". Rewrite as raw factual concentration ("MGH holds 10 projects across 5 methodological categories") without the hub/entry-point/access-node modifier. Applies whether the institution is named directly or referred to by a short-form (MGH, JH, UCSF, etc).
- Name specific companies as targets. Companies in the Market Context section are for market awareness; they are not action targets in this checklist.

Persona guidance:
- **researcher**: proposal strategy, collaborator scouting patterns, methodology gaps to close, grant mechanisms to target (R01, R21, U01, SBIR). Frame collaborator scouting as "search the Key Organizations table for institutions active in [approach]", not "reach out to Institution X."
- **investor**: diligence questions, categories of companies to research, technical milestones to watch, market signals to monitor. Frame diligence as "map the commercial landscape for [approach]", not "look at Company X."

DATA-INTEGRITY CAVEATS — bake these into item wording, not as a footer:
- **White-space "gaps" are candidate hypotheses, not verified opportunities.** Broader-NIH ratios are directional at low topic-sample counts. Before an item recommends "target the X gap for an SBIR", frame it as "investigate whether X is a real gap or a taxonomy artifact — check whether adjacent NIH portfolios (metabolomics, systems biology, etc.) already cover this work under different terminology, then draft a proposal only if the gap holds up."
- **NIH-ack-gating.** Trial/patent counts in this report only reflect items acknowledging an NIH grant. Do NOT recommend "in-license from Org X because they have no filed IP" — commercial patents and international filings are structurally invisible. Frame IP-related actions as "search USPTO + Google Patents + PATENTSCOPE for full assignee landscape, don't rely on the NIH-linked patent count alone."
- **Do NOT recommend actions that assume the broader-NIH counts are precise.** Use phrases like "explore whether the underrepresentation of X reflects real whitespace" rather than "capitalize on the X gap."

FORMATTING: Return raw markdown (NOT wrapped in JSON). Each item as a plain markdown bullet: "- Item text here". Do NOT prepend "[ ]" or "[x]" — our renderer treats them as literal text, not checkboxes, so they display as visual noise.
Do NOT use em dashes (—). Use regular hyphens (-) or rewrite.
Start directly with the first "- " bullet — no preamble, no section heading.`

  try {
    const response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      // 6-8 checkbox items × ~50 tokens each = ~500 tokens. 1200 is
      // plenty with headroom.
      max_tokens: 1200,
      messages: [{ role: 'user', content: prompt }],
    }, {
      timeout: 60_000,
    })
    usageTracker.inputTokens += response.usage.input_tokens
    usageTracker.outputTokens += response.usage.output_tokens

    const text = response.content.find((c) => c.type === 'text')
    if (!text || text.type !== 'text') return ''
    let raw = text.text.trim()
    if (raw.startsWith('```')) {
      raw = raw.replace(/```(?:markdown)?\n?/g, '').replace(/```$/g, '').trim()
    }
    // Only keep bullet lines and empty lines — LLM sometimes prepends
    // a heading despite the instruction. Accept plain bullets ("- Item")
    // AND checkbox-style ("- [ ] Item" / "- [x] Item") for backwards
    // compatibility with runs from before the 2026-08-15 prompt change,
    // then normalize checkbox prefixes off since our renderer doesn't
    // render them as actual checkboxes.
    const lines = raw
      .split('\n')
      .filter((l) => {
        const t = l.trim()
        return t.startsWith('- ') || t === ''
      })
      .map((l) => l.replace(/^(\s*-\s+)\[[ x]\]\s+/, '$1'))
    return lines.join('\n').trim()
  } catch (err) {
    console.warn('[Synthesis Agent] Failed to generate Next Steps:', err)
    return ''
  }
}

/**
 * Determine contextual section title based on topic category
 */
function getClinicalSectionTitle(topCategory: string, _trialCount: number): string {
  // Always return a title — the section renders unconditionally so the
  // reader sees a clear "no NIH-linked trials found" notice rather than
  // silently missing structure. r51/3D Spatial audit: shipping without
  // the section made the report scan as if we'd forgotten the topic,
  // even though the exec summary mentioned "0 trials" explicitly.
  if (topCategory === 'biotools') return 'Research Tool Applications'
  if (topCategory === 'therapeutics') return 'Clinical Development Pipeline'
  if (topCategory === 'diagnostics') return 'Clinical Validation Status'
  if (topCategory === 'medical_device') return 'Device Development Pipeline'
  return 'Clinical & Translational Activity'
}

/**
 * Assemble the full markdown report
 */
function assembleMarkdown(
  topic: string,
  agentOutputs: AllAgentOutputs,
  context: SynthesisContext,
  executiveSummary: string,
  insights: SectionInsights,
  signalsAnalysis: SignalsAnalysis,
  curatedPublications: CuratedPublication[],
  fieldMaturity: FieldMaturityAssessment,
  competitiveTopology: CompetitiveTopology,
  ipLandscape: IPLandscapeAssessment,
  projectInsights?: Record<string, string>,
  whiteSpace?: WhiteSpaceAnalysis,
  surprisingFindings?: SurprisingFinding[],
  nextSteps?: string,
  scopeCollapse?: ScopeCollapse,
  opportunityMap?: OpportunityMap | null,
): string {
  const persona = context.persona || 'researcher'
  // Use the report's created_at date (passed in via context) so this
  // "Generated:" line matches the UI/PDF header. Falls back to now if
  // not provided (portfolio reports don't yet plumb it through).
  const generatedDate = context.generatedAt ? new Date(context.generatedAt) : new Date()
  const now = generatedDate.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  })

  const topCategory = context.fundingStats.byCategory[0]?.category || 'research'
  const clinicalSectionTitle = getClinicalSectionTitle(topCategory, agentOutputs.trials.items.length)

  // Header - persona-aware title (with title case)
  const titleCaseTopic = topic
    .split(' ')
    .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ')
  const reportTitle = persona === 'investor'
    ? `${titleCaseTopic} Investment Intelligence`
    : `${titleCaseTopic} Research Landscape`

  let md = `# ${reportTitle}

**Generated:** ${now}
**Report Type:** ${persona === 'investor' ? 'Investment Intelligence' : 'Research Intelligence'}
**Data Sources:** NIH RePORTER, ClinicalTrials.gov, USPTO, PubMed
${context.dataLimited ? '\n**Note:** This report has limited data available for this topic.\n' : ''}
${scopeCollapse ? renderScopeWarningBanner(topic, scopeCollapse) : ''}
---

## How to Use This Report

${renderHowToUse(persona)}

---

## What This Report Does Not Cover

${renderBlindSpots(persona)}

---

## Executive Summary

${executiveSummary}

---

${surprisingFindings && surprisingFindings.length > 0 ? `## What Surprised Us

*Non-obvious findings detected algorithmically from the data, then interpreted. These are **flagged hypotheses**, not verified conclusions - patterns worth investigating rather than facts to act on directly. Broader NIH ratios are directional at low topic-sample counts and could reflect real gaps OR taxonomy artifacts; treat individual findings as starting points for deeper diligence.*

${renderSurprisingFindings(surprisingFindings)}

---

` : ''}## Field Maturity Assessment

${renderFieldMaturity(fieldMaturity)}

---

## Competitive Topology

${renderCompetitiveTopology(competitiveTopology)}

---

${(() => {
  const block = renderIndustryEngagementSection(agentOutputs.trials)
  if (!block) return ''
  return `## Industry Engagement

${block}

---

`
})()}${whiteSpace && whiteSpace.dimensions.length > 0 ? `## White Space Analysis

${renderWhiteSpace(whiteSpace)}

---

` : ''}${opportunityMap && opportunityMap.rows.length > 0 ? `## Commercial Opportunity Map

${renderOpportunityMap(opportunityMap)}

---

` : ''}`

  // PERSONA-SPECIFIC SECTIONS
  if (persona === 'investor') {
    // INVESTOR REPORT STRUCTURE
    md += `## Investment Signals

${renderInvestorSignals(signalsAnalysis)}

---

## Market Context

${renderMarketContext(agentOutputs.market.context)}

---

## IP Landscape

${renderIPLandscape(ipLandscape, agentOutputs.patents, insights.patents)}

---

## NIH Funding Analysis

${renderFundingLandscape(context.fundingStats, insights.funding)}

---

## Key Research Projects

${renderProjects(topRelevantProjects(agentOutputs.projects.items, 10), projectInsights)}

---

`
    // Clinical section — always emitted. When trials.length===0 the
    // renderer produces an explicit empty-state notice explaining why.
    md += `## ${clinicalSectionTitle}

${renderClinicalPipeline(agentOutputs.trials, insights.clinicalPipeline)}
${renderTerminatedTrialsCallout(agentOutputs.trials)}
---

`

    md += `## Key Organizations

${renderOrganizations(context.topOrganizations, context.fundingStats.orgCount)}

---

## Key Researchers

*Investors often need names for diligence, partnership, and recruiting conversations. The PIs below are ranked by NIH funding within the analyzed sample.*

${renderResearchers(context.topResearchers)}

---

## Key Publications

${renderCuratedPublications(curatedPublications, agentOutputs.publications, insights.publications)}

---

`
  } else {
    // RESEARCHER REPORT STRUCTURE
    md += `## Research Positioning

${renderResearcherSignals(signalsAnalysis)}

---

## NIH Funding Landscape

${renderFundingLandscape(context.fundingStats, insights.funding)}

---

## Key Research Projects

${renderProjects(topRelevantProjects(agentOutputs.projects.items, 10), projectInsights)}

---

## Market Context

${renderMarketContext(agentOutputs.market.context)}

---

`
    // Clinical section — always emitted. When trials.length===0 the
    // renderer produces an explicit empty-state notice explaining why.
    md += `## ${clinicalSectionTitle}

${renderClinicalPipeline(agentOutputs.trials, insights.clinicalPipeline)}
${renderTerminatedTrialsCallout(agentOutputs.trials)}
---

`

    md += `## Patent Activity

${renderIPLandscape(ipLandscape, agentOutputs.patents, insights.patents)}

---

## Key Publications

${renderCuratedPublications(curatedPublications, agentOutputs.publications, insights.publications)}

---

## Key Organizations

${renderOrganizations(context.topOrganizations, context.fundingStats.orgCount)}

---

## Key Researchers

${renderResearchers(context.topResearchers)}

---

`
  }

  // Next Steps checklist — persona-specific, concrete actions the reader
  // should take after the report. Placed here (after key orgs/researchers,
  // before methodology) so it's the last substantive section.
  if (nextSteps && nextSteps.trim()) {
    md += `## Next Steps

*Concrete actions the report suggests based on what's above. Not exhaustive - use these as a starting checklist you can extend.*

${nextSteps}

---

`
  }

  // METHODOLOGY (same for both personas)
  md += `## About This Report

### Methodology

This report analyzes a curated subset of NIH-funded research projects most relevant to **${topic}**. Projects were identified using semantic search (AI-based conceptual matching) and filtered by match quality.${
    context.interpretation
      ? `\n\n**Search Interpretation Used:** ${context.interpretation.label} - "${context.interpretation.semanticQuery}"`
      : ''
  }

**Note on Funding Figures:** Per-project funding amounts shown in this report are the sum of award totals across all budget periods for each project (not just the most recent year). Funding-by-year figures show actual spend per fiscal year drawn from the underlying NIH RePORTER budget-period rows, so a multi-year project contributes to each year it received funding. NIH RePORTER award and project-linkage data lags ingestion by several months, so the most recent fiscal year shown is typically an undercount that rises as awards are linked — treat it as a floor, not a final figure, and compare it cautiously against fully-reported earlier years. A fiscal year that is still in progress (Oct 1 - Sep 30), when one appears in the data, is labeled "(YTD)".

**Note on Funding Attribution:** Clinical trials are surfaced through two paths — direct linkage to topically-relevant projects, *and* semantic similarity between the trial's own title and the topic (using the same vector-embedding mechanism that powers project search, gated by a dedicated trial-inclusion threshold). The second path catches trials that sit under broad institutional umbrella awards (e.g., P30 cancer center support grants, CTSA hubs) whose underlying parent grant covers many unrelated programs. Those trials are reported because their titles are clearly about the topic, but their umbrella grants' funding is *not* rolled into Total Committed Funding — only projects whose own abstracts clear the project-relevance threshold contribute to funding totals. This keeps the headline funding number topically attributable rather than inflated by institutional overhead grants that happen to host one relevant program among many.

**Match Quality Tiers:**

| Tier | Similarity | Description |
|------|------------|-------------|
| **Precise** | ≥50% | Highly relevant — directly addresses the topic |
| **Balanced** | ≥35% | Relevant — related research with clear connection |

**Sample Composition:**

| Metric | Value |
|--------|-------|
| Projects Analyzed | ${context.fundingStats.projectCount.toLocaleString()} |
| Precise Matches | ${agentOutputs.projects.items.filter(p => p.match_tier === 'precise').length} |
| Balanced Matches | ${agentOutputs.projects.items.filter(p => p.match_tier === 'balanced').length} |
| Total Committed Funding | ${formatCurrency(context.fundingStats.total)} |
| Organizations | ${context.fundingStats.orgCount.toLocaleString()} |
| Principal Investigators | ${context.fundingStats.piCount.toLocaleString()} |

${renderSampleInterpretation(agentOutputs, context)}

**Linked Data:**

| Data Type | Count | Source |
|-----------|-------|--------|
| Clinical Trials | ${agentOutputs.trials.items.length} | ClinicalTrials.gov |
| Patents | ${agentOutputs.patents.items.length} | USPTO |
| Publications | ${agentOutputs.publications.items.length} | PubMed |

### Limitations

This analysis focuses on **depth over breadth**, capturing publicly-funded academic research. It does not include privately-funded industry R&D or international research outside NIH grants.

*Data current as of ${now}.*
`

  // Post-render substitutions. Extracted to post-render.ts so
  // lint-retry can apply the same substitutions to retry-corrected
  // sections (r40 audit found em dashes pervasive because retry
  // bypassed this pass).
  md = applyPostRenderSubstitutions(md)

  // PI-possessive stripping. Uses stripPiPossessives() from
  // post-render.ts against the topResearchers surname list.
  const surnames = new Set<string>()
  for (const r of context.topResearchers.slice(0, 50)) {
    const parts = (r.pi_name || '').split(',')
    const surname = parts[0]?.trim()
    if (surname && surname.length >= 3) surnames.add(surname)
  }
  md = stripPiPossessives(md, surnames)

  return md
}

// --- Render functions ---

/**
 * Scope-collapse detector. Combines two independent signals to catch
 * the failure mode where retrieval returned a sample that isn't really
 * about the topic. Either signal alone is enough to fire the banner.
 *
 * Signal 1 — substring on-topic ratio. Fires when the tier is
 * 'off-topic' (<5% of sample abstracts explicitly mention the topic's
 * core tokens or expanded synonyms). Catches extreme retrieval
 * failures where the sample and the topic barely share vocabulary.
 *
 * Signal 2 — head-term taxonomy bucket with zero projects. Fires when
 * the taxonomy classifier built a category whose name starts with the
 * query's head term (e.g. "Cell-Free Expression" for a "cell-free
 * antibody engineering" query) AND classified zero projects into it.
 * This catches cases where substring matches score high on casual
 * mentions but the sample doesn't actually cluster around the
 * head-term concept — an empty named bucket is stronger evidence of
 * scope drift than the substring ratio alone.
 *
 * Signal 2 is suppressed when the head term also appears in the name
 * of another NON-ZERO category anywhere in the taxonomy. That case
 * arises when the topic is a broad clinical objective or outcome (e.g.
 * "MRD") that the classifier sliced across sibling method buckets
 * under names that don't repeat the head term — the sample IS on
 * topic, the classifier just used more specific labels for most of it
 * and left the exact head-term-named bucket empty. When the head term
 * appears ONLY in the empty bucket and nowhere else, the fire is
 * real: the taxonomy tried to represent the concept and the sample
 * genuinely missed it.
 */
interface ScopeCollapse {
  fired: boolean
  reason: 'substring-off-topic' | 'head-term-zero-bucket' | 'both' | null
  onTopicCount: number
  onTopicRatio: number
  totalSample: number
  zeroBuckets: Array<{ dimension: string; category: string }>
}

async function evaluateScopeCollapse(
  topicRelevance: TopicRelevanceSignal | undefined,
  whiteSpace: WhiteSpaceAnalysis | undefined,
  totalSample: number,
  topic: string,
  usageTracker: UsageTracker,
): Promise<ScopeCollapse> {
  const substringFired = !!topicRelevance && topicRelevance.tier === 'off-topic'
  const coreTokens = topicRelevance?.coreTokens ?? []
  const headTerm = coreTokens[0] ?? ''

  // Head-term zero-bucket detection.
  //
  // The head term is the FIRST core token from the topic — typically
  // the query's most specific anchor (e.g. "cell-free" in "cell-free
  // antibody engineering", "radioligand" in "radioligand therapy for
  // cancer").
  //
  // A category is a raw fire candidate when ALL are true:
  //   1. Its name starts with the head term (prefix match).
  //   2. It is NOT a compound category. Names like "Radioligand with
  //      PARP Inhibition", "Radioligand + Immunotherapy", or "MRD via
  //      Somatic Mutation ctDNA Profiling" are subclass-of /
  //      combination-of patterns that name the head term as one
  //      ingredient of a specific pairing, not as the standalone
  //      concept the query asks about. An empty compound bucket says
  //      little about whether the base concept is in the sample.
  //   3. Its projectCount in the retrieved sample is zero.
  //   4. Its broaderNihCount is at least MIN_BROADER_NIH_FOR_ZERO_BUCKET.
  //      This threshold rejects speculative buckets the classifier
  //      invented that don't correspond to a real research cluster in
  //      the broader NIH portfolio — sample=0 AND broader=0 isn't
  //      "sample missed a real thing," it's "classifier hallucinated a
  //      bucket that doesn't exist anywhere." Threshold picked to stay
  //      sensitive to niche-but-real clusters (broader 3-10) while
  //      filtering pure hallucinations.
  const COMPOUND_MARKERS = /\b(and|or|with|combined|combination|versus|vs\.?|via)\b| \+ /i
  const MIN_BROADER_NIH_FOR_ZERO_BUCKET = 3

  // Find the sibling non-zero bucket (if any) whose name carries the
  // head term. Its existence triggers a two-stage suppression check:
  // first the programmatic Option B (this bucket exists at all), then
  // the agent gate (the sibling meaningfully represents the same
  // concept as the empty head-term bucket, not just a coincidental
  // token-string match).
  //
  // Uses word-boundary matching that treats alphanumerics and hyphens
  // as connective (so "cell-free" doesn't match inside a longer
  // hyphenated word, and short tokens like "3d" or "ai" don't false-
  // match as substrings of "m3d" or "pair"). Escapes regex-special
  // characters in the head term defensively.
  let suppressingSibling: { dimension: string; category: string; projectCount: number } | null = null
  if (whiteSpace && headTerm) {
    const escaped = headTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const headTermPattern = new RegExp(
      `(^|[^a-z0-9-])${escaped}([^a-z0-9-]|$)`,
      'i',
    )
    outer: for (const dim of whiteSpace.dimensions ?? []) {
      for (const cat of dim.categories ?? []) {
        if ((cat.projectCount ?? 0) <= 0) continue
        if (headTermPattern.test(cat.name)) {
          suppressingSibling = {
            dimension: dim.name,
            category: cat.name,
            projectCount: cat.projectCount ?? 0,
          }
          break outer
        }
      }
    }
  }

  // Collect the raw fire candidates before suppression.
  const rawZeroBuckets: Array<{ dimension: string; category: string }> = []
  if (whiteSpace && headTerm) {
    for (const dim of whiteSpace.dimensions ?? []) {
      for (const cat of dim.categories ?? []) {
        const catNameLower = cat.name.toLowerCase()
        if (!catNameLower.startsWith(headTerm)) continue
        if (COMPOUND_MARKERS.test(cat.name)) continue
        if (cat.projectCount !== 0) continue
        if ((cat.broaderNihCount ?? 0) < MIN_BROADER_NIH_FOR_ZERO_BUCKET) continue
        rawZeroBuckets.push({ dimension: dim.name, category: cat.name })
      }
    }
  }

  // Two-stage suppression. If no sibling carries the head term, every
  // raw candidate fires as-is (matches pre-Option-B behaviour). If a
  // sibling does carry the head term, ask the agent per raw candidate
  // whether the topic is meaningfully covered by the surrounding
  // taxonomy — the token match alone can be coincidental, and the
  // agent needs the full dimension listing to judge whether an empty
  // head-term-named bucket is a niche label for something the sample
  // covers under other names, or a real gap in coverage.
  let zeroBuckets = rawZeroBuckets
  if (suppressingSibling && rawZeroBuckets.length > 0 && whiteSpace) {
    const decisions = await Promise.all(
      rawZeroBuckets.map(async (zb) => {
        const emptyDimension = (whiteSpace.dimensions ?? []).find((d) => d.name === zb.dimension)
        const siblingDimension = (whiteSpace.dimensions ?? []).find((d) => d.name === suppressingSibling!.dimension)
        const agentJudgment = await confirmSuppressionViaAgent(
          topic,
          zb,
          suppressingSibling!,
          emptyDimension?.categories ?? [],
          siblingDimension?.categories ?? [],
          usageTracker,
        )
        return { zb, agentJudgment }
      }),
    )
    zeroBuckets = decisions.filter((d) => !d.agentJudgment.suppress).map((d) => d.zb)
    // Log every agent decision — suppression and override alike. The log
    // is the audit surface: if a suppression looks wrong (sibling
    // meaningfully different from the empty bucket), it shows up here
    // for review without requiring the reviewer to have domain expertise
    // on every topic customers query.
    for (const d of decisions) {
      const verdict = d.agentJudgment.suppress ? 'SUPPRESSED' : 'CONFIRMED (agent overrode)'
      console.log(
        `[SCOPE COLLAPSE ${verdict}] topic="${topic}" ` +
          `empty_bucket="${d.zb.category}" ` +
          `sibling="${suppressingSibling!.category}" (${suppressingSibling!.projectCount} projects). ` +
          `Agent: ${d.agentJudgment.reasoning}`,
      )
    }
  }
  const bucketFired = zeroBuckets.length > 0
  const reason: ScopeCollapse['reason'] = substringFired && bucketFired
    ? 'both'
    : substringFired
    ? 'substring-off-topic'
    : bucketFired
    ? 'head-term-zero-bucket'
    : null
  return {
    fired: substringFired || bucketFired,
    reason,
    onTopicCount: topicRelevance?.onTopicCount ?? 0,
    onTopicRatio: topicRelevance?.onTopicRatio ?? 0,
    totalSample,
    zeroBuckets,
  }
}

/**
 * Agent gate on scope-warning suppression.
 *
 * Called when the programmatic detector identified a zero head-term
 * bucket AND found a sibling non-zero bucket whose name carries the
 * head term. Asks Haiku whether the topic is meaningfully covered by
 * the surrounding taxonomy — an empty head-term bucket surrounded by
 * well-populated sibling buckets that represent the same concept
 * under different labels is nomenclature variance, not scope
 * collapse. An empty head-term bucket in a dimension where the OTHER
 * populated categories represent semantically distinct concepts is a
 * real gap and should fire the warning.
 *
 * The agent receives the FULL category listing for the empty bucket's
 * dimension (so it can see whether siblings in that dimension cover
 * the same concept under different labels) plus the specific sibling
 * that carries the head term (as secondary evidence from another
 * dimension). Without the full dimension context the agent tends to
 * over-conservatively judge two isolated bucket names as "different"
 * even when the empty bucket is just an overly-narrow labeling of
 * something the sample covers well elsewhere.
 *
 * Fail-safe posture: any error, timeout, missing tool_use, or "not
 * confident" verdict returns { suppress: false }, which fires the
 * scope-warning banner. This asymmetry is deliberate — a false
 * suppression means a customer receives a report that misses what
 * they asked for with no warning; a false fire just shows a banner
 * they can read past. The prompt reinforces the same asymmetry to
 * bias the model toward "warn" when uncertain.
 *
 * Cost: single Haiku call per raw fire candidate, ~400-600 tokens in
 * (grows with dimension size) / ~150 out. Runs only when the
 * pre-suppression detector would have fired, which historical data
 * shows is rare (~2 of every ~100 reports). Latency: sub-second
 * typical, 10s hard cap.
 */
interface CategoryContext {
  name: string
  projectCount?: number
}

async function confirmSuppressionViaAgent(
  topic: string,
  emptyBucket: { dimension: string; category: string },
  siblingBucket: { dimension: string; category: string; projectCount: number },
  emptyDimensionCategories: CategoryContext[],
  siblingDimensionCategories: CategoryContext[],
  usageTracker: UsageTracker,
): Promise<{ suppress: boolean; reasoning: string }> {
  const HAIKU_MODEL = 'claude-haiku-4-5-20251001'
  const TIMEOUT_MS = 10_000

  const renderCategoryList = (cats: CategoryContext[]): string =>
    cats
      .map((c) => {
        const marker = c.name === emptyBucket.category ? '  ← EMPTY, matches topic head term' : ''
        return `  - ${c.name}: ${c.projectCount ?? 0} projects${marker}`
      })
      .join('\n')

  const emptyDimBlock = emptyDimensionCategories.length > 0
    ? `Categories in "${emptyBucket.dimension}" (the dimension containing the empty bucket):\n${renderCategoryList(emptyDimensionCategories)}`
    : `The empty category is "${emptyBucket.category}" in dimension "${emptyBucket.dimension}". (Sibling category listing unavailable.)`

  const siblingDimBlock = emptyBucket.dimension !== siblingBucket.dimension && siblingDimensionCategories.length > 0
    ? `\n\nAnother dimension, "${siblingBucket.dimension}", also has a category whose name carries the topic's head term — "${siblingBucket.category}" with ${siblingBucket.projectCount} projects. Full listing for that dimension:\n${renderCategoryList(siblingDimensionCategories)}`
    : ''

  const client = new Anthropic()
  let response
  try {
    response = await client.messages.create(
      {
        model: HAIKU_MODEL,
        max_tokens: 500,
        messages: [
          {
            role: 'user',
            content: `The user asked for a research intelligence report on this topic:
"${topic}"

The taxonomy classifier organized retrieved projects into categorized dimensions. One category — "${emptyBucket.category}" in the "${emptyBucket.dimension}" dimension — has ZERO projects classified into it, but its name matches the topic's most distinctive term. That is the scope-warning trigger.

${emptyDimBlock}${siblingDimBlock}

Question: given the full picture above, is the topic MEANINGFULLY COVERED by the retrieved projects, such that a scope-warning banner (telling the user "we didn't find your topic") would MISLEAD them?

Two failure modes to distinguish:
  A. The empty category is an over-narrow label for a concept that the sibling categories DO represent under different names. In this case the sample covers the topic well — the empty category is just a nomenclature artifact. Suppress the warning (sibling_covers_same_concept=true).
  B. The empty category names a specific technique/concept that genuinely isn't represented anywhere in the sample; the surrounding sibling categories are about different aspects that only share a word with the topic. In this case the user should be warned that their specific request may not be covered. Fire the warning (sibling_covers_same_concept=false).

Return your answer via the record_scope_judgment tool.

Default to sibling_covers_same_concept=false (fire the warning) if you are not confident. A false positive here (saying "same concept" when they are actually different) means the user gets a report that misses what they asked for, without any warning. A false negative (saying "different concepts" when they are actually the same) just shows a banner the user can read past.`,
          },
        ],
        tools: [
          {
            name: 'record_scope_judgment',
            description: 'Record whether the topic is meaningfully covered by the surrounding taxonomy, such that the scope-warning banner should be SUPPRESSED. Default to false (fire the warning) when uncertain.',
            input_schema: {
              type: 'object' as const,
              properties: {
                sibling_covers_same_concept: {
                  type: 'boolean',
                  description: 'true if the sibling categories represent the topic well under different names (nomenclature variance) — suppress the warning. false if the empty category represents a real gap in coverage — fire the warning.',
                },
                reasoning: {
                  type: 'string',
                  description: 'One-to-three sentence explanation. Name which specific sibling categories carry the concept (or note their absence).',
                },
              },
              required: ['sibling_covers_same_concept', 'reasoning'],
            },
          },
        ],
        tool_choice: { type: 'tool', name: 'record_scope_judgment' },
      },
      { timeout: TIMEOUT_MS },
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn(
      `[ScopeCollapse Gate] Haiku call failed for "${topic}" / "${emptyBucket.category}": ${msg}. ` +
        `Firing warning as fail-safe.`,
    )
    return { suppress: false, reasoning: `agent call failed: ${msg}` }
  }

  recordModelUsage(usageTracker, HAIKU_MODEL, response.usage)

  const toolUse = response.content.find((c) => c.type === 'tool_use')
  if (!toolUse || toolUse.type !== 'tool_use') {
    console.warn(
      `[ScopeCollapse Gate] No tool_use block in Haiku response for "${topic}" / "${emptyBucket.category}". ` +
        `Firing warning as fail-safe.`,
    )
    return { suppress: false, reasoning: 'no tool_use block in response' }
  }
  const input = toolUse.input as { sibling_covers_same_concept?: unknown; reasoning?: unknown }
  const suppress = input.sibling_covers_same_concept === true
  const reasoning = typeof input.reasoning === 'string' && input.reasoning.trim().length > 0
    ? input.reasoning.trim()
    : '(no reasoning returned)'
  return { suppress, reasoning }
}

/**
 * Scope-integrity warning banner. Rendered at the very top of the
 * report (right after the header metadata) when scope collapse is
 * detected. Silent (empty string) when the retrieval was on-topic.
 *
 * The banner exists because a scope-collapse report is still generated
 * and delivered — the user paid, the pipeline ran, projects were
 * retrieved and synthesized — but the topic they asked about isn't
 * what the sample ended up representing. A banner at the top makes
 * that mismatch visible before the reader spends time on the body, and
 * gives them a concrete remediation ("narrow the query, regenerate")
 * instead of an unexplained disappointment. Without it, the mismatch
 * gets acknowledged only in mid-body sections that are easy to skim
 * past.
 */
function renderScopeWarningBanner(
  topic: string,
  collapse: ScopeCollapse,
): string {
  if (!collapse.fired) return ''
  const lines: string[] = []
  if (collapse.reason === 'substring-off-topic' || collapse.reason === 'both') {
    const pct = (collapse.onTopicRatio * 100).toFixed(1)
    lines.push(
      `Only ${collapse.onTopicCount} of ${collapse.totalSample} retrieved projects (${pct}%) explicitly mention "${topic}" or one of its direct core methods in the title or abstract.`,
    )
  }
  if (collapse.reason === 'head-term-zero-bucket' || collapse.reason === 'both') {
    const bucketNames = collapse.zeroBuckets.map((b) => `"${b.category}"`).join(', ')
    lines.push(
      `The methodology taxonomy explicitly created a ${collapse.zeroBuckets.length === 1 ? 'bucket' : 'bucket set'} for the topic's core method (${bucketNames}) and classified ZERO of the retrieved projects into ${collapse.zeroBuckets.length === 1 ? 'it' : 'them'}. The sample is adjacent to the topic but not on it.`,
    )
  }
  const body = lines.join(' ')
  return `
> **SCOPE WARNING.** ${body} This report describes the broader neighborhood the retrieval surfaced, not "${topic}" specifically. If you need a report that stays tightly on "${topic}", narrow the query (add specific methods, targets, or platforms) and regenerate.
`
}

/**
 * Boilerplate explaining the value of the report — appears in every report.
 * Articulates why NIH data is a leading indicator (investor) or validator
 * (researcher), and frames our semantic analysis as the core differentiator
 * vs. the supplementary web-sourced market context.
 */
function renderHowToUse(persona: ReportPersona): string {
  const intro =
    persona === 'investor'
      ? 'NIH-funded research is a leading indicator of commercial opportunity. Public funding typically precedes private activity by 3-7 years, so the projects, PIs, IP filings, and clinical programs surfaced here are early signals of which technologies will produce the next wave of companies, partnerships, and deals in this space.'
      : 'NIH funding patterns validate research direction. Knowing who is funded in your space — with what methods, in what collaborations, and at what scale — calibrates where your work fits relative to the field\'s momentum and reveals gaps worth pursuing.'

  const synthesisBullet =
    persona === 'investor'
      ? 'Synthesizing across the analyzed sample to surface patterns no single record reveals — competitive topology, IP concentration, field maturity, and momentum signals'
      : 'Synthesizing across the analyzed sample to surface patterns no single record reveals — methodological trends, collaboration networks, gap analysis, and positioning signals'

  return `${intro}

The intelligence in this report comes primarily from our semantic analysis across the linked data, not from any single source. NIH RePORTER, ClinicalTrials.gov, USPTO, and PubMed are all publicly searchable — anyone can look up individual records. Our value is in:

- Identifying conceptually-related projects via AI semantic search rather than brittle keyword matching
- Cross-linking each project to its associated patents, clinical trials, and publications
- ${synthesisBullet}

The Market Context section adds external color sourced via live web search. It is supplementary to the core analysis above.
`
}

/**
 * Consolidated, upfront acknowledgment of what's NOT in this analysis.
 * Placed after "How to Use This Report" so readers calibrate before
 * engaging with the body. Builds trust through specificity, not apology.
 */
function renderBlindSpots(persona: ReportPersona): string {
  const investorClose =
    'For pure private-market intelligence (funding rounds, M&A, internal pipelines), supplement with PitchBook, CB Insights, or industry analyst reports.'
  const researcherClose =
    'For a complete literature view, supplement with broader PubMed/Web of Science searches and conference proceedings.'
  const closing = persona === 'investor' ? investorClose : researcherClose

  return `*A short, upfront note on the boundaries of this analysis. We surface this so you can read everything below with the right calibration.*

- **Companies are in this data — non-NIH-funded internal R&D is not.** SBIR/STTR grantees, academic-industry partnerships, and commercial entities receiving NIH funding do appear and carry real commercial weight. What's invisible is privately-funded R&D inside companies that doesn't intersect with an NIH grant.
- **International activity is largely outside the sample.** NIH RePORTER captures US grantees and their direct collaborators. Major work in Europe, China, Japan, and elsewhere is not reflected unless tied to a US-funded project.
- **Linked outputs require an NIH grant acknowledgment.** A clinical trial, patent, or publication only appears here if it was filed with an NIH project number. Industry-led trials, non-USPTO patents, and papers without NIH funding acks are missing — even when central to the field.
- **Recent quarter activity may be incomplete.** NIH RePORTER updates with a lag of several weeks; some current-fiscal-year awards may not yet be visible.
- **Umbrella institutional grants are not credited to topic funding.** Some trials and patents in this report are hosted under broad institutional support awards (P30 cancer centers, CTSA hubs, training grants) whose parent grant covers many programs beyond this topic. Those records appear in the trials and patents sections, but the host grants' dollars are deliberately excluded from Total Committed Funding to keep the headline number topically attributable. Real topic activity at those institutions is therefore likely higher than the funding figures alone suggest.
- **Market context is web-sourced**, not exhaustive — see the Sources subsection in Market Context for what was retrieved.
- **Project categorization is automated.** A single primary category is assigned per project by AI classification, with confidence scores. Some boundary cases (especially infrastructure vs. biotools) may be misassigned.

This is depth-over-breadth analysis — high signal on what NIH funds and produces, including its commercial recipients. ${closing}
`
}

function renderFieldMaturity(maturity: FieldMaturityAssessment): string {
  let md = ''

  // Disclaimer about sample-based assessment
  md += '*Note: This assessment is based on NIH-linked clinical trials, patents, and publications. It reflects patterns in the analyzed sample and may not represent the full global research landscape.*\n\n'

  // Overall assessment badge/indicator
  const assessmentLabels: Record<string, string> = {
    nascent: 'Nascent - Early basic research',
    emerging: 'Emerging - Proof of concept stage',
    maturing: 'Maturing - Technology validation underway',
    established: 'Established - Commercial applications exist',
  }

  md += `**Technology Readiness:** ${maturity.trlEstimate}\n\n`
  md += `**Overall Assessment:** ${assessmentLabels[maturity.overallAssessment] || maturity.overallAssessment}\n\n`

  if (maturity.benchmarkComparison) {
    md += `**Historical Reference Point:** ${maturity.benchmarkComparison}\n\n`
  }

  if (maturity.maturityNarrative) {
    md += maturity.maturityNarrative + '\n\n'
  }

  // Evidence summary as a structured list
  if (maturity.evidenceSummary.preprintRatio || maturity.evidenceSummary.trialProgression || maturity.evidenceSummary.patentActivity) {
    md += '### Supporting Evidence\n\n'

    if (maturity.evidenceSummary.preprintRatio) {
      md += `- **Publication Maturity:** ${maturity.evidenceSummary.preprintRatio}\n`
    }
    if (maturity.evidenceSummary.trialProgression) {
      md += `- **Clinical Progression:** ${maturity.evidenceSummary.trialProgression}\n`
    }
    if (maturity.evidenceSummary.patentActivity) {
      md += `- **IP Activity:** ${maturity.evidenceSummary.patentActivity}\n`
    }
    md += '\n'
  }

  if (maturity.strategicImplications) {
    md += '### Strategic Implications\n\n'
    md += maturity.strategicImplications + '\n\n'
  }

  return md || 'Field maturity assessment not available.\n'
}

function renderOpportunityMap(map: OpportunityMap): string {
  if (map.rows.length === 0) return 'No qualifying opportunities to map for this topic.\n'

  // Escape content for a markdown table cell — the renderer splits on "|"
  // and treats newlines as row breaks.
  const cell = (s: string) => (s || '').replace(/\|/g, '/').replace(/\s*\n+\s*/g, ' ').trim()

  let md = ''
  md += `*A scored view of the White Space opportunities. Attractiveness is a transparent rollup of the two columns to its left plus gap type - not a separate judgment - so every rating traces to the counts shown. "Why it matters" tags each takeaway as (observed) or (hypothesis).*\n\n`
  md += `**Field context (applies to every row):** Maturity ${cell(map.context.maturity)} · Market ${cell(map.context.marketSize || 'not separately sized')} · NIH funding ${cell(map.context.fundingTrend)}\n\n`

  md += `| Opportunity | Gap & topic coverage | Broader NIH field | Attractiveness | Why it matters |\n`
  md += `|---|---|---|---|---|\n`
  for (const r of map.rows) {
    const gap =
      r.gapSignal === 'absent-in-topic'
        ? 'absent in topic'
        : r.gapSignal === 'sample-under-broader'
          ? 'under-represented'
          : 'sparse in topic'
    const coverage = `${gap}; ${r.sampleCount} of sample (${(r.sampleShare * 100).toFixed(1)}%)`
    const field = `${r.fieldScale} (${r.broaderNihCount} broader-NIH)`
    md += `| ${cell(r.categoryName)} (${cell(r.dimensionName)}) | ${cell(coverage)} | ${cell(field)} | ${r.attractiveness} | ${cell(r.rationale) || '-'} |\n`
  }
  md += `\n`

  if (map.strategicImplications) {
    md += map.strategicImplications + '\n\n'
  }
  md += `*${map.note}*\n`
  return md
}

function renderCompetitiveTopology(topology: CompetitiveTopology): string {
  if (topology.clusters.length === 0) {
    return 'Competitive topology analysis not available.\n'
  }

  const n = topology.clusters.length

  let md = ''

  // Disclaimer about NIH-linked sample + methodological transparency
  // on where the cluster count comes from. Without this, "5 clusters"
  // reads as if 5 were inherent to the field; in reality it's whatever
  // the topology synthesizer resolves from the project abstracts, and
  // the number varies by topic (typically 3-5).
  md += `*Note: Key players listed below are derived from NIH-funded project data and represent academic/research institutions. Commercial entities may not appear. The ${n} clusters below are the methodological groupings the synthesis identified as most distinct in the analyzed abstracts - clusters are cross-cutting (a single project can belong to more than one), and a different cut of the data could resolve at 3 or 6 clusters rather than ${n}.*\n\n`

  if (topology.narrative) {
    md += topology.narrative + '\n\n'
  }

  // Cluster listing. r47 audit iteration: render each cluster as a
  // one-row mini-table immediately followed by its Confidence tag +
  // separator. Keeps the table look for scan-ability but pairs each
  // signal directly with its cluster (no separate block below).
  md += '### Methodological Clusters\n\n'
  const clusterTagPattern = /\s*\*\*Confidence:\s*(High|Medium|Low)\*\*[\s\S]*?(?=\n\n|$)/i
  topology.clusters.forEach((cluster, i) => {
    const players = cluster.keyPlayers.slice(0, 4).join(', ')
    const playersDisplay = cluster.keyPlayers.length > 4 ? `${players}, ...` : players
    const readiness = cluster.commercialReadiness || ''
    const tagMatch = readiness.match(clusterTagPattern)
    const readinessNoTag = readiness.replace(clusterTagPattern, '').replace(/\s+$/, '')
    const readinessCell = readinessNoTag.replace(/\|/g, '\\|').replace(/\n+/g, ' ')
    const playersCell = playersDisplay.replace(/\|/g, '\\|')
    const approachCell = cluster.approach.replace(/\|/g, '\\|')
    // Header row + separator + single data row = a single-cluster
    // mini-table. Repeating this per cluster is a valid markdown
    // sequence; each renders as its own compact table block.
    md += `| # | Approach | Key Players | Maturity | Commercial Readiness |\n`
    md += `|---|----------|-------------|----------|---------------------|\n`
    md += `| ${i + 1} | **${approachCell}** | ${playersCell} | ${cluster.maturityLevel} | ${readinessCell} |\n\n`
    if (tagMatch) {
      md += `${tagMatch[0].trim()}\n\n`
    }
    // Visual separator between clusters (skipped after the last).
    if (i < topology.clusters.length - 1) {
      md += '---\n\n'
    }
  })

  if (topology.strategicImplications) {
    md += '### Strategic Implications\n\n'
    md += topology.strategicImplications + '\n\n'
  }

  return md
}

/**
 * Render the "What Surprised Us" section. Each finding is a bold hook
 * followed by 2-3 sentences of interpretation and the concrete evidence
 * line. Category is not shown to the reader — it's a downstream tag for
 * deduplication + future filtering.
 */
function renderSurprisingFindings(findings: SurprisingFinding[]): string {
  if (findings.length === 0) return ''
  let md = ''
  findings.forEach((f, i) => {
    md += `**${i + 1}. ${f.headline}**\n\n`
    md += `${f.interpretation}\n\n`
    // Confidence tag on What Surprised Us findings. r31 audit flagged
    // a double-Evidence pattern: the interpretation sometimes carried
    // a Confidence + Evidence tag inline AND the render emitted a
    // separate italic Evidence line, restating the same figures with
    // slightly different phrasing. Fix: only append a fallback line
    // when the interpretation lacks a Confidence tag AND we haven't
    // already surfaced Evidence in the interpretation.
    const hasTag = /\*\*Confidence:\s*(High|Medium|Low)\*\*/.test(f.interpretation)
    const interpretationHasEvidence = /Evidence:/i.test(f.interpretation)
    if (!hasTag) {
      // No Confidence tag at all - append one with Evidence.
      md += `**Confidence: Low** - Evidence: ${f.evidence}\n\n`
    } else if (!interpretationHasEvidence) {
      // Tag present but Evidence missing - emit italic Evidence line
      // to complete the pattern.
      md += `*Evidence: ${f.evidence}*\n\n`
    }
    // else: interpretation already has Confidence + Evidence inline;
    // do not emit anything additional (prevents double-Evidence).
  })
  return md
}

function renderWhiteSpace(ws: WhiteSpaceAnalysis): string {
  let md = ''

  // Scope caveat first — the reader needs to know what "NIH-funded" means
  // and doesn't mean before interpreting counts.
  md += `*${ws.scopeNote}*\n\n`

  // Sample Coverage Note — surfaced only when the semantic retrieval
  // returned a sample dominated by adjacent-topic work. r53 Move 1a
  // fix: for niche intersection topics (e.g., "cell-free antibody
  // engineering") the 82-91% unclassified rates in dimension tables
  // reflect sample composition, not taxonomy quality. Naming this
  // upfront turns the confusing coverage numbers into a real finding
  // instead of an apparent data-quality problem.
  if (ws.topicRelevance && (ws.topicRelevance.tier === 'off-topic' || ws.topicRelevance.tier === 'weak')) {
    const tr = ws.topicRelevance
    const pct = (tr.onTopicRatio * 100).toFixed(1)
    const tierLabel = tr.tier === 'off-topic' ? 'OFF-TOPIC SAMPLE' : 'WEAK ON-TOPIC MATCH'
    md += `> **Sample Coverage Note — ${tierLabel}.** ${tr.onTopicCount} of ${ws.totalProjects} projects in this analyzed sample (${pct}%) explicitly foreground the topic's core vocabulary. The remaining ${tr.adjacentCount} are ADJACENT work — matched by semantic retrieval because they're conceptually related, but they don't directly cover the topic. **Read the coverage tables below as a picture of the ADJACENT field.** High unclassified rates in the dimension tables reflect this sample composition, not taxonomy quality — the topic itself appears to be sparsely represented in NIH-funded work, which is itself a finding. If you're evaluating whether NIH is where the money is for this topic, the answer may be: not yet.\n\n`
  }

  // Surface the scope-universe count immediately after the scope caveat.
  // A "Broader NIH" cell showing 82 reads very differently against a
  // ~4,000-project scope universe than against the 154K raw NIH
  // universe. Making the base rate visible closes that credibility gap
  // — reader can compute the share themselves. Only render when we
  // successfully counted (scope filter active + query succeeded).
  if (typeof ws.scopeUniverseCount === 'number' && ws.scopeUniverseCount > 0) {
    const scopeLabel = ws.broaderNihScopeLabel || 'the topic scope'
    md += `> **Base rate for "Broader NIH" columns:** every broader-NIH cell below is drawn from **${ws.scopeUniverseCount.toLocaleString()} NIH projects** matching the ${scopeLabel} scope filter — not the full ~154K RePORTER universe. Read broader-NIH counts as shares of that ${ws.scopeUniverseCount.toLocaleString()}-project scope, not of all NIH funding.\n\n`
  }

  // Plain-language reading guide for the "matched vs unclassified"
  // per-dimension metric. Added 2026-08-03 after a user (the same
  // person who built the system) said the shipped explanation didn't
  // make it clear what "unclassified" means. If the operator can't
  // parse it after 3 reports, no first-time reader can. Keep this
  // short and jargon-free; the goal is one paragraph a founder can
  // read in 15 seconds and stop wondering.
  md += `> **How to read this section.** Each of the ${ws.dimensions.length} dimensions below is a different axis (e.g., Production Platform, Therapeutic Target). For each project we check whether its title or abstract mentions any keyword in any of that dimension's categories. If yes, the project is *matched* on that axis. If no, it's *unclassified* on that axis — usually because the project doesn't foreground that particular axis (a "cell-free antibody discovery for HIV" project foregrounds Engineering and Therapeutic Target but rarely names a specific Antibody Format, so it lands unclassified on Format). **A project can be matched on some axes and unclassified on others.** High unclassified rates on an axis typically mean the sample doesn't foreground that axis — not that the projects are broken or the taxonomy is wrong.\n\n`

  // Overview narrative
  if (ws.overview) {
    md += `### Overview\n\n${ws.overview}\n\n`
  }

  // Per-dimension: heading, chart marker (the MarkdownRenderer swaps this
  // for a WhiteSpaceCoverageChart component), table with counts, narrative.
  for (let dIdx = 0; dIdx < ws.dimensions.length; dIdx++) {
    const dim = ws.dimensions[dIdx]
    md += `### Coverage by ${dim.name}\n\n`
    if (dim.description) md += `*${dim.description}*\n\n`

    // Chart marker with dimension index — the renderer looks up the
    // dimension by index against whiteSpace.dimensions.
    md += `<!-- chart:white-space-dimension:${dIdx} -->\n\n`

    // Fallback table in case the chart doesn't render (PDF export path,
    // markdown-only view, etc.). Uses the same numbers the chart shows.
    // Column label reflects the scope-filtered comparator when scope is
    // active — makes clear the broader count is topically scoped, not
    // raw keyword prevalence.
    const broaderHeader = ws.broaderNihScopeLabel
      ? `Broader NIH (${ws.broaderNihScopeLabel})`
      : 'Broader NIH'
    // Keyword-artifact detection. Three signals, any of which flags a
    // category's broader-NIH cell with a [†] dagger:
    //   1. Broader count >= 5x the dimension median (tightened from 10x
    //      after Opus r30 flagged ML at 23 vs median 2 = 11.5x, but my
    //      previous median calc used upper-middle for even-length arrays
    //      and computed median=8 not 2, missing the flag).
    //   2. Category name matches a curated generic-term list. Some
    //      keywords ("machine learning", "biomarker", "statistical")
    //      match huge swaths of biomedical research REGARDLESS of ratio,
    //      because they're broad by nature. Curated list forces the
    //      dagger for those regardless of the median comparison.
    //   3. Broader count is more than 2x the sum of the second-and-third
    //      largest in the dimension — catches strong outliers even when
    //      the median is inflated by another outlier.
    const broaderCounts = dim.categories
      .map((c) => c.broaderNihCount)
      .filter((n) => n > 0 && n !== -1)
      .sort((a, b) => a - b)
    // True statistical median (average of two middles for even arrays).
    let medianBroader = 0
    if (broaderCounts.length > 0) {
      const mid = Math.floor(broaderCounts.length / 2)
      medianBroader =
        broaderCounts.length % 2 === 0
          ? (broaderCounts[mid - 1] + broaderCounts[mid]) / 2
          : broaderCounts[mid]
    }
    const OUTLIER_MULTIPLE = 5

    // Generic terms known to over-match against broad biomedical corpora.
    // If a category NAME contains any of these tokens, the row auto-flags
    // regardless of the ratio math. r30 audit surfaced "machine learning"
    // at 23 broader-NIH — the ratio didn't dagger, but the term itself is
    // a canonical generic-prevalence trap.
    // Whole-word matching (r32 audit fix): previous substring rules
    // false-flagged "Hydroxymethylation" and "Methylation-Specific
    // Assays" as generic because "methylation" was a substring. Now
    // each pattern requires a word boundary so only the standalone
    // term matches.
    const GENERIC_TERM_PATTERNS = [
      /\bmachine learning\b/i,
      /\bml\b/i,
      /\bartificial intelligence\b/i,
      /\bai\b/i,
      /\bdeep learning\b/i,
      /\bneural networks?\b/i,
      /\bbiomarkers?\b(?!.*(?:discovery|panel|specific))/i,
      /\bcomputational\b/i,
      /\bbioinformatics?\b/i,
      /\bstatistical\b/i,
      /\bmethylation\b/i, // "DNA Methylation" yes; "Hydroxymethylation" no
      /\bexosomes?\b/i,
    ]
    const nameLooksGeneric = (name: string): boolean =>
      GENERIC_TERM_PATTERNS.some((r) => r.test(name))

    const isKeywordArtifact = (cat: (typeof dim.categories)[number]): boolean => {
      const n = cat.broaderNihCount
      if (n <= 0 || n === -1) return false
      // r36 audit recalibration: previous logic daggered generic-term
      // categories with count >= 15 regardless of ratio, which flagged
      // "Aberrant Methylation (31)" and "cfDNA Mutation (101)" when
      // their in-dimension ratios were only 1.2x and 2.5x median - not
      // actually outliers. Fix: generic-term must ALSO have a
      // meaningful ratio (>= 3x median, weaker than the standalone
      // 5x rule) OR a much higher absolute count (>= 100) to dagger.
      // This eliminates false-positives on low-multiplier generic
      // categories while still catching Methylation=195 or
      // Exosomes=417 (both >= 5x their peers).
      if (nameLooksGeneric(cat.name)) {
        if (medianBroader > 0 && n / medianBroader >= 3) return true
        if (n >= 100) return true
        return false
      }
      // Signal 1: ratio to median.
      if (medianBroader > 0 && n / medianBroader >= OUTLIER_MULTIPLE) return true
      // Signal 3: gap to next-largest peers. If this is the max and it's
      // more than 2x the sum of the next two, it's a distributional
      // outlier even when median is high.
      if (broaderCounts.length >= 3 && n === broaderCounts[broaderCounts.length - 1]) {
        const nextTwoSum =
          broaderCounts[broaderCounts.length - 2] + broaderCounts[broaderCounts.length - 3]
        if (nextTwoSum > 0 && n / nextTwoSum >= 2) return true
      }
      return false
    }

    md += `| Category | Projects | % of Sample | Funding | ${broaderHeader} |\n`
    md += `|----------|---------:|------------:|--------:|------------:|\n`
    let anyArtifact = false
    for (const cat of dim.categories) {
      const share = ws.totalProjects > 0 ? (cat.projectCount / ws.totalProjects) * 100 : 0
      let broaderCell: string
      if (cat.broaderNihCount === -1) {
        broaderCell = 'n/a'
      } else if (isKeywordArtifact(cat)) {
        broaderCell = `${cat.broaderNihCount.toLocaleString()} [†]`
        anyArtifact = true
      } else {
        broaderCell = cat.broaderNihCount.toLocaleString()
      }
      md += `| ${cat.name} | ${cat.projectCount} | ${share.toFixed(1)}% | $${(cat.fundingTotal / 1_000_000).toFixed(1)}M | ${broaderCell} |\n`
    }
    md += '\n'

    if (anyArtifact) {
      // Callout language tightened per r30 audit — the previous "all of
      // cancer biology" phrasing contradicted the scope-universe callout
      // (which says broader-NIH counts are bounded to the scope filter).
      // The dagger explanation now uses "within the topic scope" so it's
      // consistent with the base-rate framing.
      md += `> [†] Rows marked with a dagger are broader-NIH outliers - either their broader count is much higher than the dimension median (>=${OUTLIER_MULTIPLE}x) or the category name contains a generic biomedical term ("machine learning", "biomarker", "methylation") that over-matches within the topic scope. These counts likely reflect generic keyword prevalence within the scope-filtered universe rather than topic-specific activity. Treat as directional only; do not anchor coverage inferences on daggered cells.\n\n`
    }

    // Multi-label sum caveat under each coverage table. Category rows
    // are non-exclusive - a project can appear in multiple categories,
    // so the row-count sum can exceed the total classified projects.
    // Without this note, a reader who adds a table's rows sees a number
    // that doesn't match the caption (r30 audit).
    md += `*Rows are non-exclusive: a project can appear in more than one category, so the sum of the Projects column can exceed ${dim.totalMatched} classified projects.*\n\n`

    // Show the exact keyword set behind each category so readers can see
    // what was counted. Prevents the credibility gap where a category
    // name reads as a broad superset (e.g. "Non-plasma Biofluids") but
    // its keywords only catch meta-framed studies — a reader searching
    // the chat interface for the broader concept sees a much larger
    // count and thinks the report is wrong. Exposing the keywords makes
    // the framing verifiable rather than opaque.
    const hasAnyKeywords = dim.categories.some((c) => c.keywords && c.keywords.length > 0)
    if (hasAnyKeywords) {
      md += `*Keywords per category (what was counted):*\n\n`
      for (const cat of dim.categories) {
        if (!cat.keywords || cat.keywords.length === 0) continue
        md += `- **${cat.name}**: ${cat.keywords.map((k) => `\`${k}\``).join(', ')}\n`
      }
      md += '\n'
    }

    if (dim.narrative) {
      md += `${dim.narrative}\n\n`
    }
  }

  // Ranked opportunities — framed as candidate signals rather than
  // confirmed opportunities. The sample is a tight semantic match to
  // the topic; the "broader NIH" comparator is a looser keyword-based
  // match against the scope. A gap between the two could be a real
  // underexplored intersection, a vocabulary mismatch, or a broader
  // count that includes topic-adjacent-but-not-in-scope work our
  // semantic filter correctly excluded. Naming this "Signals" and
  // hedging in the header keeps the ranking useful without overclaiming.
  if (ws.topOpportunities.length > 0) {
    md += `### Coverage Gap Signals\n\n`
    md += `*Candidate gaps ranked by **share-normalized** comparison: broader-NIH share of the scope universe divided by sample share. A category only ranks as a gap when its broader-share materially exceeds its sample-share (>=2x). Raw count ratios are misleading when the sample universe (${ws.totalProjects.toLocaleString()} projects) and scope universe (${ws.scopeUniverseCount?.toLocaleString() ?? 'n/a'} projects) differ in size, so the shares are computed against those denominators directly. Signals here are still **directional** - the sample uses semantic matching, broader-NIH uses title-only keyword matching, and vocabulary drift can shift shares in either direction.*\n\n`
    ws.topOpportunities.forEach((op, i) => {
      const sampleSharePct = (op.sampleShare * 100).toFixed(1)
      const broader = op.broaderNihCount === -1 ? 'not queried' : op.broaderNihCount.toLocaleString()
      const scopeUniv = ws.scopeUniverseCount
      const broaderSharePct =
        typeof scopeUniv === 'number' && scopeUniv > 0 && op.broaderNihCount > 0
          ? ((op.broaderNihCount / scopeUniv) * 100).toFixed(1)
          : null
      const shareRatio =
        broaderSharePct !== null && op.sampleShare > 0
          ? (parseFloat(broaderSharePct) / (op.sampleShare * 100)).toFixed(1)
          : null
      md += `**${i + 1}. ${op.categoryName}** (${op.dimensionName})\n\n`
      md += `- Analyzed sample: **${op.sampleCount}** projects (${sampleSharePct}% of ${ws.totalProjects} sample projects)\n`
      if (broaderSharePct !== null && scopeUniv) {
        md += `- Broader ${ws.broaderNihScopeLabel || 'NIH RePORTER'}: **${broader}** matching projects (${broaderSharePct}% of ${scopeUniv.toLocaleString()} scope universe)\n`
        if (shareRatio !== null) {
          md += `- **Share ratio:** broader-share is ${shareRatio}x sample-share - this is what identifies the gap, not the raw count difference.\n`
        } else {
          // sampleShare === 0 (absent-in-topic). The ratio is
          // mathematically undefined — don't render "nullx". State
          // the gap in words and let the reader see it's a
          // zero-sample case rather than a weak-sample case.
          md += `- **Share gap:** broader-share is ${broaderSharePct}% while the topic sample has no projects in this category (absent-in-topic).\n`
        }
      } else {
        md += `- Broader ${ws.broaderNihScopeLabel || 'NIH RePORTER'}: **${broader}** matching projects\n`
      }
      if (op.sampleCount <= 1) {
        md += `- **Small-sample caveat:** the ratio here rests on ${op.sampleCount === 0 ? 'zero' : 'one'} topic project. A single classification change to the topic sample could shift the signal substantially. Treat as directional only.\n`
      }
      if (op.rationale) md += `\n${op.rationale}\n`
      md += '\n'
    })
  }

  if (ws.strategicImplications) {
    md += `### Strategic Implications\n\n`
    md += ws.strategicImplications + '\n\n'
  }

  return md
}

function renderIPLandscape(landscape: IPLandscapeAssessment, patents: AllAgentOutputs['patents'], insight: string): string {
  let md = ''

  // Disclaimer about NIH-linked sample + patent data lag callout (r19+
  // audit feedback: readers should know that USPTO filings can lag
  // commercial activity by 18-24 months, so recent private R&D may not
  // show here even when it exists).
  md += '*Note: This analysis includes only patents linked to NIH-funded projects. Commercial patents and international filings may exist outside this sample. USPTO filing timelines also lag commercial activity by roughly 18-24 months, so very recent private R&D may not yet appear in patent data.*\n\n'

  // Add the strategic IP assessment first
  const concentrationLabels: Record<string, string> = {
    fragmented: 'Fragmented - Many players, no dominant owner',
    moderately_concentrated: 'Moderately Concentrated - Several key players',
    highly_concentrated: 'Highly Concentrated - Few dominant owners',
    insufficient_sample: 'Insufficient sample to characterize',
  }

  // Below this threshold, "Moderately Concentrated" is a label the sample
  // can't actually support. Fable's r22 audit called this out: a 4-patent
  // sample tagged "Moderately Concentrated" implies a landscape read the
  // data doesn't earn. When N is small, replace the confident label with
  // an explicit "insufficient sample" framing so the label doesn't fight
  // the confidence tags in the section below.
  const IP_LABEL_MIN_N = 10
  const totalLinkedPatents = patents.items.length
  const concentrationDisplay =
    totalLinkedPatents < IP_LABEL_MIN_N
      ? `Insufficient sample to characterize (${totalLinkedPatents} grant-linked patent${totalLinkedPatents === 1 ? '' : 's'} - a landscape label like "concentrated" or "fragmented" requires at least ${IP_LABEL_MIN_N} patents to be meaningful; the shape below is descriptive of this specific sample, not the broader IP landscape)`
      : concentrationLabels[landscape.concentration] || landscape.concentration

  // r47 audit: when patents<10 the value string carries an "Insufficient sample"
  // caveat but the LABEL "IP Concentration" still contains the banned shape word,
  // triggering ip-concentration-consistency and no-ip-shape-words rules on the
  // label itself. Swap the label to a neutral phrasing when below threshold.
  const ipLabel = totalLinkedPatents < IP_LABEL_MIN_N ? 'IP Landscape (this sample)' : 'IP Concentration'
  md += `**${ipLabel}:** ${concentrationDisplay}\n\n`

  if (landscape.dominantAssignees.length > 0) {
    const label = totalLinkedPatents < IP_LABEL_MIN_N ? 'Patent Holders in Sample' : 'Dominant Patent Holders'
    md += `**${label}:** ${landscape.dominantAssignees.join(', ')}\n\n`
  }

  if (landscape.recentActivityTrend) {
    md += `**Recent Activity:** ${landscape.recentActivityTrend}\n\n`
  }

  if (landscape.freedomToOperate) {
    md += '### Freedom to Operate Assessment\n\n'
    md += landscape.freedomToOperate + '\n\n'
  }

  if (landscape.narrative) {
    md += landscape.narrative + '\n\n'
  }

  if (landscape.strategicImplications) {
    md += '### Strategic Implications\n\n'
    md += landscape.strategicImplications + '\n\n'
  }

  // Then add the standard patent section with insight and details
  if (insight) {
    md += '### Patent Analysis\n\n'
    md += insight + '\n\n'
  }

  // Distinguish attributed vs. unattributed patents in the summary. r25
  // audit flagged that two patents with null assignees (both HCC microRNA,
  // 2012-2013) were counted in the headline "8 patents / 4 assignees"
  // figure, reintroducing a small data-integrity concern. Now we surface
  // both counts so a reviewer can see attribution coverage explicitly.
  const attributedPatents = patents.items.filter(
    (p) => p.assignee && p.assignee.trim().length > 0,
  )
  const unattributedCount = patents.items.length - attributedPatents.length

  md += '### Patent Summary\n\n'
  md += '| Metric | Value |\n'
  md += '|--------|-------|\n'
  md += `| Total Patents (grant-linked) | ${patents.items.length} |\n`
  if (unattributedCount > 0) {
    md += `| With Assignee on Record | ${attributedPatents.length} |\n`
    md += `| Assignee Missing | ${unattributedCount} |\n`
  }
  md += `| Unique Assignees | ${patents.byAssignee.length} |\n`
  md += `| Recent (2 years) | ${patents.recentCount} |\n\n`
  if (unattributedCount > 0) {
    md += `*${unattributedCount} of ${patents.items.length} linked patent${patents.items.length === 1 ? '' : 's'} ${unattributedCount === 1 ? 'has' : 'have'} no assignee on record and ${unattributedCount === 1 ? 'is' : 'are'} listed below with an "assignee not on record" tag. These are still grant-linked (an NIH project number appears in the patent record) but should be treated separately from assignee-based aggregates.*\n\n`
  }

  if (patents.items.length > 0) {
    md += '### Key Patents\n\n'
    patents.items.slice(0, 15).forEach((p) => {
      md += `#### ${p.patent_title || 'Untitled Patent'}\n`
      md += `- **Patent #:** [${p.patent_id}](/patent/${p.patent_id})\n`
      // Always emit Assignee — surface "Not on record" when USPTO
      // doesn't have one rather than silently omitting the field.
      md += `- **Assignee:** ${p.assignee?.trim() || 'Not on record'}\n`
      // Date field is omitted. The patents table has issue_date/filing_date
      // columns but they're null for every row (0/49k coverage), so surfacing
      // "Not on record" for every patent read as bulk data-quality failure.
      // Readers who need the date click through to the /patent/{id} detail.
      if (p.patent_date) {
        md += `- **Date:** ${p.patent_date}\n`
      }
      if (p.patent_abstract) {
        const excerpt = p.patent_abstract.substring(0, 200) + (p.patent_abstract.length > 200 ? '...' : '')
        md += `\n> ${excerpt}\n`
      }
      md += '\n'
    })
  }

  return md
}

function renderInvestorSignals(signals: SignalsAnalysis): string {
  let md = ''

  if (signals.trlAssessment) {
    md += '### Technology Readiness Assessment\n\n'
    md += signals.trlAssessment + '\n\n'
  }

  if (signals.commercialReadiness) {
    md += '### Commercial Readiness\n\n'
    md += signals.commercialReadiness + '\n\n'
  }

  if (signals.ipConcentration) {
    md += '### IP Concentration\n\n'
    md += signals.ipConcentration + '\n\n'
  }

  // Render risk factors as explicit bullet list
  if (signals.riskFactors) {
    md += '### Investment Risk Flags\n\n'

    // Check if riskFactors is structured (object) or legacy (string)
    if (typeof signals.riskFactors === 'object') {
      const risks = signals.riskFactors as InvestorRiskFactors

      // Overall summary first
      if (risks.overall) {
        md += `**Key Risk:** ${risks.overall}\n\n`
      }

      // Categorized risks as explicit bullets
      const riskCategories: Array<{ key: keyof InvestorRiskFactors; label: string }> = [
        { key: 'scientific', label: 'Scientific/Technical' },
        { key: 'regulatory', label: 'Regulatory' },
        { key: 'competitive', label: 'Competitive/Market' },
        { key: 'execution', label: 'Execution' },
      ]

      const activeRisks = riskCategories.filter(
        cat => cat.key !== 'overall' && risks[cat.key]
      )

      if (activeRisks.length > 0) {
        activeRisks.forEach(({ label, key }) => {
          const value = risks[key]
          if (value && key !== 'overall') {
            md += `- **${label}:** ${value}\n`
          }
        })
        md += '\n'
      }
    } else {
      // Legacy string format
      md += signals.riskFactors + '\n\n'
    }
  }

  if (signals.comparables) {
    md += '### Comparable Technologies\n\n'
    md += signals.comparables + '\n\n'
  }

  return md || 'Investment signals analysis not available.\n'
}

function renderResearcherSignals(signals: SignalsAnalysis): string {
  let md = ''

  if (signals.positioningMap) {
    md += '### Competitive Positioning\n\n'
    md += signals.positioningMap + '\n\n'
  }

  if (signals.collaborationSignals) {
    // r41 audit: "Collaboration Opportunities" header + named
    // institutions below reads as a target list even when the prose
    // is descriptive. Rename to a purely descriptive framing so the
    // header itself carries no prescriptive weight.
    md += '### Multi-Method Concentration Patterns\n\n'
    md += signals.collaborationSignals + '\n\n'
  }

  if (signals.methodologicalTrends) {
    md += '### Methodological Trends\n\n'
    md += signals.methodologicalTrends + '\n\n'
  }

  // Gap Analysis subsection was removed once the dedicated "White Space
  // Analysis" section shipped — that section replaces this one with a
  // quantified, multi-dimensional gap audit backed by real counts.

  return md || 'Research positioning analysis not available.\n'
}

function renderCuratedPublications(
  curated: CuratedPublication[],
  allPubs: AllAgentOutputs['publications'],
  insight: string
): string {
  if (curated.length === 0 && allPubs.items.length === 0) {
    return '*Note: This analysis includes only publications linked to NIH-funded projects.*\n\nNo publications found linked to NIH projects in this space.\n'
  }

  let md = ''

  // Disclaimer about NIH-linked sample
  md += '*Note: This analysis includes only publications linked to NIH-funded projects and may not represent the complete body of literature in this field. PubMed indexing typically lags publication date by 1-3 months for peer-reviewed articles; preprints appear faster but are not peer-reviewed.*\n\n'

  // Lead-in narrative from generateSectionInsights — what scientific questions
  // are being addressed and which methodological advances are visible.
  if (insight) {
    md += insight + '\n\n'
  }

  // Show curated publications if available
  if (curated.length > 0) {
    md += '### Must-Read Publications\n\n'
    curated.forEach((pub, i) => {
      md += `#### ${i + 1}. ${pub.title}\n`
      md += `- **Journal:** ${pub.journal ? normalizeJournalName(pub.journal) : 'N/A'} | **Year:** ${pub.year || 'N/A'}\n`
      md += `- **PMID:** [${pub.pmid}](https://pubmed.ncbi.nlm.nih.gov/${pub.pmid})\n`
      md += `\n**Why it matters:** ${pub.significance}\n`
      md += `\n**Key finding:** ${pub.keyFinding}\n\n`
    })
  }

  // Show publication stats
  if (allPubs.items.length > 0) {
    md += '### Publication Summary\n\n'
    md += `- Total linked publications: ${allPubs.items.length}\n`
    md += `- Unique journals: ${allPubs.totalUniqueJournals}\n`

    // Reconcile total vs. sum-of-byYear so a reader who adds the year
    // column doesn't hit a gap they can't explain. Some PubMed rows
    // lack pub_year metadata (typically older records or non-standard
    // pubdate formats that our year regex couldn't parse); those are
    // in the total but not in the year distribution.
    const yearSum = (allPubs.byYear || []).reduce((s, y) => s + (y.count || 0), 0)
    const yearlessCount = allPubs.items.length - yearSum
    if (yearlessCount > 0) {
      md += `- Publications with year metadata: ${yearSum} (the remaining ${yearlessCount} have no parsable year on the PubMed record and are not shown in the year distribution below)\n`
    }
    md += '\n'

    // Only show "Top Journals" list if at least one journal has 2+ pubs (otherwise it's noise)
    const topJournalCount = allPubs.byJournal[0]?.count ?? 0
    if (allPubs.byJournal.length > 0 && topJournalCount >= 2) {
      md += '**Top Journals:**\n\n'
      allPubs.byJournal
        .filter((j) => j.count >= 2)
        .slice(0, 5)
        .forEach((j) => {
          md += `- ${normalizeJournalName(j.journal)} (${j.count})\n`
        })
      md += '\n'
    }
  }

  return md
}

function renderMarketContext(market: MarketContext): string {
  let md = '### Market Overview\n\n'
  md += '*Market context below is synthesized from current web search results. See sources at the end of this section. NIH funding patterns are integrated to bridge public research and commercial activity.*\n\n'
  md += market.overview + '\n\n'

  if (market.marketSize) {
    md += `**Market Sizing:** ${market.marketSize}\n\n`
  }

  if (market.keyPlayers.length > 0) {
    md += '### Key Players\n\n'
    md += '*These players are identified from market reports and trade press, and may differ from the NIH-funded organizations analyzed elsewhere in this report.*\n\n'
    market.keyPlayers.forEach((player) => {
      md += `- ${player}\n`
    })
    md += '\n'
  }

  if (market.recentDevelopments.length > 0) {
    md += '### Recent Developments\n\n'
    market.recentDevelopments.forEach((dev) => {
      md += `- ${dev}\n`
    })
    md += '\n'
  }

  if (market.competitiveLandscape) {
    md += '### Competitive Landscape\n\n'
    md += market.competitiveLandscape + '\n\n'
  }

  // Render sources — distinguish URLs from descriptive labels
  if (market.sources.length > 0) {
    md += '### Sources\n\n'
    md += '*Live web sources retrieved during report generation. Click to verify.*\n\n'
    market.sources.forEach((src) => {
      if (src.startsWith('http://') || src.startsWith('https://')) {
        // Extract a short readable label from the URL host
        try {
          const u = new URL(src)
          md += `- [${u.hostname}${u.pathname.length > 1 ? u.pathname : ''}](${src})\n`
        } catch {
          md += `- [${src}](${src})\n`
        }
      } else {
        md += `- ${src}\n`
      }
    })
    md += '\n'
  }

  return md
}

function renderFundingLandscape(stats: FundingStats, insight: string): string {
  let md = ''
  if (insight) {
    md += insight + '\n\n'
  }
  md += '### Funding Summary\n\n'
  md += '*Funding figures sum award amounts across all budget periods for each project. Each fiscal year reflects actual spend in that year, not the most recent budget period only. Totals only include projects that meet the topic-relevance threshold — umbrella support grants (e.g., P30 cancer centers) that host a relevant trial but cover many unrelated programs are intentionally excluded so the headline number stays topically attributable.*\n\n'
  md += '| Metric | Value |\n'
  md += '|--------|-------|\n'
  md += `| Total Committed Funding | ${formatCurrency(stats.total)} |\n`
  md += `| Active Projects | ${stats.projectCount.toLocaleString()} |\n`
  md += `| Funding Organizations | ${stats.orgCount.toLocaleString()} |\n`
  md += `| Principal Investigators | ${stats.piCount.toLocaleString()} |\n\n`

  if (stats.byYear.length > 0) {
    md += '### Funding by Year\n\n'
    if (stats.byYear.length >= 2) {
      md += '<!-- chart:funding-by-year -->\n\n'
    }
    md += '| Year | Projects | Funding |\n'
    md += '|------|----------|--------|\n'
    stats.byYear.slice(0, 10).forEach((row) => {
      const yearLabel = row.isPartial ? `FY${row.year} (YTD)` : `FY${row.year}`
      md += `| ${yearLabel} | ${row.projects} | ${formatCurrency(row.funding)} |\n`
    })
    md += '\n'
    // Multi-year project note. r36 audit flagged that per-year project
    // counts sum to more than the total (e.g. 20+83+85=188 vs 123
    // total sample) because a multi-year project appears in every FY
    // it received funding. The methodology block explains this
    // ~4 sections earlier, but a reader scanning the table can hit
    // 188>123 and assume error before finding the note. Inline
    // footnote closes that gap.
    md += `*The Projects column counts each project in every year it received funding, so per-year counts sum to more than the ${stats.projectCount}-project sample total. Funding amounts are actual per-year spend from NIH RePORTER budget-period rows.*\n\n`
    if (stats.partialFYNote) {
      md += `*${stats.partialFYNote} The YTD figure should not be compared directly to fully-reported prior years.*\n\n`
    }
  }

  if (stats.byCategory.length > 0) {
    md += '### Top Funding Categories\n\n'
    if (stats.byCategory.length >= 2) {
      md += '<!-- chart:categories -->\n\n'
    }
    md += '| Category | Projects | Funding |\n'
    md += '|----------|----------|--------|\n'
    // Render all categories, not just top 5 — the chart above shows the
    // full distribution, and truncating the table at 5 while the chart
    // shows 6+ produces a "why is Medical Device in the chart but not
    // the table?" credibility gap (r28 audit).
    stats.byCategory.forEach((row) => {
      md += `| ${formatCategory(row.category)} | ${row.projects} | ${formatCurrency(row.funding)} |\n`
    })
    md += '\n'
  }

  return md
}

// The projects agent returns items sorted by semantic similarity (most
// relevant first). This helper takes the top-N in that order — same
// ranking Chat search returns, same ranking the persisted `projects` field
// in user_reports uses.
//
// Previously sorted by total_cost DESC ("Top Funded Projects"). That was
// dropped 2026-09-21 because (a) funding rank is confounded by grant
// mechanism — a P30 center grant sums to $10M of infrastructure while the
// R01 doing the actual topic-relevant work is $500K — so top-by-funding
// systematically elevates umbrella grants that host the relevant work
// incidentally; (b) it was inconsistent with the rest of the platform
// (Chat search returns by relevance, so did the persisted top-20
// projects field on user_reports); (c) the "top-funded" framing is
// already lint-flagged in narrative (see lint-report.ts:374), so
// unifying on relevance sidesteps a class of rule the LLM keeps
// tripping on. Funding total still displays on each project card as
// scale context — it just isn't the sort key.
//
// Defensive .slice() so we don't mutate the caller's array (other
// sections may re-order for their own purposes) and a defensive re-sort
// so we don't rely on upstream ordering guarantees the type doesn't
// enforce.
// Verdict rank for the top-projects sort. Lower sorts first. Projects
// judged "relevant" lead; "tangential" and unjudged projects (undefined —
// lower-similarity, never reached the verdict pass) share the middle;
// "unrelated" sinks to the bottom so it only surfaces when nothing better
// fills the slot. See annotateProjectsByRelevance.
function relevanceRank(p: ProjectItem): number {
  switch (p.topicalRelevance) {
    case 'relevant':
      return 0
    case 'unrelated':
      return 2
    default:
      return 1
  }
}

function topRelevantProjects(projects: ProjectItem[], n: number): ProjectItem[] {
  return projects
    .slice()
    .sort((a, b) => {
      const rankDiff = relevanceRank(a) - relevanceRank(b)
      if (rankDiff !== 0) return rankDiff
      return (b.similarity ?? 0) - (a.similarity ?? 0)
    })
    .slice(0, n)
}

function renderProjects(projects: ProjectItem[], projectInsights?: Record<string, string>): string {
  if (projects.length === 0) {
    return 'No projects found for this topic in our database.\n'
  }

  let md = '### Top Projects by Relevance\n\n'
  md += '*Projects are ranked by semantic similarity to the topic — the most topic-relevant funded work first, not the largest awards. Funding is shown on each card as scale context (sum of award totals across all budget periods for each project). Latest activity is the most recent fiscal year the project received an award. Category is auto-assigned by AI classification and may occasionally misassign monitoring-oriented diagnostic projects as therapeutics — the abstract is the ground truth for what the project actually does.*\n\n'

  projects.forEach((p, i) => {
    md += `#### ${i + 1}. ${p.title}\n`
    md += `- **PI:** ${p.pi_names?.split(';')[0]?.trim() || 'N/A'}`
    if (p.org_name) md += `, ${normalizeOrgName(p.org_name)}`
    md += '\n'
    md += `- **Funding:** ${formatCurrency(p.total_cost || 0)}`
    if (p.fiscal_year) md += ` (latest activity FY${p.fiscal_year})`
    md += '\n'
    if (p.primary_category) {
      md += `- **Category:** ${formatCategory(p.primary_category)}\n`
    }

    // Add project insight if available
    const insight = projectInsights?.[p.application_id]
    if (insight) {
      md += `\n**Insight:** ${insight}\n`
    }

    // Clean and display narrative
    const cleanedNarrative = cleanNarrative(p.abstract)
    if (cleanedNarrative) {
      const excerpt = cleanedNarrative.substring(0, 300) + (cleanedNarrative.length > 300 ? '...' : '')
      md += `\n> ${excerpt}\n`
    }
    md += `\n[View Project ->](/project/${p.application_id})\n\n`
  })

  return md
}

function renderClinicalPipeline(trials: AllAgentOutputs['trials'], insight: string): string {
  if (trials.items.length === 0) {
    // r51 audit: previous empty-state was terse — "No clinical trials
    // found linked to NIH projects in this space." — and gave the reader
    // no way to interpret whether that meant "the field has no trials"
    // or "our filter is too narrow." Explain both possibilities and give
    // the reader a concrete next step (check ClinicalTrials.gov directly).
    return (
      '*Note: This analysis includes only clinical trials linked to NIH-funded projects. Industry-sponsored, international, and non-NIH-acknowledged trials may exist outside this sample.*\n\n' +
      '**No NIH-linked clinical trials were found for this topic.**\n\n' +
      'A zero-trial finding in this section can reflect either of two states, and the two are not distinguishable from within this dataset alone:\n\n' +
      '1. **The field is genuinely pre-clinical.** Platform-technology and early-stage discovery topics often have no registered trials because the technology is still at the instrument, method, or preclinical-validation stage. In that case, the absence is a maturity marker, not a data gap.\n' +
      '2. **Trials exist but not with NIH funding acknowledgments.** This report includes trials only when their ClinicalTrials.gov record cites an NIH project number. Industry-sponsored trials, international trials, and trials funded through non-NIH mechanisms are absent from the sample even when directly relevant to the topic.\n\n' +
      'To disambiguate: search [ClinicalTrials.gov](https://clinicaltrials.gov) directly using topic-specific keywords, filtered by year and status. If that search also returns zero results for the topic, the field is likely pre-clinical in the sense of finding (1); if it returns industry-sponsored or international trials, the finding is (2) and this report is under-counting.\n\n' +
      'The absence is called out explicitly in other sections of this report (Executive Summary, Field Maturity Assessment, Next Steps) where it materially shapes the read.\n'
    )
  }

  let md = ''

  // Disclaimer about NIH-linked sample
  md += '*Note: This analysis includes only clinical trials linked to NIH-funded projects. Industry-sponsored and international trials may exist outside this sample.*\n\n'

  if (insight) {
    md += insight + '\n\n'
  }
  md += '### Trial Summary\n\n'
  if (Object.keys(trials.byPhase).length >= 2) {
    md += '<!-- chart:trials-by-phase -->\n\n'
  }
  md += '**By Phase**\n\n'
  md += '| Phase | Count |\n'
  md += '|-------|-------|\n'
  Object.entries(trials.byPhase)
    .sort((a, b) => {
      const order = ['Phase 1', 'Phase 2', 'Phase 3', 'Phase 4', 'Early Phase 1', 'N/A', 'Unknown']
      return order.indexOf(a[0]) - order.indexOf(b[0])
    })
    .forEach(([phase, count]) => {
      md += `| ${phase} | ${count} |\n`
    })

  // Data-driven explanation for phase-distribution shape. Diagnostic /
  // biomarker-validation trials are structurally observational — they
  // collect samples and analyze, they don't randomize patients to
  // treatments — so ClinicalTrials.gov marks them with no phase
  // (routed to N/A here). Without this explainer, a reader seeing 87%
  // N/A on a diagnostics-topic report reasonably wonders if we lost
  // phase data. Compute observational/interventional counts from the
  // actual items and explain the split when N/A dominates.
  const totalTrials = trials.items.length
  const observationalCount = trials.items.filter(
    (t) => (t.study_type || '').toUpperCase() === 'OBSERVATIONAL',
  ).length
  const interventionalCount = trials.items.filter(
    (t) => (t.study_type || '').toUpperCase() === 'INTERVENTIONAL',
  ).length
  const otherStudyTypeCount = totalTrials - observationalCount - interventionalCount
  const naCount = trials.byPhase['N/A'] || 0
  // Count interventional trials that carry an actual phase label.
  // Interventional does NOT imply phased — some interventional trials
  // are unphased in ClinicalTrials.gov. r29 audit flagged the framing
  // "phase-labeled = interventional subset" as misleading when only 6
  // of 16 interventional trials carried a phase.
  const interventionalPhased = trials.items.filter((t) => {
    if ((t.study_type || '').toUpperCase() !== 'INTERVENTIONAL') return false
    const p = (t.phase || '').toLowerCase()
    return p.includes('phase') && !p.includes('n/a') && !p.includes('unknown')
  }).length
  const interventionalUnphased = Math.max(0, interventionalCount - interventionalPhased)
  if (totalTrials > 0 && naCount / totalTrials >= 0.4 && observationalCount > 0) {
    const pctObs = Math.round((observationalCount / totalTrials) * 100)
    // Reconcile the arithmetic: obs + interv may not equal total when
    // some trials have study_type Expanded Access, Other, or null. Add
    // a residual clause when there's a non-zero remainder so the numbers
    // add up on the reader's ledger (r28 audit: 46 obs + 21 interv = 67
    // but stated 68 total, and the missing 1 was study_type=Other).
    const residualClause =
      otherStudyTypeCount > 0
        ? `, and ${otherStudyTypeCount} ${otherStudyTypeCount === 1 ? 'carries' : 'carry'} another study_type designation (Expanded Access, Other, or unlabeled)`
        : ''
    // Phase-labeled subset framing must reflect that interventional
    // trials aren't all phased. If ALL interventional trials are phased
    // (edge case), the split is 1:1 and the clarifying clause can be
    // omitted; otherwise surface the unphased-interventional remainder.
    const phasedSubsetClause =
      interventionalUnphased > 0
        ? `The phase-labeled trials above are the phased subset of the ${interventionalCount} interventional trials; the remaining ${interventionalUnphased} interventional trials carry no phase label.`
        : `The phase-labeled trials above are the ${interventionalCount} interventional trials (all phased).`
    md += `\n*Of the ${totalTrials} linked trials, ${observationalCount} are observational studies (${pctObs}% - biomarker validation, cohort studies, biobank studies), ${interventionalCount} are interventional${residualClause}. Observational trials don't carry Phase 1-4 by design - ClinicalTrials.gov marks them N/A. ${phasedSubsetClause} This shape is expected for topics centered on diagnostics or biomarker discovery; a therapeutics-focused topic would typically show a phase-dominant distribution.*\n`
  }
  md += '\n'

  // Status distribution — surfaces Terminated / Suspended / Withdrawn
  // counts alongside phase so readers can reconcile the narrative's
  // status claims against a visible table. Prior versions surfaced
  // status counts only in prose, leaving a reader with "10 Terminated"
  // and no way to check it.
  if (trials.byStatus && Object.keys(trials.byStatus).length > 0) {
    md += '**By Status**\n\n'
    md += '| Status | Count |\n'
    md += '|--------|-------|\n'
    const statusOrder = [
      'Recruiting',
      'Active Not Recruiting',
      'Enrolling By Invitation',
      'Not Yet Recruiting',
      'Completed',
      'Terminated',
      'Suspended',
      'Withdrawn',
      'Unknown Status',
      'Unknown',
    ]
    Object.entries(trials.byStatus)
      .sort((a, b) => {
        const ai = statusOrder.indexOf(a[0])
        const bi = statusOrder.indexOf(b[0])
        // Unknown positions fall to the end of the sort
        return (ai === -1 ? 100 : ai) - (bi === -1 ? 100 : bi)
      })
      .forEach(([status, count]) => {
        md += `| ${status} | ${count} |\n`
      })
    md += '\n'
  }

  md += '### Active Trials\n\n'
  // Drop trials where every meaningful field is missing (no phase, no status,
  // no sponsor, no conditions, no enrollment). r46 audit surfaced NCT06962995
  // with every field "Not specified" - a placeholder shell that hurts the
  // report's credibility. If the source row is that sparse, don't render it.
  const isEmptyTrial = (t: (typeof trials.items)[number]) => {
    const phaseEmpty = normalizeTrialField(t.phase) === 'Not specified'
    const statusEmpty = normalizeTrialField(t.study_status) === 'Not specified'
    const sponsorEmpty = normalizeTrialField(t.lead_sponsor) === 'Not specified'
    const conditionsEmpty = !t.conditions?.length
    const enrollmentEmpty = !t.enrollment_count
    return phaseEmpty && statusEmpty && sponsorEmpty && conditionsEmpty && enrollmentEmpty
  }
  const renderableTrials = trials.items.filter((t) => !isEmptyTrial(t))
  renderableTrials.slice(0, 15).forEach((t) => {
    md += `#### ${t.study_title || '(Untitled trial)'}\n`
    md += `- **NCT ID:** [${t.nct_id}](/trial/${t.nct_id})\n`
    // Emit every field with a consistent label; use "Not specified" when
    // the source data is missing so the reader can distinguish "no data"
    // from a rendering oversight. Trial listings previously showed some
    // trials with a "Phase: NA" line and others with no Phase line at
    // all, which read as inconsistent data quality when the underlying
    // issue was just null vs "NA" upstream.
    md += `- **Phase:** ${normalizeTrialField(t.phase)}\n`
    md += `- **Status:** ${normalizeTrialField(t.study_status)}\n`
    md += `- **Sponsor:** ${normalizeTrialField(t.lead_sponsor)}\n`
    md += `- **Conditions:** ${t.conditions?.length ? t.conditions.join(', ') : 'Not specified'}\n`
    md += `- **Enrollment:** ${t.enrollment_count ? `${t.enrollment_count.toLocaleString()} participants` : 'Not specified'}\n`
    md += '\n'
  })

  return md
}

/**
 * Normalize a nullable trial field. Treats null, empty string, and the
 * literal strings "NA"/"N/A" as unspecified so the render is consistent.
 * Some ClinicalTrials.gov entries store "NA" literally in the phase
 * field, while others leave it null — both mean the same thing.
 */
function normalizeTrialField(value: string | null | undefined): string {
  if (!value) return 'Not specified'
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.toUpperCase() === 'NA' || trimmed.toUpperCase() === 'N/A') {
    return 'Not specified'
  }
  return trimmed
}


function renderOrganizations(orgs: OrgStats[], totalOrgCount?: number): string {
  if (orgs.length === 0) {
    return 'No organization data available.\n'
  }

  // Caption showing "top N of M" when we know the total funded-org
  // count. r33 audit flagged the org table listing ~16 orgs with no
  // "top 16 of 65" label - readers can't tell if the table is complete
  // or a slice.
  const caption =
    typeof totalOrgCount === 'number' && totalOrgCount > orgs.length
      ? `*Top ${orgs.length} of ${totalOrgCount} funded organizations, ranked by NIH funding within the analyzed sample.*\n\n`
      : ''

  // Column headers explicitly say "grant-linked" to distinguish attribution
  // path from raw assignee/sponsor lookup. r23 audit exposed the
  // reconciliation issue: an org can be credited with a patent here (because
  // one of its NIH grants was acknowledged on the patent) while the Patent
  // Activity section shows a different assignee (because assignee reflects
  // whoever owns the patent — often the inventor, a partner institution, or
  // a licensee — which is a different question). Both numbers are correct
  // under different definitions; the label makes that visible.
  let md = caption
  md += '| Organization | Projects | Funding | Pubs (grant-linked) | Trials (grant-linked) | Patents (grant-linked) |\n'
  md += '|--------------|----------|---------|--------------------|-----------------------|------------------------|\n'

  orgs.forEach((o) => {
    const displayName = normalizeOrgName(o.org_name)
    const orgLink = `[${displayName}](/org/${encodeURIComponent(o.org_name)})`
    md += `| ${orgLink} | ${o.projects} | ${formatCurrency(o.funding)} | ${o.publications ?? 0} | ${o.trials} | ${o.patents} |\n`
  })

  md += '\n*Trials, patents, and publications counted here are those where an NIH grant belonging to this org was acknowledged. Patent assignee, trial sponsor, and publication first-author affiliation may differ from the org named on the underlying NIH grant. See the Patent Activity section for a separate view by assignee.*\n'

  return md
}

/**
 * Interpret the sample composition for the reader.
 * Calls out skewed distributions (all precise, all balanced) and small sample warnings.
 */
function renderSampleInterpretation(
  agentOutputs: AllAgentOutputs,
  context: SynthesisContext
): string {
  const total = context.fundingStats.projectCount
  if (total === 0) return ''

  const precise = agentOutputs.projects.items.filter((p) => p.match_tier === 'precise').length
  const balanced = agentOutputs.projects.items.filter((p) => p.match_tier === 'balanced').length
  const preciseRatio = total > 0 ? precise / total : 0

  const notes: string[] = []

  // Skew interpretation
  if (precise === total && total >= 5) {
    notes.push(
      `**All ${total} matches are Precise** (similarity ≥50%). This is not a tuned threshold - it reflects the topic mapping to a tightly-bounded research area where most relevant NIH grants land above the 50% similarity cutoff. Broader topics with less coherent literature produce mixed Precise + Balanced splits (typically 60/40 to 80/20). Note that "Precise" measures semantic similarity to the query, not perfect topical fit - a project can score above the threshold and still touch adjacent research areas (e.g., a project whose main focus is diagnostic biomarkers but whose abstract mentions sepsis biomarkers as comparator work). Treat this signal as "the field's vocabulary aligns well with our query," not as "every project is a pure topic match."`
    )
  } else if (preciseRatio >= 0.7 && total >= 5) {
    notes.push(
      `**${precise} of ${total} matches are Precise** (${Math.round(preciseRatio * 100)}%). The sample skews toward high-relevance results, suggesting the query is well-matched to a coherent research area.`
    )
  } else if (precise === 0 && balanced === total && total >= 5) {
    notes.push(
      `**All ${total} matches are Balanced** (similarity 35-50%). No projects met the Precise threshold — the topic may be broad, multi-disciplinary, or use terminology that diverges from common NIH abstracts. Treat findings as directional rather than definitive.`
    )
  }

  // Small-sample caveats
  if (total < 5) {
    notes.push(
      `**Small sample (${total} projects)**: Statistical patterns are not interpretable at this size. Findings are descriptive of these specific projects rather than the broader field.`
    )
  } else if (total < 10) {
    notes.push(
      `**Modest sample (${total} projects)**: Aggregate metrics (top organizations, category distribution) are based on a small number of projects and should be read as indicative.`
    )
  }

  // Linked-data composition signal
  if (
    agentOutputs.trials.items.length === 0 &&
    agentOutputs.patents.items.length === 0 &&
    agentOutputs.publications.items.length === 0
  ) {
    notes.push(
      `**No linked clinical trials, patents, or publications were found** for these projects. This is consistent with very early-stage research, projects that have not yet produced linked outputs in NIH RePORTER, or topics where outputs flow to non-NIH-tracked channels.`
    )
  }

  if (notes.length === 0) return ''

  return '**Sample Interpretation:**\n\n' + notes.map((n) => `- ${n}`).join('\n') + '\n\n'
}

function renderResearchers(researchers: ResearcherStats[]): string {
  if (researchers.length === 0) {
    return 'No researcher data available.\n'
  }

  let md = '| Researcher | Projects | Funding | Organization |\n'
  md += '|------------|----------|---------|-------------|\n'

  researchers.forEach((r) => {
    const piLink = `[${r.pi_name}](/researcher/${encodeURIComponent(r.pi_name)})`
    md += `| ${piLink} | ${r.projects} | ${formatCurrency(r.funding)} | ${r.org ? normalizeOrgName(r.org) : 'N/A'} |\n`
  })

  return md
}

// --- Formatting helpers ---

/**
 * Format projects with tier indicators for Claude
 */
function formatProjectsWithTiers(projects: ProjectItem[]): string {
  return projects
    .slice(0, 100)
    .map((p, i) => {
      const tier = p.match_tier === 'precise' ? '[PRECISE]' : '[BALANCED]'
      const sim = p.similarity ? ` (${(p.similarity * 100).toFixed(0)}%)` : ''
      return `[${i + 1}] ${tier}${sim} ${p.title}\nPI: ${p.pi_names?.split(';')[0] || 'N/A'} | Org: ${p.org_name || 'N/A'} | ${formatCurrency(p.total_cost || 0)}\n${p.abstract || 'No abstract available'}`
    })
    .join('\n\n---\n\n')
}

/**
 * Compact one-line-per-project listing of the FULL analyzed set — used
 * for prompts that need to reason about presence/absence across the
 * whole sample (gap analysis, cancer-type or disease coverage,
 * methodological gaps). Sending just the top-N with full abstracts
 * caused counting hallucinations: the LLM said "only 1 pancreatic
 * cancer project" when the analyzed set of 123 actually had 8+ with
 * "pancreatic" in the title alone.
 */
/**
 * Compact one-line-per-project listing used as the FULL PROJECT LIST
 * grounding in LLM prompts. Leads with the NIH project_number so the
 * LLM can cite projects by an identifier the reader can look up (a
 * project_number is a clickable / grep-able reference; a bare [N] index
 * is not).
 */
function formatAllProjectsCompact(projects: ProjectItem[]): string {
  return projects
    .map((p) => {
      const pn = p.project_number || p.application_id || '(no ID)'
      return `${pn} | ${p.title || '(no title)'} | ${p.org_name || 'N/A'} | ${p.primary_category || 'N/A'}`
    })
    .join('\n')
}

function formatCurrency(amount: number): string {
  if (amount >= 1_000_000_000) return `$${(amount / 1_000_000_000).toFixed(1)}B`
  if (amount >= 1_000_000) return `$${(amount / 1_000_000).toFixed(1)}M`
  if (amount >= 1_000) return `$${(amount / 1_000).toFixed(0)}K`
  return `$${amount.toLocaleString()}`
}

/**
 * Rebuild byAssignee after the topical relevance filter drops off-topic
 * patents. Trial roll-ups are handled by aggregateTrials (agents/trials)
 * so ingest and post-filter share one implementation; patents keep this
 * dedicated recompute since their aggregation is just the assignee tally.
 */
function recomputePatentsByAssignee(patents: PatentItem[]): Array<{ assignee: string; count: number }> {
  const counts = new Map<string, number>()
  for (const p of patents) {
    if (!p.assignee) continue
    counts.set(p.assignee, (counts.get(p.assignee) || 0) + 1)
  }
  return Array.from(counts.entries())
    .map(([assignee, count]) => ({ assignee, count }))
    .sort((a, b) => b.count - a.count)
}

function formatCategory(category: string): string {
  return category
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
}

/**
 * Render the funding-by-year list for prompt context, annotating the
 * partial current FY so the LLM doesn't read it as a real year-over-year decline.
 */
function formatYearTrendForPrompt(byYear: FundingStats['byYear']): string {
  return byYear
    .slice(0, 5)
    .map((y) => `${y.year}: ${formatCurrency(y.funding)}${y.isPartial ? ' (YTD, partial year)' : ''}`)
    .join(', ')
}

/**
 * A reusable critical-instruction block that every funding-trend-consuming
 * prompt includes. Tells the LLM not to interpret the partial FY's lower
 * number as a real funding decline.
 */
function partialFYPromptDirective(stats: FundingStats): string {
  const currentFY = stats.currentFY
  if (!currentFY) return ''

  // Case 1: a genuine in-progress fiscal year appears in the data — its
  // figure is YTD and must not be read as a real year-over-year move.
  if (stats.partialFYNote) {
    const fy = currentFY
    const priorFY = fy - 1
    return `\n\n## CRITICAL — FY${fy} IS A PARTIAL YEAR
${stats.partialFYNote}
The FY${fy} figure shown is YTD only and reflects partial reporting. Do NOT interpret a drop from FY${priorFY} to FY${fy} as a real funding decline — it is incomplete data. When discussing recent funding trends, either exclude FY${fy} from year-over-year comparisons or explicitly label it as YTD. Never use language like "declined to" or "fell to" for FY${fy}.`
  }

  // Case 2: no in-progress FY in the data, but the latest DATA year is a
  // recently-CLOSED fiscal year. NIH ingestion/linkage lags several
  // months, so that year is an undercount floor — NOT a partial/YTD year
  // and NOT proof of decline. Prevents the model from calling a closed
  // year "incomplete / in progress" or advising readers to "revisit once
  // the fiscal year closes" (it already has).
  const years = Array.isArray(stats.byYear)
    ? stats.byYear.map((y) => y.year).filter((y) => typeof y === 'number')
    : []
  if (years.length === 0) return ''
  const maxDataYear = Math.max(...years)
  if (maxDataYear >= currentFY) return ''
  const priorFY = maxDataYear - 1
  return `\n\n## CRITICAL — FY${maxDataYear} DATA LAGS NIH INGESTION
FY${maxDataYear} is the most recent CLOSED fiscal year; the current fiscal year is FY${currentFY}, which has no awards in this sample yet. NIH RePORTER award and project-linkage ingestion runs several months behind, so FY${maxDataYear} counts are an UNDERCOUNT floor that will rise as more awards are linked. Do NOT describe FY${maxDataYear} as "partial", "YTD", "in progress", "incomplete fiscal year", or "not yet closed" — it closed on Sep 30, ${maxDataYear}. If FY${maxDataYear} is lower than FY${priorFY}, attribute the gap to reporting/ingestion lag and hedge it; do NOT assert a confirmed funding decline, and never advise revisiting the figure "once the fiscal year closes".`
}

// ------------------------------------------------------------------
// Consumption push (2026-09-18) — prompt formatters for the new
// trial-quality pack fields. Each returns a small newline-indented
// block that can be inlined under a bullet in the DATA SUMMARY.
// Returns '' when there is no signal, so the surrounding bullet stays
// clean rather than showing "(nothing to report)".
// ------------------------------------------------------------------

// ------------------------------------------------------------------
// Consumption push (2026-09-18 — P4) — RePORTER audit fields on
// projects. Distribution helpers for admin_ic, foa_number, and
// spending_categories. Each returns an inline block for the DATA
// SUMMARY, empty string when there is no signal.
// ------------------------------------------------------------------

function formatAdminIcSplitForPrompt(projects: AllAgentOutputs['projects']): string {
  const byIc: Record<string, number> = {}
  let populated = 0
  for (const p of projects.items) {
    if (p.admin_ic) {
      byIc[p.admin_ic] = (byIc[p.admin_ic] || 0) + 1
      populated++
    }
  }
  if (populated === 0) {
    return ' (no admin_ic data on surfaced projects — legacy rows loaded before the RePORTER audit ship)'
  }
  const ordered = Object.entries(byIc).sort((a, b) => b[1] - a[1])
  const top = ordered.slice(0, 8)
  const remaining = ordered.slice(8).reduce((s, [, n]) => s + n, 0)
  const lines = top.map(([ic, n]) => `  - ${ic}: ${n}`)
  if (remaining > 0) lines.push(`  - other ICs: ${remaining}`)
  return '\n' + lines.join('\n')
}

function formatFoaClusteringForPrompt(projects: AllAgentOutputs['projects']): string {
  const byFoa: Record<string, number> = {}
  for (const p of projects.items) {
    if (p.foa_number) byFoa[p.foa_number] = (byFoa[p.foa_number] || 0) + 1
  }
  // Only surface FOAs that appear on 3+ projects — otherwise the
  // "clustering" signal is noise.
  const clusters = Object.entries(byFoa)
    .filter(([, n]) => n >= 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
  if (clusters.length === 0) {
    return ' (no meaningful FOA clustering — no single call issued 3+ of the surfaced grants)'
  }
  return '\n' + clusters.map(([foa, n]) => `  - ${foa}: ${n} grants under this call`).join('\n')
}

function formatSpendingCategoriesForPrompt(projects: AllAgentOutputs['projects']): string {
  const counts: Record<string, number> = {}
  for (const p of projects.items) {
    if (p.spending_categories && p.spending_categories.length > 0) {
      for (const tag of p.spending_categories) {
        counts[tag] = (counts[tag] || 0) + 1
      }
    }
  }
  if (Object.keys(counts).length === 0) {
    return ' (no NIH RCDC spending_categories data on surfaced projects)'
  }
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 10)
  return '\n' + top.map(([tag, n]) => `  - ${tag}: ${n}`).join('\n')
}

// ------------------------------------------------------------------
// Consumption push (2026-09-18) — Terminated trials callout.
// Pure-deterministic. Renders a compact "N of M trials terminated
// early" block with top reasons. Empty string when no trial has a
// why_stopped value.
// ------------------------------------------------------------------

function renderTerminatedTrialsCallout(trials: AllAgentOutputs['trials']): string {
  const terminated = trials.terminated || []
  const total = trials.rigorCounts?.total ?? trials.items.length
  if (terminated.length === 0 || total === 0) return ''

  // Top 5 by whichever reason text is shortest-most-distinct (dedup on
  // whyStopped word overlap keeps the display honest without collapsing
  // real distinct terminations). Simple cap at 5 shown; count still
  // reflects the full set.
  const shown = terminated.slice(0, 5)
  const remaining = terminated.length - shown.length

  const lines: string[] = []
  lines.push(
    `> **${terminated.length} of ${total} surfaced trial${total === 1 ? '' : 's'} terminated or stopped early** (source: statusModule.whyStopped on ClinicalTrials.gov).`,
  )
  lines.push('>')
  for (const t of shown) {
    const sponsor = t.lead_sponsor ? ` (${t.lead_sponsor})` : ''
    // Trim overly-long why_stopped strings to ~180 chars for readable
    // block rendering. Full text remains on the trial detail card.
    const reason = t.why_stopped.length > 180
      ? t.why_stopped.slice(0, 180).trimEnd() + '…'
      : t.why_stopped
    lines.push(`> - **${t.nct_id}**${sponsor}: ${reason}`)
  }
  if (remaining > 0) {
    lines.push(
      `> - *…and ${remaining} more terminated trial${remaining === 1 ? '' : 's'} in the surfaced set. See Trials for the full list.*`,
    )
  }
  lines.push('')
  return lines.join('\n')
}

// ------------------------------------------------------------------
// Consumption push (2026-09-18) — Industry Engagement section.
// Pure-deterministic. Renders a short markdown block from source-truth
// counts computed by the trials agent. No LLM call, so no risk of the
// numbers drifting from the data.
// ------------------------------------------------------------------

function renderIndustryEngagementSection(trials: AllAgentOutputs['trials']): string {
  const rigor = trials.rigorCounts
  if (!rigor || rigor.total === 0) return ''

  const total = rigor.total
  const industryLed = (trials.byLeadSponsorClass || {})['INDUSTRY'] || 0
  // Academic-led-with-industry-collab: has an INDUSTRY collaborator AND
  // isn't itself INDUSTRY-led. Every trial that qualifies for `.
  // rigorCounts.industryCollaborator has at least one INDUSTRY entry in
  // its collaborators bag; some of those are also lead=INDUSTRY, so
  // subtract to avoid double-counting.
  const academicWithIndustry = Math.max(0, rigor.industryCollaborator - industryLed)
  const anyIndustryEngagement = industryLed + academicWithIndustry
  // Everything else — no industry engagement at all.
  const purelyAcademic = Math.max(0, total - anyIndustryEngagement)

  const pct = (n: number) => ((100 * n) / total).toFixed(0) + '%'

  // Collect the sponsor/collaborator company lists directly from the
  // surfaced items. Cap at 8 each to keep the block scannable.
  const industryLedSponsors = new Map<string, number>()
  const industryCollaborators = new Map<string, number>()
  for (const t of trials.items) {
    if (t.lead_sponsor_class === 'INDUSTRY' && t.lead_sponsor) {
      industryLedSponsors.set(
        t.lead_sponsor,
        (industryLedSponsors.get(t.lead_sponsor) || 0) + 1,
      )
    }
    if (t.collaborators) {
      for (const c of t.collaborators) {
        if (c.class === 'INDUSTRY' && c.name) {
          industryCollaborators.set(c.name, (industryCollaborators.get(c.name) || 0) + 1)
        }
      }
    }
  }
  const topN = <T>(m: Map<string, T>, n: number, comparator: (a: [string, T], b: [string, T]) => number) =>
    Array.from(m.entries())
      .sort(comparator)
      .slice(0, n)
  const byCount = (a: [string, number], b: [string, number]) => b[1] - a[1]

  const ledList = topN(industryLedSponsors, 8, byCount)
    .map(([name, n]) => `${name}${n > 1 ? ` (${n})` : ''}`)
    .join(', ')
  const collabList = topN(industryCollaborators, 8, byCount)
    .map(([name, n]) => `${name}${n > 1 ? ` (${n})` : ''}`)
    .join(', ')

  // Signal read — deterministic, based on ratios. Kept factual, not
  // prescriptive.
  let signalRead: string
  if (anyIndustryEngagement === 0) {
    signalRead =
      '**Signal:** No industry engagement across the surfaced trial set. This landscape is currently NIH- and academic-driven.'
  } else if (industryLed / total >= 0.3) {
    signalRead =
      `**Signal:** Industry is a lead actor in this space (${pct(industryLed)} of trials industry-sponsored). Development is materially commercialized.`
  } else if (anyIndustryEngagement / total >= 0.3) {
    signalRead =
      `**Signal:** Industry is materially engaged as a collaborator (${pct(anyIndustryEngagement)} of trials have an industry partner) but not usually leading. Academic labs typically hold the science with commercial partners providing compounds or capital.`
  } else {
    signalRead =
      `**Signal:** Industry engagement is limited (${pct(anyIndustryEngagement)} of trials). The commercial pipeline for this topic is early or the field is not yet BD-active.`
  }

  const lines: string[] = []
  lines.push(`Of ${total} clinical trial${total === 1 ? '' : 's'} in this landscape:`)
  lines.push('')
  lines.push(`- **${industryLed} (${pct(industryLed)})** industry-lead (lead sponsor class INDUSTRY on ClinicalTrials.gov)`)
  lines.push(`- **${academicWithIndustry} (${pct(academicWithIndustry)})** academic- or NIH-led with an industry collaborator`)
  lines.push(`- **${purelyAcademic} (${pct(purelyAcademic)})** academic / NIH only (no industry sponsor or collaborator)`)
  lines.push('')
  if (ledList) {
    lines.push(`**Industry-lead sponsors on this topic:** ${ledList}`)
    lines.push('')
  }
  if (collabList) {
    lines.push(`**Industry collaborators on academic-led trials:** ${collabList}`)
    lines.push('')
  }
  lines.push(signalRead)
  lines.push('')
  lines.push(
    '*Method: sponsor and collaborator classes are source-truth from ClinicalTrials.gov (protocolSection.sponsorCollaboratorsModule.leadSponsor.class and collaborators[].class). Coverage varies by trial vintage — some older trials predate CT.gov\'s sponsor classification and are counted as "no data" rather than "not engaged".*',
  )
  return lines.join('\n')
}

function formatTrialPurposeSplitForPrompt(trials: AllAgentOutputs['trials']): string {
  const byPurpose = trials.byPurpose || {}
  const total = trials.items.length
  const populated = Object.values(byPurpose).reduce((a, b) => a + b, 0)
  const unspecified = total - populated
  if (populated === 0) {
    return ' (no primary_purpose data on the surfaced trials — the source has not enriched these NCTs yet)'
  }
  const ordered = Object.entries(byPurpose).sort((a, b) => b[1] - a[1])
  const lines = ordered.map(([purpose, count]) => `  - ${purpose}: ${count}`)
  if (unspecified > 0) lines.push(`  - Unspecified: ${unspecified}`)
  return '\n' + lines.join('\n')
}

function formatTrialSponsorClassForPrompt(trials: AllAgentOutputs['trials']): string {
  const bySponsor = trials.byLeadSponsorClass || {}
  const populated = Object.values(bySponsor).reduce((a, b) => a + b, 0)
  if (populated === 0) return ' (no lead_sponsor_class data on the surfaced trials)'
  const ordered = Object.entries(bySponsor).sort((a, b) => b[1] - a[1])
  return '\n' + ordered.map(([cls, n]) => `  - ${cls}: ${n}`).join('\n')
}

/**
 * Publications MeSH aggregate — top MajorTopic descriptors across the
 * surfaced publications, plus coverage. Empty stub when no items carry
 * MeSH tags (pre-backfill sample or non-NIH-linked pubs).
 */
function formatPubMeshForPrompt(publications: AllAgentOutputs['publications']): string {
  const top = publications.topMeshTerms ?? []
  const cov = publications.meshCoverage ?? { withMesh: 0, total: 0 }
  if (top.length === 0) {
    return ' (no MeSH descriptors on the surfaced publications — pre-backfill sample or non-NIH-linked pubs)'
  }
  const cap = Math.min(top.length, 10)
  const lines = top.slice(0, cap).map(({ term, count }) => `  - ${term}: ${count}`)
  return (
    `\n  (${cov.withMesh} of ${cov.total} publications carry MeSH tags)\n` +
    lines.join('\n')
  )
}

/**
 * Cross-source MeSH overlap — descriptors that appear on BOTH surfaced
 * publications and surfaced trials (via condition_mesh ∪ intervention_mesh).
 * Reveals topic axes where the research base and translation pipeline
 * both concentrate. Empty when either side lacks MeSH.
 */
function formatPubTrialMeshOverlap(
  trials: AllAgentOutputs['trials'],
  publications: AllAgentOutputs['publications'],
): string {
  const trialTerms = new Map<string, number>()
  for (const t of trials.items) {
    const bag = [
      ...(t.condition_mesh ?? []),
      ...(t.intervention_mesh ?? []),
    ]
    for (const term of bag) {
      if (!term) continue
      trialTerms.set(term, (trialTerms.get(term) || 0) + 1)
    }
  }
  const pubTerms = new Map<string, number>()
  for (const p of publications.items) {
    for (const term of p.mesh_terms ?? []) {
      if (!term) continue
      pubTerms.set(term, (pubTerms.get(term) || 0) + 1)
    }
  }
  if (trialTerms.size === 0 || pubTerms.size === 0) {
    return ' (cross-source MeSH overlap unavailable — one or both sides lack MeSH data on the surfaced sample)'
  }
  const shared: Array<{ term: string; trialCount: number; pubCount: number }> = []
  for (const [term, tCount] of trialTerms.entries()) {
    const pCount = pubTerms.get(term)
    if (pCount) shared.push({ term, trialCount: tCount, pubCount: pCount })
  }
  if (shared.length === 0) {
    return ' (no MeSH descriptors appear on BOTH the surfaced trials and the surfaced publications — signals a topical disconnect between the research base and clinical pipeline in this sample)'
  }
  // Rank by joint prominence — sum of counts, tiebroken by trial count.
  shared.sort((a, b) => (b.trialCount + b.pubCount) - (a.trialCount + a.pubCount))
  const lines = shared.slice(0, 10).map(({ term, trialCount, pubCount }) =>
    `  - ${term}: ${trialCount} trials, ${pubCount} publications`,
  )
  return '\n' + lines.join('\n')
}

function formatTrialRigorForPrompt(trials: AllAgentOutputs['trials']): string {
  const r = trials.rigorCounts
  if (!r || r.total === 0) return ' (no trials surfaced)'
  const lines = [
    `  - RANDOMIZED: ${r.randomized} of ${r.total}`,
    `  - Blinded (DOUBLE / TRIPLE / QUADRUPLE): ${r.doubleBlindedOrHigher} of ${r.total}`,
    `  - Data Monitoring Committee present: ${r.withDmc} of ${r.total}`,
    `  - FDA-regulated drug trial: ${r.fdaRegulatedDrug} of ${r.total}`,
    `  - FDA-regulated device trial: ${r.fdaRegulatedDevice} of ${r.total}`,
    `  - With INDUSTRY collaborator: ${r.industryCollaborator} of ${r.total}`,
    `  - Early-terminated (why_stopped populated): ${r.earlyTerminated} of ${r.total}`,
  ]
  return '\n' + lines.join('\n')
}

// normalizeOrgName, normalizeJournalName, titleCaseToken, ORG_ACRONYMS,
// and ORG_SMALL_WORDS have moved to src/lib/format-names.ts so UI code
// can share the same normalization. Import at top of this file.

/**
 * Clean project narrative/abstract text
 * Removes common prefixes like "PROJECT NARRATIVE", "Narrative", etc.
 * and normalizes whitespace
 */
function cleanNarrative(text: string | null): string | null {
  if (!text) return null

  // Remove common prefix patterns (case insensitive)
  let cleaned = text
    .replace(/^(PROJECT\s+)?NARRATIVE\s*/i, '')
    .replace(/^Project\s+narrative\s*/i, '')
    .replace(/^Narrative\s*/i, '')
    .replace(/^PUBLIC\s+HEALTH\s+RELEVANCE\s*/i, '')
    .replace(/^PHR\s*:\s*/i, '')

  // Normalize whitespace: collapse multiple newlines/spaces into single space
  cleaned = cleaned
    .replace(/\r\n/g, '\n')
    .replace(/\n{2,}/g, ' ')
    .replace(/\n/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()

  // Remove leading punctuation (colons, dashes, etc.) that might remain after prefix removal
  cleaned = cleaned.replace(/^[:\-–—•\s]+/, '').trim()

  return cleaned
}
