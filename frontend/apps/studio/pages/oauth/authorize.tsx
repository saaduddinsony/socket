import Head from 'next/head'

import { ConnectAppConsent } from '@/components/interfaces/ConnectApp/ConnectAppConsent'
import type { NextPageWithLayout } from '@/types'

/**
 * "Sign in with Socket": where an app sends a person to approve its access to a project.
 * The dashboard login guards this page like every other, so someone who is signed out is
 * asked to sign in first and comes back here.
 */
const AuthorizeAppPage: NextPageWithLayout = () => null

AuthorizeAppPage.getLayout = () => (
  <>
    <Head>
      <title>Connect an app | Socket</title>
    </Head>
    <ConnectAppConsent />
  </>
)

export default AuthorizeAppPage
