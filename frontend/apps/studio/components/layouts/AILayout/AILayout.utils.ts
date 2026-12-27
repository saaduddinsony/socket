import { useParams } from 'common'

import type { ProductMenuGroup } from '@/components/ui/ProductMenu/ProductMenu.types'

// Listed in the order a project is built: documents go in, knowledge bases index
// them, agents and workflows use them, and Runs is where the results are checked.
export function generateAIMenu(ref?: string): ProductMenuGroup[] {
  const baseUrl = `/project/${ref}`

  return [
    {
      title: 'Knowledge',
      items: [
        { name: 'Sources', key: 'sources', url: `${baseUrl}/sources`, items: [] },
        {
          name: 'Knowledge Bases',
          key: 'knowledge-bases',
          url: `${baseUrl}/knowledge-bases`,
          items: [],
        },
      ],
    },
    {
      title: 'Build',
      items: [
        { name: 'Agents', key: 'agents', url: `${baseUrl}/agents`, items: [] },
        { name: 'Workflows', key: 'workflows', url: `${baseUrl}/workflows`, items: [] },
        {
          name: 'Orchestrations',
          key: 'orchestrations',
          url: `${baseUrl}/orchestrations`,
          items: [],
        },
      ],
    },
    {
      title: 'Activity',
      items: [{ name: 'Runs', key: 'runs', url: `${baseUrl}/runs`, items: [] }],
    },
  ]
}

export const useGenerateAIMenu = (): ProductMenuGroup[] => {
  const { ref } = useParams()
  return generateAIMenu(ref)
}
