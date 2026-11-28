import { describe, expect, it } from 'vitest'
import { buildGridPrism, buildTerrainSolid } from '../src/geometry/terrain'
import { checkManifold, meshBounds, signedVolume } from '../src/geometry/mesh'
import { depthRatio, shapePolygon } from '../src/geometry/mask'

const N = 24

function hillGrid(n: number, sizeM: number): Float32Array {
  const heights = new Float32Array(n * n)
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const x = -sizeM / 2 + (i / (n - 1)) * sizeM
      const y = -sizeM / 2 + (j / (n - 1)) * sizeM
      heights[j * n + i] = 600 + 180 * Math.exp(-(x * x + y * y) / (2 * 400 * 400))
    }
  }
  return heights
}

describe('grid prism', () => {
  it('is a closed, outward-oriented solid with the right dimensions', () => {
    const top = new Float32Array(N * N).fill(5)
    const mesh = buildGridPrism(top, N, 80, 80, 0)
    const report = checkManifold(mesh)

    expect(report.ok).toBe(true)
    expect(report.boundaryEdges).toBe(0)
    expect(report.nonManifoldEdges).toBe(0)
    expect(report.triangles).toBe(2 * (N - 1) * (N - 1) + 12 * (N - 1))
    expect(signedVolume(mesh)).toBeCloseTo(80 * 80 * 5, 1)

    const bounds = meshBounds(mesh)
    expect(bounds.width).toBeCloseTo(80, 5)
    expect(bounds.depth).toBeCloseTo(80, 5)
    expect(bounds.minZ).toBeCloseTo(0, 5)
    expect(bounds.maxZ).toBeCloseTo(5, 5)
  })
})

describe('terrain solid', () => {
  const heights = hillGrid(N, 1600)

  it('builds a watertight square tile at the requested size', async () => {
    const mesh = await buildTerrainSolid({
      n: N,
      gridWidthMm: 100,
      gridDepthMm: 100,
      heightsM: heights,
      hMinM: 600,
      scale: 0.05,
      exaggeration: 2,
      baseMm: 3,
      shape: 'square',
      shapePolygonMm: shapePolygon({ shape: 'square', widthMm: 100, depthMm: 100 }),
    })

    const report = checkManifold(mesh)
    expect(report.ok).toBe(true)
    expect(signedVolume(mesh)).toBeGreaterThan(0)

    const bounds = meshBounds(mesh)
    expect(bounds.width).toBeCloseTo(100, 4)
    expect(bounds.depth).toBeCloseTo(100, 4)
    expect(bounds.minZ).toBeCloseTo(0, 5)
    // hill peaks 180 m -> 180 * 0.05 * 2 = 18 mm above the 3 mm base
    expect(bounds.maxZ).toBeCloseTo(21, 0)
  })

  it('clips a circle to its exact diameter', async () => {
    const mesh = await buildTerrainSolid({
      n: N,
      gridWidthMm: 102,
      gridDepthMm: 102,
      heightsM: heights,
      hMinM: 600,
      scale: 0.05,
      exaggeration: 2,
      baseMm: 3,
      shape: 'circle',
      shapePolygonMm: shapePolygon({ shape: 'circle', widthMm: 100, depthMm: 100 }),
    })

    expect(checkManifold(mesh).ok).toBe(true)
    const bounds = meshBounds(mesh)
    expect(bounds.width).toBeGreaterThan(99.5)
    expect(bounds.width).toBeLessThan(100.5)
    expect(bounds.depth).toBeGreaterThan(99.5)
  })

  it('clips a hexagon to its flat-topped outline', async () => {
    const mesh = await buildTerrainSolid({
      n: N,
      gridWidthMm: 102,
      gridDepthMm: 102,
      heightsM: heights,
      hMinM: 600,
      scale: 0.05,
      exaggeration: 2,
      baseMm: 3,
      shape: 'hexagon',
      shapePolygonMm: shapePolygon({
        shape: 'hexagon',
        widthMm: 100,
        depthMm: 100 * depthRatio('hexagon'),
      }),
    })

    expect(checkManifold(mesh).ok).toBe(true)
    const bounds = meshBounds(mesh)
    expect(bounds.width).toBeCloseTo(100, 1)
    expect(bounds.depth).toBeCloseTo(100 * depthRatio('hexagon'), 1)
  })
})
