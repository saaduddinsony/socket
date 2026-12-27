// Which project's saved queries a request is about. The queries themselves are files, see
// snippets.utils.ts.

import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '../apiWrapper'
import { assignSnippets, getUnassignedSnippets } from '../snippets.utils'
import { ensureMetadataSchema, getSocketProjectByRef } from './metadata'
import { runWithDefaultStack } from './project-stack'
import { executeQuery } from './query'
import { requireCaller, roleForProject, sendError } from './team/request'
import { atLeast, ROLE } from './team/roles'
import { TeamError } from './team/team-error'
import { seesData } from './team/withheld'

const shared = globalThis as unknown as { __socketQueriesAssigned?: Promise<void> }

/**
 * Queries from before every project had a folder of its own stay where they are when the server
 * has several projects: only its owners see them, and say where they belong. A server that has
 * nothing but the first project leaves no doubt, so there they move to it.
 */
async function assignWhenCertain(): Promise<void> {
  if ((await getUnassignedSnippets()).length === 0) return
  const projects = await runWithDefaultStack(async () => {
    await ensureMetadataSchema()
    // Deleted projects count until their data is gone. A branch belongs to its project.
    return executeQuery<{ others: boolean }>({
      query: `SELECT EXISTS (
        SELECT 1 FROM _socket_metadata.projects
        WHERE ref <> 'default' AND branch_of IS DISTINCT FROM 'default'
      ) AS others`,
    })
  })
  if (projects.error) throw projects.error
  if (projects.data?.[0]?.others !== false) return
  const moved = await assignSnippets('default')
  console.log(`Moved ${moved} saved queries to the first project, the only one of this server`)
}

export function assignSavedQueries(): Promise<void> {
  shared.__socketQueriesAssigned ??= assignWhenCertain().catch((error) => {
    shared.__socketQueriesAssigned = undefined
    throw error
  })
  return shared.__socketQueriesAssigned
}

/**
 * The project whose saved queries a request is about. A branch works with the queries of the
 * project it was made from, for people who may use those there too.
 */
export async function savedQueriesOf(
  req: NextApiRequest
): Promise<{ queriesOf: string; seesSql: boolean }> {
  const { ref } = req.query
  if (typeof ref !== 'string' || !ref) throw new TeamError(400, 'A project is needed')
  await assignSavedQueries()
  if (ref === 'default') return { queriesOf: ref, seesSql: seesData(req) }
  const project = await runWithDefaultStack(() => getSocketProjectByRef(ref))
  if (!project?.branch_of) return { queriesOf: ref, seesSql: seesData(req) }
  const caller = await requireCaller(req)
  const needed = req.method === 'GET' ? ROLE.READ_ONLY : ROLE.DEVELOPER
  const role = await roleForProject(caller.id, project.branch_of)
  if (!atLeast(role, needed)) {
    throw new TeamError(
      403,
      'The saved queries of a branch belong to the project it was made from, and your role there does not allow this.'
    )
  }
  return {
    queriesOf: project.branch_of,
    seesSql: seesData(req) && atLeast(role, ROLE.DEVELOPER),
  }
}

/**
 * A route about saved queries: `queriesOf` is the project they belong to, and `seesSql` says
 * whether whoever asks may read them or only their names.
 */
export const savedQueriesRoute =
  (
    handler: (
      req: NextApiRequest,
      res: NextApiResponse,
      queriesOf: string,
      seesSql: boolean
    ) => Promise<any>
  ) =>
  (req: NextApiRequest, res: NextApiResponse) =>
    apiWrapper(req, res, async () => {
      let found: Awaited<ReturnType<typeof savedQueriesOf>>
      try {
        found = await savedQueriesOf(req)
      } catch (error) {
        return sendError(res, error)
      }
      return handler(req, res, found.queriesOf, found.seesSql)
    })
