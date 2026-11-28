/**
 * Elevation data from the public AWS Terrain Tiles (Terrarium-encoded PNG).
 * No API key, CORS-enabled, one mosaic per model, memoised per session.
 */

import { mercX } from '../geometry/projection'
import { decodeTerrarium, fillVoids, type HeightSource } from '../geometry/heightmap'

export interface GeoBbox {
  minLat: number
  minLon: number
  maxLat: number
  maxLon: number
}

const TILE_SIZE = 256
const MERC_WORLD = Math.PI * 6378137
const TILE_URL = (z: number, x: number, y: number) =>
  `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`

const tileCache = new Map<string, Float32Array>()

function mercPerPixel(z: number): number {
  return (2 * MERC_WORLD) / (TILE_SIZE * 2 ** z)
}

function lonToTileX(lon: number, z: number): number {
  return ((lon + 180) / 360) * 2 ** z
}

function latToTileY(lat: number, z: number): number {
  const phi = (lat * Math.PI) / 180
  return ((1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI) / 2) * 2 ** z
}

async function decodePng(url: string): Promise<Float32Array> {
  const cached = tileCache.get(url)
  if (cached) return cached

  const response = await fetch(url)
  if (!response.ok) throw new Error(`elevation tile ${response.status} for ${url}`)
  const blob = await response.blob()
  const bitmap = await createImageBitmap(blob)

  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D canvas unavailable, cannot decode elevation tiles')
  ctx.drawImage(bitmap, 0, 0)
  bitmap.close()

  const image = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const heights = decodeTerrarium(image.data)
  tileCache.set(url, heights)
  return heights
}

/**
 * Fetch and stitch the tiles covering `bbox`, at a zoom fine enough to feed a
 * grid of `targetSamples` across.
 */
export async function fetchHeightSource(
  bbox: GeoBbox,
  targetSamples: number,
  onProgress?: (done: number, total: number) => void,
): Promise<HeightSource> {
  const midLat = (bbox.minLat + bbox.maxLat) / 2
  const cosLat = Math.cos((midLat * Math.PI) / 180)
  const groundWidth = (mercX(bbox.maxLon) - mercX(bbox.minLon)) * cosLat
  const desiredMetersPerPixel = Math.max(groundWidth / Math.max(targetSamples, 8), 0.5)

  let zoom = Math.round(Math.log2((156543.03392804097 * cosLat) / desiredMetersPerPixel))
  zoom = Math.min(15, Math.max(6, zoom))

  const tilesFor = (z: number) => {
    const x0 = Math.floor(lonToTileX(bbox.minLon, z))
    const x1 = Math.floor(lonToTileX(bbox.maxLon, z))
    const y0 = Math.floor(latToTileY(bbox.maxLat, z))
    const y1 = Math.floor(latToTileY(bbox.minLat, z))
    return { x0, x1, y0, y1, count: (x1 - x0 + 1) * (y1 - y0 + 1) }
  }

  let range = tilesFor(zoom)
  while (range.count > 48 && zoom > 6) {
    zoom--
    range = tilesFor(zoom)
  }

  const { x0, x1, y0, y1 } = range
  const max = 2 ** zoom
  const mosaicWidth = (x1 - x0 + 1) * TILE_SIZE
  const mosaicHeight = (y1 - y0 + 1) * TILE_SIZE
  const heights = new Float32Array(mosaicWidth * mosaicHeight)

  const jobs: { x: number; y: number }[] = []
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) jobs.push({ x, y })
  }

  let done = 0
  const concurrency = 6
  let cursor = 0
  const worker = async () => {
    while (cursor < jobs.length) {
      const job = jobs[cursor++]
      const wrappedX = ((job.x % max) + max) % max
      const url = TILE_URL(zoom, wrappedX, job.y)
      let pixels: Float32Array
      try {
        pixels = await decodePng(url)
      } catch {
        pixels = new Float32Array(TILE_SIZE * TILE_SIZE) // sea level / hole, filled below
      }
      const offsetX = (job.x - x0) * TILE_SIZE
      const offsetY = (job.y - y0) * TILE_SIZE
      for (let row = 0; row < TILE_SIZE; row++) {
        const dest = (offsetY + row) * mosaicWidth + offsetX
        heights.set(pixels.subarray(row * TILE_SIZE, (row + 1) * TILE_SIZE), dest)
      }
      done++
      onProgress?.(done, jobs.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length || 1) }, worker))

  const source: HeightSource = {
    mercOriginX: x0 * TILE_SIZE * mercPerPixel(zoom) - MERC_WORLD,
    mercOriginY: MERC_WORLD - y0 * TILE_SIZE * mercPerPixel(zoom),
    metersPerPixel: mercPerPixel(zoom) * cosLat,
    width: mosaicWidth,
    height: mosaicHeight,
    heights,
  }
  fillVoids(source)
  return source
}
