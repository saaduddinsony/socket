import { describe, expect, it } from 'vitest'

import {
  clampTilt,
  clampZoom,
  decodeLand,
  FACING_TILT,
  isFacingViewer,
  MAX_TILT,
  rotateByDrag,
  rotationFacing,
  turnTowards,
  wrapTurn,
  type WorldTopology,
} from './ServerGlobe.utils'
import MapData from '../Settings/Infrastructure/InfrastructureConfiguration/MapData.json'

describe('decodeLand', () => {
  const topology: WorldTopology = {
    arcs: [
      [
        [0, 0],
        [10, 0],
        [10, 10],
      ],
      [
        [0, 0],
        [0, 10],
        [10, 10],
      ],
      [
        [20, 20],
        [30, 20],
        [30, 30],
        [20, 20],
      ],
    ],
    objects: {
      world: {
        geometries: [
          { type: 'Polygon', arcs: [[0, -2]] },
          { type: 'MultiPolygon', arcs: [[[2]]] },
          { type: 'Point' },
        ],
      },
    },
  }

  it('joins arcs into closed rings, walking a negative index backwards', () => {
    const land = decodeLand(topology)
    expect(land.type).toBe('MultiPolygon')
    expect(land.coordinates).toHaveLength(2)
    expect(land.coordinates[0][0]).toEqual([
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
      [0, 0],
    ])
    expect(land.coordinates[1][0]).toHaveLength(4)
  })

  it('returns no land for an object that is not in the file', () => {
    expect(decodeLand(topology, 'moon').coordinates).toEqual([])
  })

  it('reads the world map Studio ships, with every ring closed', () => {
    const land = decodeLand(MapData as unknown as WorldTopology)
    expect(land.coordinates.length).toBeGreaterThan(200)
    land.coordinates.forEach((polygon) =>
      polygon.forEach((ring) => {
        expect(ring.length).toBeGreaterThanOrEqual(4)
        expect(ring[0]).toEqual(ring[ring.length - 1])
      })
    )
  })
})

describe('turning the globe', () => {
  it('faces a place by turning the opposite way', () => {
    const [turn, tilt] = rotationFacing([8.68, 50.11])
    expect(turn).toBeCloseTo(-8.68)
    expect(rotationFacing([90.4, 23.8])[1]).toBeCloseTo(-23.8)
    // Far north: the globe leans only so far, and the place still faces the viewer.
    expect(tilt).toBe(-FACING_TILT)
    expect(isFacingViewer([turn, tilt], [8.68, 50.11])).toBe(true)
  })

  it('never tilts past the limit, even for a place at a pole', () => {
    expect(rotationFacing([0, -90])[1]).toBe(FACING_TILT)
    expect(clampTilt(-200)).toBe(-MAX_TILT)
  })

  it('keeps the turn between -180 and 180', () => {
    expect(wrapTurn(190)).toBe(-170)
    expect(wrapTurn(-190)).toBe(170)
    expect(wrapTurn(540)).toBe(-180)
  })

  it('moves the surface with the pointer: a quarter turn for a drag of a quarter of the way round', () => {
    const radius = 100
    const quarter = (Math.PI * radius) / 2
    const [turn, tilt] = rotateByDrag([0, 0], quarter, 0, radius)
    expect(turn).toBeCloseTo(90)
    expect(tilt).toBe(0)
    expect(rotateByDrag([0, 0], 0, 10000, radius)[1]).toBe(-MAX_TILT)
  })

  it('takes the short way round when turning to a place', () => {
    const half = turnTowards([170, 0], [-170, 20], 0.5)
    expect(half[0]).toBeCloseTo(-180)
    expect(half[1]).toBeCloseTo(10)
    expect(turnTowards([0, 0], [40, 10], 2)).toEqual([40, 10])
  })

  it('keeps zoom inside its limits', () => {
    expect(clampZoom(0.2)).toBe(1)
    expect(clampZoom(9)).toBe(3)
  })
})

describe('isFacingViewer', () => {
  it('shows a place the globe is turned to and hides the far side', () => {
    const frankfurt: [number, number] = [8.68, 50.11]
    expect(isFacingViewer(rotationFacing(frankfurt), frankfurt)).toBe(true)
    expect(isFacingViewer([171.32, 35], frankfurt)).toBe(false)
  })

  it('hides a place sitting on the very edge', () => {
    expect(isFacingViewer([0, 0], [89, 0])).toBe(false)
    expect(isFacingViewer([0, 0], [80, 0])).toBe(true)
  })
})
