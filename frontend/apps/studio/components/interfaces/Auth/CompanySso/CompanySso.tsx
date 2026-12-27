import { useParams } from 'common'
import { Plus, Trash } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogSectionSeparator,
  DialogTitle,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TextArea_Shadcn_,
} from 'ui'
import { Input } from 'ui-patterns/DataInputs/Input'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import { FormItemLayout } from 'ui-patterns/form/FormItemLayout/FormItemLayout'
import {
  PageSection,
  PageSectionAside,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import AlertError from '@/components/ui/AlertError'
import { useAuthConfigQuery } from '@/data/auth/auth-config-query'
import { useAuthConfigUpdateMutation } from '@/data/auth/auth-config-update-mutation'
import {
  type SsoProvider,
  useSsoProviderCreateMutation,
  useSsoProviderDeleteMutation,
  useSsoProvidersQuery,
} from '@/data/auth/sso-providers'
import { useProjectApiUrl } from '@/data/config/project-endpoint-query'

/**
 * Sign-in for the users of an app through their company's identity provider (SAML 2.0):
 * Okta, Microsoft Entra, Google Workspace and others. Not the login of this dashboard.
 */
export const CompanySso = () => {
  const { ref: projectRef } = useParams()
  const { hostEndpoint } = useProjectApiUrl({ projectRef })
  const {
    data: authConfig,
    isPending: isConfigLoading,
    error: configError,
  } = useAuthConfigQuery({
    projectRef,
  })
  const isEnabled = !!authConfig?.SAML_ENABLED

  const { mutate: updateAuthConfig, isPending: isSaving } = useAuthConfigUpdateMutation({
    onSuccess: (_, variables) =>
      toast.success(variables.config.SAML_ENABLED ? 'Company SSO is on' : 'Company SSO is off'),
    onError: (error) => toast.error(`Company SSO was not changed: ${error.message}`),
  })

  const {
    data: providers = [],
    isPending: isProvidersLoading,
    error: providersError,
  } = useSsoProvidersQuery(projectRef, isEnabled)

  const [showAdd, setShowAdd] = useState(false)
  const [toDelete, setToDelete] = useState<SsoProvider>()
  const { mutate: deleteProvider, isPending: isDeleting } = useSsoProviderDeleteMutation(projectRef)

  if (configError) return <AlertError error={configError} subject="Failed to load Auth settings" />
  if (isConfigLoading) return <GenericSkeletonLoader />

  const authUrl = `${hostEndpoint ?? ''}/auth/v1`

  return (
    <>
      <PageSection>
        <PageSectionContent>
          <Card>
            <CardContent>
              <FormItemLayout
                layout="flex-row-reverse"
                isReactForm={false}
                label="Allow sign-in through a company identity provider"
                description="People sign in to your app with the account their company gives them, over SAML 2.0."
              >
                <Switch
                  checked={isEnabled}
                  disabled={isSaving}
                  aria-label="Allow sign-in through a company identity provider"
                  onCheckedChange={(value) =>
                    updateAuthConfig({ projectRef: projectRef!, config: { SAML_ENABLED: value } })
                  }
                />
              </FormItemLayout>
            </CardContent>
            {isEnabled && (
              <CardContent className="flex flex-col gap-4">
                <p className="text-sm text-foreground-light">
                  Give these two addresses to the company's identity provider. The first one holds
                  everything in one file; some providers ask for the second one by itself.
                </p>
                <FormItemLayout layout="horizontal" isReactForm={false} label="Metadata address">
                  <Input
                    readOnly
                    copy
                    aria-label="Metadata address"
                    value={`${authUrl}/sso/saml/metadata`}
                  />
                </FormItemLayout>
                <FormItemLayout
                  layout="horizontal"
                  isReactForm={false}
                  label="Sign-in return address (ACS)"
                >
                  <Input
                    readOnly
                    copy
                    aria-label="Sign-in return address (ACS)"
                    value={`${authUrl}/sso/saml/acs`}
                  />
                </FormItemLayout>
              </CardContent>
            )}
          </Card>
        </PageSectionContent>
      </PageSection>

      {isEnabled && (
        <PageSection>
          <PageSectionMeta>
            <PageSectionSummary>
              <PageSectionTitle>Identity providers</PageSectionTitle>
              <PageSectionDescription>
                One entry per company. Your app starts a sign-in with{' '}
                <code className="text-code-inline">
                  supabase.auth.signInWithSSO({'{'} domain {'}'})
                </code>{' '}
                and the email domain decides which provider is asked.
              </PageSectionDescription>
            </PageSectionSummary>
            <PageSectionAside>
              <Button type="primary" icon={<Plus />} onClick={() => setShowAdd(true)}>
                Add identity provider
              </Button>
            </PageSectionAside>
          </PageSectionMeta>
          <PageSectionContent>
            {providersError ? (
              <AlertError error={providersError} subject="Failed to load identity providers" />
            ) : isProvidersLoading ? (
              <GenericSkeletonLoader />
            ) : (
              <Card>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Email domains</TableHead>
                      <TableHead>Identity provider</TableHead>
                      <TableHead>Added</TableHead>
                      <TableHead className="w-8 px-0" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {providers.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={4}>
                          <p className="text-sm text-foreground">No identity provider yet</p>
                          <p className="text-sm text-foreground-lighter">
                            Add the one of the first company that signs in to your app.
                          </p>
                        </TableCell>
                      </TableRow>
                    )}
                    {providers.map((provider) => (
                      <TableRow key={provider.id}>
                        <TableCell>{provider.domains.join(', ') || 'None'}</TableCell>
                        <TableCell className="max-w-64 truncate" title={provider.entityId}>
                          {provider.entityId}
                        </TableCell>
                        <TableCell className="text-foreground-light">
                          {new Date(provider.createdAt).toLocaleDateString()}
                        </TableCell>
                        <TableCell>
                          <Button
                            type="text"
                            className="px-1"
                            icon={<Trash />}
                            aria-label={`Remove ${provider.entityId}`}
                            onClick={() => setToDelete(provider)}
                          />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Card>
            )}
          </PageSectionContent>
        </PageSection>
      )}

      <AddProviderDialog visible={showAdd} onClose={() => setShowAdd(false)} />

      <ConfirmationModal
        variant="destructive"
        visible={!!toDelete}
        loading={isDeleting}
        title="Remove this identity provider?"
        confirmLabel="Remove"
        confirmLabelLoading="Removing"
        onCancel={() => setToDelete(undefined)}
        onConfirm={() =>
          toDelete &&
          deleteProvider(toDelete.id, {
            onSuccess: () => {
              toast.success('Identity provider removed')
              setToDelete(undefined)
            },
            onError: (error) => toast.error(error.message),
          })
        }
      >
        <p className="text-sm text-foreground-light">
          People with an email at {toDelete?.domains.join(', ') || 'this company'} can no longer
          sign in through it. Their accounts and data stay.
        </p>
      </ConfirmationModal>
    </>
  )
}

const AddProviderDialog = ({ visible, onClose }: { visible: boolean; onClose: () => void }) => {
  const { ref: projectRef } = useParams()
  const [metadataUrl, setMetadataUrl] = useState('')
  const [metadataXml, setMetadataXml] = useState('')
  const [domains, setDomains] = useState('')
  const { mutate: createProvider, isPending } = useSsoProviderCreateMutation(projectRef)

  const close = () => {
    setMetadataUrl('')
    setMetadataXml('')
    setDomains('')
    onClose()
  }

  const hasMetadata = !!metadataUrl.trim() !== !!metadataXml.trim()

  return (
    <Dialog open={visible} onOpenChange={(open) => !open && close()}>
      <DialogContent size="medium">
        <DialogHeader>
          <DialogTitle>Add identity provider</DialogTitle>
        </DialogHeader>
        <DialogSectionSeparator />
        <DialogSection className="flex flex-col gap-4">
          <FormItemLayout
            isReactForm={false}
            label="Metadata address"
            description="From the company's identity provider. It starts with https://."
          >
            <Input
              value={metadataUrl}
              disabled={!!metadataXml.trim()}
              aria-label="Metadata address"
              placeholder="https://login.example.com/app/metadata"
              onChange={(event) => setMetadataUrl(event.target.value)}
            />
          </FormItemLayout>
          <FormItemLayout
            isReactForm={false}
            label="Or the metadata file"
            description="Paste the XML if the provider gives a file instead of an address."
          >
            <TextArea_Shadcn_
              rows={4}
              value={metadataXml}
              disabled={!!metadataUrl.trim()}
              className="font-mono text-xs"
              aria-label="Metadata file"
              placeholder="<EntityDescriptor ...>"
              onChange={(event) => setMetadataXml(event.target.value)}
            />
          </FormItemLayout>
          <FormItemLayout
            isReactForm={false}
            label="Email domains"
            description="Separated by commas. People with these email domains sign in through this provider."
          >
            <Input
              value={domains}
              aria-label="Email domains"
              placeholder="example.com"
              onChange={(event) => setDomains(event.target.value)}
            />
          </FormItemLayout>
        </DialogSection>
        <DialogFooter>
          <Button type="default" disabled={isPending} onClick={close}>
            Cancel
          </Button>
          <Button
            type="primary"
            loading={isPending}
            disabled={!hasMetadata}
            onClick={() =>
              createProvider(
                {
                  metadataUrl: metadataUrl.trim() || undefined,
                  metadataXml: metadataXml.trim() || undefined,
                  domains,
                },
                {
                  onSuccess: () => {
                    toast.success('Identity provider added')
                    close()
                  },
                  onError: (error) => toast.error(error.message),
                }
              )
            }
          >
            Add identity provider
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
