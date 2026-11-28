import { describe, expect, it } from 'vitest'
import {
  decodeTerrarium,
  fillVoids,
  limitSlope,
  sampleGrid,
  smoothGrid,
  heightAtMercator,
  type HeightSource,
} from '../src/geometry/heightmap'

describe('terrarium decode', () => {
  it('decodes elevation from RGB bytes', () => {
    // h = R*256 + G + B/256 - 32768
    const pixels = new Uint8Array([
      128, 100, 0, 255, // 128*256 + 100 - 32768 = 100
      128, 101, 128, 255, // 128*256 + 101 + 0.5 - 32768 = 101.5
    ])
    const heights = decodeTerrarium(pixels)
    expect(heights[0]).toBeCloseTo(100, 4)
    expect(heights[1]).toBeCloseTo(101.5, 4)
  })

  it('fills no-data cells from neighbours', () => {
    const source: HeightSource = {
      mercOriginX: 0,
      mercOriginY: 0,
      metersPerPixel: 1,
      width: 2,
      height: 2,
      heights: new Float32Array([100, 100, 100, -32768]),
    }
    fillVoids(source)
    expect(source.heights[3]).toBeGreaterThan(0)
    expect(source.heights[3]).toBeLessThan(1000)
  })
})

describe('height sampling', () => {
  const source: HeightSource = {
    mercOriginX: -100,
    mercOriginY: 100,
    metersPerPixel: 1,
    width: 200,
    height: 200,
    heights: new Float32Array(200 * 200).fill(0),
  }
  // Plane: height rises 1 m per metre east, so bilinear has a known answer.
  for (let y = 0; y < 200; y++) {
    for (let x = 0; x < 200; x++) source.heights[y * 200 + x] = x
  }

  it('samples bilinearly in mercator space', () => {
    expect(heightAtMercator(source, 0, 0)).toBeCloseTo(100, 3)
    expect(heightAtMercator(source, 10.5, 0)).toBeCloseTo(110.5, 3)
  })

  it('builds a south-up grid from a height function', () => {
    const grid = sampleGrid(5, 100, (_x, y) => y)
    // row 0 is the south edge (y = -50), row 4 the north edge (y = +50)
    expect(grid[0]).toBeCloseTo(-50, 6)
    expect(grid[4 * 5]).toBeCloseTo(50, 6)
  })
})

describe('terrain conditioning', () => {
  it('smooths a spike and clamps steep faces', () => {
    const n = 9
    const values = new Float32Array(n * n)
    values[4 * n + 4] = 1000

    const smoothed = smoothGrid(values, n, 1)
    expect(smoothed[4 * n + 4]).toBeLessThan(1000)
    expect(smoothed[4 * n + 4]).toBeGreaterThan(0)

    const limited = limitSlope(values, n, 10, 45)
    const steepest = Math.abs(limited[4 * n + 4] - limited[3 * n + 4])
    expect(steepest).toBeLessThanOrEqual(10 * Math.tan((45 * Math.PI) / 180) + 1e-6)
  })
})
