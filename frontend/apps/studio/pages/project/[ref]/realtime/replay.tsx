import { PageContainer } from "ui-patterns/PageContainer";
import {
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from "ui-patterns/PageHeader";

import { RealtimeReplay } from "@/components/interfaces/Realtime/Replay";
import DefaultLayout from "@/components/layouts/DefaultLayout";
import RealtimeLayout from "@/components/layouts/RealtimeLayout/RealtimeLayout";
import type { NextPageWithLayout } from "@/types";

const RealtimeReplayPage: NextPageWithLayout = () => {
  return (
    <>
      <PageHeader size="default">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>Replay</PageHeaderTitle>
            <PageHeaderDescription>
              Send apps the messages they missed on a private channel while they
              were offline
            </PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="default">
        <RealtimeReplay />
      </PageContainer>
    </>
  );
};

RealtimeReplayPage.getLayout = (page) => (
  <DefaultLayout>
    <RealtimeLayout title="Replay">{page}</RealtimeLayout>
  </DefaultLayout>
);

export default RealtimeReplayPage;
