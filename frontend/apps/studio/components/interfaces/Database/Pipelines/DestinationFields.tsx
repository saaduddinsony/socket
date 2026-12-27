import { useId, useState, type ReactNode } from 'react'
import {
  Button,
  Input_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
  TextArea_Shadcn_,
} from 'ui'

import type { PipelineDraft } from './Pipelines.utils'

export const Field = ({
  label,
  hint,
  className,
  children,
}: {
  label: string
  hint?: ReactNode
  className?: string
  children: (props: { id: string; 'aria-describedby'?: string }) => ReactNode
}) => {
  const id = useId()
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-1.5 block text-sm text-foreground">
        {label}
      </label>
      {children({ id, ...(hint ? { 'aria-describedby': `${id}-hint` } : {}) })}
      {hint && (
        <p id={`${id}-hint`} className="mt-1.5 text-xs text-foreground-lighter">
          {hint}
        </p>
      )}
    </div>
  )
}

type Props = {
  draft: PipelineDraft
  /** Secret fields the server has already */
  saved: string[]
  /** A pipeline that exists keeps its destination. Only how to sign in can change. */
  isFixed: boolean
  onChange: (name: string, value: string | undefined) => void
}

export const DestinationFields = ({ draft, saved, isFixed, onChange }: Props) => {
  const { kind, fields } = draft

  const text = (
    name: string,
    label: string,
    {
      hint,
      placeholder,
      className,
      fixed = false,
    }: { hint?: ReactNode; placeholder?: string; className?: string; fixed?: boolean } = {}
  ) => (
    <Field label={label} hint={hint} className={className}>
      {(props) => (
        <Input_Shadcn_
          {...props}
          value={fields[name] ?? ''}
          placeholder={placeholder}
          disabled={fixed && isFixed}
          autoComplete="off"
          spellCheck={false}
          inputMode={name === 'port' ? 'numeric' : undefined}
          onChange={(event) => onChange(name, event.target.value)}
        />
      )}
    </Field>
  )

  const secret = (name: string, label: string, hint?: ReactNode, isLong = false) => (
    <SecretField
      key={`${kind}-${name}`}
      label={label}
      hint={hint}
      isLong={isLong}
      isSaved={saved.includes(name)}
      value={fields[name]}
      onChange={(value) => onChange(name, value)}
    />
  )

  if (kind === 'postgres') {
    return (
      <div className="grid gap-4 sm:grid-cols-6">
        {text('host', 'Host', {
          placeholder: 'db.example.com',
          className: 'sm:col-span-4',
          fixed: true,
        })}
        {text('port', 'Port', { className: 'sm:col-span-2', fixed: true })}
        {text('database', 'Database', { className: 'sm:col-span-3', fixed: true })}
        {text('schema', 'Schema', {
          hint: 'The tables are made in it',
          className: 'sm:col-span-3',
          fixed: true,
        })}
        {text('user', 'User', { className: 'sm:col-span-3' })}
        <div className="sm:col-span-3">{secret('password', 'Password')}</div>
        <Field label="Encryption" className="sm:col-span-6">
          {(props) => (
            <Select_Shadcn_ value={fields.ssl} onValueChange={(value) => onChange('ssl', value)}>
              <SelectTrigger_Shadcn_ {...props}>
                <SelectValue_Shadcn_ />
              </SelectTrigger_Shadcn_>
              <SelectContent_Shadcn_>
                <SelectItem_Shadcn_ value="verify">
                  Encrypted, certificate checked
                </SelectItem_Shadcn_>
                <SelectItem_Shadcn_ value="require">
                  Encrypted, certificate not checked
                </SelectItem_Shadcn_>
                <SelectItem_Shadcn_ value="disable">
                  Not encrypted, for a private network only
                </SelectItem_Shadcn_>
              </SelectContent_Shadcn_>
            </Select_Shadcn_>
          )}
        </Field>
      </div>
    )
  }

  if (kind === 'clickhouse') {
    return (
      <div className="grid gap-4 sm:grid-cols-6">
        {text('url', 'Address of the HTTP interface', {
          placeholder: 'https://clickhouse.example.com:8443',
          className: 'sm:col-span-6',
          fixed: true,
        })}
        {text('database', 'Database', { className: 'sm:col-span-6', fixed: true })}
        {text('user', 'User', { className: 'sm:col-span-3' })}
        <div className="sm:col-span-3">{secret('password', 'Password')}</div>
      </div>
    )
  }

  return (
    <div className="grid gap-4">
      {text('url', 'Address', {
        placeholder: 'https://example.com/changes',
        hint: 'Gets a POST request with up to 500 changes at a time, as JSON. Any answer other than 2xx is sent again.',
        fixed: true,
      })}
      {secret(
        'signing_secret',
        'Signing secret (optional)',
        'Each request is signed with it in the header X-Socket-Signature, so that the receiver can tell it came from here.'
      )}
      {secret(
        'headers',
        'Extra headers (optional)',
        'One per line, like Authorization: Bearer …',
        true
      )}
    </div>
  )
}

/** A secret never comes back from the server. This says that there is one, and lets it be replaced. */
const SecretField = ({
  label,
  hint,
  isLong,
  isSaved,
  value,
  onChange,
}: {
  label: string
  hint?: ReactNode
  isLong: boolean
  isSaved: boolean
  value: string | undefined
  onChange: (value: string | undefined) => void
}) => {
  const [isReplacing, setIsReplacing] = useState(false)
  if (isSaved && !isReplacing) {
    return (
      <Field label={label}>
        {(props) => (
          <div className="flex h-9 items-center justify-between gap-3 rounded-md border border-control px-3 text-sm text-foreground-lighter">
            Saved
            <Button
              {...props}
              type="text"
              size="tiny"
              onClick={() => {
                setIsReplacing(true)
                onChange('')
              }}
            >
              Replace
            </Button>
          </div>
        )}
      </Field>
    )
  }
  return (
    <Field label={label} hint={hint}>
      {(props) =>
        isLong ? (
          <TextArea_Shadcn_
            {...props}
            rows={3}
            value={value ?? ''}
            spellCheck={false}
            className="font-mono text-xs"
            onChange={(event) => onChange(event.target.value)}
          />
        ) : (
          <Input_Shadcn_
            {...props}
            type="password"
            value={value ?? ''}
            autoComplete="new-password"
            onChange={(event) => onChange(event.target.value)}
          />
        )
      }
    </Field>
  )
}
