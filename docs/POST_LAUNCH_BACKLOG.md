# Parking Lot — 18DEC2026

## Patent enrichment

- **On-demand rehydrate for patents** (2026-09-14) — v0 hydrator writes
  once per patent and never refreshes. If assignments change (M&A, sale,
  license), we won't reflect the new owner until we build a refresh path.
  Options when we care: (a) an admin "re-hydrate this patent" button on
  the detail page that clears `api_last_updated` and re-fires the flow,
  (b) a scheduled cron that re-hydrates rows older than N months but only
  those with any user views in the last M months, (c) invalidate on demand
  from a user-visible "data seems stale?" link. Current api budget (60
  req/min per key, 3 calls per patent = 20 re-hydrations per minute) makes
  bulk periodic refresh expensive but small-batch on-demand is fine.
  Nothing to build until (i) we have M&A signal we care about or (ii) a
  buyer flags a stale assignee.

## Data retention

- **Fiscal-year window bump is a manual, four-file operation** (2026-09-13) —
  `MIN_FISCAL_YEAR` is hardcoded independently in
  `src/app/api/org/[name]/route.ts:31`,
  `src/app/api/researcher/[name]/route.ts:31`,
  `src/app/api/saved-people/route.ts:6`, and
  `src/lib/chat/tools.ts:1841`. Policy is 3-year rolling (current FY +
  2 prior). Value is `2024` today (correct for FY 2026). Must be bumped
  to `2025` at FY 2027 rollover (Oct 1, 2026). Miss it and the window
  balloons to 4 years (FY 2024 stays in when it should drop out) — old
  projects visibly mixed with current in org/researcher/saved-people
  aggregations. Fix: pull to a single shared constant in
  `src/lib/config/retention.ts`, then bump one place per FY close.
  Set an Oct 1 calendar reminder either way.
- **Analysis narrative disagrees with org/researcher drill-through when
  data ages out** (2026-09-13) — Reports are frozen JSONB snapshots and
  keep quoting FY 2024 figures forever. Project/patent/trial/publication
  detail pages don't filter by fiscal year, so those drill-throughs stay
  correct. But org and researcher profile pages DO apply
  `MIN_FISCAL_YEAR`, so drilling from an aged analysis into an org card
  silently truncates the org's project set — analysis says "Vanderbilt:
  47 projects, $23M", drill-through shows 30 projects, $15M, no
  disclosure. Options: (a) show a "filtered to FY YYYY+" note on
  org/researcher pages, (b) make org/researcher drill-throughs from an
  analysis honor the analysis's snapshot instead of live-filtering,
  (c) leave as-is and accept the mismatch. Decide when we see it
  matter to a buyer.

---

# Parking Lot — 03SEP2026

Consolidated nice-to-haves accumulated during the multi-month pre-launch
build. Pulled from `LANDING_AND_CREDITS_PLAN.md`, `PLATFORM_PLANNING.md`,
code comments, commit history, and session memory. Re-date the header
when revising so we can tell what's drifted.

---

## Product growth

- **Consider drill-down expiry after platform pass ends** (2026-09-03) —
  Current model: platform pass expires 90 days after last purchase,
  search downgrades to free tier, new-analysis generation requires
  another $199. But existing analyses stay fully drillable forever
  — every linked project / trial / patent / publication detail
  page loads regardless of pass state. That's a real "own it
  forever" promise but arguably too generous: someone who buys
  once could sit on 3 months of Pro perks + then indefinitely
  browse cross-linked NIH data on their topic without ever
  renewing. Alternatives to consider (only if we see this pattern
  hurt renewal rates): (a) hard cutoff — after 12 months, drill-in
  links to global detail pages require an active pass; (b) soft
  gate — drill-in still works but sensitive fields (PI emails,
  abstracts, cross-source counts) hide behind a "renew pass to
  view" prompt; (c) leave as-is if renewal-vs-drilldown correlation
  data suggests it doesn't matter. Decision waits on real usage
  data — don't gate speculatively.
- **Bulk pricing SKUs** (Phase 5 in `LANDING_AND_CREDITS_PLAN.md`) —
  5-pack / 10-pack with toggle UI, volume discount math; "TBD when
  volume justifies it."
- **Enterprise / BD motion** — separate from the BD persona; contact-sales
  flow for large-volume contracts.
- **Alerts** — email on new NIH-RePORTER matches for a saved topic.
- **Saved searches** — persistent topic subscriptions.
- **API access for enterprise** customers.
- **CRM integration**.
- **BD lens / persona** — explicitly deferred from launch (see
  `project_persona_priority.md` memory). Reintroduce if/when the motion
  shapes up. Requires audit of pricing FAQ, lens picker, and persona
  cards before re-enabling.
- **Team-seat conversion nudge on high-view shares** (2026-08-24, from
  share Phase 2 planning) — when an analysis-share link crosses N views
  (proposed threshold 10, revisit against real data), surface a nudge
  in the owner's manage-shares list: *"This share is getting a lot of
  traffic — want a team seat?"* Blocked on: no team-seat SKU exists
  yet. When one ships, wire the nudge to that flow. Until then the
  view-count column already gives the owner the signal manually.
- **Org name in share attribution bar** (2026-08-24) — the
  ShareAttributionBar on `/share/[token]` currently reads *"Shared
  with you by Alice Chen · granted.bio"*. Adding org (*"…by Alice
  Chen (Genentech) …"*) makes the attribution socially heavier, which
  is exactly the anti-broadcast lever we want. Blocked on: signup
  flow doesn't capture org. Add an `org` column on `user_profiles`
  + capture during onboarding + backfill from email domain heuristic
  for existing users, then the ShareAttributionBar wiring is a
  three-line change.

## UX polish

- **Sample drill-in return path** (2026-09-03) — when a sample
  visitor on /reports/[id] clicks a Project / Researcher / Trial /
  Patent, they land on the global detail route (/project/[id],
  etc.) via DetailLayout, which renders the SampleGateBanner. That
  banner has no back link to the sample analysis they came from —
  they'd hit browser Back or "All samples" from MarketingNav.
  Fix: append `?from=sample&back=/reports/[id]` on drill-in links
  from the sample tree; DetailLayout reads those params and renders
  a "← Back to [sample topic]" chip when present. Same pattern
  applies to the share flow if we ever want share recipients to
  return to the shared analysis after drilling into a linked
  record.
- **Real multi-level breadcrumbs** — back button shipped as the
  launch-day simpler fix. Real breadcrumbs would render the full
  `Search › Org › Project › Patent` trail. Requires sessionStorage
  trail tracking + reset on top-level routes + handling of refresh /
  deep-link cases.
- **AuthContext cache hydration** — write last-known auth state to
  localStorage so detail pages render the authed UI instantly on cold
  load instead of waiting on `getUser + fetchProfile`. We already
  pulled `fetchUsage` out of the critical path on 2026-06-16; this
  is the remaining headroom.
- **Sample page soft-gate drill-down** — code comment in
  `src/app/sample/liquid-biopsy/page.tsx:11` says "will ship in a
  follow-up." Internal report links currently route through the full
  auth flow; the wireframe promised an in-place preview gate.
- **Unified component library** — parking-lot item from
  `PLATFORM_PLANNING.md` §9.9. Trigger: next major UI refactor.
  Standardize buttons, cards, modals into a single primitive set.
- **More public sample reports** — add 2–3 more in different fields
  (therapeutics, brain organoids, biotools) so visitors see breadth,
  not just liquid biopsy. Each new sample needs a `SAMPLE_REPORT_ID`
  constant + a route under `/sample/`.
- **White Space category → projects drilldown.** Each White Space
  category row (e.g., "Blood Plasma: 8 projects") currently shows
  aggregate count + funding + broader-NIH ref only. Reader can't see
  WHICH projects drove the count. Two viable paths: (a) inline top-3
  examples using the stored `category.projectExamples` (up to 3
  project_numbers already tracked at synthesis — minimal build); or
  (b) live drilldown page `/reports/[id]/whitespace/[dimension]/
  [category]` that re-runs the keyword match (`category.keywords`
  against `agent_outputs.projects.items`) to expose the full
  N-project list, mirroring the scoped-org page pattern at
  `/reports/[id]/organizations/[org]`. User (2026-08-23) parked
  after weighing scope — not clear it earns the space until we see
  a reader ask for it or engagement data shows drilldown intent.

## Operational / process

- **Refresh-smart timing** — what counts as "material new data" worth
  nudging a refresh? Plan suggests: new projects with similarity ≥
  0.50 OR newly-linked Phase 3+ trial. Needs concrete threshold spec
  before any nudge ships. From `LANDING_AND_CREDITS_PLAN.md` Open
  Questions §14.
- **PDF re-issuance on refresh** — keep original as `v1.pdf`, generate
  new one. Needs storage + versioning spec. From plan §14.
- **Refund escalation policy** — users who want money back instead of a
  retry. Plan suggests 7-day full refund window, manual processing
  via `hello@granted.bio`. Needs Terms language + ops runbook.
- **Credit purchase confirmation page** — after Stripe success,
  suggested `/welcome` page showing "1 report ready" with topic-picker
  route instead of bouncing straight to `/reports`. From plan §14.

## Admin tooling

- **`/admin/feedback` iteration** — basic table shipped 2026-06-16. Add
  category filtering, date range, CSV export once a few weeks of data
  has accumulated.
- **Recovery-cron observability** — surface stuck-purchase recoveries
  in admin (`/admin/recovery` or merged into existing dashboards)
  instead of only Vercel function logs.

## Trust fixes — from CellFreeGroup domain review (2026-08-11)

Nathan Gardner, PhD (Cell-Free Group) reviewed report `293caa10`
(cell-free antibody engineering) and identified a class of trust-
killing issues. Full review: `docs/CellFreeGroup_Report-Review_
granted-bio.pdf`. User priority: trust fixes gate all other
momentum work (see `project_directional_2026-08-11` memory).

- **Pre-flight scope integrity check.** After project retrieval,
  detect when the query has collapsed onto a broader concept (e.g.
  "cell-free antibody engineering" retrieves 0 cell-free projects,
  118 antibody-engineering projects). Signature: White Space bucket
  named after the query's head term returns 0 projects while total
  matches are high. Gate report generation with warning.
- **Ban manufactured relevance in synthesis.** For any project or
  publication without a demonstrable link to the query's core
  method, emit "no direct link; included for landscape context"
  instead of Claude inventing a bridge. Rule-level fix in the
  synthesis prompt.
- **Raw model-editing regex guard.** Strip patterns like
  `" - correcting:"`, `"I mean"`, `"actually,"` from final markdown
  before render. p.28 of the reviewed report shipped Claude's own
  self-correction language twice.
- **Vendor controlled-list validation.** PUREexpress→NEB (not
  Thermo Fisher), ReadyToProcess→Cytiva (not Merck KGaA), etc.
  First-week factual errors in cell-free are disproportionately
  costly with domain buyers. Applied at synthesis or as a lint pass.
- **Percentage-as-dollars template bug.** Table showed
  `4 projects, 3.4%, $7.9M`; prose composed from it read
  `"(4 projects, $3.4M)"` — share column read into funding slot.
  Formatter helper needs audit.
- **Case-insensitive PI dedup.** "MILLER, SHANNON MARIE" and
  "Shannon Marie Miller" appeared as two rows; inflated the
  headline PI count.

## Report content — founder-persona grade (A-) feedback

An external Sonnet playing the role of a life-sciences-tools founder
graded the r51/3D Spatial Multiomics report an A- at $199. Notes below
are the improvement callouts, ranked by impact.

- **Commercial Opportunity Map (new section) — highest-leverage add.**
  Matrix table: Opportunity × Attractiveness × Competition × NIH
  Momentum × Commercial Readiness, one row per methodological cluster.
  Founder said "would likely become the most-read page." Signals we
  already compute (funding shares from `byCategory`, patent counts,
  trial counts by cluster, competitiveTopology maturity labels,
  keyPlayers from market context) — the missing piece is a scoring
  synthesis + a compact interpretive paragraph per row. Investor
  persona first; could adapt for researcher/BD later.

- **Confidence tag noise (10-15% of report).** Every substantive claim
  currently gets its own `**Confidence: Medium** - Evidence: [...]` tag,
  which was defensible per-claim but reads as visual clutter across a
  50-page report. Fix: one section-level Confidence tag at the end of
  each section + a compact inline icon on individual claims that
  expands on hover/tap in the web view. The evidence detail migrates
  from inline paragraph to a tooltip/footnote. Retain the per-claim
  tag structure in the underlying data model so linter rules still
  fire, but change the render.

- **Empty-taxonomy tables (0/0/0/0 rows).** White Space Analysis emits
  rows for every classified dimension category, so dimensions with
  mostly-empty categories produce pages of "0 projects" rows followed
  by explainer text. Fix: collapse below-threshold categories into a
  single "N categories below the reporting threshold - see full data
  in [expanded view]" summary row per dimension. Preserve the raw
  counts in the underlying data model.

- **Disclaimer text compression.** "What This Report Does Not Cover" +
  per-section `*Note: This analysis includes only...*` italic callouts
  stack up across sections and read as several pages of caveats. Fix:
  consolidated single "Methodology & Coverage" page (linked from the
  top), per-section notes shortened to one line referencing the page.

- **Formulaic prose (audit before touching).** Founder flagged
  repeated "Within the analyzed sample...", "This suggests..." patterns
  as AI-tell. Half of these are the linter's fault - we ENFORCE
  "within the sample" scoping to prevent field-level absolute claims.
  Compressing 25% risks regressing against ban-catalog rules. Do NOT
  bulk-rewrite; instead audit each formulaic phrase's linter rationale
  and remove only the ones that aren't rule-driven.

## PDF rendering

- **Replace jsPDF with Puppeteer + HTML/CSS Paged Media.** Current PDF
  export in `src/app/reports/[id]/page.tsx` is a ~1200-line
  hand-coded jsPDF layout. Every wrapping edge case is a potential
  bug (r51 3D Spatial report had a Competitive Landscape paragraph
  running past the footer; commit `61a7208` fixed that class by
  switching paragraphs/bullets to line-by-line rendering, but the
  fundamental approach — imperative layout with manual page-break
  reservations — is fragile for anything new we add. Real fix:
  markdown → HTML (marked or remark) → styled with brand CSS →
  Chromium headless renders via `puppeteer-core` + `@sparticuz/chromium`
  inside a new Inngest step after synthesis. Real CSS Paged Media
  (`@page`, `page-break-inside: avoid`, widow/orphan control, running
  headers/footers), styling matches the web report exactly, PDF
  gets uploaded to Supabase Storage once and served via signed URL
  (client-side generation delay goes away). ~1-2 hrs implementation
  + testing. Trigger: any new PDF layout bug OR the first time we
  need a typographic feature jsPDF can't deliver (footnotes, running
  section headers, precise table pagination, etc.).

## Data pipeline — near-term (user has flagged as next task)

- **Backfill `program_officer` for API-synced projects + wire the
  field into `sync_projects_via_api.py` for future runs.** Root cause:
  the API sync script at `etl/sync_projects_via_api.py:95` extracts
  `principal_investigators` from the RePORTER API response but never
  touches `program_officers` (an array field the API does return).
  Every project inserted via the API path since the last ExPORTER
  bulk load (2026-01-31) has `program_officer = null`. That's roughly
  8k projects — every project from every weekly refresh since
  Feb 2026, including today's SBIR/STTR list generation where all
  148 rows shipped with blank PO. Two-part fix: (a) update the sync
  script to extract `program_officers[]` and store the first entry
  (or all joined with `;` for multi-PO projects, mirroring how
  `pi_names` handles multiple PIs); (b) run a targeted backfill pass
  over `WHERE program_officer IS NULL AND created_at >= '2026-02-01'`
  hitting the API's `/v2/projects/search` endpoint by project_number
  in batches. ~30-60 min total.

## Data pipeline

- **Backfill patent `issue_date` + `filing_date`** — 0 / 49,557 rows in
  the `patents` table have either column populated (verified 2026-07-13),
  so the report Date field was uniformly "Not on record" until it was
  dropped from the render in commit `4229792`. USPTO exposes both dates
  freely via PatentsView (`patents` endpoint) and the USPTO PatentSearch
  API — schema already has the columns, upstream loader just isn't
  writing them. Once backfilled, restore the Date line in
  `src/lib/reports/synthesize.ts` patent render (currently gated behind
  `if (p.patent_date)`) and the two prompt payloads at lines ~547 and
  ~1780.

## Tech debt / parking lot

- **Middleware auth coverage — extend beyond `/chat` and `/admin/*`.**
  Current matcher in `src/middleware.ts:65-80` only guards `/chat` and
  `/admin/*`. Every other AppLayout-wrapped page (`/reports`, `/people`,
  `/trials`, `/account`, `/projects`, `/report/[id]` detail routes)
  renders for logged-out visitors — the pages themselves just show
  empty states because RLS blocks the underlying queries. Not a
  security hole (row-level enforcement is intact), but it's a UX
  "nether state" for anon visitors: they see the app shell + sidebar
  + page frame with nothing in it, no indication that sign-in is what
  they need. The 2026-08-06 sidebar fix (commit `80afdd2`) added a
  "Sign in" CTA in the sidebar footer when `!user`, which is the
  minimum viable band-aid. Real fix: audit each AppLayout route,
  decide gate vs. anon-preview, extend middleware to redirect the
  gated ones with `?redirect=` preserved. Trigger: any user report
  of "why does this page look broken," OR when we build a marketing
  flow that deep-links to an authed page and needs graceful anon
  handling.
- **React Query adoption** — parking-lot item from
  `PLATFORM_PLANNING.md` §9.9. Trigger: caching/deduplication pain.
  Would replace manual `fetch` calls, add auto-refetch.
- **Application-level Resend wiring** — per `project_resend_setup.md`
  memory, the Resend SDK is in `package.json` but nothing in `src/`
  imports it. Future transactional flows (contact-form notifications,
  "report ready" emails, receipts) need per-flow API keys configured
  before they can ship.

## Domain reputation (time-based, not a task)

- **Outlook / Microsoft 365 deliverability** improves as `granted.bio`
  accumulates successful delivery + engagement over the first 1–2 weeks
  post-launch. Tenant allow-lists are the workaround until then; no
  code change can compress the timeline. Revisit if M365 quarantine
  rate is still meaningful after ~30 days of organic sends.

## FOA / funding-opportunity intelligence (reviewer's #1 product ask)

- **Surface currently-OPEN NIH funding opportunities per topic**
  (2026-12-18) — External review of the hyperbaric report named this the
  single most grant-writer-actionable addition: tell a researcher which
  active NOFO/FOA (institute, mechanism, deadline, eligibility, link)
  could fund their proposed study, not just that NIH historically funded
  the area via an R01. This is a NEW DATA SOURCE, which is why it was
  deferred past the Commercial Opportunity Map (that reused existing
  signals; this does not). Current ingest is all retrospective (RePORTER
  awards, ClinicalTrials.gov, USPTO, PubMed) — none carry open
  solicitations. Partway there already: projects carry `foa_number` and
  `formatFoaClusteringForPrompt` clusters the HISTORICAL FOAs that funded
  topic projects; the missing half is which are OPEN now. Realistic
  shape: a small ETL pulling active NOFOs (NIH Guide / Grants.gov feed)
  matched to the topic's institutes + keywords, with a freshness/expiry
  model (deadlines pass; stale FOAs must drop), plus a report section
  listing open opportunities. Scope it as its own plan (source options,
  match strategy, expiry handling) before building. See the Commercial
  Opportunity Map (shipped 2026-12-18) for the pattern of a grounded,
  deterministic-first synthesis section.
