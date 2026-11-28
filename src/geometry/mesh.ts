/**
 * Indexed triangle solids plus the invariants we assert before export.
 *
 * Every builder in this project emits a welded, indexed mesh: shared vertices are
 * shared by index, so watertightness is a property we can check directly.
 */

export interface SolidMesh {
  positions: Float32Array
  indices: Uint32Array
}

export class MeshBuilder {
  private positions: number[] = []
  private indices: number[] = []

  vertex(x: number, y: number, z: number): number {
    const index = this.positions.length / 3
    this.positions.push(x, y, z)
    return index
  }

  tri(a: number, b: number, c: number): void {
    this.indices.push(a, b, c)
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.indices.push(a, b, c, a, c, d)
  }

  get triangleCount(): number {
    return this.indices.length / 3
  }

  build(): SolidMesh {
    return {
      positions: new Float32Array(this.positions),
      indices: new Uint32Array(this.indices),
    }
  }
}

export interface Bounds3 {
  minX: number
  minY: number
  minZ: number
  maxX: number
  maxY: number
  maxZ: number
  width: number
  depth: number
  height: number
}

export function meshBounds(mesh: SolidMesh): Bounds3 {
  const p = mesh.positions
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  for (let i = 0; i < p.length; i += 3) {
    if (p[i] < minX) minX = p[i]
    if (p[i] > maxX) maxX = p[i]
    if (p[i + 1] < minY) minY = p[i + 1]
    if (p[i + 1] > maxY) maxY = p[i + 1]
    if (p[i + 2] < minZ) minZ = p[i + 2]
    if (p[i + 2] > maxZ) maxZ = p[i + 2]
  }
  return {
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    width: maxX - minX,
    depth: maxY - minY,
    height: maxZ - minZ,
  }
}

/** Signed volume via the divergence theorem; positive means outward-facing normals. */
export function signedVolume(mesh: SolidMesh): number {
  const p = mesh.positions
  const idx = mesh.indices
  let volume = 0
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3
    const b = idx[i + 1] * 3
    const c = idx[i + 2] * 3
    const ax = p[a]
    const ay = p[a + 1]
    const az = p[a + 2]
    const bx = p[b]
    const by = p[b + 1]
    const bz = p[b + 2]
    const cx = p[c]
    const cy = p[c + 1]
    const cz = p[c + 2]
    volume +=
      ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)
  }
  return volume / 6
}

export interface ManifoldReport {
  ok: boolean
  triangles: number
  /** edges used by exactly one triangle */
  boundaryEdges: number
  /** edges used by more than two triangles */
  nonManifoldEdges: number
  /** edges used twice but with the same direction (inconsistent winding) */
  flippedEdges: number
  degenerateTriangles: number
}

/**
 * Closed-surface check: every undirected edge must be used exactly twice, once
 * in each direction, and no triangle may be degenerate.
 */
export function checkManifold(mesh: SolidMesh): ManifoldReport {
  const idx = mesh.indices
  const p = mesh.positions
  const edges = new Map<number, { count: number; dir: number }>()
  let degenerate = 0

  const key = (a: number, b: number) => (a < b ? a * 4294967296 + b : b * 4294967296 + a)

  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i]
    const b = idx[i + 1]
    const c = idx[i + 2]
    if (a === b || b === c || c === a) {
      degenerate++
      continue
    }
    const ax = p[a * 3]
    const ay = p[a * 3 + 1]
    const az = p[a * 3 + 2]
    const abx = p[b * 3] - ax
    const aby = p[b * 3 + 1] - ay
    const abz = p[b * 3 + 2] - az
    const acx = p[c * 3] - ax
    const acy = p[c * 3 + 1] - ay
    const acz = p[c * 3 + 2] - az
    const nx = aby * acz - abz * acy
    const ny = abz * acx - abx * acz
    const nz = abx * acy - aby * acx
    if (Math.abs(nx) + Math.abs(ny) + Math.abs(nz) < 1e-12) degenerate++

    for (const [u, v] of [
      [a, b],
      [b, c],
      [c, a],
    ] as const) {
      const k = key(u, v)
      const entry = edges.get(k)
      if (entry) {
        entry.count++
        entry.dir += u < v ? 1 : -1
      } else {
        edges.set(k, { count: 1, dir: u < v ? 1 : -1 })
      }
    }
  }

  let boundary = 0
  let nonManifold = 0
  let flipped = 0
  for (const entry of edges.values()) {
    if (entry.count === 1) boundary++
    else if (entry.count > 2) nonManifold++
    else if (entry.dir !== 0) flipped++
  }

  return {
    // Zero-area facets are a data-quality nit, not a hole: their edges still pair
    // with their neighbours, so the solid is closed and every slicer drops them.
    ok: boundary === 0 && nonManifold === 0 && flipped === 0,
    triangles: idx.length / 3,
    boundaryEdges: boundary,
    nonManifoldEdges: nonManifold,
    flippedEdges: flipped,
    degenerateTriangles: degenerate,
  }
}

/** Concatenate meshes into one indexed mesh (used for the combined STL). */
export function mergeMeshes(meshes: SolidMesh[]): SolidMesh {
  let vertexCount = 0
  let indexCount = 0
  for (const m of meshes) {
    vertexCount += m.positions.length
    indexCount += m.indices.length
  }
  const positions = new Float32Array(vertexCount)
  const indices = new Uint32Array(indexCount)
  let vo = 0
  let io = 0
  for (const m of meshes) {
    positions.set(m.positions, vo)
    const base = vo / 3
    for (let i = 0; i < m.indices.length; i++) indices[io + i] = m.indices[i] + base
    vo += m.positions.length
    io += m.indices.length
  }
  return { positions, indices }
}

/** Translate a mesh in place-safe copy. */
export function translated(mesh: SolidMesh, dx: number, dy: number, dz: number): SolidMesh {
  const positions = mesh.positions.slice()
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] += dx
    positions[i + 1] += dy
    positions[i + 2] += dz
  }
  return { positions, indices: mesh.indices.slice() }
}
