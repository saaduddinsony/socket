import { syncMySQLConnector } from '@/lib/api/self-hosted/mysql-connectors'
import { mysqlRoute } from '@/lib/api/self-hosted/mysql-connectors-handler'

export default mysqlRoute({ POST: (_, ref, id) => syncMySQLConnector(ref, id) })
