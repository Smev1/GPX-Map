/**
 * Boolean operations, backed by manifold-3d (WASM).
 *
 * 3D: manifold itself, which guarantees closed, outward-oriented output — the
 * property we cannot get from a BSP or BVH CSG kernel at this mesh size.
 * 2D: manifold's CrossSection, which is Clipper2 inside and far more robust than
 * the usual JS clipping libraries on stroked paths with tight curves.
 *
 * The browser runtime is loaded from `public/vendor/` (copied there by
 * `npm run vendor`), never from `/node_modules/...`: preview proxies and static
 * hosts are entitled to refuse those paths, which is exactly how this app broke.
 */

import type { ManifoldToplevel } from 'manifold-3d'
import type { SolidMesh } from './mesh'
import { cleanRings, type MultiPoly } from './polygons'

type ModuleConfig = { locateFile: (path: string) => string }
type ModuleFactory = (config?: ModuleConfig) => Promise<ManifoldToplevel>

let toplevel: ManifoldToplevel | null = null
let loading: Promise<ManifoldToplevel> | null = null

function vendorUrl(file: string): string {
  return new URL(`vendor/${file}`, document.baseURI).href
}

/** Browser: dynamic import of the vendored esm build. Node (tests): the package. */
async function loadFactory(): Promise<ModuleFactory> {
  if (typeof document !== 'undefined') {
    const url = vendorUrl('manifold.js')
    const mod = (await import(/* @vite-ignore */ url)) as { default: ModuleFactory }
    return mod.default
  }
  const id = 'manifold-3d'
  const mod = (await import(/* @vite-ignore */ id)) as { default: ModuleFactory }
  return mod.default
}

export async function initManifold(): Promise<ManifoldToplevel> {
  if (toplevel) return toplevel
  if (!loading) {
    loading = (async () => {
      const factory = await loadFactory()
      const wasm = await factory(
        typeof document !== 'undefined' ? { locateFile: (path) => vendorUrl(path) } : undefined,
      )
      wasm.setup()
      toplevel = wasm
      return wasm
    })()
  }
  return loading
}

function toManifold(wasm: ManifoldToplevel, mesh: SolidMesh) {
  const m = new wasm.Mesh({
    numProp: 3,
    vertProperties: mesh.positions,
    triVerts: mesh.indices,
  })
  return new wasm.Manifold(m)
}

function fromManifold(manifold: {
  getMesh(): { numProp: number; vertProperties: Float32Array; triVerts: Uint32Array }
}): SolidMesh {
  const mesh = manifold.getMesh()
  const numProp = mesh.numProp
  const vertexCount = mesh.vertProperties.length / numProp
  const positions = new Float32Array(vertexCount * 3)
  for (let i = 0; i < vertexCount; i++) {
    positions[i * 3] = mesh.vertProperties[i * numProp]
    positions[i * 3 + 1] = mesh.vertProperties[i * numProp + 1]
    positions[i * 3 + 2] = mesh.vertProperties[i * numProp + 2]
  }
  return { positions, indices: mesh.triVerts.slice() }
}

function assertOk(manifold: { status(): string }, operation: string): void {
  const status = manifold.status()
  if (status !== 'NoError') throw new Error(`manifold ${operation} failed: ${status}`)
}

interface ManifoldHandle {
  status(): string
  getMesh(): { numProp: number; vertProperties: Float32Array; triVerts: Uint32Array }
  delete(): void
  simplify(tolerance?: number): unknown
}

/**
 * Boolean output, minus the sliver triangles that coplanar map footprints leave
 * behind. Ten micrometres is still two orders of magnitude below a print layer,
 * so this only removes degenerate geometry.
 */
function settle(result: ManifoldHandle): SolidMesh {
  assertOk(result, 'boolean')
  const simplified = result.simplify(0.01) as ManifoldHandle
  assertOk(simplified, 'simplify')
  const out = fromManifold(simplified)
  if (simplified !== result) {
    simplified.delete()
    result.delete()
  } else {
    result.delete()
  }
  return out
}

export async function subtractMesh(a: SolidMesh, b: SolidMesh): Promise<SolidMesh> {
  const wasm = await initManifold()
  return settle(toManifold(wasm, a).subtract(toManifold(wasm, b)) as unknown as ManifoldHandle)
}

export async function intersectMesh(a: SolidMesh, b: SolidMesh): Promise<SolidMesh> {
  const wasm = await initManifold()
  return settle(toManifold(wasm, a).intersect(toManifold(wasm, b)) as unknown as ManifoldHandle)
}

function batch(wasm: ManifoldToplevel, op: (list: unknown[]) => unknown, meshes: SolidMesh[]): SolidMesh {
  const list = meshes.map((mesh) => toManifold(wasm, mesh))
  const out = settle(op(list) as ManifoldHandle)
  for (const item of list) (item as { delete(): void }).delete()
  return out
}

/** Union of many solids in one pass (buildings into the terrain). */
export async function unionMeshes(meshes: SolidMesh[]): Promise<SolidMesh> {
  if (meshes.length === 0) throw new Error('nothing to union')
  if (meshes.length === 1) return meshes[0]
  const wasm = await initManifold()
  return batch(wasm, (list) => wasm.Manifold.union(list as never), meshes)
}

/** `meshes[0]` minus the union of the rest (water pockets out of the terrain). */
export async function subtractMeshes(meshes: SolidMesh[]): Promise<SolidMesh> {
  if (meshes.length < 2) throw new Error('nothing to subtract')
  const wasm = await initManifold()
  return batch(wasm, (list) => wasm.Manifold.difference(list as never), meshes)
}

/** Union of overlapping rings (outer CCW, holes CW). */
export async function unionRings(rings: MultiPoly): Promise<MultiPoly> {
  const cleaned = cleanRings(rings)
  if (cleaned.length === 0) return []
  const wasm = await initManifold()
  // CrossSection's constructor performs the union for us.
  const section = new wasm.CrossSection(cleaned as never)
  return section.toPolygons() as unknown as MultiPoly
}

/** Rings clipped to the inside of `mask`. */
export async function clipRings(rings: MultiPoly, mask: MultiPoly): Promise<MultiPoly> {
  const a = cleanRings(rings)
  const b = cleanRings(mask)
  if (a.length === 0 || b.length === 0) return []
  const wasm = await initManifold()
  const section = new wasm.CrossSection(a as never).intersect(new wasm.CrossSection(b as never))
  return section.toPolygons() as unknown as MultiPoly
}

/** Rings with `mask` removed — a park around a lake, say. */
export async function differenceRings(rings: MultiPoly, mask: MultiPoly): Promise<MultiPoly> {
  const a = cleanRings(rings)
  const b = cleanRings(mask)
  if (a.length === 0) return []
  if (b.length === 0) return a
  const wasm = await initManifold()
  const section = new wasm.CrossSection(a as never).subtract(new wasm.CrossSection(b as never))
  return section.toPolygons() as unknown as MultiPoly
}

/** Inward (negative) or outward (positive) offset of a set of rings, in mm. */
export async function offsetRings(rings: MultiPoly, delta: number): Promise<MultiPoly> {
  const cleaned = cleanRings(rings)
  if (cleaned.length === 0) return []
  const wasm = await initManifold()
  return new wasm.CrossSection(cleaned as never).offset(delta).toPolygons() as unknown as MultiPoly
}

/** Straight extrusion of rings between two heights, in the XY plane. */
export async function extrudePolygon(polygons: MultiPoly, z0: number, z1: number): Promise<SolidMesh> {
  const wasm = await initManifold()
  const height = z1 - z0
  if (height <= 0) throw new Error('extrusion height must be positive')
  const rings = cleanRings(polygons)
  if (rings.length === 0) throw new Error('cannot extrude an empty polygon')
  // Map data arrives with self-intersections and duplicate corners; a round trip
  // through CrossSection resolves them, which extrude otherwise rejects outright.
  const repaired = new wasm.CrossSection(rings as never).toPolygons() as unknown as MultiPoly
  if (repaired.length === 0) throw new Error('cannot extrude an empty polygon')
  const result = wasm.Manifold.extrude(repaired as never, height).translate([0, 0, z0])
  assertOk(result, 'extrude')
  return fromManifold(result)
}
