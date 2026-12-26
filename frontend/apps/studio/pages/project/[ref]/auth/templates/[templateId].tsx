import { PermissionAction } from '@supabase/shared-types/out/constants'
import { useParams } from 'common'
import { ArrowLeft } from 'lucide-react'
import Link from 'next/link'
import { Button, Card } from 'ui'
import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { TEMPLATES_SCHEMAS } from '@/components/interfaces/Auth/AuthTemplatesValidation'
import { slugifyTitle } from '@/components/interfaces/Auth/EmailTemplates/EmailTemplates.utils'
import { TemplateEditor } from '@/components/interfaces/Auth/EmailTemplates/TemplateEditor'
import { AuthEmailsLayout } from '@/components/layouts/AuthLayout/AuthEmailsLayout'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import AlertError from '@/components/ui/AlertError'
import NoPermission from '@/components/ui/NoPermission'
import { useAuthConfigQuery } from '@/data/auth/auth-config-query'
import { useAsyncCheckPermissions } from '@/hooks/misc/useCheckPermissions'
import type { NextPageWithLayout } from '@/types'

const EmailTemplatePage: NextPageWithLayout = () => {
  const { ref, templateId } = useParams()
  const template = TEMPLATES_SCHEMAS.find((t) => slugifyTitle(t.title) === templateId)

  const { can: canReadAuthSettings, isSuccess: isPermissionsLoaded } = useAsyncCheckPermissions(
    PermissionAction.READ,
    'custom_config_gotrue'
  )
  const { error, isError, isSuccess } = useAuthConfigQuery({ projectRef: ref })

  if (isPermissionsLoaded && !canReadAuthSettings) {
    return <NoPermission isFullPage resourceText="access your project's email templates" />
  }

  return (
    <PageContainer size="default">
      <PageSection>
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>{template?.title ?? 'Email template not found'}</PageSectionTitle>
            {template?.purpose && (
              <PageSectionDescription>{template.purpose}</PageSectionDescription>
            )}
          </PageSectionSummary>
          <Button asChild type="default" icon={<ArrowLeft />}>
            <Link href={`/project/${ref}/auth/templates`}>All templates</Link>
          </Button>
        </PageSectionMeta>
        <PageSectionContent>
          {isError ? (
            <AlertError error={error} subject="Failed to retrieve auth configuration" />
          ) : !isSuccess ? (
            <GenericSkeletonLoader />
          ) : (
            template && (
              <Card>
                <TemplateEditor key={template.id} template={template} />
              </Card>
            )
          )}
        </PageSectionContent>
      </PageSection>
    </PageContainer>
  )
}

EmailTemplatePage.getLayout = (page) => (
  <DefaultLayout>
    <AuthEmailsLayout>{page}</AuthEmailsLayout>
  </DefaultLayout>
)

export default EmailTemplatePage
