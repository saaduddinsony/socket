import { zodResolver } from '@hookform/resolvers/zod'
import { PermissionAction } from '@supabase/shared-types/out/constants'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useState } from 'react'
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
import {
  PageSection,
  PageSectionContent,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'
import * as z from 'zod'

import { FollowingIdField } from '@/components/ui/FollowingIdField'
import { useProjectUpdateMutation } from '@/data/projects/project-update-mutation'
import { useAsyncCheckPermissions } from '@/hooks/misc/useCheckPermissions'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import {
  cleanProjectIdInput,
  PROJECT_ID_MAX_LENGTH,
  projectIdProblem,
  suggestProjectId,
} from '@/lib/api/self-hosted/project-id'
import { IS_PLATFORM } from '@/lib/constants'

import { projectIdChange } from './General.utils'

export const General = () => {
  const { data: project } = useSelectedProjectQuery()
  const isBranch = Boolean(project?.parent_project_ref)

  const { can: canUpdateProject } = useAsyncCheckPermissions(PermissionAction.UPDATE, 'projects', {
    resource: {
      project_id: project?.id,
    },
  })

  const { mutate: updateProject, isPending: isUpdating } = useProjectUpdateMutation()

  const router = useRouter()

  // Self-hosted projects carry two IDs: the one people see, which can be changed here, and an
  // internal one the server names containers, volumes and backups with, which never changes.
  const savedId = project?.ref ?? ''
  const { internal_ref: internalId = savedId, previous_refs: previousIds = [] } = (project ??
    {}) as { internal_ref?: string; previous_refs?: string[] }
  const canEditId = !IS_PLATFORM && !isBranch && canUpdateProject

  // The ID follows the name while it is typed, until the ID is typed by hand
  const [idTyped, setIdTyped] = useState(false)

  const formSchema = z.object({
    name: z.string().trim().min(3, 'Project name must be at least 3 characters long'),
    ref: z.string(),
  })

  const defaultValues = { name: project?.name ?? '', ref: savedId }
  const form = useForm<z.infer<typeof formSchema>>({
    resolver: zodResolver(formSchema),
    defaultValues,
    values: defaultValues,
    mode: 'onChange',
  })

  const typedId = form.watch('ref')
  const typedName = form.watch('name')
  // Compared by hand: both fields can be set by the other one, not only by typing
  const hasChanges =
    !!project && (typedName.trim() !== project.name || (canEditId && typedId !== savedId))
  // The ID it has, and the internal one, are always fine
  const idProblem =
    canEditId && typedId !== savedId && typedId !== internalId ? projectIdProblem(typedId) : null
  const idChange =
    canEditId && !idProblem
      ? projectIdChange({
          from: savedId,
          to: typedId,
          restUrl: (project as { restUrl?: string } | undefined)?.restUrl,
        })
      : null

  // The saved name stands for the saved ID, so that typing a name back restores both
  const idFromName = (name: string) =>
    name.trim() === project?.name ? savedId : suggestProjectId(name) || savedId

  const followName = (name: string) => {
    if (!canEditId || idTyped) return
    form.setValue('ref', idFromName(name), { shouldDirty: true, shouldValidate: true })
  }

  const keepId = () => {
    setIdTyped(true)
    form.setValue('ref', savedId, { shouldDirty: true, shouldValidate: true })
  }

  const resetForm = (values = defaultValues) => {
    setIdTyped(false)
    form.reset(values)
  }

  const onSubmit = async (values: z.infer<typeof formSchema>) => {
    if (!project?.ref) return console.error('Ref is required')
    if (idProblem) return

    const newRef = canEditId && values.ref !== savedId ? values.ref : undefined
    updateProject(
      { ref: project.ref, name: values.name.trim(), newRef },
      {
        onSuccess: (updated) => {
          const { name, ref } = updated as { name: string; ref: string }
          resetForm({ name, ref })
          if (ref !== savedId) {
            toast.success(`Saved. The project ID is now ${ref}, and ${savedId} keeps working.`)
            // Same page, under the new ID
            router.replace(`/project/${ref}/settings/general`)
          } else {
            toast.success('Successfully saved settings')
          }
        },
      }
    )
  }

  return (
    <>
      <PageSection>
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>General settings</PageSectionTitle>
          </PageSectionSummary>
        </PageSectionMeta>
        <PageSectionContent>
          {isBranch && (
            <Alert_Shadcn_ variant="default">
              <WarningIcon />
              <AlertTitle_Shadcn_>
                You are currently on a preview branch of your project
              </AlertTitle_Shadcn_>
              <AlertDescription_Shadcn_>
                Certain settings are not available while you're on a preview branch. To adjust your
                project settings, you may return to your{' '}
                <Link
                  href={`/project/${project?.parent_project_ref}/settings/general`}
                  className="text-brand"
                >
                  main branch
                </Link>
                .
              </AlertDescription_Shadcn_>
            </Alert_Shadcn_>
          )}

          {project === undefined ? (
            <Card>
              <CardContent>
                <GenericSkeletonLoader />
              </CardContent>
            </Card>
          ) : (
            <Form_Shadcn_ {...form}>
              <form onSubmit={form.handleSubmit(onSubmit)}>
                <Card>
                  <CardContent>
                    <FormField_Shadcn_
                      control={form.control}
                      name="name"
                      render={({ field }) => (
                        <FormItemLayout
                          layout="flex-row-reverse"
                          label="Project name"
                          description="Displayed throughout the dashboard."
                          className="[&>div]:md:w-1/2"
                        >
                          <FormControl_Shadcn_>
                            <Input_Shadcn_
                              {...field}
                              onChange={(event) => {
                                field.onChange(event)
                                followName(event.target.value)
                              }}
                              disabled={isBranch || !canUpdateProject}
                              autoComplete="off"
                            />
                          </FormControl_Shadcn_>
                        </FormItemLayout>
                      )}
                    />
                  </CardContent>
                  <CardContent>
                    {canEditId ? (
                      <FormField_Shadcn_
                        control={form.control}
                        name="ref"
                        render={({ field }) => (
                          <FormItemLayout
                            layout="flex-row-reverse"
                            label="Project ID"
                            description={
                              internalId !== savedId
                                ? `Used in the dashboard address and the API address. On the server, containers, volumes and backups stay named ${internalId}.`
                                : 'Used in the dashboard address and the API address. It follows the name until you edit it yourself.'
                            }
                            className="[&>div]:md:w-1/2"
                          >
                            <FormControl_Shadcn_>
                              <FollowingIdField
                                id="ref"
                                name="ref"
                                label="Project ID"
                                value={field.value}
                                savedValue={savedId}
                                following={!idTyped}
                                invalid={!!idProblem}
                                maxLength={PROJECT_ID_MAX_LENGTH}
                                clean={cleanProjectIdInput}
                                onType={(next) => {
                                  setIdTyped(true)
                                  form.setValue('ref', next, {
                                    shouldDirty: true,
                                    shouldValidate: true,
                                  })
                                }}
                                onFollow={() => {
                                  setIdTyped(false)
                                  form.setValue('ref', idFromName(form.getValues('name')), {
                                    shouldDirty: true,
                                    shouldValidate: true,
                                  })
                                }}
                              />
                            </FormControl_Shadcn_>
                            {idProblem && (
                              <p role="alert" className="mt-2 text-sm text-destructive">
                                {idProblem}
                              </p>
                            )}
                          </FormItemLayout>
                        )}
                      />
                    ) : (
                      <FormItemLayout
                        layout="flex-row-reverse"
                        label="Project ID"
                        description="Reference used in APIs and URLs."
                        className="[&>div]:md:w-1/2 [&>div>div]:md:w-full"
                      >
                        <FormControl_Shadcn_>
                          <Input copy readOnly size="small" value={project?.ref ?? ''} />
                        </FormControl_Shadcn_>
                      </FormItemLayout>
                    )}
                  </CardContent>
                  {idChange && (
                    <CardContent>
                      <Alert_Shadcn_ variant="warning">
                        <WarningIcon />
                        <AlertTitle_Shadcn_>
                          Saving changes the project ID from{' '}
                          <code className="text-code-inline">{idChange.from}</code> to{' '}
                          <code className="text-code-inline">{idChange.to}</code>
                        </AlertTitle_Shadcn_>
                        <AlertDescription_Shadcn_>
                          <ul className="list-disc pl-5 space-y-1">
                            <li>
                              The dashboard address becomes{' '}
                              <code className="text-code-inline">/project/{idChange.to}</code>.
                            </li>
                            <li>
                              {idChange.apiUrl ? (
                                <>
                                  The API address becomes{' '}
                                  <code className="text-code-inline break-all">
                                    {idChange.apiUrl}
                                  </code>
                                  . Use it in new apps.
                                </>
                              ) : (
                                'The API address of this project stays as it is.'
                              )}
                            </li>
                            <li>
                              <code className="text-code-inline">{idChange.from}</code> keeps
                              working, so links and apps that use it do not break.
                            </li>
                            <li>
                              No data moves. Keys, files, the database and backups stay as they are.
                            </li>
                          </ul>
                          <Button
                            type="default"
                            htmlType="button"
                            className="mt-3"
                            onClick={keepId}
                          >
                            Keep {idChange.from}
                          </Button>
                        </AlertDescription_Shadcn_>
                      </Alert_Shadcn_>
                    </CardContent>
                  )}
                  {canEditId && previousIds.length > 0 && !idChange && (
                    <CardContent>
                      <p className="text-sm text-foreground-light">
                        Earlier IDs of this project that still work:{' '}
                        <span className="font-mono text-foreground">{previousIds.join(', ')}</span>
                      </p>
                    </CardContent>
                  )}
                  <CardFooter className="justify-end space-x-2">
                    {hasChanges && (
                      <Button
                        type="default"
                        htmlType="button"
                        disabled={isUpdating}
                        onClick={() => resetForm()}
                      >
                        Cancel
                      </Button>
                    )}
                    <Button
                      type="primary"
                      htmlType="submit"
                      disabled={
                        !hasChanges || isUpdating || !canUpdateProject || isBranch || !!idProblem
                      }
                      loading={isUpdating}
                    >
                      Save changes
                    </Button>
                  </CardFooter>
                </Card>
              </form>
            </Form_Shadcn_>
          )}
        </PageSectionContent>
      </PageSection>
    </>
  )
}
