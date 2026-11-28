/**
 * Model shapes: square / circle / hexagon.
 *
 * The polygon is the exact printable outline (no stair-stepping).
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
