/**
 * OpenStreetMap detail on the model: buildings, streets, water and green areas.
 *
 * Buildings are full-height columns from the model's underside up to their own
 * roof height, unioned into the terrain; only the part above the terrain surface
 * survives the union, so they read as buildings standing on the land without
 * needing a per-footprint surface boolean.
 *
 * Water and green are separate printed parts, like the trail piece: the terrain
 * gets a flat pocket and a thinner plate drops into it, so a blue or green
 * filament can be swapped in. Streets are shallow grooves cut into the surface.
 */

import { clipRings, differenceRings, extrudePolygon, offsetRings, unionRings } from './booleans'
import { cleanRings, multiPolyArea, type MultiPoly } from './polygons'
import { ribbonQuads } from './ribbon'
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

/** A street centreline in model mm, and the width its carriageway prints at. */
export interface RoadLine {
  points: Pt[]
  widthM: number
}

export interface FeatureSpec {
  terrain: TerrainSpec
  /** printable outline, inset a little so nothing touches the tile edge */
  insetPolygonMm: Pt[]
  buildings?: BuildingFootprint[]
  water?: WaterBody[]
  /** woods, parks and open green, printed as a separate plate like water */
  nature?: WaterBody[]
  roads?: RoadLine[]
  /** top of the model plus margin, for cutters that must clear everything */
  zMaxMm: number
  /** mm per ground metre, for building heights */
  mmPerM: number
}

export interface FeatureResult {
  buildings: SolidMesh[]
  water: SolidMesh[]
  nature: SolidMesh[]
  /** cutters for the terrain: water and green pockets, street grooves */
  cuts: SolidMesh[]
  buildingCount: number
  waterCount: number
  natureCount: number
  roadCount: number
}

const BUILDING_MIN_ABOVE_MM = 0.6
const BUILDING_MAX_MM = 15
const WATER_DEPTH_MM = 0.8
const WATER_RIM_MM = 0.15
const WATER_MIN_MM = 0.3
/** Green sits a little shallower than water so a park never reads as a pool. */
const NATURE_DEPTH_MM = 0.6
const NATURE_RIM_MM = 0.15
const NATURE_MIN_MM = 0.25
const SURFACE_FLOOR_MM = 0.4
/** Streets are grooves rather than raised strips, so they read as streets. */
const ROAD_DEPTH_MM = 0.4
const ROAD_MIN_HALF_MM = 0.25
/** Streets are grouped into cells this wide on the ground, each at its own level. */
const ROAD_CELL_M = 50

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

function averagePoint(ring: [number, number][]): Pt {
  let x = 0
  let y = 0
  for (const [px, py] of ring) {
    x += px
    y += py
  }
  return { x: x / ring.length, y: y / ring.length }
}

/** Ground height under a footprint: the lowest of its rim and its centre. */
function groundUnder(ring: [number, number][], at: (x: number, y: number) => number): number {
  let low = Infinity
  for (const [x, y] of ring) low = Math.min(low, at(x, y))
  const centre = averagePoint(ring)
  return Math.min(low, at(centre.x, centre.y))
}

interface InlayStyle {
  /** pocket depth below the local ground, mm */
  depthMm: number
  /** gap between the plate and the pocket wall, mm */
  rimMm: number
  /** pocket and plate thinner than this are not worth a colour change */
  minMm: number
}

/**
 * A separate printed plate that drops into a pocket cut into the terrain. Water
 * and landcover differ only in colour and depth, so they share this: cut the
 * pocket, then extrude a plate inset by the rim into it.
 */
async function buildInlays(
  bodies: Pt[][],
  style: InlayStyle,
  context: {
    at: (x: number, y: number) => number
    insetRing: MultiPoly
    zMaxMm: number
    touchesTile: (points: Pt[]) => boolean
    /** ground another part already claims, kept clear of this one */
    mask?: MultiPoly
  },
): Promise<{ cuts: SolidMesh[]; plates: SolidMesh[]; polygons: MultiPoly; count: number }> {
  const cuts: SolidMesh[] = []
  const plates: SolidMesh[] = []
  const polygons: MultiPoly = []
  let count = 0
  for (const body of bodies) {
    if (!context.touchesTile(body)) continue
    const ring = toRing(body)
    if (!ring || multiPolyArea([ring]) < 0.5) continue
    let clipped = await clipRings([ring], context.insetRing)
    if (clipped.length === 0) continue
    if (context.mask && context.mask.length > 0) {
      clipped = await differenceRings(clipped, context.mask)
      if (clipped.length === 0) continue
    }

    const rim = groundUnder(ring, context.at)
    const floor = Math.max(rim - style.depthMm, SURFACE_FLOOR_MM)
    const plateTop = rim - style.rimMm
    if (plateTop - floor < style.minMm) continue

    // Cut the pocket before the slot so the trail channel still wins where they meet.
    cuts.push(await extrudePolygon(clipped, floor, context.zMaxMm + 1))
    const plateRings = await offsetRings(clipped, -style.rimMm)
    if (plateRings.length === 0) continue
    plates.push(await extrudePolygon(plateRings, floor, plateTop))
    polygons.push(...clipped)
    count++
  }
  return { cuts, plates, polygons, count }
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

    const base = groundUnder(ring, at)
    const rise = Math.max(footprint.heightM * spec.mmPerM, BUILDING_MIN_ABOVE_MM)
    const top = base + Math.min(rise, BUILDING_MAX_MM)
    if (top <= SURFACE_FLOOR_MM) continue
    // A column from the model's underside: everything below the terrain surface
    // disappears into the union, so no surface sampling per vertex is needed.
    buildings.push(await extrudePolygon(pieces, 0, top))
    buildingCount += pieces.length
  }

  const inlayContext = { at, insetRing, zMaxMm: spec.zMaxMm, touchesTile }
  const cuts: SolidMesh[] = []
  const water = await buildInlays(
    spec.water ?? [],
    { depthMm: WATER_DEPTH_MM, rimMm: WATER_RIM_MM, minMm: WATER_MIN_MM },
    inlayContext,
  )
  cuts.push(...water.cuts)
  // Green stops where the water pocket starts, so a lake inside a park can never
  // leave the two plates growing into each other.
  const nature = await buildInlays(
    spec.nature ?? [],
    { depthMm: NATURE_DEPTH_MM, rimMm: NATURE_RIM_MM, minMm: NATURE_MIN_MM },
    { ...inlayContext, mask: water.polygons },
  )
  cuts.push(...nature.cuts)

  // Streets: the tile is carved a fraction of a millimetre along each carriageway.
  // Rings are pooled into ground cells first, so one cut covers a whole junction
  // area at a single level instead of one sloped prism per street segment.
  let roadCount = 0
  const cellMm = ROAD_CELL_M * spec.mmPerM
  const cells = new Map<string, MultiPoly>()
  for (const road of spec.roads ?? []) {
    if (road.points.length < 2 || !touchesTile(road.points)) continue
    const halfWidth = Math.max((road.widthM * spec.mmPerM) / 2, ROAD_MIN_HALF_MM)
    for (const ring of await unionRings(ribbonQuads(road.points, halfWidth))) {
      const centre = averagePoint(ring)
      const key = `${Math.floor(centre.x / cellMm)},${Math.floor(centre.y / cellMm)}`
      const pool = cells.get(key)
      if (pool) pool.push(ring)
      else cells.set(key, [ring])
    }
  }
  for (const pool of cells.values()) {
    const clipped = await clipRings(pool, insetRing)
    if (clipped.length === 0) continue
    let ground = Infinity
    for (const ring of clipped) for (const [x, y] of ring) ground = Math.min(ground, at(x, y))
    // A groove deeper than the ground under it would open the base.
    if (!Number.isFinite(ground) || ground - ROAD_DEPTH_MM <= SURFACE_FLOOR_MM) continue
    cuts.push(await extrudePolygon(clipped, ground - ROAD_DEPTH_MM, spec.zMaxMm + 1))
    roadCount += clipped.length
  }

  return {
    buildings,
    water: water.plates,
    nature: nature.plates,
    cuts,
    buildingCount,
    waterCount: water.count,
    natureCount: nature.count,
    roadCount,
  }
}
