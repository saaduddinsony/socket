// Whether each project is apart from the others, for the operator API. Read from Docker on the
// server that the project runs on, never from the setting: a move may still be under way.

import { callCluster } from '../cluster'
import { callProvisioner } from '../project-stack'

type Standing = 'own' | 'partly' | 'shared'
type Place = { ref: string; server_id: string | null }

const unlessSilent = <T>(work: Promise<T>): Promise<T | null> => work.catch(() => null)

/** `true` or `false` by project, and `null` where the server could not say. */
export async function separationOf(places: Place[]): Promise<Map<string, boolean | null>> {
  const here = await unlessSilent(callProvisioner<{ projects: Record<string, Standing> }>('GET', '/networks'))
  const answers = await Promise.all(
    places.map(async ({ ref, server_id }): Promise<[string, boolean | null]> => {
      // The first project is on the network of Socket's own services
      if (ref === 'default') return [ref, false]
      const state = here?.projects?.[ref]
      if (!state) return [ref, null]
      if (!server_id || state !== 'own') return [ref, state === 'own']
      const there = await unlessSilent(
        callCluster<{ networks?: Standing }>('GET', `/servers/${server_id}/projects/${ref}`)
      )
      return [ref, there?.networks ? there.networks === 'own' : null]
    })
  )
  return new Map(answers)
}
