// What a database holds, as the lists the pages ask for by address (/platform/pg-meta/<ref>/tables
// and so on). The queries are those of the dashboard's own package.
import pgMeta from '../../../frontend/packages/pg-meta/src/index'

const kinds = {
  tables: pgMeta.tables,
  views: pgMeta.views,
  'materialized-views': pgMeta.materializedViews,
  'foreign-tables': pgMeta.foreignTables,
  policies: pgMeta.policies,
  publications: pgMeta.publications,
  triggers: pgMeta.triggers,
  types: pgMeta.types,
  extensions: pgMeta.extensions,
  'column-privileges': pgMeta.columnPrivileges,
  'table-privileges': pgMeta.tablePrivileges,
  functions: pgMeta.functions,
  schemas: pgMeta.schemas,
  roles: pgMeta.roles,
  indexes: pgMeta.indexes,
  columns: pgMeta.columns,
}

export const listSql = (kind, params) => {
  if (!Object.hasOwn(kinds, kind)) return null
  const names = (name) => {
    const all = params.getAll(name).concat(params.getAll(`${name}[]`)).flatMap((value) => value.split(',')).filter(Boolean)
    return all.length ? all : undefined
  }
  const number = (name) => (params.get(name) ? Number(params.get(name)) : undefined)
  return kinds[kind].list({
    includeSystemSchemas: params.get('include_system_schemas') === 'true' || (kind === 'triggers' || kind === 'types' || kind === 'policies'),
    includeColumns: params.get('include_columns') !== 'false' && params.get('includeColumns') !== 'false',
    includedSchemas: names('included_schemas'),
    excludedSchemas: names('excluded_schemas'),
    limit: number('limit'),
    offset: number('offset'),
  }).sql
}
