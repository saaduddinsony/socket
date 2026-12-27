import { geoDistance } from 'd3-geo'

/** [longitude, latitude] in degrees, the order d3-geo and the server location API use. */
export type LonLat = [number, number]

/** What the globe is turned to: the same pair d3's `projection.rotate()` takes. */
export type GlobeRotation = [number, number]

type Ring = LonLat[]

export interface LandGeometry {
  type: 'MultiPolygon'
  coordinates: Ring[][]
}

interface TopologyGeometry {
  type: string
  arcs?: unknown
}

export interface WorldTopology {
  arcs: number[][][]
  objects: Record<string, { geometries: TopologyGeometry[] }>
}

/** How far the globe may be tilted towards a pole. Past this it reads upside down. */
export const MAX_TILT = 75
/**
 * How far the globe leans to face a server. A place far north or south sits above or
 * below the middle instead, so the view stays the familiar one and not a view of a pole.
 */
export const FACING_TILT = 35
export const MIN_ZOOM = 1
export const MAX_ZOOM = 3

/**
 * Turns the bundled world map (TopoJSON with plain, unquantised coordinates) into one
 * land shape. Studio ships the file, so the globe asks no outside service for anything.
 */
export function decodeLand(topology: WorldTopology, objectName = 'world'): LandGeometry {
  const arcs = topology.arcs
  const ring = (indexes: number[]): Ring => {
    const points: Ring = []
    indexes.forEach((index) => {
      const source = arcs[index < 0 ? ~index : index] ?? []
      const arc = index < 0 ? source.slice().reverse() : source
      // Each arc starts on the point the one before it ended on.
      arc.forEach((point, i) => {
        if (i === 0 && points.length > 0) return
        points.push([point[0], point[1]])
      })
    })
    return points
  }

  const polygons: Ring[][] = []
  const geometries = topology.objects[objectName]?.geometries ?? []
  geometries.forEach((geometry) => {
    if (geometry.type === 'Polygon') {
      polygons.push((geometry.arcs as number[][]).map(ring))
    } else if (geometry.type === 'MultiPolygon') {
      ;(geometry.arcs as number[][][]).forEach((polygon) => polygons.push(polygon.map(ring)))
    }
  })
  return { type: 'MultiPolygon', coordinates: polygons }
}

export function clampTilt(tilt: number): number {
  return Math.max(-MAX_TILT, Math.min(MAX_TILT, tilt))
}

export function clampZoom(zoom: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom))
}

/** Keeps a longitude turn inside -180..180 so it never grows without end while spinning. */
export function wrapTurn(turn: number): number {
  return ((((turn + 180) % 360) + 360) % 360) - 180
}

/** The rotation that puts a place in the middle of the globe. */
export function rotationFacing(place: LonLat): GlobeRotation {
  return [wrapTurn(-place[0]), Math.max(-FACING_TILT, Math.min(FACING_TILT, -place[1]))]
}

/** A drag of (dx, dy) pixels on a globe of the given radius: the surface follows the pointer. */
export function rotateByDrag(
  rotation: GlobeRotation,
  dx: number,
  dy: number,
  radius: number
): GlobeRotation {
  const degreesPerPixel = 180 / (Math.PI * Math.max(radius, 1))
  return [
    wrapTurn(rotation[0] + dx * degreesPerPixel),
    clampTilt(rotation[1] - dy * degreesPerPixel),
  ]
}

/**
 * Whether a place is on the side of the globe facing the viewer. A little short of the
 * edge, so a pin is not drawn on the rim where it would hang over the outline.
 */
export function isFacingViewer(rotation: GlobeRotation, place: LonLat): boolean {
  const centre: LonLat = [-rotation[0], -rotation[1]]
  return geoDistance(place, centre) < (Math.PI / 2) * 0.94
}

/** The shortest way to turn from one rotation to another, part of the way (0..1). */
export function turnTowards(from: GlobeRotation, to: GlobeRotation, amount: number): GlobeRotation {
  const t = Math.max(0, Math.min(1, amount))
  const delta = wrapTurn(to[0] - from[0])
  return [wrapTurn(from[0] + delta * t), clampTilt(from[1] + (to[1] - from[1]) * t)]
}

/** A direction from the middle of the Earth: x to the right of longitude 0, y north, z towards it. */
export type Direction = [number, number, number]

export function directionOf(place: LonLat): Direction {
  const lon = (place[0] * Math.PI) / 180
  const lat = (place[1] * Math.PI) / 180
  return [Math.cos(lat) * Math.sin(lon), Math.sin(lat), Math.cos(lat) * Math.cos(lon)]
}

/**
 * What the viewer sees when the globe is turned this way: how much of a direction's x, y
 * and z goes to the right, up, and towards the viewer (three numbers each). The same view
 * d3's orthographic projection gives, in radiuses of the globe.
 */
export function viewAxes(rotation: GlobeRotation): [Direction, Direction, Direction] {
  const turn = (rotation[0] * Math.PI) / 180
  const tilt = (-rotation[1] * Math.PI) / 180
  const sinTurn = Math.sin(turn)
  const cosTurn = Math.cos(turn)
  const sinTilt = Math.sin(tilt)
  const cosTilt = Math.cos(tilt)
  return [
    [cosTurn, 0, sinTurn],
    [sinTurn * sinTilt, cosTilt, -cosTurn * sinTilt],
    [-sinTurn * cosTilt, sinTilt, cosTurn * cosTilt],
  ]
}

/** One direction as the viewer sees it: x to the right, y up, z towards the viewer. */
export function seenFrom(axes: [Direction, Direction, Direction], at: Direction): Direction {
  return axes.map((axis) => axis[0] * at[0] + axis[1] * at[1] + axis[2] * at[2]) as Direction
}

/** Answers whether a place is on land. The edges are sorted by latitude, so each answer is quick. */
function createLandTest(land: LandGeometry): (lon: number, lat: number) => boolean {
  const bands: number[][] = Array.from({ length: 180 }, () => [])
  const bandOf = (lat: number) => Math.max(0, Math.min(179, Math.floor(lat + 90)))
  land.coordinates.forEach((polygon) =>
    polygon.forEach((ring) => {
      for (let i = 1; i < ring.length; i++) {
        const [x1, y1] = ring[i - 1]
        const [x2, y2] = ring[i]
        if (y1 === y2) continue
        const last = bandOf(Math.max(y1, y2))
        for (let band = bandOf(Math.min(y1, y2)); band <= last; band++) {
          bands[band].push(x1, y1, x2, y2)
        }
      }
    })
  )
  return (lon, lat) => {
    const edges = bands[bandOf(lat)]
    let inside = false
    for (let i = 0; i < edges.length; i += 4) {
      const y1 = edges[i + 1]
      const y2 = edges[i + 3]
      if (y1 > lat === y2 > lat) continue
      if (lon < edges[i] + ((lat - y1) / (y2 - y1)) * (edges[i + 2] - edges[i])) inside = !inside
    }
    return inside
  }
}

/**
 * The dots the land is drawn with: points spread evenly over the whole ball along a
 * spiral, keeping the ones on land. Returned as directions, three numbers a dot.
 */
export function landDots(land: LandGeometry, points: number): Float32Array {
  const isLand = createLandTest(land)
  const goldenTurn = 180 * (3 - Math.sqrt(5))
  const found: number[] = []
  for (let i = 0; i < points; i++) {
    const lat = (Math.asin(1 - (2 * i + 1) / points) * 180) / Math.PI
    const lon = wrapTurn(i * goldenTurn)
    if (isLand(lon, lat)) found.push(...directionOf([lon, lat]))
  }
  return new Float32Array(found)
}

/** How many points to spread over a globe of this size, so the dots stay evenly apart. */
export function dotsForRadius(radius: number): number {
  if (radius < 115) return 8000
  return radius < 165 ? 12000 : 16000
}

/** How far out from the surface a line between two servers rises, at most. */
const LINE_HEIGHT = 0.18
const LINE_STEPS = 64

/**
 * The line between two joined servers: the shortest way over the globe, raised in the
 * middle. Empty when both stand at the same place.
 */
export function lineBetween(from: LonLat, to: LonLat): Direction[] {
  const a = directionOf(from)
  let b = directionOf(to)
  let angle = geoDistance(from, to)
  if (angle < 0.01) return []
  if (Math.PI - angle < 0.01) {
    // Exactly opposite places have no single shortest way, so aim a little beside it.
    b = directionOf([to[0] + 1, to[1] > 0 ? to[1] - 1 : to[1] + 1])
    angle = Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])))
  }
  const height = LINE_HEIGHT * Math.min(1, angle / 1.4)
  return Array.from({ length: LINE_STEPS + 1 }, (_, i) => {
    const t = i / LINE_STEPS
    const wa = Math.sin((1 - t) * angle) / Math.sin(angle)
    const wb = Math.sin(t * angle) / Math.sin(angle)
    const out = 1 + height * Math.sin(Math.PI * t)
    return [
      (a[0] * wa + b[0] * wb) * out,
      (a[1] * wa + b[1] * wb) * out,
      (a[2] * wa + b[2] * wb) * out,
    ]
  })
}

/** Whether something at or above the surface is in view and not behind the ball. */
export function isInView([x, y, z]: Direction): boolean {
  return z > 0 || Math.hypot(x, y) > 1
}

const SWAY_DEGREES = 34
const SWAY_PERIOD_MS = 56000
const SWAY_START_MS = 5000

/**
 * How far the globe has drifted from the server it faces, after this long. It swings
 * slowly to both sides and does not go all the way round, so the server stays in view.
 */
export function swayAfter(ms: number): number {
  const start = Math.min(1, ms / SWAY_START_MS)
  return (
    SWAY_DEGREES * start * start * (3 - 2 * start) * Math.sin((2 * Math.PI * ms) / SWAY_PERIOD_MS)
  )
}
