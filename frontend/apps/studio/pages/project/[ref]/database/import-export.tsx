import { useParams } from 'common'
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  Database,
  Download,
  Play,
  RefreshCw,
} from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button, cn, Input } from 'ui'

import { BenchoUploadDropzone } from '@/components/interfaces/Database/ImportExport/BenchoUploadDropzone'
import { MySqlMigration } from '@/components/interfaces/Database/ImportExport/MySqlMigration'
import DatabaseLayout from '@/components/layouts/DatabaseLayout/DatabaseLayout'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import { ScaffoldContainer, ScaffoldHeader, ScaffoldSection } from '@/components/layouts/Scaffold'
import type { NextPageWithLayout } from '@/types'

const DatabaseImportExportPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  const projectRef = typeof ref === 'string' ? ref : ref?.[0] || 'default'

  const [activeTab, setActiveTab] = useState<'upload' | 'supabase' | 'mysql' | 'export'>('upload')

  // Supabase / Powabase Migration Form State
  const [pgUri, setPgUri] = useState('')
  const [isTestingPg, setIsTestingPg] = useState(false)
  const [pgTestResult, setPgTestResult] = useState<{
    success: boolean
    database?: string
    tableCount?: number
    version?: string
    error?: string
  } | null>(null)
  const [isMigratingPg, setIsMigratingPg] = useState(false)
  const [pgMigrateResult, setPgMigrateResult] = useState<{
    success: boolean
    message?: string
    migratedTablesCount?: number
    error?: string
  } | null>(null)

  // Export State
  const [exportSchema, setExportSchema] = useState('public')
  const [exportIncludeData, setExportIncludeData] = useState(true)
  const [isExporting, setIsExporting] = useState(false)

  // Test Postgres Connection
  const handleTestPg = async () => {
    if (!pgUri) {
      toast.error('Please enter a PostgreSQL connection string')
      return
    }
    setIsTestingPg(true)
    setPgTestResult(null)
    try {
      const res = await fetch(`/api/platform/database/${projectRef}/migrate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'test-connection',
          connectionString: pgUri,
        }),
      })
      const data = await res.json()
      if (res.ok && data.success) {
        setPgTestResult({
          success: true,
          database: data.database,
          tableCount: data.tableCount,
          version: data.version,
        })
        toast.success('Connection verified successfully!')
      } else {
        setPgTestResult({
          success: false,
          error: data.error?.message || 'Connection test failed',
        })
        toast.error(data.error?.message || 'Connection test failed')
      }
    } catch (err: any) {
      setPgTestResult({ success: false, error: err.message })
      toast.error(`Error: ${err.message}`)
    } finally {
      setIsTestingPg(false)
    }
  }

  // Start Postgres Migration
  const handleStartPgMigration = async () => {
    if (!pgUri) return
    setIsMigratingPg(true)
    setPgMigrateResult(null)
    try {
      const res = await fetch(`/api/platform/database/${projectRef}/migrate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'start-migration',
          connectionString: pgUri,
        }),
      })
      const data = await res.json()
      if (res.ok && data.success) {
        setPgMigrateResult({
          success: true,
          message: data.message,
          migratedTablesCount: data.migratedTablesCount,
        })
        toast.success('Migration completed successfully!')
      } else {
        setPgMigrateResult({
          success: false,
          error: data.error?.message || 'Migration failed',
        })
        toast.error(data.error?.message || 'Migration failed')
      }
    } catch (err: any) {
      setPgMigrateResult({ success: false, error: err.message })
      toast.error(`Migration error: ${err.message}`)
    } finally {
      setIsMigratingPg(false)
    }
  }

  // Handle Export Download
  const handleDownloadExport = () => {
    setIsExporting(true)
    const url = `/api/platform/database/${projectRef}/export?schema=${exportSchema}&includeData=${exportIncludeData}`
    const a = document.createElement('a')
    a.href = url
    a.download = `socket-export-${exportSchema}-${new Date().toISOString().split('T')[0]}.sql`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    toast.success('Export started. Your browser shows when the download is complete.')
    setTimeout(() => setIsExporting(false), 1500)
  }

  return (
    <ScaffoldContainer size="large" className="pb-24">
      <ScaffoldSection isFullWidth className="pt-6">
        <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4 pb-6 border-b border-default">
          <div>
            <h1 className="text-2xl font-semibold text-foreground tracking-tight m-0">
              Database Import & Export / Migrations
            </h1>
            <p className="text-sm text-foreground-lighter mt-1 m-0">
              Restore a database file, copy a Supabase, Powabase or MySQL database into this
              project, or download one schema as SQL. Full backups of this server are on the{' '}
              <Link
                href={`/project/${projectRef}/database/backups/scheduled`}
                className="text-foreground underline"
              >
                Backups page
              </Link>
              .
            </p>
          </div>
        </div>
      </ScaffoldSection>

      {/* Tabs Navigation */}
      <div className="mt-6">
        <div className="flex items-center gap-2 overflow-x-auto border-b border-default pb-px">
          <button
            type="button"
            onClick={() => setActiveTab('upload')}
            className={cn(
              'flex shrink-0 items-center gap-2 whitespace-nowrap px-4 py-2.5 text-xs font-medium border-b-2 transition-all',
              activeTab === 'upload'
                ? 'border-brand-500 text-foreground font-semibold'
                : 'border-transparent text-foreground-lighter hover:text-foreground'
            )}
          >
            <ArrowDownToLine size={14} />
            <span>Restore a file</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('supabase')}
            className={cn(
              'flex shrink-0 items-center gap-2 whitespace-nowrap px-4 py-2.5 text-xs font-medium border-b-2 transition-all',
              activeTab === 'supabase'
                ? 'border-brand-500 text-foreground font-semibold'
                : 'border-transparent text-foreground-lighter hover:text-foreground'
            )}
          >
            <Database size={14} className="text-emerald-500" />
            <span>Migrate from Supabase / Powabase</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('mysql')}
            className={cn(
              'flex shrink-0 items-center gap-2 whitespace-nowrap px-4 py-2.5 text-xs font-medium border-b-2 transition-all',
              activeTab === 'mysql'
                ? 'border-brand-500 text-foreground font-semibold'
                : 'border-transparent text-foreground-lighter hover:text-foreground'
            )}
          >
            <Database size={14} />
            <span>Migrate from MySQL</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('export')}
            className={cn(
              'flex shrink-0 items-center gap-2 whitespace-nowrap px-4 py-2.5 text-xs font-medium border-b-2 transition-all',
              activeTab === 'export'
                ? 'border-brand-500 text-foreground font-semibold'
                : 'border-transparent text-foreground-lighter hover:text-foreground'
            )}
          >
            <ArrowUpFromLine size={14} />
            <span>Export</span>
          </button>
        </div>

        {/* Content Area */}
        <div className="mt-8">
          {/* TAB 1: Bencho Upload Dropzone */}
          {activeTab === 'upload' && (
            <div className="flex flex-col gap-6 max-w-3xl">
              <div>
                <h3 className="text-base font-semibold text-foreground m-0">
                  Restore a database file
                </h3>
                <p className="text-xs text-foreground-lighter mt-1">
                  The whole file is restored, or nothing is. If any statement fails, your database
                  stays as it was and the error is shown here.
                </p>
              </div>

              <BenchoUploadDropzone projectRef={projectRef} />
            </div>
          )}

          {/* TAB 2: Supabase / Powabase Direct Migration */}
          {activeTab === 'supabase' && (
            <div className="flex flex-col gap-6 max-w-2xl rounded-2xl border border-default bg-surface-100 p-6 shadow-xs">
              <div>
                <h3 className="text-base font-semibold text-foreground m-0 flex items-center gap-2">
                  <Database size={18} className="text-emerald-500" />
                  <span>Direct Migration from Supabase / Powabase</span>
                </h3>
                <p className="text-xs text-foreground-lighter mt-1">
                  Copies the whole public schema: tables with all rows, keys, indexes, functions,
                  triggers and policies. If anything fails, nothing is copied. Auth users and
                  storage files are not included. Tables with the same names must not exist here
                  yet.
                </p>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="text-xs font-medium text-foreground block mb-1.5">
                    Source PostgreSQL Connection URI
                  </label>
                  <Input
                    type="password"
                    placeholder="postgresql://postgres.[project-ref]:[password]@aws-0-[region].pooler.supabase.com:5432/postgres"
                    value={pgUri}
                    onChange={(e) => setPgUri(e.target.value)}
                    className="font-mono text-xs"
                  />
                  <span className="text-[11px] text-foreground-lighter mt-1 block">
                    In Supabase, click Connect and copy the Session pooler or Direct connection
                    string. The Transaction pooler (port 6543) cannot copy a database.
                  </span>
                </div>

                <div className="flex items-center gap-3">
                  <Button
                    type="default"
                    size="small"
                    onClick={handleTestPg}
                    disabled={isTestingPg || !pgUri}
                    icon={
                      isTestingPg ? <RefreshCw size={13} className="animate-spin" /> : undefined
                    }
                  >
                    {isTestingPg ? 'Testing...' : 'Test Connection'}
                  </Button>

                  <Button
                    type="primary"
                    size="small"
                    onClick={handleStartPgMigration}
                    disabled={isMigratingPg || !pgTestResult?.success}
                    icon={
                      isMigratingPg ? (
                        <RefreshCw size={13} className="animate-spin" />
                      ) : (
                        <Play size={13} />
                      )
                    }
                    className="bg-brand-500 hover:bg-brand-600 text-white"
                  >
                    {isMigratingPg ? 'Copying the database...' : 'Start Full Migration'}
                  </Button>
                </div>

                {/* Connection Test Result */}
                {pgTestResult && (
                  <div
                    className={cn(
                      'p-3.5 rounded-xl border text-xs',
                      pgTestResult.success
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                        : 'bg-destructive/10 border-destructive/30 text-destructive'
                    )}
                  >
                    {pgTestResult.success ? (
                      <div className="flex items-center gap-2 font-mono">
                        <CheckCircle2 size={16} className="text-emerald-500 shrink-0" />
                        <span>
                          Connected! Found <strong>{pgTestResult.tableCount} tables</strong> in
                          database &quot;
                          {pgTestResult.database}&quot; ({pgTestResult.version}
                          ).
                        </span>
                      </div>
                    ) : (
                      <div>
                        <strong>Connection Error:</strong> {pgTestResult.error}
                      </div>
                    )}
                  </div>
                )}

                {/* Migration Result */}
                {pgMigrateResult && (
                  <div
                    className={cn(
                      'p-4 rounded-xl border text-xs font-mono',
                      pgMigrateResult.success
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                        : 'bg-destructive/10 border-destructive/30 text-destructive'
                    )}
                  >
                    {pgMigrateResult.success ? (
                      <div className="flex items-center gap-2">
                        <CheckCircle2 size={16} className="text-emerald-500 shrink-0" />
                        <span>{pgMigrateResult.message}</span>
                      </div>
                    ) : (
                      <div>
                        <strong>Migration Failed:</strong> {pgMigrateResult.error}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {activeTab === 'mysql' && <MySqlMigration projectRef={projectRef} />}

          {/* TAB 3: Database Export */}
          {activeTab === 'export' && (
            <div className="flex flex-col gap-6 max-w-2xl rounded-2xl border border-default bg-surface-100 p-6 shadow-xs">
              <div>
                <h3 className="text-base font-semibold text-foreground m-0 flex items-center gap-2">
                  <ArrowUpFromLine size={18} className="text-brand-500" />
                  <span>Export a schema</span>
                </h3>
                <p className="text-xs text-foreground-lighter mt-1">
                  Download everything in one schema as a SQL file made with pg_dump, including keys,
                  indexes, functions and policies.
                </p>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="text-xs font-medium text-foreground block mb-1.5">
                    Target Schema
                  </label>
                  <select
                    value={exportSchema}
                    onChange={(e) => setExportSchema(e.target.value)}
                    className="w-full text-xs rounded-lg border border-default bg-surface-200 px-3 py-2 text-foreground"
                  >
                    <option value="public">public (Application tables)</option>
                    <option value="auth">auth (Authentication users & identities)</option>
                    <option value="storage">storage (Buckets & files metadata)</option>
                  </select>
                </div>

                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="includeData"
                    checked={exportIncludeData}
                    onChange={(e) => setExportIncludeData(e.target.checked)}
                    className="rounded border-default text-brand-500 focus:ring-brand-500"
                  />
                  <label htmlFor="includeData" className="text-xs text-foreground">
                    Include the rows, not only the structure
                  </label>
                </div>

                <div className="pt-2">
                  <Button
                    type="primary"
                    icon={
                      isExporting ? (
                        <RefreshCw size={14} className="animate-spin" />
                      ) : (
                        <Download size={14} />
                      )
                    }
                    onClick={handleDownloadExport}
                    disabled={isExporting}
                    className="bg-brand-500 hover:bg-brand-600 text-white"
                  >
                    {isExporting ? 'Generating Dump...' : 'Download SQL Export (.sql)'}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </ScaffoldContainer>
  )
}

DatabaseImportExportPage.getLayout = (page) => (
  <DefaultLayout>
    <DatabaseLayout title="Database Import & Export">{page}</DatabaseLayout>
  </DefaultLayout>
)

export default DatabaseImportExportPage
