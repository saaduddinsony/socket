import { useParams } from 'common'
import { ArrowUpRight } from 'lucide-react'

import { useIsColumnLevelPrivilegesEnabled } from '@/components/interfaces/App/FeaturePreview/FeaturePreviewContext'
import type {
  ProductMenuGroup,
  ProductMenuGroupItem,
} from '@/components/ui/ProductMenu/ProductMenu.types'
import { useIsFeatureEnabled } from '@/hooks/misc/useIsFeatureEnabled'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

const ExternalLinkIcon = <ArrowUpRight strokeWidth={1} className="h-4 w-4" />

export const useGenerateDatabaseMenu = (): ProductMenuGroup[] => {
  const { ref } = useParams()
  const { data: project } = useSelectedProjectQuery()

  const { databaseRoles: showRoles } = useIsFeatureEnabled(['database:roles'])

  const columnLevelPrivileges = useIsColumnLevelPrivilegesEnabled()

  const getDatabaseURL = (path: string) => `/project/${ref}/database/${path}`

  return [
    {
      title: 'Database Management',
      items: [
        {
          name: 'Schema Visualizer',
          key: 'schemas',
          url: getDatabaseURL('schemas'),
        },
        { name: 'Tables', key: 'tables', url: getDatabaseURL('tables') },
        {
          name: 'Functions',
          key: 'functions',
          url: getDatabaseURL('functions'),
        },
        {
          name: 'Triggers',
          key: 'triggers',
          url: getDatabaseURL('triggers/data'),
        },
        {
          name: 'Enumerated Types',
          key: 'types',
          url: getDatabaseURL('types'),
        },
        {
          name: 'Extensions',
          key: 'extensions',
          url: getDatabaseURL('extensions'),
        },
        { name: 'Indexes', key: 'indexes', url: getDatabaseURL('indexes') },
        {
          name: 'Publications',
          key: 'publications',
          url: getDatabaseURL('publications'),
        },
        { name: 'Pipelines', key: 'pipelines', url: getDatabaseURL('pipelines') },
        { name: 'Cron Jobs', key: 'cron', url: getDatabaseURL('cron') },
        { name: 'Queues', key: 'queues', url: getDatabaseURL('queues') },
        {
          name: 'Foreign Tables (MySQL)',
          key: 'mysql-connectors',
          url: getDatabaseURL('mysql-connectors'),
          label: 'FDW',
        },
        {
          name: 'Backups',
          key: 'backups',
          url: getDatabaseURL('backups/scheduled'),
        },
        {
          name: 'Import & Export',
          key: 'import-export',
          url: getDatabaseURL('import-export'),
          label: 'NEW',
        },
        {
          name: 'Security & Performance Advisor',
          key: 'linter',
          url: getDatabaseURL('linter'),
        },
      ],
    },
    {
      title: 'Configuration',
      items: [
        showRoles && {
          name: 'Roles',
          key: 'roles',
          url: getDatabaseURL('roles'),
        },
        columnLevelPrivileges && {
          name: 'Column Privileges',
          key: 'column-privileges',
          url: getDatabaseURL('column-privileges'),
        },
        {
          name: 'Policies',
          key: 'policies',
          url: `/project/${ref}/auth/policies`,
          rightIcon: ExternalLinkIcon,
        },
        {
          name: 'Connection pooler',
          key: 'pooler',
          url: getDatabaseURL('pooler'),
        },
        {
          name: 'Read copies',
          key: 'copies',
          url: getDatabaseURL('copies'),
        },
        {
          name: 'Postgres version',
          key: 'postgres-version',
          url: getDatabaseURL('postgres-version'),
        },
        // Settings — gated: needs Supabase cloud infra (disk)
      ].filter(Boolean) as ProductMenuGroupItem[],
    },
    // Platform section — gated: Replication, Migrations, Wrappers, Webhooks
    // (Wrappers and Webhooks redirect to /integrations which is cloud-only)
  ]
}
