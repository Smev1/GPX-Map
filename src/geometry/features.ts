/**
 * OpenStreetMap detail on the model: buildings, streets, water and green areas.
 *
 * Buildings are boxes: each footprint is reduced to its smallest enclosing
 * rectangle and extruded from the model's underside up to its own roof height,
 * then unioned into the terrain. Only the part above the terrain surface survives
 * the union, so they read as blocks standing on the land without needing a
 * per-footprint surface boolean.
 *
 * Water and green are separate printed parts, like the trail piece: the terrain
 * gets a flat pocket and a thinner plate drops into it, so a blue or green
 * filament can be swapped in. Streets are either shallow grooves cut into the
 * surface or shallow ridges following it.
 */

import { clipRings, differenceRings, extrudePolygon, intersectMesh, offsetRings, unionMeshes, unionRings } from './booleans'
import { cleanRings, multiPolyArea, type MultiPoly } from './polygons'
import { ribbonQuads } from './ribbon'
import { convexContains } from './mask'
import { surfaceHeightsMm, type TerrainSpec } from './terrain'
import { MeshBuilder, type SolidMesh } from './mesh'
import { boundsOf, type Pt } from './projection'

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

/** Streets sunk into the tile or standing slightly proud of it. */
export type RoadStyle = 'indented' | 'raised'

export interface FeatureSpec {
  terrain: TerrainSpec
  /** printable outline, inset a little so nothing touches the tile edge */
  insetPolygonMm: Pt[]
  buildings?: BuildingFootprint[]
  water?: WaterBody[]
  /** woods, parks and open green, printed as a separate plate like water */
  nature?: WaterBody[]
  roads?: RoadLine[]
  /** defaults to indented grooves */
  roadStyle?: RoadStyle
  /** groove depth or ridge height, mm */
  roadMm?: number
  /** top of the model plus margin, for cutters that must clear everything */
  zMaxMm: number
  /** mm per ground metre, for building heights */
  mmPerM: number
}

export interface FeatureResult {
  /** buildings and raised streets, unioned into the terrain */
  additions: SolidMesh[]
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
/** Default street profile: a groove deep enough to catch the light, no more. */
const ROAD_DEPTH_MM = 0.4
/** Raised streets are sunk this far into the ground so the union welds them on. */
const ROAD_EMBED_MM = 0.6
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

/** Convex hull (monotone chain), counter-clockwise, collinear points dropped. */
function convexHull(ring: [number, number][]): [number, number][] {
  const points = ring.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const turn = (o: number[], a: number[], b: number[]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const lower: [number, number][] = []
  for (const p of points) {
    while (lower.length >= 2 && turn(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop()
    lower.push(p)
  }
  const upper: [number, number][] = []
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i]
    while (upper.length >= 2 && turn(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop()
    upper.push(p)
  }
  lower.pop()
  upper.pop()
  return lower.concat(upper)
}

/**
 * Smallest enclosing rectangle of a footprint, as four corners. A building prints
 * as a block with straight walls and a flat roof: at model scale every kink and
 * chamfer of the map outline would only read as a blob.
 */
export function minAreaRect(ring: [number, number][]): [number, number][] | null {
  const hull = convexHull(ring)
  if (hull.length < 3) return null
  let best: { area: number; rect: [number, number][] } | null = null
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]
    const b = hull[(i + 1) % hull.length]
    const dx = b[0] - a[0]
    const dy = b[1] - a[1]
    const len = Math.hypot(dx, dy)
    if (len < 1e-9) continue
    const ux = dx / len
    const uy = dy / len
    let minU = Infinity
    let maxU = -Infinity
    let minV = Infinity
    let maxV = -Infinity
    for (const [x, y] of hull) {
      const u = x * ux + y * uy
      const v = -x * uy + y * ux
      if (u < minU) minU = u
      if (u > maxU) maxU = u
      if (v < minV) minV = v
      if (v > maxV) maxV = v
    }
    const area = (maxU - minU) * (maxV - minV)
    if (best && area >= best.area) continue
    const at2 = (u: number, v: number): [number, number] => [u * ux - v * uy, u * uy + v * ux]
    best = {
      area,
      rect: [at2(minU, minV), at2(maxU, minV), at2(maxU, maxV), at2(minU, maxV)],
    }
  }
  return best?.rect ?? null
}

/**
 * A raised street: a solid ridge that follows the ground, with its top `riseMm`
 * above the surface at every station and its skirt buried `embedMm` below it, so
 * the union with the terrain leaves a shallow raised line along the carriageway.
 */
function streetSolid(
  points: Pt[],
  halfWidthMm: number,
  at: (x: number, y: number) => number,
  riseMm: number,
  embedMm: number,
): SolidMesh | null {
  const stations: { l: Pt; r: Pt; top: number; bottom: number }[] = []
  for (let i = 0; i < points.length; i++) {
    // A corner's side steps along the bisector of its two segments.
    const prev = points[Math.max(i - 1, 0)]
    const next = points[Math.min(i + 1, points.length - 1)]
    const dx = next.x - prev.x
    const dy = next.y - prev.y
    const len = Math.hypot(dx, dy)
    if (len < 1e-9) continue
    const p = points[i]
    const nx = (-dy / len) * halfWidthMm
    const ny = (dx / len) * halfWidthMm
    const last = stations[stations.length - 1]
    if (last && Math.hypot(last.l.x - (p.x + nx), last.l.y - (p.y + ny)) < 1e-6) continue
    const ground = at(p.x, p.y)
    stations.push({
      l: { x: p.x + nx, y: p.y + ny },
      r: { x: p.x - nx, y: p.y - ny },
      top: ground + riseMm,
      bottom: ground - embedMm,
    })
  }
  if (stations.length < 2) return null

  const first = points[0]
  const end = points[points.length - 1]
  const closed = Math.hypot(first.x - end.x, first.y - end.y) < 1e-9

  const builder = new MeshBuilder()
  const top: { l: number; r: number }[] = []
  const bottom: { l: number; r: number }[] = []
  for (const s of stations) {
    top.push({ l: builder.vertex(s.l.x, s.l.y, s.top), r: builder.vertex(s.r.x, s.r.y, s.top) })
    bottom.push({ l: builder.vertex(s.l.x, s.l.y, s.bottom), r: builder.vertex(s.r.x, s.r.y, s.bottom) })
  }

  const spans = closed ? stations.length : stations.length - 1
  for (let i = 0; i < spans; i++) {
    const j = (i + 1) % stations.length
    builder.quad(top[i].l, top[i].r, top[j].r, top[j].l)
    builder.quad(bottom[j].l, bottom[j].r, bottom[i].r, bottom[i].l)
    builder.quad(top[i].l, top[j].l, bottom[j].l, bottom[i].l)
    builder.quad(top[i].r, bottom[i].r, bottom[j].r, top[j].r)
  }
  if (!closed) {
    const last = stations.length - 1
    builder.quad(top[0].l, bottom[0].l, bottom[0].r, top[0].r)
    builder.quad(top[last].l, top[last].r, bottom[last].r, bottom[last].l)
  }
  return builder.build()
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

    // Cut the pocket only once the plate it drops into is known to exist, so no
    // pocket is left without its part.
    const plateRings = await offsetRings(clipped, -style.rimMm)
    if (plateRings.length === 0) continue
    cuts.push(await extrudePolygon(clipped, floor, context.zMaxMm + 1))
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

  const additions: SolidMesh[] = []
  let buildingCount = 0
  for (const footprint of spec.buildings ?? []) {
    if (!touchesTile(footprint.ring)) continue
    const ring = toRing(footprint.ring)
    if (!ring) continue
    // Every building prints as the box around its footprint, not the footprint.
    const box = minAreaRect(ring)
    if (!box) continue

    // Most boxes sit wholly inside the tile; only the straddlers pay for a clip.
    const inside = box.every(([x, y]) => convexContains(spec.insetPolygonMm, { x, y }))
    const pieces: MultiPoly = inside ? [box] : await clipRings([box], insetRing)
    if (pieces.length === 0) continue

    const base = groundUnder(box, at)
    const rise = Math.max(footprint.heightM * spec.mmPerM, BUILDING_MIN_ABOVE_MM)
    const top = base + Math.min(rise, BUILDING_MAX_MM)
    if (top <= SURFACE_FLOOR_MM) continue
    // A column from the model's underside: everything below the terrain surface
    // disappears into the union, so no surface sampling per vertex is needed.
    additions.push(await extrudePolygon(pieces, 0, top))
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

  const roadStyle: RoadStyle = spec.roadStyle ?? 'indented'
  const roadMm = spec.roadMm ?? ROAD_DEPTH_MM
  let roadCount = 0

  if (roadStyle === 'raised') {
    // Streets as ridges standing on the surface, so the road reads as a line laid
    // on the land rather than a channel cut into it.
    const ridges: SolidMesh[] = []
    for (const road of spec.roads ?? []) {
      if (road.points.length < 2 || !touchesTile(road.points)) continue
      const halfWidth = Math.max((road.widthM * spec.mmPerM) / 2, ROAD_MIN_HALF_MM)
      const ridge = streetSolid(road.points, halfWidth, at, roadMm, ROAD_EMBED_MM)
      if (!ridge) continue
      ridges.push(ridge)
      roadCount++
    }
    if (ridges.length > 0) {
      // Keep the ridges inside the printed outline, like every other feature.
      const shield = await extrudePolygon(insetRing, -1, spec.zMaxMm + 1)
      additions.push(await intersectMesh(await unionMeshes(ridges), shield))
    }
  } else {
    // Streets grooved a fraction of a millimetre below the surface. Rings are
    // pooled into ground cells first, so one cut covers a whole junction area at
    // a single level instead of one sloped prism per street segment.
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
      if (!Number.isFinite(ground) || ground - roadMm <= SURFACE_FLOOR_MM) continue
      cuts.push(await extrudePolygon(clipped, ground - roadMm, spec.zMaxMm + 1))
      roadCount += clipped.length
    }
  }

  return {
    additions,
    water: water.plates,
    nature: nature.plates,
    cuts,
    buildingCount,
    waterCount: water.count,
    natureCount: nature.count,
    roadCount,
  }
}
