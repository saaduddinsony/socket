import { Check, Copy, Eye, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  CardContent,
  copyToClipboard,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogSectionSeparator,
  DialogTitle,
  Input_Shadcn_,
  Label_Shadcn_,
} from 'ui'

import {
  fetchBackupKey,
  useDisableOffsiteMutation,
  useRefreshOffsiteMutation,
  useSaveOffsiteMutation,
} from '@/data/database/self-hosted-backups-query'
import type { OffsiteStatus } from '@/lib/api/self-hosted/backups'
import { IS_PHP_EDITION } from '@/lib/edition'

const FIELDS = [
  ['endpoint', 'Endpoint', 'https://s3.eu-central-1.amazonaws.com'],
  ['region', 'Region', 'us-east-1'],
  ['bucket', 'Bucket', 'my-socket-backups'],
  ['prefix', 'Folder in the bucket (optional)', 'socket'],
  ['accessKeyId', 'Access key ID', ''],
  ['secretAccessKey', 'Secret access key', ''],
] as const
type Field = (typeof FIELDS)[number][0] | 'backupKey'

const KeyDialog = ({
  backupKey,
  isNew,
  onClose,
}: {
  backupKey: string | null
  isNew: boolean
  onClose: () => void
}) => {
  const [copied, setCopied] = useState(false)
  return (
    <Dialog open={!!backupKey} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="medium">
        <DialogHeader>
          <DialogTitle>{isNew ? 'Save your backup key' : 'Your backup key'}</DialogTitle>
          <DialogDescription>
            Backups are encrypted with this key before they leave the server. Without it nobody can
            read them, and that includes you.
          </DialogDescription>
        </DialogHeader>
        <DialogSectionSeparator />
        <DialogSection className="flex flex-col gap-3 text-sm text-foreground-light">
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 break-all rounded-md border bg-surface-100 p-3 font-mono text-xs text-foreground">
              {backupKey}
            </code>
            <Button
              type="default"
              icon={copied ? <Check /> : <Copy />}
              onClick={() =>
                backupKey &&
                copyToClipboard(backupKey, () => {
                  setCopied(true)
                  setTimeout(() => setCopied(false), 2000)
                })
              }
            >
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
          <p className="m-0">
            Keep it somewhere that is not this server, such as a password manager. To restore on
            another server you enter this key there, together with the storage details.
          </p>
        </DialogSection>
        <DialogFooter>
          <Button type="primary" onClick={onClose}>
            {isNew ? 'I saved the key' : 'Close'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Where copies of every backup go, so that losing the server does not lose the backups too. */
export const OffsiteStorage = ({
  projectRef,
  offsite,
}: {
  projectRef: string
  offsite: OffsiteStatus
}) => {
  const [editing, setEditing] = useState(false)
  const [hasOtherKey, setHasOtherKey] = useState(false)
  const [values, setValues] = useState<Partial<Record<Field, string>>>({})
  const [shownKey, setShownKey] = useState<{ key: string; isNew: boolean } | null>(null)
  const { mutate: save, isPending: isSaving } = useSaveOffsiteMutation(projectRef)
  const { mutate: disable, isPending: isDisabling } = useDisableOffsiteMutation(projectRef)
  const { mutate: refresh, isPending: isRefreshing } = useRefreshOffsiteMutation(projectRef)

  const valueOf = (field: Field) =>
    values[field] ??
    (field === 'secretAccessKey' || field === 'backupKey' ? '' : (offsite[field] ?? ''))
  const startEditing = () => {
    setValues({})
    setHasOtherKey(false)
    setEditing(true)
  }

  const submit = () =>
    save(
      {
        endpoint: valueOf('endpoint'),
        region: valueOf('region'),
        bucket: valueOf('bucket'),
        prefix: valueOf('prefix'),
        accessKeyId: valueOf('accessKeyId'),
        secretAccessKey: valueOf('secretAccessKey') || undefined,
        backupKey: hasOtherKey ? valueOf('backupKey') || undefined : undefined,
      },
      {
        onSuccess: (result) => {
          setEditing(false)
          if (result.newKey) setShownKey({ key: result.newKey, isNew: true })
          else
            toast.success('The off-server storage answered. Backups are copied there from now on.')
        },
        onError: (error) => toast.error(error.message),
      }
    )

  return (
    <div className="flex flex-col gap-3">
      <div>
        <h2 className="text-base text-foreground m-0">Copies off this server</h2>
        <p className="text-sm text-foreground-light mt-1 m-0 max-w-2xl">
          Every backup is encrypted on this server and copied to a storage you choose: any
          S3-compatible one, such as Amazon S3, Cloudflare R2, Backblaze B2, Wasabi or MinIO.{' '}
          {IS_PHP_EDITION
            ? 'Each project has its own details and backup key here.'
            : 'One storage serves all projects of this server.'}
        </p>
      </div>

      {!editing && (
        <Card>
          <CardContent className="flex flex-wrap items-center justify-between gap-4">
            {offsite.configured ? (
              <div className="min-w-0 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-foreground break-all">
                    {offsite.bucket}
                    {offsite.prefix ? `/${offsite.prefix}` : ''}
                  </span>
                  <Badge variant={offsite.enabled ? 'success' : 'default'}>
                    {offsite.enabled ? 'On' : 'Off'}
                  </Badge>
                </div>
                <p className="text-foreground-light m-0 mt-1">
                  <span className="break-all">{offsite.endpoint}</span> · scheduled copies are kept
                  for {offsite.retentionDays} days
                </p>
              </div>
            ) : (
              <p className="text-sm text-foreground-light m-0">
                Not set up. Backups are only on this server, so losing the server loses them too.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {offsite.enabled && (
                <>
                  <Button
                    type="default"
                    icon={<RefreshCw />}
                    loading={isRefreshing}
                    onClick={() =>
                      refresh(undefined, {
                        onSuccess: () => toast.success('The list was read again from the storage.'),
                        onError: (error) => toast.error(error.message),
                      })
                    }
                  >
                    Read again
                  </Button>
                  <Button
                    type="default"
                    icon={<Eye />}
                    onClick={() =>
                      fetchBackupKey(projectRef).then(
                        (key) => key && setShownKey({ key, isNew: false }),
                        (error) => toast.error(error.message)
                      )
                    }
                  >
                    Show backup key
                  </Button>
                </>
              )}
              <Button type={offsite.configured ? 'default' : 'primary'} onClick={startEditing}>
                {offsite.configured ? 'Change' : 'Set up'}
              </Button>
              {offsite.enabled && (
                <Button
                  type="default"
                  loading={isDisabling}
                  onClick={() =>
                    disable(undefined, {
                      onSuccess: () =>
                        toast.success('Copying is off. What the storage holds stays there.'),
                      onError: (error) => toast.error(error.message),
                    })
                  }
                >
                  Turn off
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {editing && (
        <Card>
          <CardContent className="flex flex-col gap-4">
            <div className="grid gap-4 md:grid-cols-2">
              {FIELDS.map(([field, label, placeholder]) => (
                <div key={field} className="flex flex-col gap-2">
                  <Label_Shadcn_ htmlFor={`offsite-${field}`}>{label}</Label_Shadcn_>
                  <Input_Shadcn_
                    id={`offsite-${field}`}
                    autoComplete="off"
                    type={field === 'secretAccessKey' ? 'password' : 'text'}
                    placeholder={
                      field === 'secretAccessKey' && offsite.configured
                        ? 'Leave empty to keep the saved one'
                        : placeholder
                    }
                    value={valueOf(field)}
                    onChange={(event) => setValues({ ...values, [field]: event.target.value })}
                  />
                </div>
              ))}
            </div>
            {hasOtherKey ? (
              <div className="flex flex-col gap-2">
                <Label_Shadcn_ htmlFor="offsite-backupKey">
                  Backup key of the server that wrote the backups
                </Label_Shadcn_>
                <Input_Shadcn_
                  id="offsite-backupKey"
                  autoComplete="off"
                  placeholder="sbk1_..."
                  value={valueOf('backupKey')}
                  onChange={(event) => setValues({ ...values, backupKey: event.target.value })}
                />
                <p className="text-xs text-foreground-light m-0">
                  This server then reads those backups and writes its own with the same key.
                </p>
              </div>
            ) : (
              <button
                type="button"
                className="self-start text-sm text-foreground-light underline underline-offset-4 hover:text-foreground"
                onClick={() => setHasOtherKey(true)}
              >
                Restoring from another server? Enter its backup key
              </button>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="default" disabled={isSaving} onClick={() => setEditing(false)}>
                Cancel
              </Button>
              <Button type="primary" loading={isSaving} onClick={submit}>
                Test and save
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <KeyDialog
        backupKey={shownKey?.key ?? null}
        isNew={!!shownKey?.isNew}
        onClose={() => setShownKey(null)}
      />
    </div>
  )
}
