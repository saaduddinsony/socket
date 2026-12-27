import { contractRoute, fail } from '@/lib/api/self-hosted/contract/caller'
import { SOCKET_RELEASE } from '@/lib/api/self-hosted/contract/version'
import { takeSample } from '@/lib/api/self-hosted/metrics'
import { currentStack } from '@/lib/api/self-hosted/project-stack'
import { toPrometheus } from '@/lib/api/self-hosted/prometheus'

/**
 * GET /socket/v1/metrics: the server's measurements for Prometheus and Grafana.
 * Service key only, sent as `Authorization: Bearer <service key>`.
 */
export default contractRoute({ needs: 'service', methods: ['GET'] }, async (_req, res) => {
  // These are measurements of the whole server, so one project's key must not open them
  if (currentStack().ref !== 'default') {
    return fail(
      res,
      404,
      'Metrics describe the whole server. Read them at /socket/v1/metrics with the service key of the default project.'
    )
  }
  const body = toPrometheus(await takeSample(), SOCKET_RELEASE)
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  res.status(200).send(body)
})
