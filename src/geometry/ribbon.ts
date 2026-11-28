/**
 * Route ribbons.
 *
 * A trail (and the slot it drops into, and roads later) is a stroke of constant
 * width around the path: one quad per segment, plus a join wedge at every corner
 * so the stroke never pinches to zero width at a vertex.
 */

import type { Pt } from './projection'
import { unionRings } from './booleans'
import type { MultiPoly, Ring } from './polygons'

export type { MultiPoly, Ring } from './polygons'

function quadForSegment(a: Pt, b: Pt, halfWidth: number): MultiPoly | null {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len = Math.hypot(dx, dy)
  if (len < 1e-9) return null
  const nx = (-dy / len) * halfWidth
  const ny = (dx / len) * halfWidth
  // CCW ring: left side forward, then right side back.
  return [
    [
      [a.x - nx, a.y - ny],
      [b.x - nx, b.y - ny],
      [b.x + nx, b.y + ny],
      [a.x + nx, a.y + ny],
    ],
  ]
}

/**
 * Round join at a vertex. Two consecutive quads only touch at the vertex, which
 * leaves a wedge gap on the outside of the turn and pinches the stroke to zero
 * width there; a disc of radius `halfWidth` covers that gap completely and gives
 * the stroke a rounded, printable corner.
 */
function joinDisc(p: Pt, halfWidth: number, segments = 10): MultiPoly {
  const ring: Ring = []
  for (let k = 0; k < segments; k++) {
    const a = (k / segments) * Math.PI * 2
    ring.push([p.x + Math.cos(a) * halfWidth, p.y + Math.sin(a) * halfWidth])
  }
  return [ring]
}

/** One quad per segment plus one join wedge per corner. */
export function ribbonQuads(points: Pt[], halfWidth: number): MultiPoly {
  if (points.length < 2 || halfWidth <= 0) return []
  const rings: MultiPoly = []
  for (let i = 1; i < points.length; i++) {
    const quad = quadForSegment(points[i - 1], points[i], halfWidth)
    if (quad) rings.push(...quad)
  }

  const first = points[0]
  const last = points[points.length - 1]
  const closed = Math.hypot(first.x - last.x, first.y - last.y) < 1e-9
  const count = closed ? points.length - 1 : points.length
  // Fixed sampling for every width, so the slot and the strip are radially
  // aligned and the clearance stays uniform around the joint.
  const segments = 12
  for (let i = 0; i < count; i++) {
    // Endpoints of an open path get a square cap from the end quad instead.
    if (!closed && (i === 0 || i === count - 1)) continue
    rings.push(...joinDisc(points[i], halfWidth, segments))
  }
  return rings
}

/** Unioned stroke around a polyline, in the same units as the points. */
export async function ribbon(points: Pt[], halfWidth: number): Promise<MultiPoly> {
  return unionRings(ribbonQuads(points, halfWidth))
}

/** Walk a polyline and drop `start` / `end` millimetres from its two ends. */
export function trimPolyline(points: Pt[], start: number, end: number): Pt[] {
  if (points.length < 2) return points.slice()
  const trimFront = (pts: Pt[], amount: number): Pt[] => {
    let remaining = amount
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]
      const b = pts[i]
      const len = Math.hypot(b.x - a.x, b.y - a.y)
      if (len >= remaining && len > 0) {
        const t = remaining / len
        const firstPoint = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
        return [firstPoint, ...pts.slice(i)]
      }
      remaining -= len
    }
    return []
  }
  let result = trimFront(points, start)
  if (result.length < 2) return []
  result = trimFront(result.reverse(), end).reverse()
  return result.length < 2 ? [] : result
}
