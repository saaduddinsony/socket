import { useParams } from 'common'
import { ArrowRight, Bot, Key } from 'lucide-react'
import Link from 'next/link'
import { Button } from 'ui'

import DefaultLayout from '@/components/layouts/DefaultLayout'
import { SettingsLayout } from '@/components/layouts/ProjectSettingsLayout/SettingsLayout'
import { InteractiveCopilotAvatar } from '@/components/interfaces/AI/ProjectCopilot/InteractiveCopilotAvatar'
import { SIDEBAR_KEYS } from '@/components/layouts/ProjectLayout/LayoutSidebar/LayoutSidebarProvider'
import { useSidebarManagerSnapshot } from '@/state/sidebar-manager-state'
import type { NextPageWithLayout } from '@/types'

const CopilotSettingsPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  const projectRef = (ref as string) || 'default'
  const { openSidebar } = useSidebarManagerSnapshot()

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-4xl mx-auto py-8 px-6 space-y-6">
        {/* Header Hero */}
        <div className="rounded-xl border border-default bg-surface-100/60 p-6 flex items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <InteractiveCopilotAvatar size="small" isAwake={true} />
              <h2 className="text-lg font-semibold text-foreground">Project Copilot</h2>
            </div>
            <p className="text-sm text-foreground-lighter max-w-xl">
              Lists your tables, gives you statements to start from and tells you where your keys
              are. Its answers are prepared: it doesn't use an AI model yet and can't change
              anything in your project.
            </p>
          </div>
          <Button
            type="primary"
            size="tiny"
            icon={<Bot size={14} />}
            onClick={() => openSidebar(SIDEBAR_KEYS.PROJECT_COPILOT)}
          >
            Launch Copilot
          </Button>
        </div>

        {/* AI LLM Provider Keys Card */}
        <div className="rounded-xl border border-default bg-surface-100/60 p-6 space-y-4">
          <div className="flex items-center gap-2">
            <Key size={18} className="text-brand-600" />
            <h3 className="text-base font-medium text-foreground">LLM keys</h3>
          </div>
          <p className="text-sm text-foreground-lighter">
            Your agents and knowledge bases use the keys of your AI providers. Project Copilot
            doesn't use them yet.
          </p>

          <div className="pt-2 flex items-center justify-between border-t border-default">
            <div>
              <p className="text-sm font-medium text-foreground">LLM Provider Keys</p>
              <p className="text-xs text-foreground-muted">
                Configure OpenAI, Anthropic, Gemini, and Groq API keys for this project.
              </p>
            </div>
            <Button asChild type="default" size="tiny" iconRight={<ArrowRight size={13} />}>
              <Link href={`/project/${projectRef}/settings/llm-keys`}>Configure LLM Keys</Link>
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

CopilotSettingsPage.getLayout = (page) => (
  <DefaultLayout>
    <SettingsLayout title="Copilot Settings">{page}</SettingsLayout>
  </DefaultLayout>
)

export default CopilotSettingsPage
