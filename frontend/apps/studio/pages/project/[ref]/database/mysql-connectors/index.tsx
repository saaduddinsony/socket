import { useParams } from 'common'
import {
  Check,
  Clock,
  Database,
  ExternalLink,
  Key,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings2,
  Table as TableIcon,
  Trash2,
  XCircle,
} from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogTitle,
  Input_Shadcn_,
  Label_Shadcn_,
} from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { CodeBlock } from 'ui-patterns/CodeBlock'

import DatabaseLayout from '@/components/layouts/DatabaseLayout/DatabaseLayout'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import type { NextPageWithLayout } from '@/types'

interface MySQLConnector {
  id: number
  project_ref: string
  name: string
  host: string
  port: number
  database_name: string
  username: string
  foreign_schema: string
  status: string
  auto_sync_enabled?: boolean
  sync_interval_mins?: number
  last_synced_at?: string
  sync_status?: string
  last_error?: string | null
  table_count?: number
  created_at: string
}

interface MySQLSupport {
  available: boolean
  reason: 'postgres' | 'extension' | null
  postgres: number | null
}

interface TableColumn {
  column_name: string
  data_type: string
  is_nullable: string
}

interface TableInfo {
  table_name: string
  column_count: number
  columns: TableColumn[]
}

const DatabaseMySQLConnectorsPage: NextPageWithLayout = () => {
  const router = useRouter()
  const { ref: projectRef = 'default' } = useParams()

  const [connectors, setConnectors] = useState<MySQLConnector[]>([])
  const [support, setSupport] = useState<MySQLSupport>()
  const [loadError, setLoadError] = useState<string>()
  const [isLoading, setIsLoading] = useState(true)
  const [isAddModalOpen, setIsAddModalOpen] = useState(false)
  const [deleteId, setDeleteId] = useState<number | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [syncingId, setSyncingId] = useState<number | null>(null)

  // Form State
  const [formName, setFormName] = useState('')
  const [formHost, setFormHost] = useState('')
  const [formPort, setFormPort] = useState('3306')
  const [formDatabase, setFormDatabase] = useState('')
  const [formUsername, setFormUsername] = useState('')
  const [formPassword, setFormPassword] = useState('')
  const [formSchema, setFormSchema] = useState('')
  const [isTesting, setIsTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null)

  // Sync Settings Modal State
  const [syncConfigConnector, setSyncConfigConnector] = useState<MySQLConnector | null>(null)
  const [configAutoSync, setConfigAutoSync] = useState(false)
  const [configInterval, setConfigInterval] = useState(60)
  const [isSavingSyncConfig, setIsSavingSyncConfig] = useState(false)

  // Table Exploration Modal State
  const [exploreConnector, setExploreConnector] = useState<MySQLConnector | null>(null)
  const [exploreTables, setExploreTables] = useState<TableInfo[]>([])
  const [isLoadingTables, setIsLoadingTables] = useState(false)
  const [selectedTable, setSelectedTable] = useState<string | null>(null)
  const [tableFilter, setTableFilter] = useState('')
  const [tableData, setTableData] = useState<{ columns: string[]; rows: any[] } | null>(null)
  const [isLoadingRows, setIsLoadingRows] = useState(false)
  const [activeExploreTab, setActiveExploreTab] = useState<'data' | 'schema'>('data')

  // Query example tab
  const [activeTab, setActiveTab] = useState<'join' | 'direct' | 'rest'>('join')

  const fetchConnectors = async () => {
    try {
      setIsLoading(true)
      const res = await fetch(`/api/v1/projects/${projectRef}/database/mysql-connectors`)
      const data = await res.json()
      if (!res.ok) throw new Error(data.error?.message || 'The connections could not be loaded')
      setConnectors(data.connectors ?? [])
      setSupport(data.support)
      setLoadError(undefined)
    } catch (err: any) {
      setLoadError(err.message || 'The connections could not be loaded')
    } finally {
      setIsLoading(false)
    }
  }

  useEffect(() => {
    if (projectRef) {
      fetchConnectors()
    }
  }, [projectRef])

  const handleTest = async () => {
    if (!formHost.trim() || !formDatabase.trim() || !formUsername.trim() || !formPassword.trim()) {
      toast.error('Please enter Host, Database Name, Username, and Password to test')
      return
    }

    try {
      setIsTesting(true)
      setTestResult(null)
      const res = await fetch(`/api/v1/projects/${projectRef}/database/mysql-connectors/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host: formHost.trim(),
          port: formPort ? parseInt(formPort, 10) : 3306,
          database_name: formDatabase.trim(),
          username: formUsername.trim(),
          password: formPassword,
        }),
      })

      const data = await res.json()
      if (res.ok && data.success) {
        setTestResult({ success: true, message: data.message })
        toast.success(data.message)
      } else {
        const msg = data.error?.message || data.message || 'Connection failed'
        setTestResult({ success: false, message: msg })
        toast.error(msg)
      }
    } catch (err: any) {
      const msg = err.message || 'Network error while testing connection'
      setTestResult({ success: false, message: msg })
      toast.error(msg)
    } finally {
      setIsTesting(false)
    }
  }

  const handleSave = async () => {
    if (
      !formName.trim() ||
      !formHost.trim() ||
      !formDatabase.trim() ||
      !formUsername.trim() ||
      !formPassword.trim() ||
      !formSchema.trim()
    ) {
      toast.error('Please fill in all required fields')
      return
    }

    try {
      setIsSaving(true)
      const res = await fetch(`/api/v1/projects/${projectRef}/database/mysql-connectors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: formName.trim(),
          host: formHost.trim(),
          port: formPort ? parseInt(formPort, 10) : 3306,
          database_name: formDatabase.trim(),
          username: formUsername.trim(),
          password: formPassword,
          foreign_schema: formSchema.trim().toLowerCase(),
        }),
      })

      const data = await res.json()
      if (!res.ok) throw new Error(data.error?.message || 'Failed to connect MySQL database')

      toast.success(
        `Connected. ${data.table_count} ${data.table_count === 1 ? 'table is' : 'tables are'} in "${data.foreign_schema}".`
      )
      setIsAddModalOpen(false)
      setFormName('')
      setFormHost('')
      setFormPort('3306')
      setFormDatabase('')
      setFormUsername('')
      setFormPassword('')
      setFormSchema('')
      setTestResult(null)
      fetchConnectors()
    } catch (err: any) {
      toast.error(err.message || 'Error connecting to MySQL')
    } finally {
      setIsSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteId) return
    try {
      const res = await fetch(
        `/api/v1/projects/${projectRef}/database/mysql-connectors/${deleteId}`,
        {
          method: 'DELETE',
        }
      )
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error?.message || 'The connection could not be removed')
      }
      toast.success('Disconnected. Nothing changed in MySQL.')
      setDeleteId(null)
      fetchConnectors()
    } catch (err: any) {
      toast.error(err.message || 'Error deleting connector')
    }
  }

  const handleSync = async (connector: MySQLConnector) => {
    try {
      setSyncingId(connector.id)
      const res = await fetch(
        `/api/v1/projects/${projectRef}/database/mysql-connectors/${connector.id}/sync`,
        {
          method: 'POST',
        }
      )
      const data = await res.json()
      if (!res.ok) throw new Error(data.error?.message || 'Failed to synchronize schema')

      toast.success(`Up to date: ${data.table_count ?? 0} tables.`)
    } catch (err: any) {
      toast.error(err.message || 'The tables could not be read')
    } finally {
      setSyncingId(null)
      fetchConnectors()
    }
  }

  const handleOpenSyncConfig = (connector: MySQLConnector) => {
    setSyncConfigConnector(connector)
    setConfigAutoSync(connector.auto_sync_enabled ?? false)
    setConfigInterval(connector.sync_interval_mins ?? 60)
  }

  const handleSaveSyncConfig = async () => {
    if (!syncConfigConnector) return
    try {
      setIsSavingSyncConfig(true)
      const res = await fetch(
        `/api/v1/projects/${projectRef}/database/mysql-connectors/${syncConfigConnector.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            auto_sync_enabled: configAutoSync,
            sync_interval_mins: configInterval,
          }),
        }
      )
      const data = await res.json()
      if (!res.ok) throw new Error(data.error?.message || 'Failed to update sync settings')

      toast.success('Auto-sync settings updated successfully')
      setSyncConfigConnector(null)
      fetchConnectors()
    } catch (err: any) {
      toast.error(err.message || 'Error saving sync settings')
    } finally {
      setIsSavingSyncConfig(false)
    }
  }

  const handleOpenExplorer = async (connector: MySQLConnector) => {
    setExploreConnector(connector)
    setSelectedTable(null)
    setTableData(null)
    setTableFilter('')
    setIsLoadingTables(true)

    try {
      const res = await fetch(
        `/api/v1/projects/${projectRef}/database/mysql-connectors/${connector.id}/tables`
      )
      const data = await res.json()
      if (!res.ok) toast.error(data.error?.message || 'The tables could not be loaded')
      if (Array.isArray(data)) {
        setExploreTables(data)
        if (data.length > 0) {
          handleSelectTable(connector.id, data[0].table_name)
        }
      } else {
        setExploreTables([])
      }
    } catch (err: any) {
      toast.error('Failed to load foreign tables')
    } finally {
      setIsLoadingTables(false)
    }
  }

  const handleSelectTable = async (connectorId: number, tableName: string) => {
    setSelectedTable(tableName)
    setIsLoadingRows(true)
    try {
      const res = await fetch(
        `/api/v1/projects/${projectRef}/database/mysql-connectors/${connectorId}/tables/${encodeURIComponent(tableName)}`
      )
      const data = await res.json()
      if (res.ok) {
        setTableData(data)
      } else {
        setTableData(null)
        toast.error(data.error?.message || 'Failed to load table rows')
      }
    } catch (err: any) {
      toast.error('Network error loading table data')
    } finally {
      setIsLoadingRows(false)
    }
  }

  const sampleSchema = connectors[0]?.foreign_schema || 'shop_mysql'

  const joinSnippet = `-- Your own table joined with one that is in MySQL
SELECT 
  u.id AS user_id,
  u.email,
  m.order_id,
  m.total_amount,
  m.status
FROM public.profiles u
JOIN ${sampleSchema}.orders m ON u.email = m.customer_email
WHERE m.status = 'completed'
ORDER BY m.total_amount DESC;`

  const directSnippet = `-- Read a MySQL table like any other
SELECT 
  id,
  product_name,
  sku,
  price,
  stock_quantity
FROM ${sampleSchema}.products
WHERE stock_quantity < 10;`

  const apiOrigin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:8000'
  const restSnippet = `# 1. Add the schema "${sampleSchema}" under Project Settings > Data API
# 2. Read it with the service role key, from your own server only

curl '${apiOrigin}${projectRef === 'default' ? '' : `/projects/${projectRef}`}/rest/v1/products?price=gt.50' \\
  -H "Accept-Profile: ${sampleSchema}" \\
  -H "apikey: <SERVICE_ROLE_KEY>" \\
  -H "Authorization: Bearer <SERVICE_ROLE_KEY>"`

  const filteredExploreTables = exploreTables.filter((t) =>
    t.table_name.toLowerCase().includes(tableFilter.toLowerCase())
  )

  const currentTableObj = exploreTables.find((t) => t.table_name === selectedTable)

  return (
    <div className="flex flex-col gap-y-6 p-6 max-w-6xl mx-auto">
      {/* Header */}
      <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4 border-b border-border pb-5">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="heading-title">MySQL connections</h1>
          </div>
          <p className="text-sm text-foreground-lighter mt-1">
            See the tables of a MySQL or MariaDB database here without copying them. Every query
            reads them from MySQL at that moment.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="default"
            icon={<RefreshCw className={isLoading ? 'animate-spin' : ''} size={14} />}
            onClick={fetchConnectors}
          >
            Refresh
          </Button>
          <Button
            type="primary"
            icon={<Plus size={14} />}
            disabled={!support?.available}
            onClick={() => setIsAddModalOpen(true)}
          >
            Connect MySQL
          </Button>
        </div>
      </div>

      {loadError && (
        <Admonition type="warning" title="The connections could not be loaded">
          {loadError}
        </Admonition>
      )}

      {support && !support.available && (
        <Admonition
          type="default"
          title={
            support.reason === 'postgres'
              ? `Live MySQL tables need Postgres 17. This project runs ${support.postgres}.`
              : 'The database of this project cannot read from MySQL'
          }
        >
          <p>
            {support.reason === 'postgres'
              ? 'You can move the project to 17, or copy the MySQL tables into it instead.'
              : 'You can copy the MySQL tables into it instead.'}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {support.reason === 'postgres' && (
              <Button asChild type="default">
                <Link href={`/project/${projectRef}/database/postgres-version`}>
                  Postgres version
                </Link>
              </Button>
            )}
            <Button asChild type="default">
              <Link href={`/project/${projectRef}/database/import-export`}>Import from MySQL</Link>
            </Button>
          </div>
        </Admonition>
      )}

      {/* Connected Connectors List */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-3">
          <div>
            <CardTitle className="text-base font-semibold">Connected databases</CardTitle>
            <CardDescription className="text-xs">
              Each one has a schema of its own in this project
            </CardDescription>
          </div>
          <Badge variant="default">{connectors.length} connected</Badge>
        </CardHeader>
        <CardContent className="p-0">
          {connectors.length === 0 ? (
            <div className="flex flex-col items-center justify-center p-12 text-center">
              <div className="p-3 rounded-full bg-surface-200 text-foreground-lighter mb-3">
                <Database size={24} />
              </div>
              <h3 className="text-sm font-medium text-foreground">
                No MySQL database connected yet
              </h3>
              <p className="text-xs text-foreground-lighter max-w-sm mt-1 mb-4">
                You need its address, a user and a password. A user that can only read is enough to
                look.
              </p>
              <Button
                type="primary"
                size="tiny"
                icon={<Plus size={14} />}
                disabled={!support?.available}
                onClick={() => setIsAddModalOpen(true)}
              >
                Connect MySQL
              </Button>
            </div>
          ) : (
            <div className="divide-y divide-border overflow-x-auto">
              {connectors.map((c) => {
                const isSyncing = syncingId === c.id
                return (
                  <div
                    key={c.id}
                    className="p-4 flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4 hover:bg-surface-100/50 transition-colors"
                  >
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-sm text-foreground">{c.name}</span>
                        <Badge
                          variant={c.sync_status === 'error' ? 'destructive' : 'success'}
                          className="text-[10px] py-0 px-1.5"
                        >
                          {c.sync_status === 'error' ? 'Not answering' : 'Connected'}
                        </Badge>
                        <Badge
                          variant="default"
                          className="text-[10px] py-0 px-1.5 font-mono text-primary border-primary/30"
                        >
                          schema: {c.foreign_schema}
                        </Badge>
                        <Badge variant="default" className="text-[10px] py-0 px-1.5 font-mono">
                          {c.table_count ?? 0} {c.table_count === 1 ? 'Table' : 'Tables'}
                        </Badge>
                        {c.auto_sync_enabled ? (
                          <Badge variant="default" className="text-[10px] py-0 px-1.5">
                            Looks for new tables every {c.sync_interval_mins || 60} min
                          </Badge>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-3 text-xs text-foreground-lighter font-mono">
                        <span className="flex items-center gap-1 text-foreground-light">
                          <Server size={12} /> {c.host}:{c.port}
                        </span>
                        <span>•</span>
                        <span className="flex items-center gap-1">
                          <Database size={12} /> db: {c.database_name}
                        </span>
                        <span>•</span>
                        <span className="flex items-center gap-1">
                          <Key size={12} /> user: {c.username}
                        </span>
                        {c.last_synced_at && (
                          <>
                            <span>•</span>
                            <span className="flex items-center gap-1 text-[11px]">
                              <Clock size={11} /> Tables read:{' '}
                              {new Date(c.last_synced_at).toLocaleString()}
                            </span>
                          </>
                        )}
                      </div>
                      {c.sync_status === 'error' && c.last_error && (
                        <p className="text-xs text-destructive max-w-2xl">{c.last_error}</p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <Button
                        type="default"
                        size="tiny"
                        icon={<RefreshCw className={isSyncing ? 'animate-spin' : ''} size={12} />}
                        loading={isSyncing}
                        onClick={() => handleSync(c)}
                      >
                        Refresh tables
                      </Button>
                      <Button
                        type="default"
                        size="tiny"
                        icon={<TableIcon size={12} />}
                        onClick={() => handleOpenExplorer(c)}
                      >
                        Browse
                      </Button>
                      <Button
                        type="default"
                        size="tiny"
                        icon={<Settings2 size={12} />}
                        onClick={() => handleOpenSyncConfig(c)}
                      >
                        Schedule
                      </Button>
                      <Button
                        type="outline"
                        size="tiny"
                        className="text-destructive hover:bg-destructive/10"
                        icon={<Trash2 size={12} />}
                        aria-label={`Disconnect ${c.name}`}
                        onClick={() => setDeleteId(c.id)}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Interactive SQL & REST Helper */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">How to use the tables</CardTitle>
          <CardDescription className="text-xs">Examples, with made-up table names</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex items-center gap-2 mb-4 border-b border-border pb-2">
            <button
              type="button"
              onClick={() => setActiveTab('join')}
              className={`px-3 py-1.5 text-xs rounded-md transition-colors ${
                activeTab === 'join'
                  ? 'bg-surface-300 text-foreground font-medium'
                  : 'text-foreground-lighter hover:text-foreground'
              }`}
            >
              Join with your own tables
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('direct')}
              className={`px-3 py-1.5 text-xs rounded-md transition-colors ${
                activeTab === 'direct'
                  ? 'bg-surface-300 text-foreground font-medium'
                  : 'text-foreground-lighter hover:text-foreground'
              }`}
            >
              SQL
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('rest')}
              className={`px-3 py-1.5 text-xs rounded-md transition-colors ${
                activeTab === 'rest'
                  ? 'bg-surface-300 text-foreground font-medium'
                  : 'text-foreground-lighter hover:text-foreground'
              }`}
            >
              Data API
            </button>
          </div>

          {activeTab === 'join' && (
            <div className="space-y-2">
              <CodeBlock language="sql" value={joinSnippet} hideLineNumbers />
              <p className="text-xs text-foreground-lighter">
                A join reads the matching rows over the network, so it takes longer than one between
                two tables of this project.
              </p>
            </div>
          )}

          {activeTab === 'direct' && (
            <div className="space-y-2">
              <CodeBlock language="sql" value={directSnippet} hideLineNumbers />
              <p className="text-xs text-foreground-lighter">
                Reading works on every table and view. Adding, changing and deleting rows needs a
                primary key in MySQL and a user that may write, and has no{' '}
                <code className="font-mono">RETURNING</code>.
              </p>
            </div>
          )}

          {activeTab === 'rest' && (
            <div className="space-y-2">
              <CodeBlock language="bash" value={restSnippet} hideLineNumbers />
              <p className="text-xs text-foreground-lighter">
                These tables have no row level security, so only the service role can read them
                through the API. Visitors and signed-in users of your app get nothing.
              </p>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Table & Live Data Explorer Modal */}
      <Dialog
        open={exploreConnector !== null}
        onOpenChange={(open) => !open && setExploreConnector(null)}
      >
        <DialogContent className="sm:max-w-5xl max-h-[85vh] flex flex-col p-0">
          <DialogHeader className="p-4 border-b border-border">
            <div className="flex items-center justify-between">
              <div>
                <DialogTitle className="flex items-center gap-2 text-base">
                  <Database size={16} className="text-primary" />
                  <span>{exploreConnector?.name}</span>
                  <Badge variant="default" className="font-mono text-xs">
                    schema: {exploreConnector?.foreign_schema}
                  </Badge>
                </DialogTitle>
                <p className="text-xs text-foreground-lighter mt-0.5">
                  The first 50 rows of each table, read from MySQL now
                </p>
              </div>
            </div>
          </DialogHeader>

          <div className="flex-1 flex flex-col md:flex-row min-h-0 overflow-hidden">
            {/* Left Sidebar: Table List */}
            <div className="w-full md:w-64 border-r border-border flex flex-col shrink-0 bg-surface-100/30">
              <div className="p-3 border-b border-border">
                <div className="relative">
                  <Search size={14} className="absolute left-2.5 top-2.5 text-foreground-lighter" />
                  <Input_Shadcn_
                    placeholder="Filter tables..."
                    className="pl-8 text-xs h-8"
                    value={tableFilter}
                    onChange={(e) => setTableFilter(e.target.value)}
                  />
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-2 space-y-1">
                {isLoadingTables ? (
                  <div className="p-4 text-center text-xs text-foreground-lighter">
                    Loading tables...
                  </div>
                ) : filteredExploreTables.length === 0 ? (
                  <div className="p-4 text-center text-xs text-foreground-lighter">
                    No tables found
                  </div>
                ) : (
                  filteredExploreTables.map((t) => {
                    const isSelected = t.table_name === selectedTable
                    return (
                      <button
                        key={t.table_name}
                        onClick={() =>
                          exploreConnector && handleSelectTable(exploreConnector.id, t.table_name)
                        }
                        className={`w-full flex items-center justify-between p-2 rounded text-left text-xs transition-colors ${
                          isSelected
                            ? 'bg-primary/10 text-primary font-medium'
                            : 'hover:bg-surface-200 text-foreground-light'
                        }`}
                      >
                        <span className="truncate font-mono">{t.table_name}</span>
                        <span className="text-[10px] text-foreground-lighter ml-1 shrink-0 font-mono">
                          {t.column_count} cols
                        </span>
                      </button>
                    )
                  })
                )}
              </div>
            </div>

            {/* Right Pane: Table Details & Live Data Preview */}
            <div className="flex-1 flex flex-col min-w-0 bg-background overflow-hidden">
              {selectedTable ? (
                <>
                  <div className="p-3.5 border-b border-border flex flex-wrap items-center justify-between gap-3 bg-surface-100/20">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold font-mono text-foreground">
                          {exploreConnector?.foreign_schema}.{selectedTable}
                        </span>
                        <Badge variant="default" className="text-[10px] py-0 px-1.5 font-mono">
                          {currentTableObj?.columns.length || 0} columns
                        </Badge>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="flex items-center bg-surface-200 rounded p-0.5">
                        <button
                          type="button"
                          onClick={() => setActiveExploreTab('data')}
                          className={`px-2.5 py-1 text-xs rounded transition-colors ${
                            activeExploreTab === 'data'
                              ? 'bg-surface-300 text-foreground font-medium'
                              : 'text-foreground-lighter'
                          }`}
                        >
                          Rows
                        </button>
                        <button
                          type="button"
                          onClick={() => setActiveExploreTab('schema')}
                          className={`px-2.5 py-1 text-xs rounded transition-colors ${
                            activeExploreTab === 'schema'
                              ? 'bg-surface-300 text-foreground font-medium'
                              : 'text-foreground-lighter'
                          }`}
                        >
                          Columns
                        </button>
                      </div>

                      <Button
                        type="default"
                        size="tiny"
                        icon={<ExternalLink size={12} />}
                        onClick={(e) => {
                          e.stopPropagation()
                          const sql = `SELECT * FROM "${exploreConnector?.foreign_schema}"."${selectedTable}" LIMIT 100;`
                          window.open(
                            `/project/${projectRef}/sql/new?content=${encodeURIComponent(sql)}`,
                            '_blank'
                          )
                        }}
                      >
                        Open in SQL
                      </Button>
                    </div>
                  </div>

                  <div className="flex-1 overflow-auto p-4">
                    {activeExploreTab === 'data' ? (
                      isLoadingRows ? (
                        <div className="flex flex-col items-center justify-center p-12 text-xs text-foreground-lighter">
                          <RefreshCw className="animate-spin mb-2" size={18} />
                          <span>Reading from MySQL...</span>
                        </div>
                      ) : !tableData || tableData.rows.length === 0 ? (
                        <div className="p-8 text-center text-xs text-foreground-lighter">
                          This table has no rows, or could not be read
                        </div>
                      ) : (
                        <div className="border border-border rounded-lg overflow-x-auto">
                          <table className="w-full text-left text-xs font-mono border-collapse">
                            <thead>
                              <tr className="bg-surface-200/60 border-b border-border">
                                {tableData.columns.map((col) => (
                                  <th
                                    key={col}
                                    className="p-2.5 font-medium text-foreground text-xs whitespace-nowrap"
                                  >
                                    {col}
                                  </th>
                                ))}
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-border">
                              {tableData.rows.map((row, idx) => (
                                <tr key={idx} className="hover:bg-surface-100/40">
                                  {tableData.columns.map((col) => {
                                    const val = row[col]
                                    return (
                                      <td
                                        key={col}
                                        className="p-2.5 text-foreground-light whitespace-nowrap max-w-xs truncate"
                                      >
                                        {val === null || val === undefined ? (
                                          <span className="text-foreground-lighter italic">
                                            NULL
                                          </span>
                                        ) : typeof val === 'object' ? (
                                          JSON.stringify(val)
                                        ) : (
                                          String(val)
                                        )}
                                      </td>
                                    )
                                  })}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )
                    ) : (
                      <div className="border border-border rounded-lg overflow-x-auto">
                        <table className="w-full text-left text-xs font-mono border-collapse">
                          <thead>
                            <tr className="bg-surface-200/60 border-b border-border">
                              <th className="p-2.5 font-medium text-foreground">Column Name</th>
                              <th className="p-2.5 font-medium text-foreground">Data Type</th>
                              <th className="p-2.5 font-medium text-foreground">Nullable</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border">
                            {currentTableObj?.columns.map((col) => (
                              <tr key={col.column_name} className="hover:bg-surface-100/40">
                                <td className="p-2.5 text-foreground font-semibold">
                                  {col.column_name}
                                </td>
                                <td className="p-2.5 text-primary">{col.data_type}</td>
                                <td className="p-2.5 text-foreground-lighter">
                                  {col.is_nullable === 'YES' ? 'nullable' : 'not null'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <div className="flex-1 flex items-center justify-center p-8 text-xs text-foreground-lighter">
                  Select a table
                </div>
              )}
            </div>
          </div>

          <DialogFooter className="p-3 border-t border-border flex items-center justify-end">
            <Button type="default" onClick={() => setExploreConnector(null)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Auto-Sync Settings Modal */}
      <Dialog
        open={syncConfigConnector !== null}
        onOpenChange={(open) => !open && setSyncConfigConnector(null)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Look for new tables</DialogTitle>
          </DialogHeader>

          <DialogSection className="space-y-4">
            <p className="text-xs text-foreground-lighter">
              Rows are always read live. This is about new, changed and removed tables in{' '}
              <strong className="text-foreground">{syncConfigConnector?.name}</strong>.
            </p>

            <div className="space-y-3 pt-2">
              <div className="flex items-center justify-between p-3 rounded-lg border border-border bg-surface-100/50">
                <div>
                  <div className="text-xs font-medium text-foreground">Look on a schedule</div>
                  <div className="text-[11px] text-foreground-lighter">
                    A table that something here depends on stays, and this page says so
                  </div>
                </div>
                <input
                  type="checkbox"
                  className="h-4 w-4 rounded border-border text-primary focus:ring-primary cursor-pointer"
                  checked={configAutoSync}
                  onChange={(e) => setConfigAutoSync(e.target.checked)}
                />
              </div>

              {configAutoSync && (
                <div className="space-y-1.5">
                  <Label_Shadcn_ htmlFor="sync-interval">How often</Label_Shadcn_>
                  <select
                    id="sync-interval"
                    className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-xs shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    value={configInterval}
                    onChange={(e) => setConfigInterval(parseInt(e.target.value, 10))}
                  >
                    <option value={15}>Every 15 minutes</option>
                    <option value={30}>Every 30 minutes</option>
                    <option value={60}>Every hour</option>
                    <option value={360}>Every 6 hours</option>
                    <option value={1440}>Every day</option>
                  </select>
                </div>
              )}
            </div>
          </DialogSection>

          <DialogFooter className="flex items-center justify-end gap-2">
            <Button type="default" onClick={() => setSyncConfigConnector(null)}>
              Cancel
            </Button>
            <Button type="primary" loading={isSavingSyncConfig} onClick={handleSaveSyncConfig}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Connect Modal */}
      <Dialog open={isAddModalOpen} onOpenChange={setIsAddModalOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Connect a MySQL database</DialogTitle>
          </DialogHeader>

          <DialogSection className="space-y-4">
            <p className="text-xs text-foreground-lighter">
              The connection to MySQL is not encrypted. Use it in a private network or through a
              tunnel, or for data that may be seen on the way.
            </p>
            <div className="space-y-1.5">
              <Label_Shadcn_ htmlFor="m-name">Name</Label_Shadcn_>
              <Input_Shadcn_
                id="m-name"
                placeholder="e.g. Shop on cPanel"
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
              />
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2 space-y-1.5">
                <Label_Shadcn_ htmlFor="m-host">Host</Label_Shadcn_>
                <Input_Shadcn_
                  id="m-host"
                  placeholder="e.g. 203.0.113.10 or mysql.myhost.com"
                  value={formHost}
                  onChange={(e) => setFormHost(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label_Shadcn_ htmlFor="m-port">Port</Label_Shadcn_>
                <Input_Shadcn_
                  id="m-port"
                  placeholder="3306"
                  value={formPort}
                  onChange={(e) => setFormPort(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label_Shadcn_ htmlFor="m-db">Database</Label_Shadcn_>
              <Input_Shadcn_
                id="m-db"
                placeholder="e.g. cpaneluser_ecommerce"
                value={formDatabase}
                onChange={(e) => setFormDatabase(e.target.value)}
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label_Shadcn_ htmlFor="m-user">User</Label_Shadcn_>
                <Input_Shadcn_
                  id="m-user"
                  placeholder="e.g. cpaneluser_dbadmin"
                  value={formUsername}
                  onChange={(e) => setFormUsername(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label_Shadcn_ htmlFor="m-pass">Password</Label_Shadcn_>
                <Input_Shadcn_
                  id="m-pass"
                  type="password"
                  placeholder="••••••••••••"
                  value={formPassword}
                  onChange={(e) => setFormPassword(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label_Shadcn_ htmlFor="m-schema">Schema for its tables</Label_Shadcn_>
              <Input_Shadcn_
                id="m-schema"
                placeholder="shop_mysql"
                value={formSchema}
                onChange={(e) => setFormSchema(e.target.value)}
              />
              <p className="text-[11px] text-foreground-lighter">
                A new schema, made for this connection. You then read a table as{' '}
                <code className="font-mono">{formSchema || 'shop_mysql'}.table_name</code>.
              </p>
            </div>

            {testResult && (
              <div
                className={`p-2.5 rounded text-xs flex items-center gap-2 border ${
                  testResult.success
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-600 dark:text-emerald-400'
                    : 'bg-destructive/10 border-destructive/30 text-destructive'
                }`}
              >
                {testResult.success ? <Check size={14} /> : <XCircle size={14} />}
                <span>{testResult.message}</span>
              </div>
            )}
          </DialogSection>

          <DialogFooter className="flex items-center justify-between">
            <Button
              type="default"
              loading={isTesting}
              disabled={isTesting || !formHost || !formDatabase || !formUsername || !formPassword}
              onClick={handleTest}
            >
              Test connection
            </Button>

            <div className="flex flex-wrap items-center gap-2">
              <Button type="default" onClick={() => setIsAddModalOpen(false)}>
                Cancel
              </Button>
              <Button
                type="primary"
                loading={isSaving}
                disabled={
                  isSaving ||
                  !formName ||
                  !formHost ||
                  !formDatabase ||
                  !formUsername ||
                  !formPassword ||
                  !formSchema
                }
                onClick={handleSave}
              >
                Connect
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Modal */}
      <Dialog open={deleteId !== null} onOpenChange={(open) => !open && setDeleteId(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Disconnect this MySQL database?</DialogTitle>
          </DialogHeader>
          <DialogSection>
            <p className="text-sm text-foreground-lighter">
              Its tables disappear from this project, together with views built on them. Nothing
              changes in MySQL.
            </p>
          </DialogSection>
          <DialogFooter className="flex items-center justify-end gap-2">
            <Button type="default" onClick={() => setDeleteId(null)}>
              Cancel
            </Button>
            <Button type="danger" onClick={handleDelete}>
              Disconnect
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

DatabaseMySQLConnectorsPage.getLayout = (page) => (
  <DefaultLayout>
    <DatabaseLayout title="MySQL connections">{page}</DatabaseLayout>
  </DefaultLayout>
)

export default DatabaseMySQLConnectorsPage
