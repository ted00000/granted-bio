import { notFound } from 'next/navigation'
import { getReport } from '@/lib/reports/fetch-report'
import { SectionShell } from '../SectionShell'
import { OpportunityMapView } from './OpportunityMapView'

interface AgentOutputs {
  opportunityMap?: React.ComponentProps<typeof OpportunityMapView>['map']
}

export default async function OpportunityMapSectionPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  const report = await getReport(id)
  if (!report) notFound()

  const agentOutputs = (report.agent_outputs ?? {}) as AgentOutputs
  const opportunityMap = agentOutputs.opportunityMap ?? null

  return (
    <SectionShell
      reportId={report.id}
      reportTopic={report.topic}
      reportTitle={report.title}
      sectionLabel="Opportunity Map"
      sectionSubtitle="White-space opportunities scored by field scale, topic openness, and attractiveness."
      fullMarkdown={report.markdown_content}
    >
      <OpportunityMapView map={opportunityMap} />
    </SectionShell>
  )
}
