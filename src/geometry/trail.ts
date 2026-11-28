/**
 * The separate trail piece.
 *
 * Same idea as the terrain: a closed full-grid prism whose top follows
 * `terrain + trailHeight` and whose bottom is the slot floor, then intersected
 * with the narrow ribbon footprint. Vertical walls, flat bottom, and a shape that
 * is guaranteed to be the slot's footprint minus the clearance.
 */

import type { SolidMesh } from './mesh'
import { surfaceHeightsMm, buildGridPrism, type TerrainSpec } from './terrain'
import { extrudePolygon, intersectMesh } from './booleans'
import type { MultiPoly } from './ribbon'

export interface TrailSolidOptions extends TerrainSpec {
  trailHeightMm: number
  /** absolute z of the piece's flat bottom (slot floor) */
  floorMm: number
  polygons: MultiPoly
  /** minimum printed thickness of the strip at its thinnest point */
  minThicknessMm?: number
}

export function trailTopHeightsMm(spec: TrailSolidOptions): Float32Array {
  const terrainZ = surfaceHeightsMm(spec)
  const minTop = spec.floorMm + (spec.minThicknessMm ?? 1.0)
  const out = new Float32Array(terrainZ.length)
  for (let i = 0; i < terrainZ.length; i++) {
    const top = terrainZ[i] + spec.trailHeightMm
    out[i] = top > minTop ? top : minTop
  }
  return out
}

export async function buildTrailSolid(options: TrailSolidOptions): Promise<SolidMesh> {
  const topZ = trailTopHeightsMm(options)
  let zMax = options.floorMm
  for (let i = 0; i < topZ.length; i++) zMax = Math.max(zMax, topZ[i])
  zMax += 1

  const slab = buildGridPrism(topZ, options.n, options.gridWidthMm, options.gridDepthMm, options.floorMm)
  const clip = await extrudePolygon(options.polygons, -1, zMax)
  return intersectMesh(slab, clip)
}
