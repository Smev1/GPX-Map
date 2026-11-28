/**
 * Route preparation: project to local metres, drop duplicate points, resample so
 * no segment is longer than a fraction of a terrain cell.
 */

import { distanceMeters, type Projection, type Pt } from '../geometry/projection'
import type { TrackPoint } from '../io/gpx'

export function prepareRoute(segments: TrackPoint[][], projection: Projection, maxStepM: number): Pt[][] {
  const out: Pt[][] = []
  for (const segment of segments) {
    const local: Pt[] = []
    for (const p of segment) {
      const xy = projection.toLocal(p.lat, p.lon)
      const last = local[local.length - 1]
      if (last && distanceMeters(last, xy) < 0.5) continue
      local.push(xy)
    }
    if (local.length < 2) continue
    out.push(resample(local, maxStepM))
  }
  return out
}

export function resample(points: Pt[], maxStepM: number): Pt[] {
  if (points.length < 2 || maxStepM <= 0) return points.slice()
  const out: Pt[] = [points[0]]
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]
    const b = points[i]
    const length = distanceMeters(a, b)
    const steps = Math.max(1, Math.ceil(length / maxStepM))
    for (let s = 1; s <= steps; s++) {
      const t = s / steps
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t })
    }
  }
  return out
}

/**
 * Join the ends when the track is a closed loop. The near-duplicate last point is
 * replaced by the first rather than appended, which keeps the closing segment
 * full-length and stops the ribbon union from growing a needle at the seam.
 */
export function closeLoop(points: Pt[], tolerance: number): Pt[] {
  if (points.length < 3) return points
  const first = points[0]
  const last = points[points.length - 1]
  if (distanceMeters(first, last) > tolerance) return points
  return [...points.slice(0, -1), { ...first }]
}
