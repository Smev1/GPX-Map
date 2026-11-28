/**
 * Model shapes: square / circle / hexagon.
 *
 * The polygon is the exact printable outline (no stair-stepping). The raster mask
 * is used for coverage tests and for layers that need cell-level work later.
 *
 * Convention: polygons are CCW and centred on the origin; `unitEdges` returns
 * OUTWARD normals, so containment is `n·p <= d`.
 */

import type { Pt } from './projection'

export type Shape = 'square' | 'circle' | 'hexagon'

export interface ShapeSpec {
  shape: Shape
  widthMm: number
  depthMm: number
}

/** depth / width ratio of each shape's bounding box. */
export function depthRatio(shape: Shape): number {
  return shape === 'hexagon' ? Math.sqrt(3) / 2 : 1
}

/** Regular polygon with `sides` vertices, circumradius `r`, CCW. */
export function regularPolygon(sides: number, r: number, startAngle = 0): Pt[] {
  const pts: Pt[] = []
  for (let k = 0; k < sides; k++) {
    const a = startAngle + (k / sides) * Math.PI * 2
    pts.push({ x: Math.cos(a) * r, y: Math.sin(a) * r })
  }
  return pts
}

/** Exact outline polygon for the shape, centred on the origin, in mm. */
export function shapePolygon(spec: ShapeSpec): Pt[] {
  const { shape, widthMm, depthMm } = spec
  const hw = widthMm / 2
  const hd = depthMm / 2
  if (shape === 'square') {
    return [
      { x: -hw, y: -hd },
      { x: hw, y: -hd },
      { x: hw, y: hd },
      { x: -hw, y: hd },
    ]
  }
  if (shape === 'circle') {
    return regularPolygon(256, Math.min(hw, hd))
  }
  const hex = regularPolygon(6, hw)
  const yScale = hd / ((hw * Math.sqrt(3)) / 2)
  return hex.map((p) => ({ x: p.x, y: p.y * yScale }))
}

export function polygonBounds(poly: Pt[]) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of poly) {
    minX = Math.min(minX, p.x)
    minY = Math.min(minY, p.y)
    maxX = Math.max(maxX, p.x)
    maxY = Math.max(maxY, p.y)
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, depth: maxY - minY }
}

export function pointInPolygon(p: Pt, poly: Pt[]): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]
    const b = poly[j]
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside
  }
  return inside
}

export function distanceToPolygonEdge(p: Pt, poly: Pt[]): number {
  let best = Infinity
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j]
    const b = poly[i]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len2 = dx * dx + dy * dy
    let t = len2 === 0 ? 0 : ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2
    t = Math.max(0, Math.min(1, t))
    const d = Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
    if (d < best) best = d
  }
  return best
}

/** Raster mask over the model grid: 1 = inside the shape. */
export function rasterMask(poly: Pt[], n: number, widthMm: number, depthMm: number, supersample = 3): Uint8Array {
  const mask = new Uint8Array(n * n)
  const stepX = widthMm / (n - 1)
  const stepY = depthMm / (n - 1)
  const startX = -widthMm / 2
  const startY = -depthMm / 2
  const samples = supersample * supersample
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const cx = startX + i * stepX
      const cy = startY + j * stepY
      let hits = 0
      for (let a = 0; a < supersample; a++) {
        for (let b = 0; b < supersample; b++) {
          const sx = cx + ((a + 0.5) / supersample - 0.5) * stepX
          const sy = cy + ((b + 0.5) / supersample - 0.5) * stepY
          if (pointInPolygon({ x: sx, y: sy }, poly)) hits++
        }
      }
      if (hits * 2 > samples) mask[j * n + i] = 1
    }
  }
  return mask
}

export interface HalfPlane {
  nx: number
  ny: number
  /** signed distance from the origin to the edge along the outward normal */
  d: number
}

/** Outward half-planes of a convex CCW polygon: interior is n·p <= d. */
export function unitEdges(poly: Pt[]): HalfPlane[] {
  const planes: HalfPlane[] = []
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]
    const b = poly[(i + 1) % poly.length]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len = Math.hypot(dx, dy) || 1
    // CCW polygon: outward normal is the right normal of the edge direction.
    const nx = dy / len
    const ny = -dx / len
    planes.push({ nx, ny, d: nx * a.x + ny * a.y })
  }
  return planes
}

export function convexContains(poly: Pt[], p: Pt, epsilon = 0): boolean {
  for (const plane of unitEdges(poly)) {
    if (plane.nx * p.x + plane.ny * p.y > plane.d + epsilon) return false
  }
  return true
}

/**
 * Smallest model width (in ground metres) that contains every point, using the
 * unit-width version of the shape. Shapes are convex, so this is exact.
 */
export function requiredGroundWidthM(shape: Shape, pointsMeters: Pt[]): number {
  const unit = shapePolygon({ shape, widthMm: 1, depthMm: depthRatio(shape) })
  let width = 0
  for (const plane of unitEdges(unit)) {
    if (plane.d <= 0) continue
    for (const p of pointsMeters) {
      const dot = Math.abs(plane.nx * p.x + plane.ny * p.y)
      width = Math.max(width, dot / plane.d)
    }
  }
  return width
}

/** Inward offset of a convex polygon by `distance`. */
export function shrinkPolygon(poly: Pt[], distance: number): Pt[] {
  const planes = unitEdges(poly).map((pl) => ({ ...pl, d: pl.d - distance }))
  const out: Pt[] = []
  for (let i = 0; i < planes.length; i++) {
    const a = planes[i]
    const b = planes[(i + 1) % planes.length]
    const det = a.nx * b.ny - a.ny * b.nx
    if (Math.abs(det) < 1e-12) continue
    out.push({
      x: (a.d * b.ny - b.d * a.ny) / det,
      y: (a.nx * b.d - b.nx * a.d) / det,
    })
  }
  return out
}
