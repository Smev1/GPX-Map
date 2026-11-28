/**
 * Buildings and water on the model.
 *
 * Buildings are full-height columns from the model's underside up to their own
 * roof height, unioned into the terrain; only the part above the terrain surface
 * survives the union, so they read as buildings standing on the land without
 * needing a per-footprint surface boolean.
 *
 * Water is a separate printed part, like the trail piece: the terrain gets a flat
 * pocket and a thinner plate drops into it, so a blue filament can be swapped in.
 */

import { clipRings, extrudePolygon, offsetRings } from './booleans'
import { cleanRings, multiPolyArea, type MultiPoly } from './polygons'
import { convexContains } from './mask'
import { surfaceHeightsMm, type TerrainSpec } from './terrain'
import type { SolidMesh } from './mesh'
import type { Pt } from './projection'

export interface BuildingFootprint {
  /** footprint in model mm */
  ring: Pt[]
  /** roof height above the ground, in metres */
  heightM: number
}

/** A water body in model mm, already a polygon (river lines arrive buffered). */
export type WaterBody = Pt[]

export interface FeatureSpec {
  terrain: TerrainSpec
  /** printable outline, inset a little so nothing touches the tile edge */
  insetPolygonMm: Pt[]
  buildings?: BuildingFootprint[]
  water?: WaterBody[]
  /** top of the model plus margin, for cutters that must clear everything */
  zMaxMm: number
  /** mm per ground metre, for building heights */
  mmPerM: number
}

export interface FeatureResult {
  buildings: SolidMesh[]
  waterCuts: SolidMesh[]
  water: SolidMesh[]
  buildingCount: number
  waterCount: number
}

const BUILDING_MIN_ABOVE_MM = 0.6
const BUILDING_MAX_MM = 15
const WATER_DEPTH_MM = 0.8
const WATER_RIM_MM = 0.15
const WATER_MIN_MM = 0.3
const SURFACE_FLOOR_MM = 0.4

/** Bilinear height of the terrain surface, in mm, at a model point. */
export function surfaceSampler(spec: TerrainSpec): { at: (x: number, y: number) => number; maxZ: number } {
  const grid = surfaceHeightsMm(spec)
  const { n, gridWidthMm, gridDepthMm } = spec
  const stepX = gridWidthMm / (n - 1)
  const stepY = gridDepthMm / (n - 1)
  const x0 = -gridWidthMm / 2
  const y0 = -gridDepthMm / 2
  let maxZ = 0
  for (let i = 0; i < grid.length; i++) if (grid[i] > maxZ) maxZ = grid[i]

  const at = (x: number, y: number) => {
    const fx = Math.min(Math.max((x - x0) / stepX, 0), n - 1)
    const fy = Math.min(Math.max((y - y0) / stepY, 0), n - 1)
    const ix = Math.floor(fx)
    const iy = Math.floor(fy)
    const jx = Math.min(ix + 1, n - 1)
    const jy = Math.min(iy + 1, n - 1)
    const tx = fx - ix
    const ty = fy - iy
    const top = grid[iy * n + ix] * (1 - tx) + grid[iy * n + jx] * tx
    const bottom = grid[jy * n + ix] * (1 - tx) + grid[jy * n + jx] * tx
    return top * (1 - ty) + bottom * ty
  }
  return { at, maxZ }
}

function boundsOf(points: Pt[]) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of points) {
    if (p.x < minX) minX = p.x
    if (p.x > maxX) maxX = p.x
    if (p.y < minY) minY = p.y
    if (p.y > maxY) maxY = p.y
  }
  return { minX, minY, maxX, maxY }
}

function toRing(points: Pt[]): [number, number][] | null {
  const cleaned = cleanRings([points.map((p) => [p.x, p.y] as [number, number])])
  const ring = cleaned[0]
  if (!ring) return null
  // Map data winds either way; manifold's positive fill rule drops clockwise
  // contours, so every ring is normalised to CCW here.
  let twiceArea = 0
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    twiceArea += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1]
  }
  if (twiceArea < 0) ring.reverse()
  return ring
}

function fromRing(ring: [number, number][]): Pt[] {
  return ring.map(([x, y]) => ({ x, y }))
}

function centroid(ring: Pt[]): Pt {
  let x = 0
  let y = 0
  for (const p of ring) {
    x += p.x
    y += p.y
  }
  return { x: x / ring.length, y: y / ring.length }
}

/** Ground height under a footprint: the lowest of its rim and its centre. */
function groundUnder(ring: Pt[], at: (x: number, y: number) => number): number {
  let low = Infinity
  for (const p of ring) low = Math.min(low, at(p.x, p.y))
  const c = centroid(ring)
  low = Math.min(low, at(c.x, c.y))
  return low
}

export async function buildFeatures(spec: FeatureSpec): Promise<FeatureResult> {
  const { at } = surfaceSampler(spec.terrain)
  const insetRing: MultiPoly = [spec.insetPolygonMm.map((p) => [p.x, p.y] as [number, number])]
  const tile = boundsOf(spec.insetPolygonMm)
  const touchesTile = (points: Pt[]) => {
    const box = boundsOf(points)
    return box.maxX >= tile.minX && box.minX <= tile.maxX && box.maxY >= tile.minY && box.minY <= tile.maxY
  }

  const buildings: SolidMesh[] = []
  let buildingCount = 0
  for (const footprint of spec.buildings ?? []) {
    if (!touchesTile(footprint.ring)) continue
    const ring = toRing(footprint.ring)
    if (!ring) continue

    // Most footprints sit wholly inside the tile; only the straddlers pay for a clip.
    const inside = ring.every(([x, y]) => convexContains(spec.insetPolygonMm, { x, y }))
    const pieces: MultiPoly = inside ? [ring] : await clipRings([ring], insetRing)
    if (pieces.length === 0) continue

    const base = groundUnder(fromRing(ring), at)
    const rise = Math.max(footprint.heightM * spec.mmPerM, BUILDING_MIN_ABOVE_MM)
    const top = base + Math.min(rise, BUILDING_MAX_MM)
    if (top <= SURFACE_FLOOR_MM) continue
    // A column from the model's underside: everything below the terrain surface
    // disappears into the union, so no surface sampling per vertex is needed.
    buildings.push(await extrudePolygon(pieces, 0, top))
    buildingCount += pieces.length
  }

  const waterCuts: SolidMesh[] = []
  const water: SolidMesh[] = []
  let waterCount = 0
  for (const body of spec.water ?? []) {
    if (!touchesTile(body)) continue
    const ring = toRing(body)
    if (!ring || multiPolyArea([ring]) < 0.5) continue
    const clipped = await clipRings([ring], insetRing)
    if (clipped.length === 0) continue

    const rim = groundUnder(fromRing(ring), at)
    const floor = Math.max(rim - WATER_DEPTH_MM, SURFACE_FLOOR_MM)
    const plateTop = rim - WATER_RIM_MM
    if (plateTop - floor < WATER_MIN_MM) continue

    // Cut the pocket before the slot so the trail channel still wins where they meet.
    waterCuts.push(await extrudePolygon(clipped, floor, spec.zMaxMm + 1))
    const plateRings = await offsetRings(clipped, -WATER_RIM_MM)
    if (plateRings.length === 0) continue
    water.push(await extrudePolygon(plateRings, floor, plateTop))
    waterCount++
  }

  return { buildings, waterCuts, water, buildingCount, waterCount }
}
