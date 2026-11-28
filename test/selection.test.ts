import { describe, expect, it } from 'vitest'
import { makeProjection } from '../src/geometry/projection'
import {
  MAX_GROUND_WIDTH_M,
  MIN_GROUND_WIDTH_M,
  fitSelectionToTrack,
  requiredWidthAround,
  resizeFromCorner,
  selectionEdgeHandles,
  selectionOutline,
} from '../src/selection'
import { buildModel, computeLayout, type ModelOptions } from '../src/pipeline'
import { checkManifold, meshBounds } from '../src/geometry/mesh'

const options: ModelOptions = {
  shape: 'square',
  widthMm: 100,
  gridN: 48,
  exaggeration: 1.5,
  baseMm: 3,
  trailWidthMm: 1.2,
  trailHeightMm: 1.5,
  marginMm: 0.15,
  slotMode: 'through',
  floorMm: 0.4,
  paddingPct: 0.08,
  roadStyle: 'indented',
  roadMm: 0.4,
}

const selection = { lat: 46.02, lon: 7.75, groundWidthM: 2000 }

describe('map selection', () => {
  it('draws the square footprint at the covered ground width', () => {
    const projection = makeProjection(selection.lat, selection.lon)
    const ring = selectionOutline(selection, 'square').map((p) => projection.toLocal(p.lat, p.lon))
    const xs = ring.map((p) => p.x)
    const ys = ring.map((p) => p.y)
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(2000, 0)
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(2000, 0)
  })

  it('draws a hexagon narrower vertically than it is wide', () => {
    const projection = makeProjection(selection.lat, selection.lon)
    const ring = selectionOutline(selection, 'hexagon').map((p) => projection.toLocal(p.lat, p.lon))
    const width = Math.max(...ring.map((p) => p.x)) - Math.min(...ring.map((p) => p.x))
    const depth = Math.max(...ring.map((p) => p.y)) - Math.min(...ring.map((p) => p.y))
    expect(width).toBeCloseTo(2000, 0)
    expect(depth).toBeCloseTo(2000 * (Math.sqrt(3) / 2), 0)
  })

  it('puts resize handles on the edge midpoints', () => {
    const projection = makeProjection(selection.lat, selection.lon)
    const handles = selectionEdgeHandles(selection).map((p) => projection.toLocal(p.lat, p.lon))
    expect(handles).toHaveLength(4)
    // Each handle sits on one edge: one axis at the rim, the other at the centre.
    for (const handle of handles) {
      expect(Math.max(Math.abs(handle.x), Math.abs(handle.y))).toBeCloseTo(1000, 0)
      expect(Math.min(Math.abs(handle.x), Math.abs(handle.y))).toBeLessThan(1)
    }
  })

  it('resizes symmetrically around the centre when a corner is dragged', () => {
    const projection = makeProjection(selection.lat, selection.lon)
    const resized = resizeFromCorner(selection, projection.toLatLon(1500, -1400))
    expect(resized.groundWidthM).toBeCloseTo(3000, 0)
    expect(resized.lat).toBe(selection.lat)
    expect(resized.lon).toBe(selection.lon)
  })

  it('clamps extreme corner drags', () => {
    const projection = makeProjection(selection.lat, selection.lon)
    expect(resizeFromCorner(selection, projection.toLatLon(1, 1)).groundWidthM).toBe(MIN_GROUND_WIDTH_M)
    expect(resizeFromCorner(selection, projection.toLatLon(800000, 0)).groundWidthM).toBe(MAX_GROUND_WIDTH_M)
  })

  it('auto-fits the box around the route', () => {
    const centre = { lat: 46.02, lon: 7.75 }
    const projection = makeProjection(centre.lat, centre.lon)
    const points = [
      projection.toLatLon(-900, -700),
      projection.toLatLon(900, 700),
      projection.toLatLon(100, -50),
    ]

    const fitted = fitSelectionToTrack(points, 'square', 0.08)
    expect(fitted.lat).toBeCloseTo(centre.lat, 4)
    expect(fitted.lon).toBeCloseTo(centre.lon, 4)
    expect(fitted.groundWidthM).toBeGreaterThan(1800)
    expect(requiredWidthAround(fitted, 'square', points)).toBeLessThanOrEqual(fitted.groundWidthM + 1e-6)
  })
})

describe('explicit map crop', () => {
  it('uses the chosen ground width and keeps the printed size', () => {
    const segmentsM = [
      [
        { x: -400, y: -200 },
        { x: 300, y: 250 },
      ],
    ]
    const layout = computeLayout(segmentsM, options, { centreM: { x: 0, y: 0 }, groundWidthM: 4000 })
    expect(layout.groundWidthM).toBe(4000)
    expect(layout.scale).toBeCloseTo(options.widthMm / 4000, 9)
  })

  it('models the same route from a manually moved box', async () => {
    const segmentsM = [
      [
        { x: -300, y: -200 },
        { x: 0, y: 0 },
        { x: 300, y: 200 },
      ],
    ]
    const heightAt = (x: number, y: number) => 500 + 120 * Math.exp(-(x * x + y * y) / (2 * 600 * 600))
    const crop = { centreM: { x: 0, y: 0 }, groundWidthM: 1600 }

    const result = await buildModel({ segmentsM, heightAt, options: { ...options, gridN: 48 }, selection: crop })

    expect(result.stats.groundWidthM).toBe(1600)
    expect(result.stats.scaleMmPerM).toBeCloseTo(100 / 1600, 9)
    expect(checkManifold(result.terrain).ok).toBe(true)
    expect(checkManifold(result.trail).ok).toBe(true)
    expect(meshBounds(result.terrain).width).toBeCloseTo(100, 0)
  })
})
