import { expect, it, vi } from 'vitest'

import { getLints } from './lints'
import { runWithProjectStack, type ProjectStack } from './project-stack'

const note = (schema?: string) => ({ name: 'rls_disabled_in_public', metadata: schema && { schema } })
const notes = ['public', '_socket_metadata', '_realtime', 'storage_vectors', 'ai', undefined].map(note)
vi.mock('./query', () => ({ executeQuery: vi.fn(async () => ({ data: notes })) }))

const schemas = async (stack: Partial<ProjectStack>) => {
  const { data } = await runWithProjectStack(stack as ProjectStack, () => getLints({}))
  return data!.map(({ metadata }) => metadata?.schema)
}

it('leaves out what Socket keeps in the database, and nothing of the person', async () => {
  expect(await schemas({ kind: 'default', services: {} })).toEqual(['public', undefined])
  // Without the AI service, a schema of that name is somebody's own
  expect(await schemas({ kind: 'stack', services: {} })).toEqual(['public', 'ai', undefined])
  expect(await schemas({ kind: 'stack', services: { ai: true } })).toEqual(['public', undefined])
})
