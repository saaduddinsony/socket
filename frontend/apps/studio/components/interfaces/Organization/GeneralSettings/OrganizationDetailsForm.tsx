import { zodResolver } from '@hookform/resolvers/zod'
import { PermissionAction } from '@supabase/shared-types/out/constants'
import { useQueryClient } from '@tanstack/react-query'
import { useParams } from 'common'
import { useRouter } from 'next/router'
import { useEffect, useState } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import {
  Alert_Shadcn_,
  AlertDescription_Shadcn_,
  AlertTitle_Shadcn_,
  Button,
  Card,
  CardContent,
  CardFooter,
  Form_Shadcn_,
  FormControl_Shadcn_,
  FormField_Shadcn_,
  Input_Shadcn_,
  WarningIcon,
} from 'ui'
import { Input } from 'ui-patterns/DataInputs/Input'
import { FormItemLayout } from 'ui-patterns/form/FormItemLayout/FormItemLayout'
import * as z from 'zod'

import { FollowingIdField } from '@/components/ui/FollowingIdField'
import { FormActions } from '@/components/ui/Forms/FormActions'
import { useOrganizationUpdateMutation } from '@/data/organizations/organization-update-mutation'
import { invalidateOrganizationsQuery } from '@/data/organizations/organizations-query'
import { useAsyncCheckPermissions } from '@/hooks/misc/useCheckPermissions'
import { useSelectedOrganizationQuery } from '@/hooks/misc/useSelectedOrganization'
import {
  cleanOrganizationSlugInput,
  ORGANIZATION_SLUG_MAX_LENGTH,
  organizationSlugProblem,
  suggestOrganizationSlug,
} from '@/lib/api/self-hosted/organization-slug'
import { IS_PLATFORM } from '@/lib/constants'
import type { ResponseError } from '@/types'

const OrgDetailsSchema = z.object({
  name: z.string().trim().min(1, 'Organization name is required'),
  // Checked by hand below: the slug it has is always fine, whatever today's rules say
  slug: z.string(),
})

export const OrganizationDetailsForm = () => {
  const { slug } = useParams()
  const router = useRouter()
  const queryClient = useQueryClient()
  const { data: selectedOrganization } = useSelectedOrganizationQuery()

  const { can: canUpdateOrganization } = useAsyncCheckPermissions(
    PermissionAction.UPDATE,
    'organizations'
  )

  const { mutate: updateOrganization, isPending: isUpdatingDetails } =
    useOrganizationUpdateMutation({
      // Errors are shown by the mutate call below. Without this they would be shown twice.
      onError: () => {},
    })

  const savedName = selectedOrganization?.name ?? ''
  const savedSlug = selectedOrganization?.slug ?? ''
  const canEditSlug = !IS_PLATFORM && canUpdateOrganization

  // The slug follows the name while it is typed, until the slug is edited by hand
  const [slugTyped, setSlugTyped] = useState(false)

  const orgDetailsForm = useForm<z.infer<typeof OrgDetailsSchema>>({
    resolver: zodResolver(OrgDetailsSchema),
    defaultValues: { name: savedName, slug: savedSlug },
  })

  const typedName = orgDetailsForm.watch('name')
  const typedSlug = orgDetailsForm.watch('slug')
  // Compared by hand: the slug can be set by the name field, not only by typing
  const hasChanges =
    !!selectedOrganization &&
    (typedName.trim() !== savedName || (canEditSlug && typedSlug !== savedSlug))
  const slugProblem =
    canEditSlug && typedSlug !== savedSlug ? organizationSlugProblem(typedSlug) : null
  const slugChanges = canEditSlug && !slugProblem && typedSlug !== savedSlug

  const setSlug = (slug: string) =>
    orgDetailsForm.setValue('slug', slug, { shouldDirty: true, shouldValidate: true })

  // The saved name stands for the saved slug, so that typing a name back restores both
  const slugFromName = (name: string) =>
    name.trim() === savedName ? savedSlug : suggestOrganizationSlug(name) || savedSlug

  const followName = (name: string) => {
    if (canEditSlug && !slugTyped) setSlug(slugFromName(name))
  }

  const resetForm = () => {
    setSlugTyped(false)
    orgDetailsForm.reset({ name: savedName, slug: savedSlug })
  }

  const onUpdateOrganizationDetails = async (values: z.infer<typeof OrgDetailsSchema>) => {
    if (!canUpdateOrganization) {
      return toast.error('You do not have the required permissions to update this organization')
    }
    if (!slug) return console.error('Slug is required')
    if (slugProblem) return

    const newSlug = canEditSlug && values.slug !== savedSlug ? values.slug : undefined

    updateOrganization(
      { slug, name: values.name.trim(), new_slug: newSlug },
      {
        onSuccess: async () => {
          setSlugTyped(false)
          await invalidateOrganizationsQuery(queryClient)
          if (newSlug) {
            toast.success(
              `Saved. The organization slug is now ${newSlug}, and ${savedSlug} keeps working.`
            )
            // The address of this page contains the slug, so move to the new one.
            router.replace(`/org/${newSlug}/general`)
          } else {
            toast.success('Successfully updated organization')
          }
        },
        onError: (error: ResponseError) => {
          toast.error(`Failed to update organization: ${error.message}`)
        },
      }
    )
  }

  const permissionsHelperText = !canUpdateOrganization
    ? "You need additional permissions to manage this organization's settings"
    : undefined

  // Takes in what was saved, here or elsewhere. Typing is not touched: these values only
  // change when the organization does.
  useEffect(() => {
    setSlugTyped(false)
    orgDetailsForm.reset({ name: savedName, slug: savedSlug })
  }, [savedName, savedSlug, orgDetailsForm])

  return (
    <Form_Shadcn_ {...orgDetailsForm}>
      <form
        id="org-details-form"
        onSubmit={orgDetailsForm.handleSubmit(onUpdateOrganizationDetails)}
      >
        <Card>
          <CardContent>
            <FormField_Shadcn_
              control={orgDetailsForm.control}
              name="name"
              render={({ field }) => (
                <FormItemLayout label="Organization name" layout="flex-row-reverse">
                  <FormControl_Shadcn_>
                    <Input_Shadcn_
                      {...field}
                      onChange={(event) => {
                        field.onChange(event)
                        followName(event.target.value)
                      }}
                      autoComplete="off"
                      disabled={!canUpdateOrganization || isUpdatingDetails}
                    />
                  </FormControl_Shadcn_>
                </FormItemLayout>
              )}
            />
          </CardContent>
          <CardContent>
            {IS_PLATFORM ? (
              <FormItemLayout label="Organization slug" layout="flex-row-reverse">
                <Input copy disabled id="slug" value={selectedOrganization?.slug ?? ''} />
              </FormItemLayout>
            ) : (
              <FormField_Shadcn_
                control={orgDetailsForm.control}
                name="slug"
                render={({ field }) => (
                  <FormItemLayout
                    label="Organization slug"
                    description="Used in the address of this organization's pages. It follows the name until you edit it yourself."
                    layout="flex-row-reverse"
                  >
                    <FormControl_Shadcn_>
                      <FollowingIdField
                        id="slug"
                        name="slug"
                        label="Organization slug"
                        value={field.value}
                        savedValue={savedSlug}
                        following={!slugTyped}
                        readOnly={!canUpdateOrganization || isUpdatingDetails}
                        invalid={!!slugProblem}
                        maxLength={ORGANIZATION_SLUG_MAX_LENGTH}
                        clean={cleanOrganizationSlugInput}
                        onType={(next) => {
                          setSlugTyped(true)
                          setSlug(next)
                        }}
                        onFollow={() => {
                          setSlugTyped(false)
                          setSlug(slugFromName(orgDetailsForm.getValues('name')))
                        }}
                      />
                    </FormControl_Shadcn_>
                    {slugProblem && (
                      <p role="alert" className="mt-2 text-sm text-destructive">
                        {slugProblem}
                      </p>
                    )}
                  </FormItemLayout>
                )}
              />
            )}
          </CardContent>
          {slugChanges && (
            <CardContent>
              <Alert_Shadcn_ variant="warning">
                <WarningIcon />
                <AlertTitle_Shadcn_>
                  Saving changes the organization slug from{' '}
                  <code className="text-code-inline">{savedSlug}</code> to{' '}
                  <code className="text-code-inline">{typedSlug}</code>
                </AlertTitle_Shadcn_>
                <AlertDescription_Shadcn_>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>
                      The address of this organization's pages becomes{' '}
                      <code className="text-code-inline">/org/{typedSlug}</code>.
                    </li>
                    <li>
                      <code className="text-code-inline">{savedSlug}</code> keeps working, so links
                      and invitations that use it do not break.
                    </li>
                    <li>Projects, members and data stay as they are.</li>
                  </ul>
                  <Button
                    type="default"
                    htmlType="button"
                    className="mt-3"
                    onClick={() => {
                      setSlugTyped(true)
                      setSlug(savedSlug)
                    }}
                  >
                    Keep {savedSlug}
                  </Button>
                </AlertDescription_Shadcn_>
              </Alert_Shadcn_>
            </CardContent>
          )}
          <CardFooter className="flex justify-end p-4 md:px-8">
            <FormActions
              form="org-details-form"
              isSubmitting={isUpdatingDetails}
              hasChanges={hasChanges}
              handleReset={resetForm}
              helper={permissionsHelperText}
              disabled={!canUpdateOrganization || !!slugProblem}
            />
          </CardFooter>
        </Card>
      </form>
    </Form_Shadcn_>
  )
}
