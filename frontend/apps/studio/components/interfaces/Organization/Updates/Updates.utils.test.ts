import { describe, expect, it } from 'vitest'

import { describeFailure, progressSteps } from './Updates.utils'
import {
  generateOrganizationSettingsMenuItems,
  generateOrganizationSettingsSections,
} from '@/components/layouts/ProjectLayout/OrganizationSettingsLayout'

describe('progressSteps', () => {
  it('marks every step but the last as done', () => {
    const steps = progressSteps(
      {
        state: 'running',
        step: 'Writing the new files',
        steps: [
          { step: 'Downloading the release', at: '2026-01-01T00:00:00Z' },
          { step: 'Saving the current version', at: '2026-01-01T00:00:01Z' },
          { step: 'Writing the new files', at: '2026-01-01T00:00:02Z' },
        ],
      },
      false
    )
    expect(steps).toEqual([
      { label: 'Downloading the release', done: true },
      { label: 'Saving the current version', done: true },
      { label: 'Writing the new files', done: false },
    ])
  })

  it('lists a repeated step once', () => {
    const steps = progressSteps(
      {
        state: 'running',
        step: 'Checking that everything runs',
        steps: [
          { step: 'Checking that everything runs', at: '2026-01-01T00:00:00Z' },
          { step: 'Checking that everything runs', at: '2026-01-01T00:00:03Z' },
        ],
      },
      false
    )
    expect(steps).toEqual([{ label: 'Checking that everything runs', done: false }])
  })

  it('shows the step Studio reports before the updater wrote a line', () => {
    expect(progressSteps({ state: 'running', step: 'Backing up the database' }, false)).toEqual([
      { label: 'Backing up the database', done: false },
    ])
  })

  it('says it is waiting while Studio itself restarts', () => {
    const steps = progressSteps({ state: 'running', step: 'Restarting the services' }, true)
    expect(steps).toEqual([
      { label: 'Restarting the services', done: true },
      { label: 'Waiting for Socket to come back', done: false },
    ])
  })

  it('has nothing to show without a job', () => {
    expect(progressSteps(undefined, false)).toEqual([])
  })
})

describe('describeFailure', () => {
  it('says the server is still on its version after going back', () => {
    expect(describeFailure({ state: 'failed', version: '1.2.0', rolledBack: true }, '1.1.0')).toBe(
      'The update to 1.2.0 did not work. Socket is still on version 1.1.0.'
    )
  })

  it('does not name a version it does not know', () => {
    expect(describeFailure({ state: 'failed', version: '1.2.0', rolledBack: true }, null)).toBe(
      'The update to 1.2.0 did not work. Socket runs the version it had.'
    )
  })

  it('does not claim the server went back when it did not', () => {
    expect(describeFailure({ state: 'failed', version: '1.2.0', rolledBack: false }, '1.1.0')).toBe(
      'The update to 1.2.0 failed and going back did not work. Check the server.'
    )
  })

  it('does not claim anything when the updater stopped without a word', () => {
    expect(describeFailure({ state: 'failed', version: '1.2.0', rolledBack: null }, '1.1.0')).toBe(
      'The update to 1.2.0 stopped before it finished. Check that everything runs.'
    )
  })
})

describe('organization settings menu', () => {
  it('links to the Updates page on a self-hosted server', () => {
    const items = generateOrganizationSettingsMenuItems({ slug: 'my-org' })
    expect(items).toContainEqual({ key: 'updates', label: 'Updates', href: '/org/my-org/updates' })

    const links = generateOrganizationSettingsSections({
      slug: 'my-org',
      currentPath: '/org/my-org/updates',
    }).flatMap((section) => section.links)
    expect(links.find((link) => link.label === 'Updates')?.isActive).toBe(true)
  })
})
