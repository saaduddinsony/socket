import { describe, expect, it } from 'vitest'

import {
  AI_SECTION_KEYS,
  generateAIRoutes,
  generateOtherRoutes,
  generateProductRoutes,
  generateSettingsRoutes,
  generateToolRoutes,
  isAISection,
} from './NavigationBar.utils'
import type { Project } from '@/data/projects/project-detail-query'

const REF = 'test-project-ref'

const activeProject = { status: 'ACTIVE_HEALTHY' } as Project
const buildingProject = { status: 'COMING_UP' } as Project
const inactiveProject = { status: 'INACTIVE' } as Project

const keys = (routes: { key: string }[]) => routes.map((r) => r.key)

describe('generateToolRoutes', () => {
  it('always returns Table Editor, SQL Editor and Notebooks', () => {
    const routes = generateToolRoutes(REF, activeProject)
    expect(keys(routes)).toEqual(['editor', 'sql', 'notebooks'])
  })

  it('marks routes as disabled when project is not active', () => {
    const routes = generateToolRoutes(REF, inactiveProject)
    expect(routes.every((r) => r.disabled)).toBe(true)
  })

  it('points links to the building URL when project is building', () => {
    const routes = generateToolRoutes(REF, buildingProject)
    expect(routes.every((r) => r.link === `/project/${REF}`)).toBe(true)
  })

  it('returns links as false when ref is undefined', () => {
    const routes = generateToolRoutes(undefined, activeProject)
    expect(routes.every((r) => r.link === undefined)).toBe(true)
  })
})

describe('generateProductRoutes', () => {
  it('includes all product routes when all features are enabled', () => {
    const routes = generateProductRoutes(REF, activeProject, {
      auth: true,
      storage: true,
      edgeFunctions: true,
      realtime: true,
    })
    expect(keys(routes)).toEqual(['database', 'auth', 'storage', 'realtime'])
  })

  it('includes all product routes by default (features default to true)', () => {
    const routes = generateProductRoutes(REF, activeProject)
    expect(keys(routes)).toEqual(['database', 'auth', 'storage', 'realtime'])
  })

  it('excludes auth when auth feature is disabled', () => {
    const routes = generateProductRoutes(REF, activeProject, { auth: false })
    expect(keys(routes)).not.toContain('auth')

    expect(keys(routes)).toContain('database')
    expect(keys(routes)).toContain('storage')
  })

  it('excludes storage when storage feature is disabled', () => {
    const routes = generateProductRoutes(REF, activeProject, { storage: false })
    expect(keys(routes)).not.toContain('storage')
  })

  it('excludes edge functions when edgeFunctions feature is disabled', () => {
    const routes = generateProductRoutes(REF, activeProject, { edgeFunctions: false })
    expect(keys(routes)).not.toContain('functions')
  })

  it('excludes realtime when realtime feature is disabled', () => {
    const routes = generateProductRoutes(REF, activeProject, { realtime: false })
    expect(keys(routes)).not.toContain('realtime')
  })

  it('links auth to overview page when authOverviewPage is enabled', () => {
    const routes = generateProductRoutes(REF, activeProject, { authOverviewPage: true })
    const authRoute = routes.find((r) => r.key === 'auth')
    expect(authRoute?.link).toBe(`/project/${REF}/auth/overview`)
  })

  it('links auth to users page by default', () => {
    const routes = generateProductRoutes(REF, activeProject)
    const authRoute = routes.find((r) => r.key === 'auth')
    expect(authRoute?.link).toBe(`/project/${REF}/auth/users`)
  })

  it('always includes database even when all optional features are disabled', () => {
    const routes = generateProductRoutes(REF, activeProject, {
      auth: false,
      storage: false,
      edgeFunctions: false,
      realtime: false,
    })
    expect(keys(routes)).toEqual(['database'])
  })
})

describe('generateOtherRoutes', () => {
  it('lists Observability and Integrations, and never the removed Advisors or Logs', () => {
    for (const isPlatform of [true, false]) {
      const routes = generateOtherRoutes(REF, activeProject, { isPlatform })
      expect(keys(routes)).toEqual(['observability', 'integrations'])
    }
  })

  it('does not include API Docs nav item', () => {
    const routes = generateOtherRoutes(REF, activeProject, { isPlatform: true })
    expect(keys(routes)).not.toContain('api')
  })
})

describe('generateAIRoutes', () => {
  it('is one sidebar entry for the six AI pages', () => {
    const routes = generateAIRoutes(REF, activeProject)
    expect(keys(routes)).toEqual(['ai'])
    expect(routes[0].link).toBe(`/project/${REF}/agents`)
  })

  it('points at the project home while the project is being set up', () => {
    expect(generateAIRoutes(REF, buildingProject)[0].link).toBe(`/project/${REF}`)
  })

  it('recognises every AI page as part of the section, and nothing else', () => {
    for (const key of AI_SECTION_KEYS) expect(isAISection(key)).toBe(true)
    expect(isAISection('database')).toBe(false)
    expect(isAISection(undefined)).toBe(false)
  })
})

describe('generateSettingsRoutes', () => {
  it('links to general settings on platform', () => {
    const routes = generateSettingsRoutes(REF, undefined, { isPlatform: true })
    const settingsRoute = routes.find((r) => r.key === 'settings')
    expect(settingsRoute?.link).toBe(`/project/${REF}/settings/general`)
  })

  it('links to general settings in self-hosted mode', () => {
    const routes = generateSettingsRoutes(REF, undefined, { isPlatform: false })
    const settingsRoute = routes.find((r) => r.key === 'settings')
    expect(settingsRoute?.link).toBe(`/project/${REF}/settings/general`)
  })

  it('returns a link as false when ref is undefined', () => {
    const routes = generateSettingsRoutes(undefined, undefined, { isPlatform: true })
    const settingsRoute = routes.find((r) => r.key === 'settings')
    expect(settingsRoute?.link).toBe(undefined)
  })

  it('opens the API docs of this project, not an outside page', () => {
    const routes = generateSettingsRoutes(REF, activeProject, { isPlatform: false })
    const docs = routes.find((r) => r.key === 'api-docs')
    expect(docs?.link).toBe(`/project/${REF}/integrations/data_api/docs`)
    expect(docs?.linkElement).toBeUndefined()
  })

  it('leaves Infrastructure to the settings menu', () => {
    const routes = generateSettingsRoutes(REF, activeProject, { isPlatform: false })
    expect(keys(routes)).toEqual(['api-docs', 'settings'])
  })
})
