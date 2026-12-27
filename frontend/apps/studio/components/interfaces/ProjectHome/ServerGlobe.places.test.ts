import { describe, expect, it } from 'vitest'

import { KNOWN_PLACES, nearestPlace, searchPlaces } from './ServerGlobe.places'

describe('known places', () => {
  it('has valid, unique entries', () => {
    const names = new Set(KNOWN_PLACES.map((place) => place.name))
    expect(names.size).toBe(KNOWN_PLACES.length)
    KNOWN_PLACES.forEach((place) => {
      expect(Math.abs(place.latitude)).toBeLessThanOrEqual(90)
      expect(Math.abs(place.longitude)).toBeLessThanOrEqual(180)
    })
  })

  it('finds a city by the start of its name, whatever the case or accents', () => {
    expect(searchPlaces('fra')[0].name).toBe('Frankfurt, Germany')
    expect(searchPlaces('SAO')[0].name).toBe('São Paulo, Brazil')
  })

  it('also finds a city by its country, after names that start with the text', () => {
    const names = searchPlaces('ind', 10).map((place) => place.name)
    expect(names).toContain('Mumbai, India')
    expect(searchPlaces('')).toEqual([])
    expect(searchPlaces('germany', 2)).toHaveLength(2)
  })

  it('names a clicked point after a city close by, and nothing far from any', () => {
    expect(nearestPlace([90.3, 23.7])?.name).toBe('Dhaka, Bangladesh')
    expect(nearestPlace([-140, 0])).toBeNull()
  })
})
