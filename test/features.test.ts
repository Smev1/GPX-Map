import { describe, expect, it } from 'vitest'
import { buildModel, type ModelOptions } from '../src/pipeline'
import { checkManifold, meshBounds, signedVolume } from '../src/geometry/mesh'
import { minAreaRect } from '../src/geometry/features'
import type { Pt } from '../src/geometry/projection'

const options: ModelOptions = {
  shape: 'square',
  widthMm: 100,
  gridN: 128,
  exaggeration: 2,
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

const route: Pt[][] = [
  [
    { x: -40, y: 0 },
    { x: 40, y: 0 },
  ],
]

const crop = { centreM: { x: 0, y: 0 }, groundWidthM: 200 }

function box(x0: number, y0: number, x1: number, y1: number): Pt[] {
  return [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
  ]
}

function ringArea(ring: [number, number][]): number {
  let sum = 0
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1]
  }
  return Math.abs(sum) / 2
}

describe('buildings and water', () => {
  it('boxes a footprint into a four-sided building', () => {
    // An L-shaped house prints as the square around it, not as the L.
    const lShape: [number, number][] = [
      [0, 0],
      [20, 0],
      [20, 10],
      [10, 10],
      [10, 20],
      [0, 20],
    ]
    const square = minAreaRect(lShape)
    expect(square).toHaveLength(4)
    expect(ringArea(square!)).toBeCloseTo(400, 6)

    // A rotated footprint keeps its true size whatever its orientation.
    const c = Math.cos(Math.PI / 6)
    const s = Math.sin(Math.PI / 6)
    const rotated = [
      [0, 0],
      [30, 0],
      [30, 10],
      [0, 10],
    ].map(([x, y]) => [x * c - y * s, x * s + y * c] as [number, number])
    expect(ringArea(minAreaRect(rotated)!)).toBeCloseTo(300, 4)
  })

  it('raises buildings out of the terrain and keeps the tile watertight', async () => {
    const flat = await buildModel({
      segmentsM: route,
      heightAt: () => 100,
      options,
      selection: crop,
    })

    const withBuildings = await buildModel({
      segmentsM: route,
      heightAt: () => 100,
      options,
      selection: crop,
      features: {
        buildings: [
          { ring: box(-60, 30, -40, 50), heightM: 10 },
          { ring: box(30, 30, 50, 50), heightM: 30 },
        ],
      },
    })

    expect(checkManifold(withBuildings.terrain).ok).toBe(true)
    expect(withBuildings.stats.buildingCount).toBe(2)

    // 100 mm over 200 m is 0.5 mm/m, so a 30 m building is 15 mm above ground.
    const base = meshBounds(flat.terrain).maxZ
    const grown = meshBounds(withBuildings.terrain).maxZ
    expect(base).toBeCloseTo(3, 4)
    expect(grown).toBeCloseTo(3 + 15, 1)
  })

  it('cuts a pocket and returns a separate water plate that fits inside it', async () => {
    const model = await buildModel({
      segmentsM: route,
      heightAt: () => 100,
      options,
      selection: crop,
      features: {
        water: [{ ring: box(60, -80, 80, -60), closed: true }],
      },
    })

    expect(model.water).not.toBeNull()
    expect(model.stats.waterCount).toBe(1)
    const report = checkManifold(model.water!)
    expect(report.ok).toBe(true)
    expect(signedVolume(model.water!)).toBeGreaterThan(0)

    // 20 m across at 0.5 mm/m, inset 0.15 mm each side, 0.65 mm thick.
    const side = 20 * 0.5 - 0.3
    expect(signedVolume(model.water!)).toBeCloseTo(side * side * 0.65, 1)

    // The pocket leaves the tile top lower over the water body.
    const plate = meshBounds(model.water!)
    expect(plate.maxZ).toBeCloseTo(3 - 0.15, 2)
  })

  it('buffers a river centreline into its own water body', async () => {
    const model = await buildModel({
      segmentsM: route,
      heightAt: () => 100,
      options,
      selection: crop,
      features: {
        water: [
          {
            ring: [
              { x: -90, y: 80 },
              { x: 90, y: 80 },
            ],
            closed: false,
            widthM: 20,
          },
        ],
      },
    })

    expect(model.stats.waterCount).toBeGreaterThanOrEqual(1)
    expect(checkManifold(model.water!).ok).toBe(true)
    const plate = meshBounds(model.water!)
    expect(plate.depth).toBeGreaterThan(8)
    expect(plate.depth).toBeLessThan(11)
  })

  it('drops a green plate into a shallower pocket than water', async () => {
    const model = await buildModel({
      segmentsM: route,
      heightAt: () => 100,
      options,
      selection: crop,
      features: {
        nature: [{ ring: box(-80, 40, -60, 60) }],
        water: [{ ring: box(60, -80, 80, -60), closed: true }],
      },
    })

    expect(model.nature).not.toBeNull()
    expect(model.stats.natureCount).toBe(1)
    expect(checkManifold(model.nature!).ok).toBe(true)

    // 20 m across at 0.5 mm/m, inset 0.15 mm a side, 0.45 mm thick (0.6 deep, 0.15 rim).
    const side = 20 * 0.5 - 0.3
    expect(signedVolume(model.nature!)).toBeCloseTo(side * side * 0.45, 1)
    expect(meshBounds(model.nature!).maxZ).toBeCloseTo(3 - 0.15, 2)
    // Green is 0.6 mm deep against water's 0.8, so its plate reaches higher than the water's.
    expect(meshBounds(model.nature!).minZ).toBeGreaterThan(meshBounds(model.water!).minZ)
  })

  it('clips green back to the shore of a lake inside a park', async () => {
    const park = [{ ring: box(-80, 40, -40, 60) }]
    const lake = [{ ring: box(-60, 40, -40, 60), closed: true }]
    const withLake = await buildModel({
      segmentsM: route,
      heightAt: () => 100,
      options,
      selection: crop,
      features: { nature: park, water: lake },
    })
    const withoutLake = await buildModel({
      segmentsM: route,
      heightAt: () => 100,
      options,
      selection: crop,
      features: { nature: park },
    })

    expect(checkManifold(withLake.nature!).ok).toBe(true)
    // The lake covers half the park, so about half the green plate is left.
    const full = signedVolume(withoutLake.nature!)
    expect(signedVolume(withLake.nature!)).toBeGreaterThan(full * 0.45)
    expect(signedVolume(withLake.nature!)).toBeLessThan(full * 0.55)

    // Nothing of the green plate stands where the water pocket was cut (x > -30 mm).
    expect(meshBounds(withLake.nature!).maxX).toBeLessThan(-30)
    // The water plate still fills the lake on its own.
    expect(meshBounds(withLake.water!).minX).toBeCloseTo(-30 + 0.15, 1)
  })

  it('carves streets into the terrain without opening the base', async () => {
    const flat = await buildModel({
      segmentsM: route,
      heightAt: () => 100,
      options,
      selection: crop,
    })
    const withStreets = await buildModel({
      segmentsM: route,
      heightAt: () => 100,
      options,
      selection: crop,
      features: {
        roads: [
          {
            points: [
              { x: 0, y: -90 },
              { x: 0, y: 90 },
            ],
            widthM: 20,
          },
        ],
      },
    })

    expect(checkManifold(withStreets.terrain).ok).toBe(true)
    expect(withStreets.stats.roadCount).toBeGreaterThanOrEqual(1)

    // 80 mm long, 10 mm wide, 0.4 mm deep — a shallow groove, not a trench.
    const removed = signedVolume(flat.terrain) - signedVolume(withStreets.terrain)
    expect(removed).toBeGreaterThan(200)
    expect(removed).toBeLessThan(900)
    expect(meshBounds(withStreets.terrain).minZ).toBeCloseTo(0, 6)
  })

  it('stands streets proud of the surface when the profile is raised', async () => {
    const flat = await buildModel({
      segmentsM: route,
      heightAt: () => 100,
      options,
      selection: crop,
    })
    const raised = await buildModel({
      segmentsM: route,
      heightAt: () => 100,
      options: { ...options, roadStyle: 'raised', roadMm: 0.4 },
      selection: crop,
      features: {
        roads: [
          {
            points: [
              { x: 0, y: -90 },
              { x: 0, y: 90 },
            ],
            widthM: 20,
          },
        ],
      },
    })

    expect(checkManifold(raised.terrain).ok).toBe(true)
    expect(raised.stats.roadCount).toBe(1)
    // The ridge adds material instead of removing it, and crests above the flat tile.
    expect(meshBounds(raised.terrain).maxZ).toBeCloseTo(3.4, 2)
    expect(signedVolume(raised.terrain)).toBeGreaterThan(signedVolume(flat.terrain))
  })
})
