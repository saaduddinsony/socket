import { SocketBranches } from '@/components/interfaces/BranchManagement/SocketBranches'
import BranchLayout from '@/components/layouts/BranchLayout/BranchLayout'
import { DefaultLayout } from '@/components/layouts/DefaultLayout'
import type { NextPageWithLayout } from '@/types'

const BranchesPage: NextPageWithLayout = () => <SocketBranches />

BranchesPage.getLayout = (page) => (
  <DefaultLayout>
    <BranchLayout>{page}</BranchLayout>
  </DefaultLayout>
)

export default BranchesPage
