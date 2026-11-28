/**
 * Terrain solids.
 *
 * The terrain is a closed prism built by construction: a heightfield top, a flat
 * fan-triangulated bottom, and vertical walls stitching the two perimeters. That
 * is watertight before any boolean runs, which is the whole point — the slot cut
 * and shape clip then have a valid solid to work with.
 */

import { MeshBuilder, type SolidMesh } from './mesh'
import type { Pt } from './projection'
import type { MultiPoly } from './ribbon'
import type { Shape } from './mask'
import { extrudePolygon, intersectMesh, subtractMesh, subtractMeshes, unionMeshes } from './booleans'

export interface TerrainSpec {
  n: number
  gridWidthMm: number
  gridDepthMm: number
  /** n*n metres above sea level, row 0 = south */
  heightsM: Float32Array
  hMinM: number
  /** mm per ground metre */
  scale: number
  exaggeration: number
  baseMm: number
}

/** Terrain surface height (mm, including the flat base) at every grid vertex. */
export function surfaceHeightsMm(spec: TerrainSpec): Float32Array {
  const out = new Float32Array(spec.n * spec.n)
  const k = spec.scale * spec.exaggeration
  for (let i = 0; i < out.length; i++) {
    const rise = (spec.heightsM[i] - spec.hMinM) * k
    out[i] = spec.baseMm + (rise > 0 ? rise : 0)
  }
  return out
}

function perimeterIndices(n: number): number[] {
  const perimeter: number[] = []
  for (let i = 0; i < n; i++) perimeter.push(i)
  for (let j = 1; j < n; j++) perimeter.push(j * n + (n - 1))
  for (let i = n - 2; i >= 0; i--) perimeter.push((n - 1) * n + i)
  for (let j = n - 2; j >= 1; j--) perimeter.push(j * n)
  return perimeter
}

/**
 * Closed prism from a heightfield.
 * Top: 2 triangles per cell, CCW seen from +Z.
 * Bottom: fan from the centre to the perimeter ring, facing -Z.
 * Walls: one quad per perimeter edge, outward-facing.
 */
export function buildGridPrism(
  topZ: Float32Array,
  n: number,
  widthMm: number,
  depthMm: number,
  bottomMm: number,
): SolidMesh {
  const builder = new MeshBuilder()
  const stepX = widthMm / (n - 1)
  const stepY = depthMm / (n - 1)
  const x0 = -widthMm / 2
  const y0 = -depthMm / 2

  const top: number[] = new Array(n * n)
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      top[j * n + i] = builder.vertex(x0 + i * stepX, y0 + j * stepY, topZ[j * n + i])
    }
  }

  for (let j = 0; j < n - 1; j++) {
    for (let i = 0; i < n - 1; i++) {
      const v00 = top[j * n + i]
      const v10 = top[j * n + i + 1]
      const v11 = top[(j + 1) * n + i + 1]
      const v01 = top[(j + 1) * n + i]
      builder.tri(v00, v10, v11)
      builder.tri(v00, v11, v01)
    }
  }

  const perimeter = perimeterIndices(n)
  const bottom: number[] = []
  for (const id of perimeter) {
    const i = id % n
    const j = Math.floor(id / n)
    bottom.push(builder.vertex(x0 + i * stepX, y0 + j * stepY, bottomMm))
  }

  const centre = builder.vertex(0, 0, bottomMm)
  for (let k = 0; k < perimeter.length; k++) {
    const next = (k + 1) % perimeter.length
    builder.tri(centre, bottom[next], bottom[k])
    builder.tri(top[perimeter[k]], bottom[k], bottom[next])
    builder.tri(top[perimeter[k]], bottom[next], top[perimeter[next]])
  }

  return builder.build()
}

export interface TerrainSolidOptions extends TerrainSpec {
  shape: Shape
  /** exact model outline in mm, centred on the origin */
  shapePolygonMm: Pt[]
  /** solids grown out of the terrain (buildings) */
  additions?: SolidMesh[]
  /** cutters applied before the slot (water pockets) */
  cuts?: SolidMesh[]
  slot?: {
    polygons: MultiPoly
    /** absolute z of the slot floor; -Infinity means cut right through the base */
    floorMm: number
    through: boolean
  }
}

/** Terrain prism, clipped to the shape and with the trail slot cut out of it. */
export async function buildTerrainSolid(options: TerrainSolidOptions): Promise<SolidMesh> {
  const topZ = surfaceHeightsMm(options)
  let zMax = 0
  for (let i = 0; i < topZ.length; i++) zMax = Math.max(zMax, topZ[i])
  zMax += 1

  let solid = buildGridPrism(topZ, options.n, options.gridWidthMm, options.gridDepthMm, 0)

  if (options.shape !== 'square') {
    const cutter = await extrudePolygon([options.shapePolygonMm.map((p) => [p.x, p.y] as [number, number])], -1, zMax)
    solid = await intersectMesh(solid, cutter)
  }

  if (options.additions && options.additions.length > 0) {
    solid = await unionMeshes([solid, ...options.additions])
  }

  if (options.cuts && options.cuts.length > 0) {
    solid = await subtractMeshes([solid, ...options.cuts])
  }

  if (options.slot && options.slot.polygons.length > 0) {
    const z0 = options.slot.through ? -1 : options.slot.floorMm
    const cutter = await extrudePolygon(options.slot.polygons, z0, zMax)
    solid = await subtractMesh(solid, cutter)
  }

  return solid
}
