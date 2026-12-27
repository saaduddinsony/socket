import { listMySQLTables } from '@/lib/api/self-hosted/mysql-connectors'
import { mysqlRoute } from '@/lib/api/self-hosted/mysql-connectors-handler'

export default mysqlRoute({ GET: (_, ref, id) => listMySQLTables(ref, id) })
