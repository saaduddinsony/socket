import { readMySQLTable } from '@/lib/api/self-hosted/mysql-connectors'
import { mysqlRoute } from '@/lib/api/self-hosted/mysql-connectors-handler'

export default mysqlRoute({
  GET: (req, ref, id) => readMySQLTable(ref, id, String(req.query.table)),
})
