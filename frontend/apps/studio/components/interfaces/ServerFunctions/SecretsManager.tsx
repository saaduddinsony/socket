import { Eye, EyeOff, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  Card,
  CardContent,
  Input_Shadcn_,
  Label_Shadcn_,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { looksLikeEnvText, parseEnvText, secretNameProblem } from './ServerFunctions.utils'
import { ServiceNotice } from './ServiceNotice'
import { useFunctionSecretsQuery, useSecretsMutation } from '@/data/functions/functions-query'
import { BUILT_IN_VARIABLES } from '@/lib/api/self-hosted/functions/templates'
import { IS_PHP_EDITION } from '@/lib/edition'

const formatDate = (value: string) =>
  new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/**
 * Values every function of the project reads from Deno.env. A value can be replaced
 * or removed, never read back.
 */
export const SecretsManager = ({ projectRef }: { projectRef?: string }) => {
  const { data: secrets, error, isPending } = useFunctionSecretsQuery(projectRef)
  const { mutate, isPending: isSaving } = useSecretsMutation(projectRef)
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [visible, setVisible] = useState(false)
  const [removing, setRemoving] = useState<string | null>(null)

  const existing = (secrets ?? []).map((secret) => secret.name)
  const problem = name ? secretNameProblem(name) : null
  const replaces = existing.includes(name)

  const save = (list: { name: string; value: string }[], done: string) =>
    mutate(
      { action: 'set', secrets: list },
      {
        onSuccess: () => {
          toast.success(done)
          setName('')
          setValue('')
        },
        onError: (cause) => toast.error(cause.message),
      }
    )

  const onAdd = () => {
    const invalid = secretNameProblem(name)
    if (invalid) return toast.error(invalid)
    if (!value) return toast.error('Give the secret a value')
    save([{ name, value }], replaces ? `Replaced ${name}` : `Added ${name}`)
  }

  // A pasted .env file fills in every pair at once
  const onPaste = (event: React.ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData('text')
    if (!text.includes('\n') || !looksLikeEnvText(text)) return
    event.preventDefault()
    const { secrets: parsed, skipped } = parseEnvText(text)
    const usable = parsed.filter((item) => !secretNameProblem(item.name))
    const refused = parsed.length - usable.length + skipped.length
    if (usable.length === 0) return toast.error('None of the pasted lines can be used as a secret')
    save(
      usable,
      `Saved ${usable.length} secret${usable.length === 1 ? '' : 's'}` +
        (refused > 0 ? `, left out ${refused} line${refused === 1 ? '' : 's'}` : '')
    )
  }

  return (
    <div className="flex flex-col gap-6">
      <ServiceNotice projectRef={projectRef} />

      <Card>
        <CardContent className="flex flex-col gap-4">
          <div>
            <p className="text-sm text-foreground">Add or replace a secret</p>
            <p className="text-sm text-foreground-light">
              Every function of this project reads it with{' '}
              <code className="text-code-inline">Deno.env.get('NAME')</code>
              {IS_PHP_EDITION && (
                <>
                  , or in PHP with <code className="text-code-inline">$socket-&gt;env('NAME')</code>
                </>
              )}
              . Running functions pick up a change within a few seconds. Paste the contents of a
              .env file into the name field to add several at once.
            </p>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <div className="flex flex-col gap-2">
              <Label_Shadcn_ htmlFor="secret-name">Name</Label_Shadcn_>
              <Input_Shadcn_
                id="secret-name"
                className="font-mono"
                autoComplete="off"
                spellCheck={false}
                placeholder="STRIPE_SECRET_KEY"
                value={name}
                onPaste={onPaste}
                onChange={(event) => setName(event.target.value.trim())}
              />
              {(problem || replaces) && (
                <p
                  className={problem ? 'text-xs text-destructive' : 'text-xs text-foreground-light'}
                >
                  {problem ?? 'There is a secret with this name. Saving replaces its value.'}
                </p>
              )}
            </div>
            <div className="flex flex-col gap-2">
              <Label_Shadcn_ htmlFor="secret-value">Value</Label_Shadcn_>
              <div className="flex gap-2">
                <Input_Shadcn_
                  id="secret-value"
                  className="font-mono"
                  type={visible ? 'text' : 'password'}
                  autoComplete="new-password"
                  spellCheck={false}
                  value={value}
                  onChange={(event) => setValue(event.target.value)}
                  onKeyDown={(event) => event.key === 'Enter' && onAdd()}
                />
                <Button
                  type="default"
                  className="px-2"
                  icon={visible ? <EyeOff size={14} /> : <Eye size={14} />}
                  aria-label={visible ? 'Hide the value' : 'Show the value'}
                  onClick={() => setVisible((current) => !current)}
                />
              </div>
            </div>
          </div>
          <div>
            <Button
              type="primary"
              icon={<Plus size={14} />}
              onClick={onAdd}
              loading={isSaving}
              disabled={!name || !value || !!problem}
            >
              {replaces ? 'Replace secret' : 'Add secret'}
            </Button>
          </div>
        </CardContent>
      </Card>

      {error ? (
        <Admonition
          type="warning"
          title="The secrets could not be read"
          description={error.message}
        />
      ) : isPending ? (
        <GenericSkeletonLoader />
      ) : (
        <Card className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Value</TableHead>
                <TableHead>Changed</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {(secrets ?? []).map((secret) => (
                <TableRow key={secret.name}>
                  <TableCell>
                    <code className="text-xs text-foreground">{secret.name}</code>
                  </TableCell>
                  <TableCell className="text-foreground-lighter">Hidden</TableCell>
                  <TableCell className="text-foreground-light whitespace-nowrap">
                    {formatDate(secret.updated_at)}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      type="text"
                      className="px-1"
                      icon={<Trash2 size={14} />}
                      aria-label={`Delete ${secret.name}`}
                      onClick={() => setRemoving(secret.name)}
                    />
                  </TableCell>
                </TableRow>
              ))}
              {BUILT_IN_VARIABLES.map((variable) => (
                <TableRow key={variable.name}>
                  <TableCell>
                    <code className="text-xs text-foreground-light">{variable.name}</code>
                  </TableCell>
                  <TableCell className="text-foreground-lighter" colSpan={2}>
                    {variable.description}
                  </TableCell>
                  <TableCell className="text-right text-xs text-foreground-lighter whitespace-nowrap">
                    Set by Socket
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      <p className="text-xs text-foreground-lighter">
        Functions do not get the database password. To connect to Postgres directly from a function,
        add a connection string of a database user you made for it as a secret.
      </p>

      <ConfirmationModal
        visible={removing !== null}
        variant="destructive"
        title={`Delete ${removing}?`}
        confirmLabel="Delete secret"
        loading={isSaving}
        onCancel={() => setRemoving(null)}
        onConfirm={() =>
          removing &&
          mutate(
            { action: 'delete', names: [removing] },
            {
              onSuccess: () => {
                toast.success(`Deleted ${removing}`)
                setRemoving(null)
              },
              onError: (cause) => toast.error(cause.message),
            }
          )
        }
      >
        <p className="text-sm text-foreground-light">
          Functions that read it get nothing from the next request on.
        </p>
      </ConfirmationModal>
    </div>
  )
}
