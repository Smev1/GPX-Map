/**
 * 2D polygon helpers.
 *
 * Representation: a flat list of rings, with outer rings CCW and holes CW — the
 * same convention manifold/Clipper2 use, so rings go in and out without grouping.
 * Area, containment and distance are winding/orientation agnostic.
 */

import type { Pt } from './projection'

export type Ring = [number, number][]
export type MultiPoly = Ring[]

/** Drop duplicate consecutive points and repeated closing points. */
export function cleanRings(rings: MultiPoly): MultiPoly {
  const out: MultiPoly = []
  for (const ring of rings) {
    const cleaned: Ring = []
    for (const pt of ring) {
      if (!Array.isArray(pt) || pt.length < 2 || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue
      const last = cleaned[cleaned.length - 1]
      if (last && Math.abs(last[0] - pt[0]) < 1e-9 && Math.abs(last[1] - pt[1]) < 1e-9) continue
      cleaned.push([pt[0], pt[1]])
    }
    const first = cleaned[0]
    const last = cleaned[cleaned.length - 1]
    if (first && last && Math.abs(first[0] - last[0]) < 1e-9 && Math.abs(first[1] - last[1]) < 1e-9) {
      cleaned.pop()
    }
    if (cleaned.length >= 3) out.push(cleaned)
  }
  return out
}

export function ringSignedArea(ring: Ring): number {
  let sum = 0
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1])
  }
  return sum / 2
}

/** Net area: CCW outers add, CW holes subtract. */
export function multiPolyArea(rings: MultiPoly): number {
  let total = 0
  for (const ring of rings) total += ringSignedArea(ring)
  return Math.abs(total)
}

export function multiPolyBoundary(rings: MultiPoly): Pt[] {
  const out: Pt[] = []
  for (const ring of rings) {
    for (const [x, y] of ring) out.push({ x, y })
  }
  return out
}

export function pointInRing(ring: Ring, p: Pt): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    if (yi > p.y !== yj > p.y && p.x < ((xj - xi) * (p.y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

/** Even-odd across every ring, so holes need no special casing. */
export function pointInMultiPoly(rings: MultiPoly, p: Pt): boolean {
  let inside = false
  for (const ring of rings) {
    if (pointInRing(ring, p)) inside = !inside
  }
  return inside
}

export function distanceToMultiPoly(rings: MultiPoly, p: Pt): number {
  let best = Infinity
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [ax, ay] = ring[j]
      const [bx, by] = ring[i]
      const dx = bx - ax
      const dy = by - ay
      const len2 = dx * dx + dy * dy
      let t = len2 === 0 ? 0 : ((p.x - ax) * dx + (p.y - ay) * dy) / len2
      t = Math.max(0, Math.min(1, t))
      const d = Math.hypot(p.x - (ax + t * dx), p.y - (ay + t * dy))
      if (d < best) best = d
    }
  }
  return best
}

/**
 * Fit check for the separate-piece workflow: the strip's boundary must sit inside
 * the slot with the requested clearance.
 */
export function verifyFit(
  strip: MultiPoly,
  slot: MultiPoly,
  margin: number,
): { ok: boolean; outside: number; minClearance: number; samples: number } {
  const samples = multiPolyBoundary(strip)
  let outside = 0
  let minClearance = Infinity
  for (const p of samples) {
    const inside = pointInMultiPoly(slot, p)
    const clearance = distanceToMultiPoly(slot, p)
    // Coincident boundaries (both clipped by the shape outline) are not an error.
    if (!inside && clearance > 0.05) outside++
    if (inside && clearance < minClearance) minClearance = clearance
  }
  return {
    ok: outside === 0 && (minClearance === Infinity || minClearance >= margin * 0.5),
    outside,
    minClearance: minClearance === Infinity ? 0 : minClearance,
    samples: samples.length,
  }
}

export function ringFromPoints(points: Pt[]): Ring {
  return points.map((p) => [p.x, p.y] as [number, number])
}
