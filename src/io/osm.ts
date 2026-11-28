/**
 * OpenStreetMap features for the crop: building footprints and water bodies.
 *
 * Read from the same OpenFreeMap vector tiles the basemap draws, not from an
 * Overpass query: Overpass requires a meaningful User-Agent, which a browser page
 * cannot set, so it answers a static site with 406/429. Vector tiles need no key,
 * need no header, are CORS-enabled and are already cached by the browser.
 */

import { decodeMvt, type MvtLayer, type MvtValue } from './mvt'

export interface GeoTile {
  minLat: number
  minLon: number
  maxLat: number
  maxLon: number
}

/** A ring of [lon, lat] points. `closed` polygons are areas, open ones polylines. */
export interface OsmPath {
  points: [number, number][]
  closed: boolean
  /** total width in metres, for open paths such as rivers */
  widthM?: number
  areaM2: number
}

export interface OsmBuilding extends OsmPath {
  heightM: number
}

export interface OsmFeatures {
  buildings: OsmBuilding[]
  water: OsmPath[]
  /** the building layer only exists from z13, so wide crops cannot carry it */
  buildingsSupported: boolean
  truncated: boolean
}

const TILESET_URL = 'https://tiles.openfreemap.org/planet'
const MAX_TILES = 9
/** Above this the boolean union costs more than the detail is worth at print size. */
const MAX_BUILDINGS = 2500
const MIN_BUILDING_ZOOM = 13
const MAX_ZOOM = 14
const MIN_WATER_AREA_M2 = 80
const MIN_BUILDING_AREA_M2 = 12
const DEFAULT_BUILDING_HEIGHT_M = 8

const DEG = Math.PI / 180
const EARTH_C = 40075016.686

function tileX(lon: number, z: number): number {
  return ((lon + 180) / 360) * 2 ** z
}

function tileY(lat: number, z: number): number {
  const rad = lat * DEG
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 2 ** z
}

function lonAt(x: number, z: number): number {
  return (x / 2 ** z) * 360 - 180
}

function latAt(y: number, z: number): number {
  const n = Math.PI - 2 * Math.PI * (y / 2 ** z)
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)))
}

/** Highest zoom that still covers the crop in a 3×3 block of tiles. */
export function zoomForBounds(bounds: GeoTile): number {
  const midLat = (bounds.minLat + bounds.maxLat) / 2
  const widthM = ((bounds.maxLon - bounds.minLon) * 111320 * Math.cos(midLat * DEG)) || 1
  for (let z = MAX_ZOOM; z >= 10; z--) {
    const tileW = EARTH_C * Math.cos(midLat * DEG) / 2 ** z
    if (Math.ceil(widthM / tileW) <= 3) return z
  }
  return 10
}

function ringAreaM2(points: [number, number][]): number {
  if (points.length < 3) return 0
  let latSum = 0
  for (const p of points) latSum += p[1]
  const cosLat = Math.cos((latSum / points.length) * DEG)
  const mx = 111320 * cosLat
  const my = 110574
  let sum = 0
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    sum += (points[j][0] * mx + points[i][0] * mx) * (points[j][1] * my - points[i][1] * my)
  }
  return Math.abs(sum / 2)
}

function numberValue(value: MvtValue | undefined): number {
  return typeof value === 'number' ? value : 0
}

function heightOf(tags: Record<string, MvtValue>): number {
  const rendered = numberValue(tags.render_height)
  // These tiles render most footprints at a flat 0–4 m, which is a rendering
  // artefact rather than a real height, so only trust values above that.
  if (rendered >= 5) return Math.min(rendered, 300)
  const levels = numberValue(tags['building:levels'])
  if (levels > 0) return Math.min(levels, 90) * 3.2
  return DEFAULT_BUILDING_HEIGHT_M
}

function toLonLat(ring: [number, number][], z: number, tx: number, ty: number, extent: number): [number, number][] {
  const scale = 1 / extent
  return ring.map(([px, py]) => [lonAt(tx + px * scale, z), latAt(ty + py * scale, z)] as [number, number])
}

function layerByName(layers: MvtLayer[], name: string): MvtLayer | undefined {
  return layers.find((layer) => layer.name === name)
}

function collect(
  layers: MvtLayer[],
  z: number,
  tx: number,
  ty: number,
  bounds: GeoTile,
  buildings: OsmBuilding[],
  water: OsmPath[],
): void {
  const overlaps = (points: [number, number][]) => {
    let minLat = Infinity
    let minLon = Infinity
    let maxLat = -Infinity
    let maxLon = -Infinity
    for (const [lon, lat] of points) {
      if (lat < minLat) minLat = lat
      if (lat > maxLat) maxLat = lat
      if (lon < minLon) minLon = lon
      if (lon > maxLon) maxLon = lon
    }
    return maxLat >= bounds.minLat && minLat <= bounds.maxLat && maxLon >= bounds.minLon && minLon <= bounds.maxLon
  }

  const buildingLayer = layerByName(layers, 'building')
  if (buildingLayer) {
    for (const feature of buildingLayer.features) {
      const heightM = heightOf(feature.tags)
      for (const ring of feature.geometry) {
        if (ring.length < 3) continue
        const points = toLonLat(ring, z, tx, ty, buildingLayer.extent)
        if (!overlaps(points)) continue
        const areaM2 = ringAreaM2(points)
        if (areaM2 < MIN_BUILDING_AREA_M2) continue
        buildings.push({ points, closed: true, areaM2, heightM })
      }
    }
  }

  const waterLayer = layerByName(layers, 'water')
  if (waterLayer) {
    for (const feature of waterLayer.features) {
      for (const ring of feature.geometry) {
        if (ring.length < 3) continue
        const points = toLonLat(ring, z, tx, ty, waterLayer.extent)
        if (!overlaps(points)) continue
        const areaM2 = ringAreaM2(points)
        if (areaM2 < MIN_WATER_AREA_M2) continue
        water.push({ points, closed: true, areaM2 })
      }
    }
  }

  // Rivers arrive as areas in the water layer too; the waterway layer carries the
  // narrow ones (canals, mountain streams) that would be lost otherwise.
  const waterwayLayer = layerByName(layers, 'waterway')
  if (waterwayLayer) {
    for (const feature of waterwayLayer.features) {
      const waterClass = String(feature.tags.class ?? '')
      if (waterClass !== 'river' && waterClass !== 'canal') continue
      for (const line of feature.geometry) {
        if (line.length < 2) continue
        const points = toLonLat(line, z, tx, ty, waterwayLayer.extent)
        if (!overlaps(points)) continue
        water.push({ points, closed: false, widthM: waterClass === 'canal' ? 8 : 10, areaM2: 0 })
      }
    }
  }
}

let templatePromise: Promise<string> | null = null

/** The tileset is versioned; ask the TileJSON once for the current tile URL. */
async function tileTemplate(signal?: AbortSignal): Promise<string> {
  if (!templatePromise) {
    templatePromise = (async () => {
      const response = await fetch(TILESET_URL)
      if (!response.ok) throw new Error(`Map tiles unavailable (${response.status})`)
      const json = (await response.json()) as { tiles?: string[] }
      const template = json.tiles?.[0]
      if (!template) throw new Error('Map tiles unavailable')
      return template
    })()
    templatePromise.catch(() => {
      templatePromise = null
    })
  }
  const template = await templatePromise
  if (signal?.aborted) throw new DOMException('aborted', 'AbortError')
  return template
}

const cache = new Map<string, OsmFeatures>()
const CACHE_LIMIT = 12

function cacheKey(bounds: GeoTile): string {
  return [bounds.minLat, bounds.minLon, bounds.maxLat, bounds.maxLon].map((v) => v.toFixed(4)).join(',')
}

export async function fetchOsmFeatures(bounds: GeoTile, signal?: AbortSignal): Promise<OsmFeatures> {
  const key = cacheKey(bounds)
  const hit = cache.get(key)
  if (hit) return hit

  const template = await tileTemplate(signal)
  const z = zoomForBounds(bounds)
  const x0 = Math.floor(tileX(bounds.minLon, z))
  const x1 = Math.floor(tileX(bounds.maxLon, z))
  const y0 = Math.floor(tileY(bounds.maxLat, z))
  const y1 = Math.floor(tileY(bounds.minLat, z))

  const coords: [number, number][] = []
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) coords.push([x, y])
  }

  const buildings: OsmBuilding[] = []
  const water: OsmPath[] = []
  const truncated = coords.length > MAX_TILES
  const wanted = truncated ? coords.slice(0, MAX_TILES) : coords

  const tiles = await Promise.all(
    wanted.map(async ([x, y]) => {
      const url = template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y))
      const response = await fetch(url, { signal })
      if (!response.ok) throw new Error(`Map tiles unavailable (${response.status})`)
      return { x, y, layers: decodeMvt(new Uint8Array(await response.arrayBuffer())) }
    }),
  )

  for (const tile of tiles) collect(tile.layers, z, tile.x, tile.y, bounds, buildings, water)

  const buildingsSupported = z >= MIN_BUILDING_ZOOM
  let capped = truncated
  if (buildings.length > MAX_BUILDINGS) {
    buildings.sort((a, b) => b.areaM2 - a.areaM2)
    buildings.length = MAX_BUILDINGS
    capped = true
  }
  const features: OsmFeatures = {
    // Below the building zoom the layer does not exist at all, which is honest:
    // at that scale a building is far under one printed millimetre.
    buildings: buildingsSupported ? buildings : [],
    water,
    buildingsSupported,
    truncated: capped,
  }
  cache.set(key, features)
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  return features
}
