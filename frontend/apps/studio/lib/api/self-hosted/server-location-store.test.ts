import { beforeEach, describe, expect, it, vi } from 'vitest'

const executeQuery = vi.fn()
vi.mock('./query', () => ({ executeQuery: (...args: unknown[]) => executeQuery(...args) }))
vi.mock('./metadata', () => ({ ensureMetadataSchema: vi.fn(async () => {}) }))

import {
  locationFromInput,
  parseLocationInput,
  resolveServerLocation,
  saveServerLocation,
} from './server-location-store'

describe('parseLocationInput', () => {
  it('accepts a name with coordinates and trims it', () => {
    expect(parseLocationInput({ name: '  Dhaka, Bangladesh ', latitude: 23.81034, longitude: 90.41251 })).toEqual({
      name: 'Dhaka, Bangladesh',
      latitude: 23.8103,
      longitude: 90.4125,
    })
  })

  it.each([
    [{ latitude: 1, longitude: 1 }, 'name'],
    [{ name: 'x'.repeat(81), latitude: 1, longitude: 1 }, 'under 80'],
    [{ name: 'A', latitude: 91, longitude: 1 }, 'Latitude'],
    [{ name: 'A', latitude: '10', longitude: 1 }, 'Latitude'],
    [{ name: 'A', latitude: 1, longitude: -181 }, 'Longitude'],
    [null, 'name'],
  ])('refuses %j', (body, reason) => {
    const result = parseLocationInput(body)
    expect(typeof result).toBe('string')
    expect(result).toContain(reason)
  })
})

describe('locationFromInput', () => {
  it('gives the shape the pages already read, with longitude first', () => {
    expect(locationFromInput({ name: 'Frankfurt, Germany', latitude: 50.11, longitude: 8.68 })).toMatchObject({
      configured: true,
      region: 'Frankfurt, Germany',
      city: 'Frankfurt',
      country: 'Germany',
      coordinates: [8.68, 50.11],
    })
  })
})

describe('resolveServerLocation', () => {
  beforeEach(() => {
    executeQuery.mockReset()
  })
  const env = { SOCKET_SERVER_LOCATION: 'Paris, France', SOCKET_SERVER_COORDINATES: '48.85,2.35' }

  it('prefers the place set in the dashboard', async () => {
    executeQuery.mockResolvedValue({ data: [{ name: 'Dhaka', latitude: 23.81, longitude: 90.41 }] })
    const location = await resolveServerLocation(env)
    expect(location).toMatchObject({ source: 'dashboard', region: 'Dhaka', coordinates: [90.41, 23.81] })
  })

  it('falls back to the environment settings when nothing is stored', async () => {
    executeQuery.mockResolvedValue({ data: [] })
    expect(await resolveServerLocation(env)).toMatchObject({ source: 'environment', region: 'Paris, France' })
  })

  it('falls back to the environment when the database cannot be asked', async () => {
    executeQuery.mockRejectedValue(new Error('down'))
    expect(await resolveServerLocation(env)).toMatchObject({ source: 'environment' })
  })

  it('says nothing is set when neither has a place', async () => {
    executeQuery.mockResolvedValue({ data: [] })
    expect(await resolveServerLocation({})).toMatchObject({ source: 'none', configured: false, coordinates: null })
  })
})

describe('resolveServerLocation with detection', () => {
  beforeEach(() => {
    executeQuery.mockReset()
    executeQuery.mockResolvedValue({ data: [] })
  })
  const singapore = {
    name: 'Singapore',
    latitude: 1.35,
    longitude: 103.82,
    accuracy: 'region' as const,
    via: 'Oracle Cloud ap-singapore-1',
  }

  it('uses the hosting company region when nothing was set by hand', async () => {
    const location = await resolveServerLocation({}, { hostname: 'example.org', detect: async () => singapore })
    expect(location).toMatchObject({
      source: 'detected',
      configured: true,
      region: 'Singapore',
      coordinates: [103.82, 1.35],
      detectedVia: 'Oracle Cloud ap-singapore-1',
    })
  })

  it('marks a country worked out from the address as approximate', async () => {
    const detect = async () => ({ ...singapore, name: 'Bangladesh', accuracy: 'country' as const, via: 'address' })
    expect(await resolveServerLocation({}, { hostname: 'example.org', detect })).toMatchObject({
      source: 'approximate',
      country: 'Bangladesh',
      city: null,
    })
  })

  it('never detects when a place was set by hand, in the dashboard or the environment', async () => {
    const detect = vi.fn(async () => singapore)
    const env = { SOCKET_SERVER_LOCATION: 'Paris, France' }
    expect(await resolveServerLocation(env, { hostname: 'example.org', detect })).toMatchObject({ source: 'environment' })
    executeQuery.mockResolvedValue({ data: [{ name: 'Dhaka', latitude: 23.81, longitude: 90.41 }] })
    expect(await resolveServerLocation({}, { hostname: 'example.org', detect })).toMatchObject({ source: 'dashboard' })
    expect(detect).not.toHaveBeenCalled()
  })

  it('does not look when detection is switched off', async () => {
    const detect = vi.fn(async () => singapore)
    const env = { SOCKET_SERVER_LOCATION_DETECT: 'off' }
    expect(await resolveServerLocation(env, { hostname: 'example.org', detect })).toMatchObject({ source: 'none' })
    expect(detect).not.toHaveBeenCalled()
  })

  it('says nothing is set when detection finds nothing or fails', async () => {
    expect(await resolveServerLocation({}, { hostname: 'example.org', detect: async () => null })).toMatchObject({ source: 'none' })
    const failing = async () => {
      throw new Error('no network')
    }
    expect(await resolveServerLocation({}, { hostname: 'example.org', detect: failing })).toMatchObject({ source: 'none' })
  })
})

describe('saveServerLocation', () => {
  it('writes the row for the main server with values as parameters', async () => {
    executeQuery.mockReset()
    executeQuery.mockResolvedValue({ data: [] })
    await saveServerLocation({ name: "O'Fallon", latitude: 38.8, longitude: -90.7 })
    const call = executeQuery.mock.calls[0][0]
    expect(call.parameters).toEqual(['main', "O'Fallon", 38.8, -90.7])
    expect(call.query).not.toContain("O'Fallon")
  })
})
