import { zodResolver } from '@hookform/resolvers/zod'
import { PermissionAction } from '@supabase/shared-types/out/constants'
import { useParams } from 'common'
import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  Form_Shadcn_,
  FormControl_Shadcn_,
  FormField_Shadcn_,
  Input_Shadcn_,
  Progress,
  Switch,
} from 'ui'
import { Admonition } from 'ui-patterns'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import { FormItemLayout } from 'ui-patterns/form/FormItemLayout/FormItemLayout'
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
import * as z from 'zod'

import { describeMove, describeProgress, describeResult, describeStep } from './FilesLocation.utils'
import AlertError from '@/components/ui/AlertError'
import NoPermission from '@/components/ui/NoPermission'
import {
  useStorageLocationMutation,
  useStorageLocationQuery,
} from '@/data/config/storage-location-query'
import { useAsyncCheckPermissions } from '@/hooks/misc/useCheckPermissions'
import type { S3Place, StorageJob } from '@/lib/api/self-hosted/storage-place'

const PlaceSchema = z.object({
  endpoint: z.string().trim(),
  region: z.string().trim().min(1, 'Enter the region'),
  bucket: z.string().trim().min(1, 'Enter the bucket name'),
  pathStyle: z.boolean(),
  takeOver: z.boolean(),
  accessKey: z.string().trim().min(1, 'Enter the access key'),
  secretKey: z.string().trim().min(1, 'Enter the secret key'),
})
const KeySchema = PlaceSchema.pick({ accessKey: true, secretKey: true })

type PlaceForm = z.infer<typeof PlaceSchema>
type KeyForm = z.infer<typeof KeySchema>
type SectionProps = { projectRef: string | undefined; canEdit: boolean }

const FAILED_TITLES: Record<NonNullable<StorageJob['kind']>, string> = {
  check: 'The connection does not work',
  move: 'The move did not finish',
  sweep: 'The move did not finish',
  clear: 'The copy was not removed completely',
  settle: 'Files that a restore put back are not in the S3 bucket yet',
}

const fieldLayout = '[&>div]:md:w-1/2 [&>div>div]:w-full'

const PLACE_FIELDS = [
  {
    name: 'endpoint',
    label: 'Address',
    description: 'Of the S3 service, for example https://s3.example.com. Leave empty for Amazon.',
    placeholder: 'https://',
  },
  { name: 'region', label: 'Region', description: undefined, placeholder: 'eu-central-1' },
  {
    name: 'bucket',
    label: 'Bucket',
    description: 'An empty bucket that only this server uses. Keep it private.',
    placeholder: undefined,
  },
] as const

const SWITCHES = [
  {
    name: 'pathStyle',
    label: 'Bucket name in the path',
    description: 'Works with nearly every service. Turn it off only if yours asks for that.',
  },
  {
    name: 'takeOver',
    label: 'Take over the files of a lost server',
    description:
      'Only after you restored its database here, and never while that server still runs: files deleted on one would be gone on both.',
  },
] as const

const KEY_FIELDS = [
  { name: 'accessKey', label: 'Access key', type: 'text' },
  { name: 'secretKey', label: 'Secret key', type: 'password' },
] as const

const noFill = {
  autoComplete: 'off',
  'data-1p-ignore': true,
  'data-lpignore': 'true',
  'data-bwignore': true,
}

const ConnectForm = ({ projectRef, canEdit, next }: SectionProps & { next: S3Place | null }) => {
  const { mutate, isPending } = useStorageLocationMutation(projectRef)
  const form = useForm<PlaceForm>({
    resolver: zodResolver(PlaceSchema),
    defaultValues: {
      endpoint: next?.endpoint ?? '',
      region: next?.region ?? '',
      bucket: next?.bucket ?? '',
      pathStyle: next?.pathStyle ?? true,
      takeOver: false,
      accessKey: next?.accessKey ?? '',
      secretKey: '',
    },
  })

  return (
    <Form_Shadcn_ {...form}>
      <form onSubmit={form.handleSubmit((values) => mutate({ action: 'check', ...values }))}>
        {PLACE_FIELDS.map(({ name, label, description, placeholder }) => (
          <CardContent key={name}>
            <FormField_Shadcn_
              control={form.control}
              name={name}
              render={({ field }) => (
                <FormItemLayout
                  layout="flex-row-reverse"
                  className={fieldLayout}
                  label={label}
                  description={description}
                >
                  <FormControl_Shadcn_>
                    <Input_Shadcn_
                      {...field}
                      {...noFill}
                      placeholder={placeholder}
                      disabled={!canEdit}
                    />
                  </FormControl_Shadcn_>
                </FormItemLayout>
              )}
            />
          </CardContent>
        ))}
        {SWITCHES.map(({ name, label, description }) => (
          <CardContent key={name}>
            <FormField_Shadcn_
              control={form.control}
              name={name}
              render={({ field }) => (
                <FormItemLayout layout="flex-row-reverse" label={label} description={description}>
                  <FormControl_Shadcn_>
                    <Switch
                      size="large"
                      checked={field.value}
                      onCheckedChange={field.onChange}
                      disabled={!canEdit}
                    />
                  </FormControl_Shadcn_>
                </FormItemLayout>
              )}
            />
          </CardContent>
        ))}
        {KEY_FIELDS.map(({ name, label, type }) => (
          <CardContent key={name}>
            <FormField_Shadcn_
              control={form.control}
              name={name}
              render={({ field }) => (
                <FormItemLayout layout="flex-row-reverse" className={fieldLayout} label={label}>
                  <FormControl_Shadcn_>
                    <Input_Shadcn_ {...field} {...noFill} type={type} disabled={!canEdit} />
                  </FormControl_Shadcn_>
                </FormItemLayout>
              )}
            />
          </CardContent>
        ))}
        <CardFooter className="justify-between gap-x-4">
          <p className="text-sm text-foreground-light">
            Checking stores and removes one small test file. Nothing is moved yet.
          </p>
          <Button type="primary" htmlType="submit" loading={isPending} disabled={!canEdit}>
            Check connection
          </Button>
        </CardFooter>
      </form>
    </Form_Shadcn_>
  )
}

const ReadyToMove = ({
  projectRef,
  canEdit,
  next,
  job,
}: SectionProps & { next: S3Place; job: StorageJob }) => {
  const [asking, setAsking] = useState(false)
  const { mutate, isPending } = useStorageLocationMutation(projectRef)
  const failed = job.state === 'failed'

  return (
    <>
      <CardContent className="space-y-3">
        <p className="text-sm text-foreground">
          {failed ? 'The files are still on this server.' : 'The connection works.'}
        </p>
        <p className="break-words text-sm text-foreground-light">
          {failed
            ? `Trying again goes on where the move to the bucket “${next.bucket}” stopped.`
            : describeMove(job.result, next)}
        </p>
      </CardContent>
      <CardFooter className="justify-end gap-x-2">
        <Button
          type="default"
          disabled={!canEdit || isPending}
          onClick={() => mutate({ action: 'forget' })}
        >
          {failed ? 'Give up' : 'Change details'}
        </Button>
        <Button type="primary" disabled={!canEdit || isPending} onClick={() => setAsking(true)}>
          {failed ? 'Try again' : 'Move files'}
        </Button>
      </CardFooter>
      <ConfirmationModal
        visible={asking}
        size="medium"
        title="Move files to the S3 bucket"
        confirmLabel="Move files"
        loading={isPending}
        onCancel={() => setAsking(false)}
        onConfirm={() => mutate({ action: 'move-to-s3' }, { onSuccess: () => setAsking(false) })}
      >
        <ul className="list-disc space-y-2 pl-4 text-sm text-foreground-light">
          <li>
            Storage works while files are copied. At the end uploads and downloads stop for a
            moment.
          </li>
          <li>Storage switches only after every file was found in the bucket.</li>
          <li>The files on this server stay there as a copy until you remove them.</li>
          <li>
            Backups made from then on do not hold the files. Ask your S3 service how it protects
            them.
          </li>
          <li>Uploads that were paused halfway have to start again.</li>
        </ul>
      </ConfirmationModal>
    </>
  )
}

const ChangeKey = ({ projectRef, onDone }: { projectRef?: string; onDone: () => void }) => {
  const { mutate, isPending } = useStorageLocationMutation(projectRef)
  const form = useForm<KeyForm>({
    resolver: zodResolver(KeySchema),
    defaultValues: { accessKey: '', secretKey: '' },
  })
  return (
    <Form_Shadcn_ {...form}>
      <form
        onSubmit={form.handleSubmit((values) =>
          mutate(
            { action: 'change-key', ...values },
            {
              onSuccess: () => {
                toast.success('Storage uses the new access key')
                onDone()
              },
            }
          )
        )}
      >
        {KEY_FIELDS.map(({ name, label, type }) => (
          <CardContent key={name}>
            <FormField_Shadcn_
              control={form.control}
              name={name}
              render={({ field }) => (
                <FormItemLayout
                  layout="flex-row-reverse"
                  className={fieldLayout}
                  label={`New ${label.toLowerCase()}`}
                >
                  <FormControl_Shadcn_>
                    <Input_Shadcn_ {...field} {...noFill} type={type} />
                  </FormControl_Shadcn_>
                </FormItemLayout>
              )}
            />
          </CardContent>
        ))}
        <CardFooter className="justify-end gap-x-2">
          <Button type="default" disabled={isPending} onClick={onDone}>
            Cancel
          </Button>
          <Button type="primary" htmlType="submit" loading={isPending}>
            Check and use
          </Button>
        </CardFooter>
      </form>
    </Form_Shadcn_>
  )
}

const OnS3 = ({ projectRef, canEdit, s3 }: SectionProps & { s3: S3Place }) => {
  const [asking, setAsking] = useState<'back' | 'clear'>()
  const [changingKey, setChangingKey] = useState(false)
  const { mutate, isPending } = useStorageLocationMutation(projectRef)

  const facts = [
    ['Bucket', s3.bucket],
    ['Address', s3.endpoint],
    ['Region', s3.region],
    ['Access key', s3.accessKey],
  ]
  if (changingKey) return <ChangeKey projectRef={projectRef} onDone={() => setChangingKey(false)} />

  return (
    <>
      <CardContent>
        <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-[8rem_1fr]">
          {facts.map(([name, value]) => (
            <div key={name} className="contents">
              <dt className="text-foreground-light">{name}</dt>
              <dd className="break-all text-foreground">{value}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
      <CardContent>
        <p className="text-sm text-foreground-light">
          Backups made now do not hold the files. Files you delete from now on may still be in the
          copy that the move left on this server.
        </p>
      </CardContent>
      <CardFooter className="flex-wrap justify-end gap-2">
        <Button type="default" disabled={!canEdit} onClick={() => setChangingKey(true)}>
          Change access key
        </Button>
        <Button type="default" disabled={!canEdit} onClick={() => setAsking('clear')}>
          Remove the copy on this server
        </Button>
        <Button type="default" disabled={!canEdit} onClick={() => setAsking('back')}>
          Move files back
        </Button>
      </CardFooter>
      <ConfirmationModal
        visible={asking === 'back'}
        size="medium"
        title="Move files back to this server"
        confirmLabel="Move files back"
        loading={isPending}
        onCancel={() => setAsking(undefined)}
        onConfirm={() => mutate({ action: 'move-here' }, { onSuccess: () => setAsking(undefined) })}
      >
        <ul className="list-disc space-y-2 pl-4 text-sm text-foreground-light">
          <li>This server needs enough free disk space for all files. That is checked first.</li>
          <li>Storage switches only after every file was found on this server.</li>
          <li>
            The files in the bucket stay there. Remove them at your S3 service if you want to.
          </li>
        </ul>
      </ConfirmationModal>
      <ConfirmationModal
        visible={asking === 'clear'}
        size="medium"
        variant="destructive"
        title="Remove the copy on this server"
        confirmLabel="Remove copy"
        loading={isPending}
        onCancel={() => setAsking(undefined)}
        onConfirm={() =>
          mutate({ action: 'remove-local-copy' }, { onSuccess: () => setAsking(undefined) })
        }
        alert={{
          base: { variant: 'destructive' },
          title: 'After this the S3 bucket holds the only copy',
          description:
            'If the bucket is lost, the files are lost. Backups from before the move keep the files they hold, and take up that space until they are removed. Files that were deleted since the move are removed here too. A file that the bucket should hold but does not is kept.',
        }}
      />
    </>
  )
}

const Working = ({ projectRef, canEdit, job }: SectionProps & { job: StorageJob }) => {
  const { mutate, isPending } = useStorageLocationMutation(projectRef)
  const progress = describeProgress(job)
  return (
    <CardContent className="space-y-3" aria-live="polite">
      <div className="flex items-center justify-between gap-x-4">
        <p className="text-sm text-foreground">{describeStep(job)}</p>
        {job.kind === 'move' && job.step === 'copy' && (
          <Button
            type="default"
            disabled={!canEdit}
            loading={isPending}
            onClick={() => mutate({ action: 'stop' })}
          >
            Stop
          </Button>
        )}
      </div>
      {progress && (
        <>
          <Progress value={progress.percent} aria-label="Progress of the move" />
          <p className="text-sm text-foreground-light">{progress.text}</p>
        </>
      )}
    </CardContent>
  )
}

/** Where Storage keeps the files: on this server or in an S3 bucket, and the move between them. */
export const FilesLocation = () => {
  const { ref: projectRef } = useParams()
  const { can: canRead, isLoading: isLoadingPermissions } = useAsyncCheckPermissions(
    PermissionAction.STORAGE_ADMIN_READ,
    '*'
  )
  const { can: canEdit } = useAsyncCheckPermissions(PermissionAction.STORAGE_ADMIN_WRITE, '*')
  const { data, error, isPending } = useStorageLocationQuery(projectRef, { enabled: canRead })
  const [connecting, setConnecting] = useState(false)

  const section = { projectRef, canEdit }

  const content = () => {
    if (!isLoadingPermissions && !canRead) {
      return <NoPermission resourceText="view where files are kept" />
    }
    if (error) return <AlertError error={error} subject="Failed to read where files are kept" />
    if (isPending) return <GenericSkeletonLoader />
    if (!data.available) {
      return (
        <Admonition type="default" title="Files are on this server" description={data.reason} />
      )
    }
    const { s3, next, job } = data
    const working = job.state === 'running'
    const result = describeResult(job, !!s3)
    const checked = next !== null && job.state === 'done' && job.kind === 'check'
    const stoppedMove = next !== null && job.state === 'failed' && job.kind === 'move'
    return (
      <div className="flex flex-col gap-y-4">
        {job.state === 'failed' && (
          <Admonition
            type="warning"
            title={FAILED_TITLES[job.kind ?? 'move']}
            description={job.error}
          />
        )}
        <Card>
          <CardContent className="flex items-center justify-between gap-x-4">
            <div className="space-y-1">
              <p className="text-sm text-foreground">{s3 ? 'S3 bucket' : 'This server'}</p>
              <p className="text-sm text-foreground-light">
                {result ??
                  (s3
                    ? 'New files go to the bucket, and files are read from there.'
                    : 'Files are in a volume on the disk of this server.')}
              </p>
            </div>
            <Badge variant="success">In use</Badge>
          </CardContent>
          {working ? (
            <Working {...section} job={job} />
          ) : s3 ? (
            <OnS3 {...section} s3={s3} />
          ) : checked || stoppedMove ? (
            <ReadyToMove {...section} next={next} job={job} />
          ) : connecting || next ? (
            <ConnectForm {...section} next={next} />
          ) : (
            <CardFooter className="justify-end">
              <Button type="default" disabled={!canEdit} onClick={() => setConnecting(true)}>
                Use an S3 bucket
              </Button>
            </CardFooter>
          )}
        </Card>
      </div>
    )
  }

  return (
    <PageContainer>
      <PageSection>
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>Where files are kept</PageSectionTitle>
            <PageSectionDescription>
              On this server, or in a bucket of an S3 service such as Amazon S3, Cloudflare R2 or
              your own MinIO. Your apps notice no difference.
            </PageSectionDescription>
          </PageSectionSummary>
        </PageSectionMeta>
        <PageSectionContent>{content()}</PageSectionContent>
      </PageSection>
    </PageContainer>
  )
}
