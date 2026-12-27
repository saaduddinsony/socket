import { Play } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  CardContent,
  Input_Shadcn_,
  Label_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
  TextArea_Shadcn_,
} from 'ui'

import { formatDuration, statusVariant } from './ServerFunctions.utils'
import {
  useInvokeFunctionMutation,
  type FunctionDetail,
  type InvokeRequest,
} from '@/data/functions/functions-query'

const METHODS = ['POST', 'GET', 'PUT', 'PATCH', 'DELETE']
const KEYS: { value: InvokeRequest['key']; label: string }[] = [
  { value: 'anon', label: 'Anon key, like a visitor' },
  { value: 'service', label: 'Service key' },
  { value: 'none', label: 'No key' },
]

const pretty = (text: string) => {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

/** Sends one request to the function, through the gateway like any client, and shows the answer */
export const FunctionTest = ({ projectRef, fn }: { projectRef?: string; fn: FunctionDetail }) => {
  const [method, setMethod] = useState('POST')
  const [path, setPath] = useState('')
  const [key, setKey] = useState<InvokeRequest['key']>('anon')
  const [body, setBody] = useState('{\n  "name": "Socket"\n}')
  const {
    mutate: invoke,
    data: result,
    isPending,
    reset,
  } = useInvokeFunctionMutation(projectRef, fn.slug)

  const hasBody = method !== 'GET'

  const onSend = () => {
    if (path && !path.startsWith('/')) return toast.error('Start the path with "/"')
    reset()
    invoke(
      { method, path: path || undefined, key, body: hasBody ? body : undefined },
      { onError: (error) => toast.error(error.message) }
    )
  }

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-wrap gap-3">
            <div className="flex flex-col gap-2">
              <Label_Shadcn_ htmlFor="test-method">Method</Label_Shadcn_>
              <Select_Shadcn_ value={method} onValueChange={setMethod}>
                <SelectTrigger_Shadcn_ id="test-method" className="w-28">
                  <SelectValue_Shadcn_ />
                </SelectTrigger_Shadcn_>
                <SelectContent_Shadcn_>
                  {METHODS.map((item) => (
                    <SelectItem_Shadcn_ key={item} value={item}>
                      {item}
                    </SelectItem_Shadcn_>
                  ))}
                </SelectContent_Shadcn_>
              </Select_Shadcn_>
            </div>
            <div className="flex min-w-[180px] flex-1 flex-col gap-2">
              <Label_Shadcn_ htmlFor="test-path">Path after the name, optional</Label_Shadcn_>
              <Input_Shadcn_
                id="test-path"
                placeholder="/orders?limit=5"
                value={path}
                onChange={(event) => setPath(event.target.value.trim())}
              />
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <Label_Shadcn_ htmlFor="test-key">Call it with</Label_Shadcn_>
            <Select_Shadcn_
              value={key}
              onValueChange={(value) => setKey(value as InvokeRequest['key'])}
            >
              <SelectTrigger_Shadcn_ id="test-key">
                <SelectValue_Shadcn_ />
              </SelectTrigger_Shadcn_>
              <SelectContent_Shadcn_>
                {KEYS.map((item) => (
                  <SelectItem_Shadcn_ key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem_Shadcn_>
                ))}
              </SelectContent_Shadcn_>
            </Select_Shadcn_>
            {key === 'none' && fn.verify_jwt && (
              <p className="text-xs text-foreground-lighter">
                This function requires a token, so a call without a key is refused with 401.
              </p>
            )}
          </div>
          {hasBody && (
            <div className="flex flex-col gap-2">
              <Label_Shadcn_ htmlFor="test-body">Body</Label_Shadcn_>
              <TextArea_Shadcn_
                id="test-body"
                rows={8}
                spellCheck={false}
                className="font-mono text-xs"
                value={body}
                onChange={(event) => setBody(event.target.value)}
              />
            </div>
          )}
          <div>
            <Button type="primary" icon={<Play size={14} />} onClick={onSend} loading={isPending}>
              Send request
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="flex h-full flex-col gap-3">
          {!result ? (
            <p className="text-sm text-foreground-light">
              {isPending
                ? 'Waiting for the function to answer'
                : 'The answer appears here. The request also shows up in the logs.'}
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={statusVariant(result.status)}>Status {result.status}</Badge>
                <span className="text-xs text-foreground-light">
                  {formatDuration(result.duration_ms)}
                </span>
                {result.headers['content-type'] && (
                  <span className="text-xs text-foreground-lighter">
                    {result.headers['content-type']}
                  </span>
                )}
              </div>
              <pre className="max-h-[420px] flex-1 overflow-auto rounded-2xl border border-default bg-surface-200 p-4 text-xs text-foreground whitespace-pre-wrap break-words">
                {pretty(result.body) || 'The answer has no body'}
              </pre>
              {result.truncated && (
                <p className="text-xs text-foreground-lighter">
                  Only the first 256 KB of the answer are shown.
                </p>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
