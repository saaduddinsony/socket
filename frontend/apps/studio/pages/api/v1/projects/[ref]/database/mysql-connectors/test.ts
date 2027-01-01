import { testMySQLConnector } from '@/lib/api/self-hosted/mysql-connectors'
import { mysqlRoute } from '@/lib/api/self-hosted/mysql-connectors-handler'

export default mysqlRoute({ POST: (req) => testMySQLConnector(req.body ?? {}) })
