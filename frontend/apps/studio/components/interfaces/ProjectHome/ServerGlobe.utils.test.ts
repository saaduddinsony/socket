import { geoOrthographic } from 'd3-geo'
import { describe, expect, it } from 'vitest'

import {
  clampTilt,
  clampZoom,
  decodeLand,
  directionOf,
  FACING_TILT,
  isFacingViewer,
  isInView,
  landDots,
  lineBetween,
  MAX_TILT,
  rotateByDrag,
  rotationFacing,
  seenFrom,
  swayAfter,
  turnTowards,
  viewAxes,
  wrapTurn,
  type LonLat,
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

describe('what the viewer sees', () => {
  it('puts every place where d3 puts it, so pins, dots and clicks agree', () => {
    const places: LonLat[] = [
      [8.68, 50.11],
      [90.4, 23.8],
      [-46.6, -23.5],
      [151.2, -33.9],
      [-179, 65],
    ]
    const rotations: [number, number][] = [
      [0, 0],
      [-90.4, -23.8],
      [46, 23.5],
      [160, 60],
    ]
    rotations.forEach((rotation) => {
      const projection = geoOrthographic().translate([0, 0]).scale(1).rotate(rotation)
      const axes = viewAxes(rotation)
      places.forEach((place) => {
        const [x, y, z] = seenFrom(axes, directionOf(place))
        const [px, py] = projection(place) as [number, number]
        expect(x).toBeCloseTo(px, 6)
        expect(-y).toBeCloseTo(py, 6)
        expect(Math.hypot(x, y, z)).toBeCloseTo(1, 6)
      })
    })
  })
})

describe('landDots', () => {
  const land = decodeLand(MapData as unknown as WorldTopology)
  const dots = landDots(land, 16000)
  const nearest = ([lon, lat]: LonLat) => {
    const [x, y, z] = directionOf([lon, lat])
    let best = -1
    for (let i = 0; i < dots.length; i += 3) {
      best = Math.max(best, dots[i] * x + dots[i + 1] * y + dots[i + 2] * z)
    }
    return (Math.acos(Math.min(1, best)) * 180) / Math.PI
  }

  it('covers about as much of the ball as land does', () => {
    const share = dots.length / 3 / 16000
    expect(share).toBeGreaterThan(0.24)
    expect(share).toBeLessThan(0.33)
  })

  it('has dots on every continent of the map and none in the middle of an ocean', () => {
    const onLand: LonLat[] = [
      [90.4, 23.8],
      [10, 51],
      [20, 5],
      [-100, 40],
      [-55, -10],
      [134, -25],
    ]
    onLand.forEach((place) => expect(nearest(place)).toBeLessThan(1.5))
    const atSea: LonLat[] = [
      [-150, 10],
      [-35, 30],
      [75, -25],
      [-20, -30],
    ]
    atSea.forEach((place) => expect(nearest(place)).toBeGreaterThan(5))
  })

  it('keeps the hole of a shape empty', () => {
    const ring = (side: number): LonLat[] => [
      [-side, -side],
      [side, -side],
      [side, side],
      [-side, side],
      [-side, -side],
    ]
    const holed = landDots({ type: 'MultiPolygon', coordinates: [[ring(40), ring(20)]] }, 4000)
    expect(holed.length).toBeGreaterThan(0)
    for (let i = 0; i < holed.length; i += 3) {
      const lat = (Math.asin(holed[i + 1]) * 180) / Math.PI
      const lon = (Math.atan2(holed[i], holed[i + 2]) * 180) / Math.PI
      expect(Math.max(Math.abs(lat), Math.abs(lon))).toBeGreaterThan(19.9)
      expect(Math.max(Math.abs(lat), Math.abs(lon))).toBeLessThan(40.1)
    }
  })
})

describe('lineBetween', () => {
  const frankfurt: LonLat = [8.68, 50.11]
  const singapore: LonLat = [103.8, 1.35]

  it('starts and ends at the two servers and rises in between', () => {
    const line = lineBetween(frankfurt, singapore)
    directionOf(frankfurt).forEach((value, i) => expect(line[0][i]).toBeCloseTo(value))
    directionOf(singapore).forEach((value, i) =>
      expect(line[line.length - 1][i]).toBeCloseTo(value)
    )
    const heights = line.map((point) => Math.hypot(...point))
    expect(Math.max(...heights)).toBeGreaterThan(1.1)
    expect(Math.min(...heights)).toBeCloseTo(1)
  })

  it('draws nothing between two servers at the same place', () => {
    expect(lineBetween(frankfurt, frankfurt)).toEqual([])
  })

  it('still finds a way between places exactly opposite each other', () => {
    const pairs: [LonLat, LonLat][] = [
      [
        [0, 0],
        [180, 0],
      ],
      [
        [0, 90],
        [0, -90],
      ],
      [
        [30, 40],
        [-150, -40],
      ],
    ]
    pairs.forEach(([from, to]) => {
      const line = lineBetween(from, to)
      expect(line.length).toBeGreaterThan(10)
      line.flat().forEach((value) => expect(Number.isFinite(value)).toBe(true))
      line.forEach((point) => expect(Math.hypot(...point)).toBeGreaterThan(0.95))
    })
  })

  it('hides what is behind the ball, but not what rises past its edge', () => {
    expect(isInView([0.2, 0.2, 0.9])).toBe(true)
    expect(isInView([0.2, 0.2, -0.9])).toBe(false)
    expect(isInView([1.05, 0, -0.3])).toBe(true)
  })
})

describe('swayAfter', () => {
  it('starts gently where the server is and never swings it out of sight', () => {
    expect(swayAfter(0)).toBe(0)
    expect(Math.abs(swayAfter(300))).toBeLessThan(0.1)
    const place: LonLat = [90.4, 23.8]
    const [turn, tilt] = rotationFacing(place)
    let widest = 0
    for (let ms = 0; ms < 180000; ms += 250) {
      widest = Math.max(widest, Math.abs(swayAfter(ms)))
      expect(isFacingViewer([turn + swayAfter(ms), tilt], place)).toBe(true)
    }
    expect(widest).toBeGreaterThan(25)
  })
})
