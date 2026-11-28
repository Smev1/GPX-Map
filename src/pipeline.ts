/**
 * The generation pipeline: layout -> terrain -> slot + strip -> checks.
 *
 * Pure with respect to I/O: elevation arrives through `heightAt`, so the whole
 * thing runs in a test with a synthetic hill and unchanged in the browser.
 */

import { boundsOf, pathLength, type Pt } from './geometry/projection'
import { depthRatio, requiredGroundWidthM, shapePolygon, shrinkPolygon, type Shape } from './geometry/mask'
import { limitSlope, sampleGrid, smoothGrid } from './geometry/heightmap'
import { trimPolyline, ribbonQuads } from './geometry/ribbon'
import { multiPolyArea, ringFromPoints, verifyFit, type MultiPoly } from './geometry/polygons'
import { clipRings, unionRings } from './geometry/booleans'
import { buildFeatures, surfaceSampler, type RoadStyle } from './geometry/features'
import { buildTerrainSolid } from './geometry/terrain'
import { buildTrailSolid } from './geometry/trail'
import { closeLoop } from './geometry/route'
import { checkManifold, mergeMeshes, meshBounds, signedVolume, type SolidMesh } from './geometry/mesh'

export interface ModelOptions {
  shape: Shape
  widthMm: number
  gridN: number
  exaggeration: number
  baseMm: number
  trailWidthMm: number
  trailHeightMm: number
  marginMm: number
  slotMode: 'through' | 'shelf'
  /** shelf floor thickness measured up from the model's underside, mm */
  floorMm: number
  /** extra ground beyond the route bbox, as a fraction of its width */
  paddingPct: number
  /** streets carved into the tile or standing slightly proud of it */
  roadStyle: RoadStyle
  /** groove depth or ridge height, mm */
  roadMm: number
}

export interface Layout {
  /** route bbox centre, in the local metres frame */
  centreM: Pt
  groundWidthM: number
  /** mm per ground metre */
  scale: number
  shapePolygonMm: Pt[]
  depthMm: number
}

export interface ModelStats {
  widthMm: number
  depthMm: number
  heightMm: number
  groundWidthM: number
  scaleMmPerM: number
  terrainTriangles: number
  trailTriangles: number
  terrainVolumeMm3: number
  trailVolumeMm3: number
  routeLengthMm: number
  minClearanceMm: number
  buildingCount: number
  roadCount: number
  waterCount: number
  waterVolumeMm3: number
  natureCount: number
  natureVolumeMm3: number
}

export interface ModelResult {
  terrain: SolidMesh
  trail: SolidMesh
  /** separate water part, printed in its own colour; null when none is in the crop */
  water: SolidMesh | null
  /** separate landcover part (woods, parks, green); null when none is in the crop */
  nature: SolidMesh | null
  combined: SolidMesh
  stats: ModelStats
  warnings: string[]
  slotPolygons: MultiPoly
  stripPolygons: MultiPoly
}

export type ProgressFn = (stage: string, done: number) => void

/** Throw unless the solid is closed; returns its triangle count. */
function assertWatertight(mesh: SolidMesh, label: string): number {
  const report = checkManifold(mesh)
  if (!report.ok) {
    throw new Error(
      `${label} is not watertight (${report.boundaryEdges} boundary, ${report.nonManifoldEdges} non-manifold, ${report.flippedEdges} flipped, ${report.degenerateTriangles} degenerate)`,
    )
  }
  return report.triangles
}

/** A manually chosen crop: centre and ground width, in local metres. */
export interface LayoutOverride {
  centreM: Pt
  groundWidthM: number
}

/**
 * Ground extent and scale. Auto-fits the route unless the map picker supplied
 * an explicit crop.
 */
export function computeLayout(segments: Pt[][], options: ModelOptions, override?: LayoutOverride): Layout {
  const points = segments.flat()
  if (points.length < 2) throw new Error('Route has fewer than two points')

  const bounds = boundsOf(points)
  const centre = override
    ? override.centreM
    : { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2 }
  const shifted = points.map((p) => ({ x: p.x - centre.x, y: p.y - centre.y }))

  const requiredWidth = requiredGroundWidthM(options.shape, shifted)
  const groundWidthM = override ? override.groundWidthM : Math.max(requiredWidth * (1 + options.paddingPct), 20)
  const depthMm = options.widthMm * depthRatio(options.shape)

  return {
    centreM: centre,
    groundWidthM,
    scale: options.widthMm / groundWidthM,
    shapePolygonMm: shapePolygon({ shape: options.shape, widthMm: options.widthMm, depthMm }),
    depthMm,
  }
}

export interface BuildInput {
  /** route in local metres, uncentred, relative to the projection origin */
  segmentsM: Pt[][]
  /** metres above sea level at a local-metre coordinate */
  heightAt: (x: number, y: number) => number
  options: ModelOptions
  /** crop chosen on the map; omit to auto-fit the route */
  selection?: LayoutOverride
  /** OpenStreetMap footprints in local metres, same frame as `segmentsM` */
  features?: {
    buildings?: { ring: Pt[]; heightM: number }[]
    water?: { ring: Pt[]; closed: boolean; widthM?: number }[]
    /** closed landcover rings: woods, parks, open green */
    nature?: { ring: Pt[] }[]
    roads?: { points: Pt[]; widthM: number }[]
  }
}

/** Split a polyline into runs no longer than `maxLength`, so a river can follow
 *  the land down a valley instead of flattening to one water level. */
function chunkPolyline(points: Pt[], maxLength: number): Pt[][] {
  if (points.length < 2) return []
  const chunks: Pt[][] = []
  let current: Pt[] = [points[0]]
  let length = 0
  for (let i = 1; i < points.length; i++) {
    let from = points[i - 1]
    const to = points[i]
    let remaining = Math.hypot(to.x - from.x, to.y - from.y)
    while (remaining > 1e-9) {
      const room = maxLength - length
      if (remaining <= room) {
        current.push(to)
        length += remaining
        break
      }
      if (room < 1e-6) {
        chunks.push(current)
        current = [from]
        length = 0
        continue
      }
      const t = room / remaining
      const cut = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }
      current.push(cut)
      chunks.push(current)
      current = [cut]
      length = 0
      from = cut
      remaining -= room
    }
  }
  if (current.length >= 2) chunks.push(current)
  return chunks
}

export async function buildModel(input: BuildInput, onProgress?: ProgressFn): Promise<ModelResult> {
  const { options } = input
  const layout = computeLayout(input.segmentsM, options, input.selection)
  const warnings: string[] = []

  onProgress?.('Reading route', 0.05)
  const segmentsMm = input.segmentsM
    .map((segment) => {
      const closed = closeLoop(segment, (options.trailWidthMm * 6) / layout.scale)
      return closed.map((p) => ({ x: p.x * layout.scale, y: p.y * layout.scale }))
    })
    .filter((segment) => segment.length >= 2)
  if (segmentsMm.length === 0) throw new Error('Route is too short to model')

  const routeLengthMm = segmentsMm.reduce((sum, seg) => sum + pathLength(seg), 0)

  // --- terrain grid -------------------------------------------------------
  const bleed = options.shape === 'square' ? 0 : 2
  const gridWidthMm = options.widthMm + bleed
  const gridDepthMm = options.widthMm + bleed
  const gridSizeM = gridWidthMm / layout.scale
  const n = options.gridN

  onProgress?.('Reading elevation', 0.2)
  const sampled = sampleGrid(n, gridSizeM, (x, y) =>
    input.heightAt(x + layout.centreM.x, y + layout.centreM.y),
  )
  const smoothed = smoothGrid(sampled, n, 1)
  const limited = limitSlope(smoothed, n, gridSizeM / (n - 1), 50)

  let hMin = Infinity
  let hMax = -Infinity
  for (let i = 0; i < limited.length; i++) {
    if (limited[i] < hMin) hMin = limited[i]
    if (limited[i] > hMax) hMax = limited[i]
  }

  const terrainSpec = {
    n,
    gridWidthMm,
    gridDepthMm,
    heightsM: limited,
    hMinM: hMin,
    scale: layout.scale,
    exaggeration: options.exaggeration,
    baseMm: options.baseMm,
  }

  // --- OpenStreetMap features --------------------------------------------
  const insetMm = shrinkPolygon(layout.shapePolygonMm, 0.8)
  const toMm = (p: Pt) => ({ x: (p.x - layout.centreM.x) * layout.scale, y: (p.y - layout.centreM.y) * layout.scale })

  const waterBodiesMm: Pt[][] = []
  for (const body of input.features?.water ?? []) {
    const points = body.ring.map(toMm)
    if (body.closed) {
      waterBodiesMm.push(points)
      continue
    }
    // A river arrives as a centreline: buffer it, one short run at a time so
    // each stretch keeps the water level of the ground it crosses.
    const halfWidth = Math.max(((body.widthM ?? 10) / 2) * layout.scale, 0.25)
    for (const chunk of chunkPolyline(points, 80 * layout.scale)) {
      const rings = await unionRings(ribbonQuads(chunk, halfWidth))
      for (const ring of rings) waterBodiesMm.push(ring.map(([x, y]) => ({ x, y })))
    }
  }

  const natureBodiesMm: Pt[][] = (input.features?.nature ?? []).map((body) => body.ring.map(toMm))

  const sampler = surfaceSampler(terrainSpec)
  const featureSolids = await buildFeatures({
    terrain: terrainSpec,
    insetPolygonMm: insetMm,
    buildings: (input.features?.buildings ?? []).map((building) => ({
      ring: building.ring.map(toMm),
      heightM: building.heightM,
    })),
    water: waterBodiesMm,
    nature: natureBodiesMm,
    roads: (input.features?.roads ?? []).map((road) => ({
      points: road.points.map(toMm),
      widthM: road.widthM,
    })),
    roadStyle: options.roadStyle,
    roadMm: options.roadMm,
    zMaxMm: sampler.maxZ + 1,
    mmPerM: layout.scale,
  })

  // --- trail and slot footprints -----------------------------------------
  onProgress?.('Building trail corridor', 0.35)
  const slotHalfWidth = (options.trailWidthMm + 2 * options.marginMm) / 2
  const stripHalfWidth = options.trailWidthMm / 2
  const insetRing = [ringFromPoints(insetMm)]

  const slotRaw = await unionRings(segmentsMm.flatMap((segment) => ribbonQuads(segment, slotHalfWidth)))
  if (slotRaw.length === 0) throw new Error('Could not build a trail corridor from this route')

  // The strip stops one margin short at each end so it is not flush with the
  // slot's end walls.
  const trimmed = segmentsMm
    .map((segment) => trimPolyline(segment, options.marginMm + 0.05, options.marginMm + 0.05))
    .filter((segment) => segment.length >= 2)
  const stripRaw = await unionRings(trimmed.flatMap((segment) => ribbonQuads(segment, stripHalfWidth)))

  const slotPolygons = await clipRings(slotRaw, insetRing)
  const stripPolygons = await clipRings(stripRaw, insetRing)
  if (stripPolygons.length === 0) throw new Error('Trail piece falls outside the model — add padding')

  // Shelf floor height is measured up from the model's underside, so it always
  // leaves that much material below the channel.
  const floorMm = options.slotMode === 'shelf' ? options.floorMm : 0
  const through = options.slotMode === 'through'

  // --- solids -------------------------------------------------------------
  onProgress?.('Carving terrain', 0.5)
  const terrain = await buildTerrainSolid({
    ...terrainSpec,
    shape: options.shape,
    shapePolygonMm: layout.shapePolygonMm,
    additions: featureSolids.additions,
    cuts: featureSolids.cuts,
    slot: { polygons: slotPolygons, floorMm, through },
  })

  const water = featureSolids.water.length > 0 ? mergeMeshes(featureSolids.water) : null
  if (water) assertWatertight(water, 'Water piece')

  const nature = featureSolids.nature.length > 0 ? mergeMeshes(featureSolids.nature) : null
  if (nature) assertWatertight(nature, 'Green areas piece')

  onProgress?.('Building trail piece', 0.75)
  const trail = await buildTrailSolid({
    ...terrainSpec,
    trailHeightMm: options.trailHeightMm,
    floorMm,
    polygons: stripPolygons,
    minThicknessMm: 1,
  })

  // --- checks -------------------------------------------------------------
  onProgress?.('Checking the model', 0.9)
  const terrainTriangles = assertWatertight(terrain, 'Terrain')
  const trailTriangles = assertWatertight(trail, 'Trail piece')

  const fit = verifyFit(stripPolygons, slotPolygons, options.marginMm)
  if (!fit.ok) {
    warnings.push(
      `Trail clearance is tight: ${fit.outside} boundary points outside the slot, minimum clearance ${fit.minClearance.toFixed(2)} mm. Increase the slot margin.`,
    )
  }

  const stripThickness = options.baseMm + options.trailHeightMm - floorMm
  if (stripThickness < 1) {
    warnings.push(
      `Trail piece is only ${stripThickness.toFixed(2)} mm thick at its lowest point — use a taller trail or a thinner shelf floor.`,
    )
  }

  const slotArea = multiPolyArea(slotPolygons)
  const tileArea = multiPolyArea([ringFromPoints(layout.shapePolygonMm)])
  if (tileArea > 0 && slotArea / tileArea > 0.35) {
    warnings.push('The route covers more than a third of the tile — crop tighter for a readable trail.')
  }

  const terrainBounds = meshBounds(terrain)
  if (terrainBounds.height > options.widthMm * 0.5) {
    warnings.push(
      `Model is ${terrainBounds.height.toFixed(1)} mm tall for ${options.widthMm} mm wide — lower the vertical exaggeration if that is unintended.`,
    )
  }

  const stats: ModelStats = {
    widthMm: terrainBounds.width,
    depthMm: terrainBounds.depth,
    heightMm: terrainBounds.height,
    groundWidthM: layout.groundWidthM,
    scaleMmPerM: layout.scale,
    terrainTriangles,
    trailTriangles,
    terrainVolumeMm3: signedVolume(terrain),
    trailVolumeMm3: signedVolume(trail),
    routeLengthMm,
    minClearanceMm: fit.minClearance,
    buildingCount: featureSolids.buildingCount,
    roadCount: featureSolids.roadCount,
    waterCount: featureSolids.waterCount,
    waterVolumeMm3: water ? signedVolume(water) : 0,
    natureCount: featureSolids.natureCount,
    natureVolumeMm3: nature ? signedVolume(nature) : 0,
  }

  onProgress?.('Done', 1)
  return {
    terrain,
    trail,
    water,
    nature,
    combined: mergeMeshes([terrain, trail, ...(water ? [water] : []), ...(nature ? [nature] : [])]),
    stats,
    warnings,
    slotPolygons,
    stripPolygons,
  }
}
