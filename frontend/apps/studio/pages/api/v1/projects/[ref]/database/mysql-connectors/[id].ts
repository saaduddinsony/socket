import { deleteMySQLConnector, updateMySQLConnector } from '@/lib/api/self-hosted/mysql-connectors'
import { mysqlRoute } from '@/lib/api/self-hosted/mysql-connectors-handler'

export default mysqlRoute({
  PATCH: (req, ref, id) => updateMySQLConnector(ref, id, req.body ?? {}),
  DELETE: (_, ref, id) => deleteMySQLConnector(ref, id),
})
