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
