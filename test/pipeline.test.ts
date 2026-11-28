import { describe, expect, it } from 'vitest'
import { buildModel, computeLayout, type ModelOptions } from '../src/pipeline'
import { checkManifold, meshBounds } from '../src/geometry/mesh'
import { pointInMultiPoly } from '../src/geometry/polygons'
import type { Pt } from '../src/geometry/projection'

const options: ModelOptions = {
  shape: 'square',
  widthMm: 100,
  gridN: 64,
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

const segmentsM: Pt[][] = [
  [
    { x: -800, y: -300 },
    { x: -200, y: 150 },
    { x: 300, y: 250 },
    { x: 700, y: -120 },
  ],
]

const heightAt = (x: number, y: number) => 800 + 220 * Math.exp(-(x * x + y * y) / (2 * 900 * 900))

describe('model pipeline', () => {
  it('turns a route into a terrain solid and a matching trail piece', async () => {
    const result = await buildModel({ segmentsM, heightAt, options })

    expect(checkManifold(result.terrain).ok).toBe(true)
    expect(checkManifold(result.trail).ok).toBe(true)
    expect(result.stats.terrainVolumeMm3).toBeGreaterThan(0)
    expect(result.stats.trailVolumeMm3).toBeGreaterThan(0)

    const bounds = meshBounds(result.terrain)
    expect(bounds.width).toBeCloseTo(100, 0)
    expect(bounds.depth).toBeCloseTo(100, 0)
    expect(bounds.minZ).toBeCloseTo(0, 4)

    // The trail piece lives inside the model footprint and inside its slot.
    expect(bounds.width).toBeGreaterThanOrEqual(meshBounds(result.trail).width)
    const trailCentre = result.stripPolygons[0][0]
    expect(pointInMultiPoly(result.slotPolygons, { x: trailCentre[0], y: trailCentre[1] })).toBe(true)

    // The combined export is both solids, and the model scales as configured.
    expect(result.combined.indices.length).toBe(result.terrain.indices.length + result.trail.indices.length)
    const layout = computeLayout(segmentsM, options)
    expect(layout.scale).toBeGreaterThan(0)
    expect(result.stats.groundWidthM).toBeCloseTo(layout.groundWidthM, 6)
    expect(result.stats.routeLengthMm).toBeGreaterThan(0)
  })

  it('fits the route into a circle without touching the rim', async () => {
    const result = await buildModel({
      segmentsM,
      heightAt,
      options: { ...options, shape: 'circle', gridN: 48 },
    })

    expect(checkManifold(result.terrain).ok).toBe(true)
    expect(checkManifold(result.trail).ok).toBe(true)
    // The circle is inscribed in the 100 mm bounding box.
    expect(result.stats.widthMm).toBeGreaterThan(98)
    expect(result.stats.widthMm).toBeLessThan(101)
  })

  it('rejects a route that is too short to model', async () => {
    await expect(buildModel({ segmentsM: [[{ x: 0, y: 0 }]], heightAt, options })).rejects.toThrow()
  })
})
