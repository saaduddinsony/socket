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
export function turnTowards(
  from: GlobeRotation,
  to: GlobeRotation,
  amount: number
): GlobeRotation {
  const t = Math.max(0, Math.min(1, amount))
  const delta = wrapTurn(to[0] - from[0])
  return [wrapTurn(from[0] + delta * t), clampTilt(from[1] + (to[1] - from[1]) * t)]
}

/**
 * Points spread evenly over a ball, along a Fibonacci spiral. The dotted globe keeps the
 * ones that fall on land. Evenly spread points give dots the same distance apart at the
 * equator and near the poles, which a grid of latitude and longitude lines does not.
 */
export function spherePoints(count: number): LonLat[] {
  const points: LonLat[] = []
  const golden = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < count; i++) {
    const height = 1 - ((i + 0.5) / count) * 2
    const longitude = wrapTurn(((i * golden) % (Math.PI * 2)) * (180 / Math.PI))
    points.push([longitude, Math.asin(height) * (180 / Math.PI)])
  }
  return points
}

/** A place as a point on a ball of radius 1: x towards 0°E on the equator, z towards the north pole. */
export function placeVector(place: LonLat): [number, number, number] {
  const longitude = (place[0] * Math.PI) / 180
  const latitude = (place[1] * Math.PI) / 180
  const across = Math.cos(latitude)
  return [across * Math.cos(longitude), across * Math.sin(longitude), Math.sin(latitude)]
}

/** The points as one flat list of x, y, z, which is quick to walk through on every frame. */
export function placeVectors(places: LonLat[]): Float32Array {
  const vectors = new Float32Array(places.length * 3)
  places.forEach((place, i) => vectors.set(placeVector(place), i * 3))
  return vectors
}

/**
 * Turns the globe and looks at it from the front, the way d3's orthographic projection
 * does for `rotate(rotation)`. Returns a function for speed: the angles are worked out
 * once and then used for thousands of dots. It gives [right, up, towards the viewer] for
 * a ball of radius 1, so a point is on the visible half when the third number is above 0.
 */
export function globeView(rotation: GlobeRotation) {
  const turn = (rotation[0] * Math.PI) / 180
  const tilt = (rotation[1] * Math.PI) / 180
  const cosTurn = Math.cos(turn)
  const sinTurn = Math.sin(turn)
  const cosTilt = Math.cos(tilt)
  const sinTilt = Math.sin(tilt)
  return (x: number, y: number, z: number): [number, number, number] => {
    const forward = x * cosTurn - y * sinTurn
    const right = x * sinTurn + y * cosTurn
    return [right, z * cosTilt + forward * sinTilt, forward * cosTilt - z * sinTilt]
  }
}
