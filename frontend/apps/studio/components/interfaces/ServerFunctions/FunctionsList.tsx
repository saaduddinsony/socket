import { Clock, Plus, SquareFunction } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  cn,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogTitle,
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
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { formatDuration, slugFromName, slugProblem } from './ServerFunctions.utils'
import { PhpFunctionsSwitch, useIsOwner } from './PhpFunctions'
import { ServiceNotice } from './ServiceNotice'
import CopyButton from '@/components/ui/CopyButton'
import {
  useCreateFunctionMutation,
  useFunctionsQuery,
  useFunctionsStatusQuery,
} from '@/data/functions/functions-query'
import { FUNCTION_TEMPLATES } from '@/lib/api/self-hosted/functions/templates'
import { PHP_FUNCTION_TEMPLATES } from '@/lib/api/self-hosted/functions/templates-php'
import { IS_PHP_EDITION } from '@/lib/edition'

const formatDate = (value: string) =>
  new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

export const NewFunctionDialog = ({
  projectRef,
  taken,
  open,
  onOpenChange,
}: {
  projectRef?: string
  taken: string[]
  open: boolean
  onOpenChange: (open: boolean) => void
}) => {
  const router = useRouter()
  const [slug, setSlug] = useState('')
  const [template, setTemplate] = useState(FUNCTION_TEMPLATES[0].id)
  const { data: status } = useFunctionsStatusQuery(projectRef)
  // What runs on this host comes first, until somebody chooses
  const [chosenLanguage, setLanguage] = useState<'php' | 'typescript'>()
  const isOwner = useIsOwner()
  const language =
    !IS_PHP_EDITION || !isOwner
      ? 'typescript'
      : (chosenLanguage ?? (status?.typescript ? 'typescript' : 'php'))
  const templates = language === 'php' ? PHP_FUNCTION_TEMPLATES : FUNCTION_TEMPLATES
  const { mutate: create, isPending } = useCreateFunctionMutation(projectRef)

  const problem = slug ? slugProblem(slug, taken) : null

  const onCreate = () => {
    const invalid = slugProblem(slug, taken)
    if (invalid) return toast.error(invalid)
    const chosen = templates.find((item) => item.id === template) ?? templates[0]
    create(
      {
        slug,
        // A webhook is called by a service that has no key of the project
        verify_jwt: chosen.id !== 'webhook',
        ...(language === 'php'
          ? { entrypoint: 'index.php', files: { 'index.php': chosen.code } }
          : { files: { 'index.ts': chosen.code } }),
      },
      {
        onSuccess: (fn) => {
          toast.success(`Created ${fn.slug}`)
          onOpenChange(false)
          setSlug('')
          router.push(`/project/${projectRef}/functions/${fn.slug}`)
        },
        onError: (error) => toast.error(error.message),
      }
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="medium">
        <DialogHeader>
          <DialogTitle>New function</DialogTitle>
        </DialogHeader>
        <DialogSection className="flex flex-col gap-5">
          <div className="flex flex-col gap-2">
            <Label_Shadcn_ htmlFor="function-name">Name</Label_Shadcn_>
            <Input_Shadcn_
              id="function-name"
              autoFocus
              autoComplete="off"
              placeholder="send-welcome-email"
              value={slug}
              onChange={(event) => setSlug(slugFromName(event.target.value))}
              onKeyDown={(event) => event.key === 'Enter' && onCreate()}
            />
            <p className={cn('text-xs', problem ? 'text-destructive' : 'text-foreground-lighter')}>
              {problem ?? 'It becomes part of the address: /functions/v1/' + (slug || 'name')}
            </p>
          </div>
          {IS_PHP_EDITION && (
            <div className="flex flex-col gap-2">
              <Label_Shadcn_>Language</Label_Shadcn_>
              <div className="flex gap-2" role="radiogroup" aria-label="Language">
                {(isOwner ? (['php', 'typescript'] as const) : (['typescript'] as const)).map(
                  (item) => (
                    <Button
                      key={item}
                      type={language === item ? 'primary' : 'default'}
                      role="radio"
                      aria-checked={language === item}
                      onClick={() => setLanguage(item)}
                    >
                      {item === 'php' ? 'PHP' : 'TypeScript'}
                    </Button>
                  )
                )}
              </div>
              {!isOwner && (
                <p className="text-xs text-foreground-lighter">
                  Only owners write functions in PHP, because those can read everything this
                  installation holds.
                </p>
              )}
              {status?.[language] === false && (
                <p className="text-xs text-foreground-lighter">
                  {language === 'php'
                    ? 'It is saved, and runs once functions in PHP are switched on.'
                    : 'It is saved, and does not run here: TypeScript needs Deno 2.9 or later on this server.'}
                </p>
              )}
            </div>
          )}
          <div className="flex flex-col gap-2">
            <Label_Shadcn_>Start from</Label_Shadcn_>
            <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Start from">
              {templates.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={template === item.id}
                  onClick={() => setTemplate(item.id)}
                  className={cn(
                    'rounded-2xl border px-4 py-3 text-left transition-colors',
                    template === item.id
                      ? 'border-foreground bg-surface-200'
                      : 'border-default hover:border-strong'
                  )}
                >
                  <p className="text-sm text-foreground">{item.label}</p>
                  <p className="text-xs text-foreground-light mt-0.5">{item.description}</p>
                </button>
              ))}
            </div>
          </div>
        </DialogSection>
        <DialogFooter>
          <Button type="default" onClick={() => onOpenChange(false)} disabled={isPending}>
            Cancel
          </Button>
          <Button
            type="primary"
            onClick={onCreate}
            loading={isPending}
            disabled={!slug || !!problem}
          >
            Create function
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export const FunctionsList = ({ projectRef }: { projectRef?: string }) => {
  const { data: functions, error, isPending } = useFunctionsQuery(projectRef)
  const { data: status } = useFunctionsStatusQuery(projectRef)
  const [creating, setCreating] = useState(false)

  if (isPending) return <GenericSkeletonLoader />
  if (error) {
    return (
      <Admonition
        type="warning"
        title="The functions could not be read"
        description={error.message}
      />
    )
  }

  const list = functions ?? []
  const base = status?.url ?? ''

  return (
    <div className="flex flex-col gap-6">
      {IS_PHP_EDITION ? (
        <PhpFunctionsSwitch projectRef={projectRef} />
      ) : (
        <ServiceNotice projectRef={projectRef} />
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-foreground-light">
          {list.length === 0
            ? 'No functions yet'
            : `${list.length} function${list.length === 1 ? '' : 's'}`}
        </p>
        <Button type="primary" icon={<Plus size={14} />} onClick={() => setCreating(true)}>
          New function
        </Button>
      </div>

      {list.length === 0 ? (
        <Card className="flex flex-col items-center gap-3 px-6 py-16 text-center">
          <SquareFunction size={20} className="text-foreground-lighter" />
          <p className="text-sm text-foreground">Run your own code on this server</p>
          <p className="text-sm text-foreground-light max-w-md">
            A function is {IS_PHP_EDITION ? 'PHP or TypeScript' : 'TypeScript'} that answers
            requests at an address of its own: a webhook, a payment step, a scheduled job. Write it
            here, set its secrets, and read its logs.
          </p>
          <Button type="default" icon={<Plus size={14} />} onClick={() => setCreating(true)}>
            Write the first one
          </Button>
        </Card>
      ) : (
        <Card className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Address</TableHead>
                <TableHead className="text-right">Requests, 24 h</TableHead>
                <TableHead className="text-right">Errors</TableHead>
                <TableHead className="text-right">Average</TableHead>
                <TableHead>Deployed</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.map((fn) => (
                <TableRow key={fn.slug}>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        href={`/project/${projectRef}/functions/${fn.slug}`}
                        className="text-foreground hover:underline"
                      >
                        {fn.name}
                      </Link>
                      {!fn.verify_jwt && <Badge variant="warning">Public</Badge>}
                      {fn.schedules > 0 && (
                        <Badge className="gap-1">
                          <Clock size={10} /> {fn.schedules}
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      <code className="text-xs text-foreground-light truncate max-w-[280px]">
                        {base ? `${base}/${fn.slug}` : `/functions/v1/${fn.slug}`}
                      </code>
                      {base && (
                        <CopyButton iconOnly type="text" size="tiny" text={`${base}/${fn.slug}`} />
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {fn.stats?.requests ?? 0}
                  </TableCell>
                  <TableCell
                    className={cn(
                      'text-right tabular-nums',
                      fn.stats?.errors && 'text-destructive'
                    )}
                  >
                    {fn.stats?.errors ?? 0}
                  </TableCell>
                  <TableCell className="text-right tabular-nums text-foreground-light">
                    {formatDuration(fn.stats?.average_ms) || 'No calls'}
                  </TableCell>
                  <TableCell className="text-foreground-light whitespace-nowrap">
                    v{fn.version}, {formatDate(fn.updated_at)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      <NewFunctionDialog
        projectRef={projectRef}
        taken={list.map((fn) => fn.slug)}
        open={creating}
        onOpenChange={setCreating}
      />
    </div>
  )
}
