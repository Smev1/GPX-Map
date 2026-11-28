/**
 * Elevation sampling.
 *
 * A `HeightSource` is a decoded, mosaicked raster in raw web-mercator space.
 * Everything here is pure maths so it can be tested with synthetic rasters and
 * used unchanged in the browser and in Node.
 */

import type { Pt, Projection } from './projection'

export interface HeightSource {
  /** mercator metres of the raster's north-west corner */
  mercOriginX: number
  mercOriginY: number
  metersPerPixel: number
  width: number
  height: number
  /** metres above sea level, row-major, row 0 = north */
  heights: Float32Array
}

export const NO_DATA = -32768

/** Terrarium PNG decode: h = (R * 256 + G + B / 256) - 32768 */
export function decodeTerrarium(rgba: Uint8ClampedArray | Uint8Array, out?: Float32Array): Float32Array {
  const pixels = rgba.length / 4
  const result = out ?? new Float32Array(pixels)
  for (let i = 0; i < pixels; i++) {
    const r = rgba[i * 4]
    const g = rgba[i * 4 + 1]
    const b = rgba[i * 4 + 2]
    result[i] = r * 256 + g + b / 256 - 32768
  }
  return result
}

/**
 * Replace no-data cells with a plausible value: nearest valid in a small spiral,
 * then the raster mean. Tiles over open ocean decode to 0 rather than no-data.
 */
export function fillVoids(source: HeightSource): number {
  const { heights, width, height } = source
  let sum = 0
  let valid = 0
  for (let i = 0; i < heights.length; i++) {
    if (heights[i] > NO_DATA + 1) {
      sum += heights[i]
      valid++
    }
  }
  const fallback = valid > 0 ? sum / valid : 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      if (heights[i] > NO_DATA + 1) continue
      let filled = NaN
      for (let radius = 1; radius <= 4 && Number.isNaN(filled); radius++) {
        for (let dy = -radius; dy <= radius && Number.isNaN(filled); dy++) {
          for (let dx = -radius; dx <= radius; dx++) {
            const sx = x + dx
            const sy = y + dy
            if (sx < 0 || sy < 0 || sx >= width || sy >= height) continue
            const v = heights[sy * width + sx]
            if (v > NO_DATA + 1) {
              filled = v
              break
            }
          }
        }
      }
      heights[i] = Number.isNaN(filled) ? fallback : filled
    }
  }
  return fallback
}

function sampleRaster(source: HeightSource, px: number, py: number): number {
  const { width, height, heights } = source
  const x = Math.min(Math.max(px, 0), width - 1)
  const y = Math.min(Math.max(py, 0), height - 1)
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(x0 + 1, width - 1)
  const y1 = Math.min(y0 + 1, height - 1)
  const fx = x - x0
  const fy = y - y0
  const h00 = heights[y0 * width + x0]
  const h10 = heights[y0 * width + x1]
  const h01 = heights[y1 * width + x0]
  const h11 = heights[y1 * width + x1]
  const top = h00 + (h10 - h00) * fx
  const bottom = h01 + (h11 - h01) * fx
  return top + (bottom - top) * fy
}

/** Height in metres at a local-model point. */
export function heightAtLocal(source: HeightSource, projection: Projection, x: number, y: number): number {
  const merc = projection.toMercator(x, y)
  const px = (merc.x - source.mercOriginX) / source.metersPerPixel
  const py = (source.mercOriginY - merc.y) / source.metersPerPixel
  return sampleRaster(source, px, py)
}

/** Height in metres at a raw mercator point. */
export function heightAtMercator(source: HeightSource, x: number, y: number): number {
  const px = (x - source.mercOriginX) / source.metersPerPixel
  const py = (source.mercOriginY - y) / source.metersPerPixel
  return sampleRaster(source, px, py)
}

/** Separable Gaussian blur over a square grid (heights in metres). */
export function smoothGrid(values: Float32Array, n: number, sigma = 1): Float32Array {
  if (sigma <= 0) return values.slice()
  const radius = Math.max(1, Math.ceil(sigma * 2.5))
  const kernel = new Float32Array(radius * 2 + 1)
  let kernelSum = 0
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma))
    kernel[i + radius] = v
    kernelSum += v
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= kernelSum

  const tmp = new Float32Array(values.length)
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let acc = 0
      for (let k = -radius; k <= radius; k++) {
        const sx = Math.min(Math.max(x + k, 0), n - 1)
        acc += values[y * n + sx] * kernel[k + radius]
      }
      tmp[y * n + x] = acc
    }
  }
  const out = new Float32Array(values.length)
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let acc = 0
      for (let k = -radius; k <= radius; k++) {
        const sy = Math.min(Math.max(y + k, 0), n - 1)
        acc += tmp[sy * n + x] * kernel[k + radius]
      }
      out[y * n + x] = acc
    }
  }
  return out
}

/**
 * Limit slopes so the relief stays printable: no face steeper than `maxAngle`.
 * Implemented as a few passes of local clamping; the terrain is only ever a
 * vertical-walled prism on top of this, so this is the only overhang source.
 */
export function limitSlope(values: Float32Array, n: number, cellMeters: number, maxAngleDeg = 50): Float32Array {
  const out = values.slice()
  const maxDelta = Math.tan((maxAngleDeg * Math.PI) / 180) * cellMeters
  for (let pass = 0; pass < 4; pass++) {
    let changed = false
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const i = y * n + x
        const v = out[i]
        for (const [dx, dy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ] as const) {
          const sx = x + dx
          const sy = y + dy
          if (sx < 0 || sy < 0 || sx >= n || sy >= n) continue
          const j = sy * n + sx
          const hi = Math.max(v, out[j])
          const lo = Math.min(v, out[j])
          if (hi - lo <= maxDelta) continue
          changed = true
          if (v >= out[j]) out[j] = v - maxDelta
          else out[i] = out[j] - maxDelta
        }
      }
    }
    if (!changed) break
  }
  return out
}

/** Sample a square grid of heights, row-major, row 0 = south (model -Y). */
export function sampleGrid(
  n: number,
  sizeMeters: number,
  heightAt: (x: number, y: number) => number,
): Float32Array {
  const out = new Float32Array(n * n)
  const step = sizeMeters / (n - 1)
  const start = -sizeMeters / 2
  for (let j = 0; j < n; j++) {
    const y = start + j * step
    for (let i = 0; i < n; i++) {
      const x = start + i * step
      out[j * n + i] = heightAt(x, y)
    }
  }
  return out
}

/** Convert a route/user point list into a hull-ish set of sample points. */
export function gridCorners(sizeMeters: number): Pt[] {
  const h = sizeMeters / 2
  return [
    { x: -h, y: -h },
    { x: h, y: -h },
    { x: h, y: h },
    { x: -h, y: h },
  ]
}
