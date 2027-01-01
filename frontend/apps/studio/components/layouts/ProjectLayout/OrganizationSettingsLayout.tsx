import { useParams } from 'common'
import { PropsWithChildren } from 'react'

import type { SidebarSection } from '@/components/layouts/AccountLayout/AccountLayout.types'
import { WithSidebar } from '@/components/layouts/AccountLayout/WithSidebar'
import { useCurrentPath } from '@/hooks/misc/useCurrentPath'
import { IS_PLATFORM } from '@/lib/constants'
import { isInEdition } from '@/lib/edition'

interface OrganizationSettingsMenuItemsProps {
  slug?: string
  showSecuritySettings?: boolean
  showSsoSettings?: boolean
  showLegalDocuments?: boolean
  showPlatformWebhooks?: boolean
  showPrivateApps?: boolean
}

interface OrganizationSettingsSectionsProps extends OrganizationSettingsMenuItemsProps {
  currentPath: string
}

export const normalizeOrganizationSettingsPath = (path: string) => path.split('#')[0]

/** A self-hosted server sends its webhooks and keeps its audit log itself, and is updated and gets more servers from its own dashboard. */
const selfHostedLinks = (slug?: string) =>
  IS_PLATFORM
    ? []
    : [
        { key: 'company-sign-in', label: 'Company sign-in', href: `/org/${slug}/company-sign-in` },
        { key: 'webhooks', label: 'Webhooks', href: `/org/${slug}/webhooks` },
        { key: 'audit', label: 'Audit Logs', href: `/org/${slug}/audit` },
        { key: 'servers', label: 'Servers', href: `/org/${slug}/servers` },
        { key: 'updates', label: 'Updates', href: `/org/${slug}/updates` },
      ].filter((link) => isInEdition(link.href))

export const generateOrganizationSettingsMenuItems = ({
  slug,
}: OrganizationSettingsMenuItemsProps) => [
  {
    key: 'general',
    label: 'General',
    href: `/org/${slug}/general`,
  },
  {
    key: 'team',
    label: 'Team',
    href: `/org/${slug}/team`,
  },
  ...selfHostedLinks(slug),
]

export const generateOrganizationSettingsSections = ({
  currentPath,
  slug,
}: OrganizationSettingsSectionsProps): SidebarSection[] => {
  // An endpoint of its own page belongs to Webhooks too
  const isLinkActive = (key: string, href: string) =>
    currentPath === href || (key === 'webhooks' && currentPath.startsWith(`${href}/`))

  const configurationLinks = [
    {
      key: 'general',
      label: 'General',
      href: `/org/${slug}/general`,
    },
    {
      key: 'team',
      label: 'Team',
      href: `/org/${slug}/team`,
    },
    ...selfHostedLinks(slug),
  ]

  return [
    {
      key: 'configuration',
      heading: 'Configuration',
      links: configurationLinks.map((item) => ({
        ...item,
        isActive: isLinkActive(item.key, item.href),
      })),
    },
    // Hidden sections: Connections (OAuth Apps), Compliance (Audit Logs, Legal Documents)
  ]
}

export function OrganizationSettingsLayout({ children }: PropsWithChildren) {
  const { slug } = useParams()
  const fullCurrentPath = useCurrentPath()
  const currentPath = normalizeOrganizationSettingsPath(fullCurrentPath)

  const sections = generateOrganizationSettingsSections({
    currentPath,
    slug,
  })

  // Browser titles for org settings routes are set by OrganizationLayout.
  return (
    <WithSidebar
      title="Organization Settings"
      breadcrumbs={[]}
      sections={sections}
      header={
        <div className="border-default flex min-h-[var(--header-height)] items-center border-b px-6">
          <h4 className="text-lg">Settings</h4>
        </div>
      }
    >
      {children}
    </WithSidebar>
  )
}

export default OrganizationSettingsLayout
