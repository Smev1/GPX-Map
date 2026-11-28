import { describe, expect, it } from 'vitest'
import { buildTerrainSolid } from '../src/geometry/terrain'
import { buildTrailSolid } from '../src/geometry/trail'
import { ribbon, trimPolyline } from '../src/geometry/ribbon'
import { clipRings } from '../src/geometry/booleans'
import { multiPolyArea, verifyFit } from '../src/geometry/polygons'
import { checkManifold, meshBounds, signedVolume } from '../src/geometry/mesh'
import { shapePolygon, shrinkPolygon } from '../src/geometry/mask'
import { ringFromPoints } from '../src/geometry/polygons'
import type { Pt } from '../src/geometry/projection'

const N = 48
const MODEL_MM = 120
const SCALE = 0.05
const BASE = 3
const TRAIL_WIDTH = 1.2
const TRAIL_HEIGHT = 1.5
const MARGIN = 0.15

const flatHeights = new Float32Array(N * N).fill(900)

const routeMm: Pt[] = [
  { x: -50, y: -10 },
  { x: 0, y: 8 },
  { x: 50, y: -4 },
]

const shapePoly = shapePolygon({ shape: 'square', widthMm: MODEL_MM, depthMm: MODEL_MM })

async function footprints() {
  const inset = [ringFromPoints(shrinkPolygon(shapePoly, 0.8))]
  const slot = await clipRings(await ribbon(routeMm, (TRAIL_WIDTH + 2 * MARGIN) / 2), inset)
  const trimmed = trimPolyline(routeMm, MARGIN + 0.05, MARGIN + 0.05)
  const strip = await clipRings(await ribbon(trimmed, TRAIL_WIDTH / 2), inset)
  return { slot, strip }
}

const terrainSpec = {
  n: N,
  gridWidthMm: MODEL_MM,
  gridDepthMm: MODEL_MM,
  heightsM: flatHeights,
  hMinM: 900,
  scale: SCALE,
  exaggeration: 2,
  baseMm: BASE,
}

describe('trail slot fit', () => {
  it('cuts a through hole and produces a strip that fits inside it', async () => {
    const { slot, strip } = await footprints()
    expect(slot.length).toBeGreaterThan(0)
    expect(strip.length).toBeGreaterThan(0)

    const terrain = await buildTerrainSolid({
      ...terrainSpec,
      shape: 'square',
      shapePolygonMm: shapePoly,
      slot: { polygons: slot, floorMm: 0, through: true },
    })
    const trail = await buildTrailSolid({
      ...terrainSpec,
      trailHeightMm: TRAIL_HEIGHT,
      floorMm: 0,
      polygons: strip,
      minThicknessMm: 1,
    })

    expect(checkManifold(terrain).ok).toBe(true)
    expect(checkManifold(trail).ok).toBe(true)

    const solidSlab = MODEL_MM * MODEL_MM * BASE
    const slotVolume = multiPolyArea(slot) * BASE
    expect(signedVolume(terrain)).toBeCloseTo(solidSlab - slotVolume, 0)

    // Through hole: the strip runs from z=0 up to terrain + trail height.
    const trailBounds = meshBounds(trail)
    expect(trailBounds.minZ).toBeCloseTo(0, 4)
    expect(trailBounds.maxZ).toBeCloseTo(BASE + TRAIL_HEIGHT, 4)
    expect(signedVolume(trail)).toBeCloseTo(multiPolyArea(strip) * (BASE + TRAIL_HEIGHT), 0)

    const fit = verifyFit(strip, slot, MARGIN)
    expect(fit.ok).toBe(true)
    expect(fit.outside).toBe(0)
    expect(fit.minClearance).toBeGreaterThanOrEqual(MARGIN * 0.8)
  })

  it('leaves a shelf floor and keeps the strip sitting on it', async () => {
    const { slot, strip } = await footprints()
    // shelf floor is measured from the underside: 0.4 mm of material stays put
    const floor = 0.4

    const terrain = await buildTerrainSolid({
      ...terrainSpec,
      shape: 'square',
      shapePolygonMm: shapePoly,
      slot: { polygons: slot, floorMm: floor, through: false },
    })
    const trail = await buildTrailSolid({
      ...terrainSpec,
      trailHeightMm: TRAIL_HEIGHT,
      floorMm: floor,
      polygons: strip,
      minThicknessMm: 1,
    })

    expect(checkManifold(terrain).ok).toBe(true)
    expect(checkManifold(trail).ok).toBe(true)

    const slotVolume = multiPolyArea(slot) * (BASE - floor)
    expect(signedVolume(terrain)).toBeCloseTo(MODEL_MM * MODEL_MM * BASE - slotVolume, 0)

    const trailBounds = meshBounds(trail)
    expect(trailBounds.minZ).toBeCloseTo(floor, 4)
    expect(trailBounds.maxZ).toBeCloseTo(BASE + TRAIL_HEIGHT, 4)
    expect(signedVolume(trail)).toBeCloseTo(multiPolyArea(strip) * (BASE + TRAIL_HEIGHT - floor), 0)
  })

  it('handles a closed loop (hole inside the ribbon)', async () => {
    const loop: Pt[] = []
    const radius = 30
    for (let k = 0; k <= 64; k++) {
      const a = (k / 64) * Math.PI * 2
      loop.push({ x: Math.cos(a) * radius, y: Math.sin(a) * radius })
    }
    const slot = await ribbon(loop, (TRAIL_WIDTH + 2 * MARGIN) / 2)
    const strip = await ribbon(trimPolyline(loop, MARGIN + 0.05, MARGIN + 0.05), TRAIL_WIDTH / 2)

    // A stroked ring must include an inner ring.
    expect(slot.length).toBeGreaterThan(1)
    expect(verifyFit(strip, slot, MARGIN).ok).toBe(true)

    const terrain = await buildTerrainSolid({
      ...terrainSpec,
      shape: 'square',
      shapePolygonMm: shapePoly,
      slot: { polygons: slot, floorMm: 0, through: true },
    })
    expect(checkManifold(terrain).ok).toBe(true)

    const trail = await buildTrailSolid({
      ...terrainSpec,
      trailHeightMm: TRAIL_HEIGHT,
      floorMm: 0,
      polygons: strip,
    })
    expect(checkManifold(trail).ok).toBe(true)
    expect(signedVolume(trail)).toBeGreaterThan(0)
  })

  it('resolves hairpin switchbacks into one solid strip', async () => {
    const hairpin: Pt[] = [
      { x: -40, y: -30 },
      { x: 40, y: -30 },
      { x: 40, y: -28 },
      { x: -40, y: -28 },
      { x: -40, y: -26 },
      { x: 40, y: -26 },
    ]
    const slot = await ribbon(hairpin, (TRAIL_WIDTH + 2 * MARGIN) / 2)
    const strip = await ribbon(trimPolyline(hairpin, MARGIN + 0.05, MARGIN + 0.05), TRAIL_WIDTH / 2)
    expect(slot.length).toBe(1)
    expect(verifyFit(strip, slot, MARGIN).ok).toBe(true)

    const trail = await buildTrailSolid({
      ...terrainSpec,
      trailHeightMm: TRAIL_HEIGHT,
      floorMm: 0,
      polygons: strip,
    })
    expect(checkManifold(trail).ok).toBe(true)
  })
})
