import { zodResolver } from '@hookform/resolvers/zod'
import { PermissionAction } from '@supabase/shared-types/out/constants'
import { useQueryClient } from '@tanstack/react-query'
import { useParams } from 'common'
import { useRouter } from 'next/router'
import { useEffect } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import {
  Card,
  CardContent,
  CardFooter,
  Form_Shadcn_,
  FormControl_Shadcn_,
  FormField_Shadcn_,
  Input_Shadcn_,
} from 'ui'
import { Input } from 'ui-patterns/DataInputs/Input'
import { FormItemLayout } from 'ui-patterns/form/FormItemLayout/FormItemLayout'
import * as z from 'zod'

import { FormActions } from '@/components/ui/Forms/FormActions'
import { useOrganizationUpdateMutation } from '@/data/organizations/organization-update-mutation'
import { invalidateOrganizationsQuery } from '@/data/organizations/organizations-query'
import { useAsyncCheckPermissions } from '@/hooks/misc/useCheckPermissions'
import { useSelectedOrganizationQuery } from '@/hooks/misc/useSelectedOrganization'
import { IS_PLATFORM } from '@/lib/constants'
import type { ResponseError } from '@/types'

const OrgDetailsSchema = z.object({
  name: z.string().min(1, 'Organization name is required'),
  slug: z
    .string()
    .min(3, 'The slug needs at least 3 characters')
    .max(63, 'The slug can have at most 63 characters')
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use only lowercase letters, numbers and single hyphens'),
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

  const orgDetailsForm = useForm<z.infer<typeof OrgDetailsSchema>>({
    resolver: zodResolver(OrgDetailsSchema),
    defaultValues: { name: selectedOrganization?.name ?? '', slug: selectedOrganization?.slug ?? '' },
  })

  const onUpdateOrganizationDetails = async (values: z.infer<typeof OrgDetailsSchema>) => {
    if (!canUpdateOrganization) {
      return toast.error('You do not have the required permissions to update this organization')
    }
    if (!slug) return console.error('Slug is required')

    const currentSlug = selectedOrganization?.slug ?? slug
    const newSlug = !IS_PLATFORM && values.slug !== currentSlug ? values.slug : undefined

    updateOrganization(
      { slug, name: values.name, new_slug: newSlug },
      {
        onSuccess: async () => {
          await invalidateOrganizationsQuery(queryClient)
          toast.success('Successfully updated organization')
          // The address of this page contains the slug, so move to the new one.
          if (newSlug) router.replace(`/org/${newSlug}/general`)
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

  useEffect(() => {
    if (selectedOrganization && !isUpdatingDetails) {
      orgDetailsForm.reset({
        name: selectedOrganization.name ?? '',
        slug: selectedOrganization.slug ?? '',
      })
    }
  }, [selectedOrganization, orgDetailsForm, isUpdatingDetails])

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
                    description="Used in the address of this organization's pages. Links with the old slug stop working, except default-org-slug, which always opens the first organization."
                    layout="flex-row-reverse"
                  >
                    <FormControl_Shadcn_>
                      <Input_Shadcn_
                        {...field}
                        id="slug"
                        disabled={!canUpdateOrganization || isUpdatingDetails}
                      />
                    </FormControl_Shadcn_>
                  </FormItemLayout>
                )}
              />
            )}
          </CardContent>
          <CardFooter className="flex justify-end p-4 md:px-8">
            <FormActions
              form="org-details-form"
              isSubmitting={isUpdatingDetails}
              hasChanges={orgDetailsForm.formState.isDirty}
              handleReset={() => orgDetailsForm.reset()}
              helper={permissionsHelperText}
              disabled={!canUpdateOrganization}
            />
          </CardFooter>
        </Card>
      </form>
    </Form_Shadcn_>
  )
}
