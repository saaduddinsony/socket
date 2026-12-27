import { useParams } from 'common'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Badge, Button, Card, CardContent } from 'ui'
import { Admonition } from 'ui-patterns'

import {
  useStripeConnectionQuery,
  useStripeSyncNowMutation,
} from '@/data/database-integrations/stripe/stripe-connection'

/** Whether the copy is kept current, and by what. */
export const StripeConnectionCard = ({ onEnterKey }: { onEnterKey: () => void }) => {
  const { ref } = useParams()
  const { data, error } = useStripeConnectionQuery(ref)
  const { mutate: syncNow, isPending } = useStripeSyncNowMutation(ref)

  if (error) {
    return (
      <Admonition
        type="warning"
        className="mb-4"
        title="Could not check the connection to Stripe"
        description={error.message}
      />
    )
  }
  if (!data) return null

  // After a restore on another server the tables are here and the key is not
  if (!data.connected) {
    return (
      <Admonition
        type="warning"
        className="mb-4"
        title="This server has no Stripe key"
        description="The tables hold the data as it was last copied, and nothing new arrives. Backups never contain the key, so it has to be entered again after a restore on another server."
        actions={
          <Button type="default" onClick={onEnterKey}>
            Enter the key
          </Button>
        }
      />
    )
  }

  const isBusy = data.syncing || isPending
  return (
    <Card className="mb-4">
      <CardContent className="flex flex-wrap items-center justify-between gap-4 p-6">
        <div className="min-w-0 max-w-xl">
          <p className="flex items-center gap-2 text-sm text-foreground m-0">
            Connection to Stripe
            <Badge variant={data.mode === 'live' ? 'success' : 'default'}>
              {data.mode === 'live' ? 'Live data' : 'Test data'}
            </Badge>
          </p>
          <p className="text-sm text-foreground-light mt-1 m-0">
            {data.webhook === 'on'
              ? 'Stripe sends every change as it happens. Everything is checked again once a day.'
              : `Changes do not arrive at once: ${data.webhookProblem ?? 'Stripe has no address to send them to.'} Everything is copied again every 6 hours instead.`}
          </p>
        </div>
        <div className="flex gap-2">
          <Button type="default" onClick={onEnterKey}>
            Change key
          </Button>
          <Button
            type="default"
            disabled={isBusy}
            icon={isBusy ? <Loader2 className="animate-spin" /> : undefined}
            onClick={() =>
              syncNow(undefined, {
                onSuccess: () => toast.success('Copying your Stripe data again'),
                onError: (error) => toast.error(error.message),
              })
            }
          >
            {isBusy ? 'Copying' : 'Copy now'}
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
