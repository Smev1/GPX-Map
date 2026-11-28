/**
 * Map selection: where on the ground the model is taken from.
 *
 * A selection is a centre plus the width of the ground square it covers. The
 * printed model keeps its own size (Model width, mm); changing the selection
 * changes the scale, not the tile.
 */

import { makeProjection } from './geometry/projection'
import { depthRatio, requiredGroundWidthM, shapePolygon, type Shape } from './geometry/mask'

export interface MapSelection {
  lat: number
  lon: number
  groundWidthM: number
}

export const MIN_GROUND_WIDTH_M = 150
export const MAX_GROUND_WIDTH_M = 60000

export function clampGroundWidth(meters: number): number {
  if (!Number.isFinite(meters)) return MIN_GROUND_WIDTH_M
  return Math.min(MAX_GROUND_WIDTH_M, Math.max(MIN_GROUND_WIDTH_M, meters))
}

/** The printed outline (square / circle / hexagon) in lat/lon, for the map. */
export function selectionOutline(selection: MapSelection, shape: Shape): { lat: number; lon: number }[] {
  const projection = makeProjection(selection.lat, selection.lon)
  const width = selection.groundWidthM
  const polygon = shapePolygon({ shape, widthMm: width, depthMm: width * depthRatio(shape) })
  return polygon.map((p) => {
    const point = projection.toLatLon(p.x, p.y)
    return { lat: point.lat, lon: point.lon }
  })
}

/** Midpoints of the covered square's edges — the round resize handles. */
export function selectionEdgeHandles(selection: MapSelection): { lat: number; lon: number }[] {
  const projection = makeProjection(selection.lat, selection.lon)
  const h = selection.groundWidthM / 2
  return [
    { x: 0, y: h },
    { x: h, y: 0 },
    { x: 0, y: -h },
    { x: -h, y: 0 },
  ].map((p) => {
    const point = projection.toLatLon(p.x, p.y)
    return { lat: point.lat, lon: point.lon }
  })
}

/** Corners of the covered ground square. */
export function selectionCorners(selection: MapSelection): { lat: number; lon: number }[] {
  const projection = makeProjection(selection.lat, selection.lon)
  const h = selection.groundWidthM / 2
  return [
    { x: -h, y: -h },
    { x: h, y: -h },
    { x: h, y: h },
    { x: -h, y: h },
  ].map((p) => {
    const point = projection.toLatLon(p.x, p.y)
    return { lat: point.lat, lon: point.lon }
  })
}

/** Resize from a dragged corner: the box grows symmetrically around its centre. */
export function resizeFromCorner(selection: MapSelection, corner: { lat: number; lon: number }): MapSelection {
  const projection = makeProjection(selection.lat, selection.lon)
  const local = projection.toLocal(corner.lat, corner.lon)
  const width = clampGroundWidth(2 * Math.max(Math.abs(local.x), Math.abs(local.y)))
  return { lat: selection.lat, lon: selection.lon, groundWidthM: width }
}

/** Move the selection by a drag in lat/lon, keeping its size. */
export function moveSelection(selection: MapSelection, deltaLat: number, deltaLon: number): MapSelection {
  return { lat: selection.lat + deltaLat, lon: selection.lon + deltaLon, groundWidthM: selection.groundWidthM }
}

/** Ground width the route needs to fit inside `shape`, measured from the centre. */
export function requiredWidthAround(
  selection: MapSelection,
  shape: Shape,
  points: { lat: number; lon: number }[],
): number {
  const projection = makeProjection(selection.lat, selection.lon)
  const local = points.map((p) => projection.toLocal(p.lat, p.lon))
  return requiredGroundWidthM(shape, local)
}

/**
 * Auto-fit: centre on the route's bounds and cover it with padding, using the
 * same rule the pipeline uses when there is no manual selection.
 */
export function fitSelectionToTrack(
  points: { lat: number; lon: number }[],
  shape: Shape,
  paddingPct = 0.08,
): MapSelection {
  if (points.length === 0) return { lat: 0, lon: 0, groundWidthM: 1000 }

  let minLat = Infinity
  let minLon = Infinity
  let maxLat = -Infinity
  let maxLon = -Infinity
  for (const p of points) {
    minLat = Math.min(minLat, p.lat)
    maxLat = Math.max(maxLat, p.lat)
    minLon = Math.min(minLon, p.lon)
    maxLon = Math.max(maxLon, p.lon)
  }
  const selection: MapSelection = {
    lat: (minLat + maxLat) / 2,
    lon: (minLon + maxLon) / 2,
    groundWidthM: 1000,
  }
  const required = requiredWidthAround(selection, shape, points)
  return { ...selection, groundWidthM: clampGroundWidth(Math.max(required * (1 + paddingPct), 200)) }
}
