/**
 * Local metric projection.
 *
 * We work in Web Mercator metres, then multiply by cos(lat0) so that a metre in
 * the model frame is a real metre on the ground near the model centre. That is
 * the shared contract every other geometry module builds on.
 */

export interface Pt {
  x: number
  y: number
}

const EARTH_RADIUS_M = 6378137
const DEG = Math.PI / 180

export function mercX(lon: number): number {
  return EARTH_RADIUS_M * lon * DEG
}

export function mercY(lat: number): number {
  const phi = lat * DEG
  return EARTH_RADIUS_M * Math.log(Math.tan(Math.PI / 4 + phi / 2))
}

export function lonFromMercX(x: number): number {
  return x / EARTH_RADIUS_M / DEG
}

export function latFromMercY(y: number): number {
  return (2 * Math.atan(Math.exp(y / EARTH_RADIUS_M)) - Math.PI / 2) / DEG
}

export interface Projection {
  lat0: number
  lon0: number
  /** mercator metres of the model origin */
  mercOriginX: number
  mercOriginY: number
  /** cos(lat0): mercator stretch correction */
  cosLat: number
  toLocal(lat: number, lon: number): Pt
  toLatLon(x: number, y: number): { lat: number; lon: number }
  /** local metres -> raw web mercator metres */
  toMercator(x: number, y: number): Pt
}

export function makeProjection(lat0: number, lon0: number): Projection {
  const mercOriginX = mercX(lon0)
  const mercOriginY = mercY(lat0)
  const cosLat = Math.cos(lat0 * DEG)
  return {
    lat0,
    lon0,
    mercOriginX,
    mercOriginY,
    cosLat,
    toLocal(lat, lon) {
      return {
        x: (mercX(lon) - mercOriginX) * cosLat,
        y: (mercY(lat) - mercOriginY) * cosLat,
      }
    },
    toLatLon(x, y) {
      return {
        lat: latFromMercY(mercOriginY + y / cosLat),
        lon: lonFromMercX(mercOriginX + x / cosLat),
      }
    },
    toMercator(x, y) {
      return { x: mercOriginX + x / cosLat, y: mercOriginY + y / cosLat }
    },
  }
}

export interface Bounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

export function boundsOf(points: Pt[]): Bounds {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of points) {
    if (p.x < minX) minX = p.x
    if (p.y < minY) minY = p.y
    if (p.x > maxX) maxX = p.x
    if (p.y > maxY) maxY = p.y
  }
  return { minX, minY, maxX, maxY }
}

/** Spherical-ish distance in metres, good enough at model scale. */
export function distanceMeters(a: Pt, b: Pt): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

export function pathLength(points: Pt[]): number {
  let total = 0
  for (let i = 1; i < points.length; i++) total += distanceMeters(points[i - 1], points[i])
  return total
}
