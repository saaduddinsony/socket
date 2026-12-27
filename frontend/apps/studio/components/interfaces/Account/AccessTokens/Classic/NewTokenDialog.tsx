import { zodResolver } from '@hookform/resolvers/zod'
import dayjs from 'dayjs'
import { useState } from 'react'
import { useForm, type SubmitHandler } from 'react-hook-form'
import { toast } from 'sonner'
import {
  Button,
  Checkbox_Shadcn_,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogSectionSeparator,
  DialogTitle,
  Form_Shadcn_,
  FormControl_Shadcn_,
  FormField_Shadcn_,
  Input_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
  WarningIcon,
} from 'ui'
import { Admonition } from 'ui-patterns'
import { FormItemLayout } from 'ui-patterns/form/FormItemLayout/FormItemLayout'
import { z } from 'zod'

import {
  CUSTOM_EXPIRY_VALUE,
  EXPIRES_AT_OPTIONS,
  NON_EXPIRING_TOKEN_VALUE,
} from '../AccessToken.constants'
import { getExpirationDate } from '../AccessToken.utils'
import { DatePicker } from '@/components/ui/DatePicker'
import { useAccessTokenProjectsQuery } from '@/data/access-tokens/access-token-projects-query'
import {
  useAccessTokenCreateMutation,
  type NewAccessToken,
} from '@/data/access-tokens/access-tokens-create-mutation'
import { IS_PLATFORM } from '@/lib/constants'

const formId = 'new-access-token-form'

const ALL_PROJECTS = 'all'
const CHOSEN_PROJECTS = 'chosen'

/** What a self-hosted token may do, least first. Read only is where the form starts. */
export const ACCESS_OPTIONS = [
  {
    value: 'read',
    label: 'Read only',
    description: 'See the project, read its schema and data, generate types.',
  },
  {
    value: 'write',
    label: 'Read and write',
    description: 'Also run SQL that changes things and apply migrations (supabase db push).',
  },
  {
    value: 'full',
    label: 'Read, write and secret keys',
    description: 'Also read the service role key, which passes every security policy.',
  },
  {
    value: 'manage',
    label: 'Manage projects',
    description:
      'For Terraform: create and delete projects, change settings, make and read API keys. Runs no SQL itself.',
  },
] as const

const TokenSchema = z
  .object({
    tokenName: z.string().min(1, 'Please enter a name for the token'),
    expiresAt: z.preprocess(
      (val) => (val === NON_EXPIRING_TOKEN_VALUE ? undefined : val),
      z.string().optional()
    ),
    access: z.enum(['read', 'write', 'full', 'manage']),
    projects: z.enum([ALL_PROJECTS, CHOSEN_PROJECTS]),
    projectRefs: z.array(z.string()),
  })
  .refine((values) => values.projects === ALL_PROJECTS || values.projectRefs.length > 0, {
    path: ['projectRefs'],
    message: 'Choose at least one project',
  })

const DEFAULT_VALUES = {
  tokenName: '',
  expiresAt: EXPIRES_AT_OPTIONS['month'].value as string,
  access: 'read' as const,
  projects: ALL_PROJECTS as typeof ALL_PROJECTS | typeof CHOSEN_PROJECTS,
  projectRefs: [] as string[],
}

export interface NewAccessTokenDialogProps {
  open: boolean
  tokenScope: 'V0' | undefined
  onOpenChange: (open: boolean) => void
  onCreateToken: (token: NewAccessToken) => void
}

export const NewTokenDialog = ({
  open,
  tokenScope,
  onOpenChange,
  onCreateToken,
}: NewAccessTokenDialogProps) => {
  const [customExpiryDate, setCustomExpiryDate] = useState<{ date: string } | undefined>(undefined)
  const [isCustomExpiry, setIsCustomExpiry] = useState(false)

  const form = useForm<z.infer<typeof TokenSchema>>({
    resolver: zodResolver(TokenSchema),
    defaultValues: DEFAULT_VALUES,
    mode: 'onChange',
  })
  const { data: projects = [] } = useAccessTokenProjectsQuery({ enabled: !IS_PLATFORM && open })
  const limitedToProjects = form.watch('projects') === CHOSEN_PROJECTS
  const access = form.watch('access')
  const { mutate: createAccessToken, isPending } = useAccessTokenCreateMutation()

  const onSubmit: SubmitHandler<z.infer<typeof TokenSchema>> = async (values) => {
    let expiresAt: string | undefined

    if (isCustomExpiry && customExpiryDate) {
      expiresAt = customExpiryDate.date
    } else {
      expiresAt = getExpirationDate(values.expiresAt || '')
    }

    createAccessToken(
      {
        name: values.tokenName,
        scope: tokenScope,
        expires_at: expiresAt,
        ...(!IS_PLATFORM && {
          access: values.access,
          project_refs: values.projects === CHOSEN_PROJECTS ? values.projectRefs : undefined,
        }),
      },
      {
        onSuccess: (data) => {
          toast.success('Access token created successfully')
          onCreateToken(data)
          handleClose()
        },
      }
    )
  }

  const handleClose = () => {
    form.reset(DEFAULT_VALUES)
    setCustomExpiryDate(undefined)
    setIsCustomExpiry(false)
    onOpenChange(false)
  }

  const handleExpiryChange = (value: string) => {
    if (value === CUSTOM_EXPIRY_VALUE) {
      setIsCustomExpiry(true)
      // Set a default custom date (today at 23:59:59)
      const defaultCustomDate = {
        date: dayjs().endOf('day').toISOString(),
      }
      setCustomExpiryDate(defaultCustomDate)
      form.setValue('expiresAt', value)
    } else {
      setIsCustomExpiry(false)
      setCustomExpiryDate(undefined)
      form.setValue('expiresAt', value)
    }
  }

  const handleCustomDateChange = (value: { date: string }) => {
    setCustomExpiryDate(value)
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(open) => {
        if (!open) {
          form.reset(DEFAULT_VALUES)
          setCustomExpiryDate(undefined)
          setIsCustomExpiry(false)
        }
        onOpenChange(open)
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {tokenScope === 'V0' ? 'Generate token for experimental API' : 'Generate New Token'}
          </DialogTitle>
        </DialogHeader>
        <DialogSectionSeparator />
        {tokenScope === 'V0' ? (
          <Admonition
            type="warning"
            className="rounded-none border-t-0 border-x-0"
            title="The experimental API provides additional endpoints which allows you to manage your organizations and projects."
            description={
              <p>
                These include deleting organizations and projects which cannot be undone. As such,
                be very careful when using this API.
              </p>
            }
          />
        ) : !IS_PLATFORM ? (
          <Admonition
            type="default"
            className="rounded-none border-t-0 border-x-0"
            title="For the Supabase CLI and AI coding tools"
            description="A token only reaches the projects and does the things you choose here. It is shown once, stored as a hash, and stops working the moment you delete it."
          />
        ) : (
          <Admonition
            type="warning"
            className="rounded-none border-t-0 border-x-0"
            title="Access tokens can be used to control your whole account"
            description="Be careful when sharing your tokens"
          />
        )}
        <DialogSection className="flex flex-col gap-4">
          <Form_Shadcn_ {...form}>
            <form
              id={formId}
              className="flex flex-col gap-4"
              onSubmit={form.handleSubmit(onSubmit)}
            >
              <FormField_Shadcn_
                key="tokenName"
                name="tokenName"
                control={form.control}
                render={({ field }) => (
                  <FormItemLayout name="tokenName" label="Name">
                    <FormControl_Shadcn_>
                      <Input_Shadcn_
                        id="tokenName"
                        {...field}
                        placeholder="Provide a name for your token"
                      />
                    </FormControl_Shadcn_>
                  </FormItemLayout>
                )}
              />
              {!IS_PLATFORM && (
                <>
                  <FormField_Shadcn_
                    key="access"
                    name="access"
                    control={form.control}
                    render={({ field }) => (
                      <FormItemLayout
                        name="access"
                        label="Access"
                        description={
                          ACCESS_OPTIONS.find((option) => option.value === access)?.description
                        }
                      >
                        <FormControl_Shadcn_>
                          <Select_Shadcn_ value={field.value} onValueChange={field.onChange}>
                            <SelectTrigger_Shadcn_ id="access">
                              <SelectValue_Shadcn_ />
                            </SelectTrigger_Shadcn_>
                            <SelectContent_Shadcn_>
                              {ACCESS_OPTIONS.map((option) => (
                                <SelectItem_Shadcn_ key={option.value} value={option.value}>
                                  {option.label}
                                </SelectItem_Shadcn_>
                              ))}
                            </SelectContent_Shadcn_>
                          </Select_Shadcn_>
                        </FormControl_Shadcn_>
                      </FormItemLayout>
                    )}
                  />
                  <FormField_Shadcn_
                    key="projects"
                    name="projects"
                    control={form.control}
                    render={({ field }) => (
                      <FormItemLayout name="projects" label="Projects">
                        <FormControl_Shadcn_>
                          <Select_Shadcn_ value={field.value} onValueChange={field.onChange}>
                            <SelectTrigger_Shadcn_ id="projects">
                              <SelectValue_Shadcn_ />
                            </SelectTrigger_Shadcn_>
                            <SelectContent_Shadcn_>
                              <SelectItem_Shadcn_ value={ALL_PROJECTS}>
                                All projects, including new ones
                              </SelectItem_Shadcn_>
                              <SelectItem_Shadcn_ value={CHOSEN_PROJECTS}>
                                Only the projects I choose
                              </SelectItem_Shadcn_>
                            </SelectContent_Shadcn_>
                          </Select_Shadcn_>
                        </FormControl_Shadcn_>
                      </FormItemLayout>
                    )}
                  />
                  {limitedToProjects && (
                    <FormField_Shadcn_
                      key="projectRefs"
                      name="projectRefs"
                      control={form.control}
                      render={({ field }) => (
                        <FormItemLayout name="projectRefs">
                          <div className="flex flex-col gap-2 rounded-md border px-3 py-3 max-h-48 overflow-y-auto">
                            {projects.map((project) => {
                              const checked = field.value.includes(project.ref)
                              return (
                                <label
                                  key={project.ref}
                                  className="flex items-center gap-x-2 text-sm cursor-pointer"
                                >
                                  <Checkbox_Shadcn_
                                    checked={checked}
                                    onCheckedChange={(next) =>
                                      field.onChange(
                                        next === true
                                          ? [...field.value, project.ref]
                                          : field.value.filter((ref: string) => ref !== project.ref)
                                      )
                                    }
                                  />
                                  <span className="truncate text-foreground">{project.name}</span>
                                  <span className="font-mono text-xs text-foreground-lighter truncate">
                                    {project.ref}
                                  </span>
                                </label>
                              )
                            })}
                          </div>
                        </FormItemLayout>
                      )}
                    />
                  )}
                </>
              )}
              <FormField_Shadcn_
                key="expiresAt"
                name="expiresAt"
                control={form.control}
                render={({ field }) => (
                  <FormItemLayout name="expiresAt" label="Expires in">
                    <div className="flex gap-2">
                      <FormControl_Shadcn_ className="flex-grow">
                        <Select_Shadcn_ value={field.value} onValueChange={handleExpiryChange}>
                          <SelectTrigger_Shadcn_>
                            <SelectValue_Shadcn_ placeholder="Expires at" />
                          </SelectTrigger_Shadcn_>
                          <SelectContent_Shadcn_>
                            {Object.values(EXPIRES_AT_OPTIONS).map(
                              (option: { value: string; label: string }) => (
                                <SelectItem_Shadcn_ key={option.value} value={option.value}>
                                  {option.label}
                                </SelectItem_Shadcn_>
                              )
                            )}
                          </SelectContent_Shadcn_>
                        </Select_Shadcn_>
                      </FormControl_Shadcn_>
                      {isCustomExpiry && (
                        <DatePicker
                          selectsRange={false}
                          triggerButtonSize="small"
                          contentSide="top"
                          to={customExpiryDate?.date}
                          minDate={new Date()}
                          maxDate={dayjs().add(1, 'year').toDate()}
                          onChange={(date) => {
                            if (date.to) handleCustomDateChange({ date: date.to })
                          }}
                        />
                      )}
                    </div>
                    {field.value === NON_EXPIRING_TOKEN_VALUE && (
                      <div className="w-full flex gap-x-2 items-center mt-3 mx-0.5">
                        <WarningIcon />
                        <span className="text-xs text-left text-foreground-lighter">
                          Make sure to keep your non-expiring token safe and secure.
                        </span>
                      </div>
                    )}
                  </FormItemLayout>
                )}
              />
            </form>
          </Form_Shadcn_>
        </DialogSection>
        <DialogFooter>
          <Button
            type="default"
            disabled={isPending}
            onClick={() => {
              form.reset(DEFAULT_VALUES)
              setCustomExpiryDate(undefined)
              setIsCustomExpiry(false)
              onOpenChange(false)
            }}
          >
            Cancel
          </Button>
          <Button form={formId} htmlType="submit" loading={isPending}>
            Generate token
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
