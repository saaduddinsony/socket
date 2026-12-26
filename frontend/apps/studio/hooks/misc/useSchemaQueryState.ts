import { LOCAL_STORAGE_KEYS, useParams } from 'common'
import { parseAsString, useQueryState } from 'nuqs'
import { useEffect, useMemo } from 'react'

import { useSelectedProjectQuery } from './useSelectedProject'

/**
 * This hook wraps useQueryState because useQueryState imports app router for some reason which breaks the SSR in
 * the playwright tests. I've localized the issue to "NODE_ENV='test'" in the playwright tests.
 */
const useIsomorphicUseQueryState = (defaultSchema: string) => {
  if (typeof window === 'undefined') {
    return [defaultSchema, () => {}] as const
  } else {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    return useQueryState(
      'schema',
      parseAsString.withDefault(defaultSchema).withOptions({
        clearOnDefault: false,
      })
    )
  }
}

export const useQuerySchemaState = () => {
  const { ref } = useParams()

  const { data: project } = useSelectedProjectQuery()
  const knownSchema = (project as { db_schema?: string } | undefined)?.db_schema

  const projectDefaultSchema = useMemo(() => {
    // A project with a stack of its own has a whole database, so its tables are in `public`.
    // Only projects of the old kind live in a schema named after them.
    if (knownSchema) return knownSchema
    if (!ref || ref === 'default') return 'public'
    return `project_${ref.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`
  }, [ref, knownSchema])

  const defaultSchema =
    typeof window !== 'undefined' && !!window.localStorage && ref && ref.length > 0
      ? window.localStorage.getItem(LOCAL_STORAGE_KEYS.LAST_SELECTED_SCHEMA(ref)) ||
        projectDefaultSchema
      : projectDefaultSchema

  // cache the original default schema so that it's not changed by another tab and cause issues in the app (saving a
  // table on the wrong schema)
  const originalDefaultSchema = useMemo(() => defaultSchema, [ref, defaultSchema])
  const [schema, setSelectedSchema] = useIsomorphicUseQueryState(originalDefaultSchema)

  useEffect(() => {
    // Update the schema in local storage on every change
    if (typeof window !== 'undefined' && !!window.localStorage && ref && ref.length > 0) {
      window.localStorage.setItem(LOCAL_STORAGE_KEYS.LAST_SELECTED_SCHEMA(ref), schema)
    }
  }, [schema, ref])

  return { selectedSchema: schema, setSelectedSchema }
}
