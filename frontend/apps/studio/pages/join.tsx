import { useTheme } from 'next-themes'
import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'
import { cn } from 'ui'

import { OrganizationInvite } from '@/components/interfaces/OrganizationInvite/OrganizationInvite'
import { SelfHostedJoin } from '@/components/interfaces/OrganizationInvite/SelfHostedJoin'
import { BASE_PATH, IS_PLATFORM } from '@/lib/constants'
import type { NextPageWithLayout } from '@/types'

const JoinOrganizationPage: NextPageWithLayout = () => {
  const { resolvedTheme } = useTheme()
  const isDarkMode = resolvedTheme?.includes('dark')

  const [mounted, setMounted] = useState(false)

  const imgUrl = useMemo(
    () =>
      isDarkMode
        ? `${BASE_PATH}/img/socket-light-logo.svg`
        : `${BASE_PATH}/img/socket-dark-logo.svg`,
    [isDarkMode]
  )

  useEffect(() => setMounted(true), [])

  return (
    <>
      <Link href="/organizations" className="flex items-center justify-center gap-4">
        {mounted && (
          <img src={imgUrl} alt="Socket" className="block h-[24px] cursor-pointer rounded" />
        )}
      </Link>
      <OrganizationInvite />
    </>
  )
}

JoinOrganizationPage.getLayout = (page) =>
  // A self-hosted dashboard has its own invitations, which need no account beforehand
  !IS_PLATFORM ? (
    <SelfHostedJoin />
  ) : (
    <div
      className={cn(
        'flex h-full min-h-screen bg-studio',
        'w-full flex-col place-items-center',
        'items-center justify-center gap-8 px-5'
      )}
    >
      {page}
    </div>
  )

export default JoinOrganizationPage
