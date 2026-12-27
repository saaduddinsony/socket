import { useEffect, useState } from 'react'
import {
  Button,
  Input_Shadcn_,
  Label_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
} from 'ui'
import { Admonition } from 'ui-patterns/admonition'

import { ComputeTierPicker } from '@/components/interfaces/Billing/ComputeTierPicker'
import { ComputeUpgradeUpsell } from '@/components/interfaces/Billing/ComputeUpgradeUpsell'
import { FollowingIdField } from '@/components/ui/FollowingIdField'
import { formatDelay } from '@/components/interfaces/Organization/Servers/Servers.utils'
import Panel from '@/components/ui/Panel'
import { COMPUTE_TIERS, ComputeTierId, PlanTierId } from '@/data/billing/compute-tiers.display'
import { useProjectCreationEligibilityQuery } from '@/data/billing/project-creation-eligibility-query'
import { useServersQuery } from '@/data/servers/servers-query'
import { useIsBillingUiEnabled } from '@/hooks/misc/useIsBillingUiEnabled'
import { useIsFeatureEnabled } from '@/hooks/misc/useIsFeatureEnabled'
import { useSelectedOrganizationQuery } from '@/hooks/misc/useSelectedOrganization'
import {
  cleanProjectIdInput,
  PROJECT_ID_MAX_LENGTH,
  projectIdProblem,
  suggestProjectId,
} from '@/lib/api/self-hosted/project-id'
import { IS_PLATFORM } from '@/lib/constants'
import { NEWEST_POSTGRES, POSTGRES_MAJORS } from '@/lib/postgres-versions'

import { AIProviderKeysInput, AIProviderKeysValue } from './AIProviderKeysInput'

export interface NewProjectFormSubmit {
  name: string
  aiProviderKeys: AIProviderKeysValue
  computeSizeId: ComputeTierId
  /** Self-hosted: the project ID. Left out, the server makes one from the name. */
  projectId?: string
  /** The joined server to run the project on. Undefined: this server. */
  serverId?: string
  /** Self-hosted: the major version of Postgres */
  postgresEngine?: string
}

interface NewProjectFormProps {
  isAdmin: boolean
  isOrganizationsSuccess: boolean
  isSubmitting: boolean
  onCreate: (vars: NewProjectFormSubmit) => void
  onCancel: () => void
  keyFieldErrors?: Partial<Record<keyof AIProviderKeysValue, string>>
  /**
   * Test/storybook override for the `billing:ai_on_us` gate. When omitted
   * (production), reads from `useIsFeatureEnabled('billing:ai_on_us')`.
   * Matches the prop-override pattern established for CostTooltip / pricing
   * (Phase 11.1 / 11.3).
   *
   * When `true`, the LLM keys section becomes optional (AI-on-us opt-in copy
   * + Skip CTA). When `false`, the existing "provide at least one key"
   * requirement is preserved.
   */
  isAiOnUsEnabled?: boolean
  /**
   * Test/storybook override for the compute-tier gate (the Powabase
   * compute-tier feature — NOT the IS_PLATFORM Supabase compute add-on). When
   * omitted, reads from the single per-org billing-UI switch
   * (`useIsBillingUiEnabled`) for the org the project is being created into.
   * Matches the `isAiOnUsEnabled` prop-override pattern above.
   */
  isComputeTierEnabled?: boolean
  /** Plan tier used to price the compute-tier cards. Defaults to 'free'. */
  planTier?: PlanTierId
}

const MAIN_SERVER = 'main'

const EMPTY_KEYS: AIProviderKeysValue = {
  openai: '',
  anthropic: '',
  google: '',
  openrouter: '',
}

export const NewProjectForm = ({
  isAdmin,
  isOrganizationsSuccess,
  isSubmitting,
  onCreate,
  onCancel,
  keyFieldErrors,
  isAiOnUsEnabled,
  isComputeTierEnabled,
  planTier = 'free',
}: NewProjectFormProps) => {
  const aiOnUsFromHook = useIsFeatureEnabled('billing:ai_on_us')
  const aiOnUsEnabled = isAiOnUsEnabled ?? aiOnUsFromHook
  // The compute-tier picker is gated on the single per-org billing-UI switch
  // (same flag as the B1 plan picker), resolved for the org the project is
  // being created into — `useSelectedOrganizationQuery` keys off the `slug`
  // param of the /new/[slug] route, mirroring the parent page.
  const { data: selectedOrganization } = useSelectedOrganizationQuery()
  const computeTierFromHook = useIsBillingUiEnabled(selectedOrganization)
  const computeTierEnabled = isComputeTierEnabled ?? computeTierFromHook

  // Server-authoritative entitlement mirror: which compute tiers this caller may
  // actually provision. Non-allowed tiers are rendered locked in the picker so
  // the create flow can't submit a tier the CP gate (Task 3) would 403.
  const { data: eligibility } = useProjectCreationEligibilityQuery(selectedOrganization?.slug)
  const allowedTiers = eligibility?.allowed_tiers ?? ['nano']
  const lockedTierIds = COMPUTE_TIERS.map((t) => t.id).filter((id) => !allowedTiers.includes(id))
  const lockedReason = eligibility?.entitled
    ? undefined
    : eligibility?.first_project_free
      ? 'Sandbox runs pay-as-you-go from your wallet. Upgrade to a paid plan for larger compute.'
      : 'Upgrade to a paid plan to create more projects.'

  const [projectName, setProjectName] = useState('')
  // The ID follows the name until it is edited by hand
  const [typedProjectId, setTypedProjectId] = useState<string | null>(null)
  const projectId = typedProjectId ?? suggestProjectId(projectName)
  const projectIdError = !IS_PLATFORM && projectId ? projectIdProblem(projectId) : null
  const [postgresMajor, setPostgresMajor] = useState(String(NEWEST_POSTGRES))
  const [aiProviderKeys, setAiProviderKeys] = useState<AIProviderKeysValue>(EMPTY_KEYS)
  const [computeSizeId, setComputeSizeId] = useState<ComputeTierId>('nano')
  // Other servers are offered only when one is connected: with a single server there is
  // nothing to choose
  const { data: serverList } = useServersQuery({ enabled: !IS_PLATFORM })
  const joinedServers = (serverList?.servers ?? []).filter(
    (server) => server.role === 'joined' && server.state === 'connected'
  )
  const [serverId, setServerId] = useState(MAIN_SERVER)
  const chosenServer = joinedServers.find((server) => server.id === serverId)
  const mainLocation = serverList?.servers.find((server) => server.role === 'main')?.location

  // Eligibility resolves asynchronously after mount; if the currently-selected
  // tier becomes locked, reset to the always-allowed Sandbox so the form can't
  // submit a locked tier.
  useEffect(() => {
    if (lockedTierIds.includes(computeSizeId)) setComputeSizeId('nano')
  }, [lockedTierIds, computeSizeId])

  // Keys are always optional now. A project provisions cleanly without any
  // BYOK key — agent / chat / workflow calls fall back to AI-on-us when the
  // pod has a platform key for the model's provider, and otherwise fail-fast
  // at run time with an actionable "add a key" message. This unblocks
  // operators who only populated OPENAI_API_KEY in the platform env and
  // still want to create projects that will use Anthropic / Gemini models
  // via balance.
  const isNameValid = projectName.trim().length >= 3
  const canSubmit = isAdmin && isNameValid && !projectIdError && !isSubmitting

  function submit(keys: AIProviderKeysValue) {
    if (!isNameValid || projectIdError || isSubmitting) return
    onCreate({
      name: projectName.trim(),
      aiProviderKeys: keys,
      computeSizeId,
      ...(!IS_PLATFORM && projectId ? { projectId } : {}),
      serverId: chosenServer?.id,
      ...(!IS_PLATFORM ? { postgresEngine: postgresMajor } : {}),
    })
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!canSubmit) return
    submit(aiProviderKeys)
  }

  return (
    <form onSubmit={handleSubmit}>
      <Panel
        loading={!isOrganizationsSuccess}
        title={
          <div key="panel-title">
            <h3>Create a new project</h3>
            <p className="text-sm text-foreground-lighter">
              Your project will have its own dedicated database and API.
            </p>
          </div>
        }
        footer={
          <div className="flex items-center justify-end w-full space-x-2">
            <Button type="default" disabled={isSubmitting} onClick={onCancel}>
              Cancel
            </Button>
            <Button htmlType="submit" loading={isSubmitting} disabled={!canSubmit}>
              Create new project
            </Button>
          </div>
        }
      >
        <Panel.Content>
          <div className="space-y-4">
            {IS_PLATFORM ? (
              <Admonition
                type="default"
                title="Setting up a project can take a few minutes"
                description={
                  <div className="space-y-3">
                    <p className="text-sm leading-normal">
                      After you click Create, we provision dedicated, isolated infrastructure for
                      your project:
                    </p>
                    <ul className="pl-5 list-disc space-y-1">
                      <li>
                        Your own isolated PostgreSQL database (with pgvector) on dedicated storage.
                      </li>
                      <li>
                        The backend API surface — PostgREST (auto-generated REST), Auth (GoTrue),
                        Realtime, and Storage.
                      </li>
                      <li>
                        The AI service pods that run your agents, RAG pipelines, and workflows: the
                        project API plus a background worker for indexing and long-running runs.
                      </li>
                    </ul>
                    <p className="text-sm leading-normal">
                      You&apos;ll see a setup screen until everything is healthy, usually within a
                      couple of minutes.
                    </p>
                  </div>
                }
              />
            ) : (
              <Admonition
                type="default"
                title={
                  chosenServer
                    ? `Every project runs on its own. This one will run on ${chosenServer.name}`
                    : 'Every project runs on its own, on this server'
                }
                description={
                  <div className="space-y-3">
                    <p className="text-sm leading-normal">
                      After you click Create, Socket starts a separate set of services for this
                      project, with its own keys:
                    </p>
                    <ul className="pl-5 list-disc space-y-1">
                      <li>Its own PostgreSQL database (with pgvector), on its own storage.</li>
                      <li>Its own REST API, Auth and file Storage.</li>
                    </ul>
                    <p className="text-sm leading-normal">
                      It is usually ready in under a minute and needs about 250 MB of memory. It
                      gets scheduled backups of its own, listed under Database, Backups. Realtime
                      and image resizing are switched on for it. The AI features take about 1 GB
                      more, so they start switched off: turn them on under Project Settings,
                      Services. Metrics cover the default project only, for now.
                    </p>
                  </div>
                }
              />
            )}
            <div className="space-y-1">
              <Label_Shadcn_ htmlFor="projectName">Project name</Label_Shadcn_>
              <Input_Shadcn_
                id="projectName"
                placeholder="My project"
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                autoFocus
              />
              {projectName.length > 0 && projectName.trim().length < 3 && (
                <p className="text-sm text-destructive">
                  Project name must be at least 3 characters.
                </p>
              )}
            </div>
            {!IS_PLATFORM && (
              <div className="space-y-1">
                <Label_Shadcn_ htmlFor="projectId">Project ID</Label_Shadcn_>
                <FollowingIdField
                  id="projectId"
                  label="Project ID"
                  value={projectId}
                  following={typedProjectId === null}
                  invalid={!!projectIdError}
                  maxLength={PROJECT_ID_MAX_LENGTH}
                  clean={cleanProjectIdInput}
                  aria-describedby="projectIdHelp"
                  onType={setTypedProjectId}
                  onFollow={() => setTypedProjectId(null)}
                />
                {projectIdError ? (
                  <p id="projectIdHelp" className="text-sm text-destructive">
                    {projectIdError}
                  </p>
                ) : (
                  <p id="projectIdHelp" className="text-xs text-foreground-light">
                    {projectId
                      ? `Used in the dashboard address and in the API address: /projects/${projectId}. It follows the name until you edit it, and you can change it later.`
                      : 'Used in the dashboard address and in the API address. Leave it empty and Socket makes one.'}
                  </p>
                )}
              </div>
            )}
            {!IS_PLATFORM && joinedServers.length > 0 && (
              <div className="space-y-1">
                <Label_Shadcn_ htmlFor="projectServer">Server</Label_Shadcn_>
                <Select_Shadcn_ value={serverId} onValueChange={setServerId}>
                  <SelectTrigger_Shadcn_ id="projectServer">
                    <SelectValue_Shadcn_ />
                  </SelectTrigger_Shadcn_>
                  <SelectContent_Shadcn_>
                    <SelectItem_Shadcn_ value={MAIN_SERVER}>
                      Main server{mainLocation ? ` · ${mainLocation}` : ''}
                    </SelectItem_Shadcn_>
                    {joinedServers.map((server) => (
                      <SelectItem_Shadcn_ key={server.id} value={server.id}>
                        {server.name}
                        {server.location ? ` · ${server.location}` : ''}
                        {server.delayMs !== null ? ` · ${formatDelay(server.delayMs)} away` : ''}
                      </SelectItem_Shadcn_>
                    ))}
                  </SelectContent_Shadcn_>
                </Select_Shadcn_>
                <p className="text-xs text-foreground-light">
                  {chosenServer
                    ? `The database, Auth, Data API and files of this project run on ${chosenServer.name}. Requests still arrive at the main server and travel over the encrypted link, so each one takes ${chosenServer.delayMs !== null ? `about ${formatDelay(chosenServer.delayMs)}` : 'a little'} longer. It cannot be moved to another server yet.`
                    : 'Where the database, Auth, Data API and files of this project run. It cannot be moved to another server yet.'}
                </p>
              </div>
            )}
            {!IS_PLATFORM && (
              <div className="space-y-1">
                <Label_Shadcn_ htmlFor="postgresVersion">Postgres version</Label_Shadcn_>
                <Select_Shadcn_ value={postgresMajor} onValueChange={setPostgresMajor}>
                  <SelectTrigger_Shadcn_
                    id="postgresVersion"
                    className="w-full sm:w-60"
                    aria-describedby="postgresVersionHelp"
                  >
                    <SelectValue_Shadcn_ />
                  </SelectTrigger_Shadcn_>
                  <SelectContent_Shadcn_>
                    {[...POSTGRES_MAJORS].reverse().map((major) => (
                      <SelectItem_Shadcn_ key={major} value={String(major)}>
                        Postgres {major}
                        {major === NEWEST_POSTGRES ? ' (recommended)' : ''}
                      </SelectItem_Shadcn_>
                    ))}
                  </SelectContent_Shadcn_>
                </Select_Shadcn_>
                <p id="postgresVersionHelp" className="text-xs text-foreground-light">
                  {Number(postgresMajor) === NEWEST_POSTGRES
                    ? 'Fits every new project. Choose 15 only if you need TimescaleDB or functions in JavaScript (PLV8), which 17 does not have.'
                    : 'For TimescaleDB or functions in JavaScript (PLV8). You can move the project to 17 later, once it no longer uses them.'}
                </p>
              </div>
            )}
            {computeTierEnabled && (
              <div className="space-y-1">
                <Label_Shadcn_>Compute size</Label_Shadcn_>
                <p className="text-xs text-foreground-light">
                  The dedicated database size for your project. You can resize this later.
                </p>
                <ComputeTierPicker
                  planTier={planTier}
                  value={computeSizeId}
                  onSelect={setComputeSizeId}
                  lockedTierIds={lockedTierIds}
                  lockedReason={lockedReason}
                />
                <ComputeUpgradeUpsell planTier={planTier} />
              </div>
            )}
            {IS_PLATFORM && (
              <>
                <div className="space-y-1">
                  <h3 className="text-sm font-medium">Bring your own LLM keys (optional)</h3>
                  <p className="text-xs text-foreground-light">
                    {aiOnUsEnabled
                      ? 'Add keys to bill your provider directly (reduces cost ~25%). Leave blank to use your platform balance.'
                      : 'Add keys to enable agent + chat features. You can add them later in Settings → LLM Provider Keys.'}
                  </p>
                </div>
                <AIProviderKeysInput
                  value={aiProviderKeys}
                  onChange={setAiProviderKeys}
                  fieldErrors={keyFieldErrors}
                  hideHeader
                />
              </>
            )}
          </div>
        </Panel.Content>
      </Panel>
    </form>
  )
}
