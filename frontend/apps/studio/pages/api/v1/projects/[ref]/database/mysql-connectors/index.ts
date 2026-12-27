import {
  createMySQLConnector,
  listMySQLConnectors,
  mysqlSupport,
} from '@/lib/api/self-hosted/mysql-connectors'
import { mysqlRoute } from '@/lib/api/self-hosted/mysql-connectors-handler'

export default mysqlRoute(
  {
    GET: async (_, ref) => ({
      support: await mysqlSupport(),
      connectors: await listMySQLConnectors(ref),
    }),
    POST: (req, ref) => createMySQLConnector(ref, req.body ?? {}),
  },
  true
)
