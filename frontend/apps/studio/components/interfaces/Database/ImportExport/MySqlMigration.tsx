import { CheckCircle2, Play, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button, cn, Input } from 'ui'

type Source = { host: string; port: string; user: string; password: string; database: string }

type Result =
  | { success: true; message: string; notes: string[] }
  | { success: false; error: string }

const EMPTY: Source = { host: '', port: '3306', user: '', password: '', database: '' }

const FIELDS: { key: keyof Source; label: string; placeholder: string; secret?: boolean }[] = [
  { key: 'host', label: 'Host', placeholder: 'mysql.example.com' },
  { key: 'port', label: 'Port', placeholder: '3306' },
  { key: 'database', label: 'Database', placeholder: 'shop' },
  { key: 'user', label: 'User', placeholder: 'readonly_user' },
  { key: 'password', label: 'Password', placeholder: '', secret: true },
]

/** Copies a MySQL or MariaDB database into this project. */
export const MySqlMigration = ({ projectRef }: { projectRef: string }) => {
  const [source, setSource] = useState<Source>(EMPTY)
  const [targetSchema, setTargetSchema] = useState('public')
  const [running, setRunning] = useState<'test-connection' | 'start-migration' | null>(null)
  const [tested, setTested] = useState<Result | null>(null)
  const [migrated, setMigrated] = useState<Result | null>(null)

  const isComplete = Boolean(source.host && source.user && source.database && targetSchema)

  const update = (key: keyof Source, value: string) => {
    setSource((current) => ({ ...current, [key]: value }))
    // A test says nothing about a source that changed afterwards
    setTested(null)
  }

  const send = async (action: 'test-connection' | 'start-migration'): Promise<Result> => {
    try {
      const res = await fetch(`/api/platform/database/${projectRef}/migrate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, sourceType: 'mysql', mysqlConfig: source, targetSchema }),
      })
      const data = await res.json()
      if (!res.ok || !data.success) {
        return { success: false, error: data.error?.message || 'The request failed' }
      }
      const message =
        action === 'start-migration'
          ? data.message
          : `Connected to ${data.version}. Found ${data.tableCount} tables with about ${Number(data.estimatedRows).toLocaleString('en-US')} rows in "${data.database}".`
      return { success: true, message, notes: data.notes ?? [] }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Network error' }
    }
  }

  const handleTest = async () => {
    setRunning('test-connection')
    setMigrated(null)
    const result = await send('test-connection')
    setTested(result)
    setRunning(null)
    if (!result.success) toast.error(result.error)
  }

  const handleMigrate = async () => {
    setRunning('start-migration')
    const result = await send('start-migration')
    setMigrated(result)
    setRunning(null)
    if (result.success) toast.success('Migration completed')
    else toast.error(result.error)
  }

  const shown = migrated ?? tested

  return (
    <div className="flex flex-col gap-6 max-w-2xl rounded-2xl border border-default bg-surface-100 p-6 shadow-xs">
      <div>
        <h3 className="text-base font-semibold text-foreground m-0">
          Direct migration from MySQL or MariaDB
        </h3>
        <p className="text-xs text-foreground-lighter mt-1">
          Copies every table with all rows, primary keys, indexes and foreign keys, and converts the
          column types to Postgres. If anything fails, nothing is copied. The MySQL database is only
          read. Tables with the same names must not exist in the target schema yet.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {FIELDS.map(({ key, label, placeholder, secret }) => (
          <div key={key} className={key === 'host' ? 'sm:col-span-2' : undefined}>
            <label
              htmlFor={`mysql-${key}`}
              className="text-xs font-medium text-foreground block mb-1.5"
            >
              {label}
            </label>
            <Input
              id={`mysql-${key}`}
              type={secret ? 'password' : 'text'}
              autoComplete="off"
              placeholder={placeholder}
              value={source[key]}
              onChange={(event) => update(key, event.target.value)}
              className="font-mono text-xs"
            />
          </div>
        ))}
        <div>
          <label
            htmlFor="mysql-target-schema"
            className="text-xs font-medium text-foreground block mb-1.5"
          >
            Target schema in this project
          </label>
          <Input
            id="mysql-target-schema"
            value={targetSchema}
            onChange={(event) => {
              setTargetSchema(event.target.value)
              setTested(null)
            }}
            className="font-mono text-xs"
          />
        </div>
      </div>
      <span className="text-[11px] text-foreground-lighter -mt-2 block">
        The MySQL server must accept connections from this server. On cPanel, add this server&apos;s
        address under Remote MySQL first.
      </span>

      <div className="flex items-center gap-3">
        <Button
          type="default"
          size="small"
          onClick={handleTest}
          disabled={running !== null || !isComplete}
          icon={
            running === 'test-connection' ? (
              <RefreshCw size={13} className="animate-spin" />
            ) : undefined
          }
        >
          {running === 'test-connection' ? 'Testing...' : 'Test connection'}
        </Button>
        <Button
          type="primary"
          size="small"
          onClick={handleMigrate}
          disabled={running !== null || !tested?.success}
          icon={
            running === 'start-migration' ? (
              <RefreshCw size={13} className="animate-spin" />
            ) : (
              <Play size={13} />
            )
          }
        >
          {running === 'start-migration' ? 'Copying the database...' : 'Start migration'}
        </Button>
      </div>

      {shown && (
        <div
          role="status"
          className={cn(
            'p-4 rounded-xl border text-xs',
            shown.success
              ? 'border-brand-500/30 bg-brand-500/10 text-foreground'
              : 'border-destructive/30 bg-destructive/10 text-destructive'
          )}
        >
          {shown.success ? (
            <>
              <div className="flex items-start gap-2">
                <CheckCircle2 size={16} className="text-brand shrink-0" />
                <span>{shown.message}</span>
              </div>
              {shown.notes.length > 0 && (
                <ul className="mt-3 ml-6 list-disc space-y-1 text-foreground-light">
                  {shown.notes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <span>
              <strong>{migrated ? 'Migration failed:' : 'Connection failed:'}</strong> {shown.error}
            </span>
          )}
        </div>
      )}
    </div>
  )
}
