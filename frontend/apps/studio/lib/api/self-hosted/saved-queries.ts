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
export async function savedQueriesOf(req: NextApiRequest): Promise<string> {
  const { ref } = req.query
  if (typeof ref !== 'string' || !ref) throw new TeamError(400, 'A project is needed')
  await assignSavedQueries()
  if (ref === 'default') return ref
  const project = await runWithDefaultStack(() => getSocketProjectByRef(ref))
  if (!project?.branch_of) return ref
  const caller = await requireCaller(req)
  const needed = req.method === 'GET' ? ROLE.READ_ONLY : ROLE.DEVELOPER
  if (!atLeast(await roleForProject(caller.id, project.branch_of), needed)) {
    throw new TeamError(
      403,
      'The saved queries of a branch belong to the project it was made from, and your role there does not allow this.'
    )
  }
  return project.branch_of
}

/** A route about saved queries: `queriesOf` is the project they belong to. */
export const savedQueriesRoute =
  (handler: (req: NextApiRequest, res: NextApiResponse, queriesOf: string) => Promise<any>) =>
  (req: NextApiRequest, res: NextApiResponse) =>
    apiWrapper(req, res, async () => {
      let queriesOf: string
      try {
        queriesOf = await savedQueriesOf(req)
      } catch (error) {
        return sendError(res, error)
      }
      return handler(req, res, queriesOf)
    })
