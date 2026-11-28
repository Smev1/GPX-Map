import { describe, expect, it } from 'vitest'
import { parseGpx, trackBounds } from '../src/io/gpx'
import { prepareRoute, resample } from '../src/geometry/route'
import { distanceMeters, makeProjection } from '../src/geometry/projection'

const GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test">
  <metadata><name>Metadata name</name></metadata>
  <trk>
    <name>Morning loop</name>
    <trkseg>
      <trkpt lat="46.0000" lon="7.7000"><ele>1200</ele></trkpt>
      <trkpt lat="46.0010" lon="7.7010"><ele>1230</ele></trkpt>
      <trkpt lat="46.0020" lon="7.7000"><ele>1260</ele></trkpt>
    </trkseg>
    <trkseg>
      <trkpt lat="46.0030" lon="7.7000"/>
      <trkpt lat="46.0040" lon="7.7010"/>
    </trkseg>
  </trk>
</gpx>`

describe('gpx parsing', () => {
  it('reads name, segments and elevation', () => {
    const parsed = parseGpx(GPX)
    expect(parsed.name).toBe('Morning loop')
    expect(parsed.segments).toHaveLength(2)
    expect(parsed.segments[0]).toHaveLength(3)
    expect(parsed.segments[0][1].ele).toBe(1230)
    expect(parsed.pointCount).toBe(5)
  })

  it('computes bounds', () => {
    const bounds = trackBounds(parseGpx(GPX).segments)
    expect(bounds.minLat).toBeCloseTo(46.0, 6)
    expect(bounds.maxLat).toBeCloseTo(46.004, 6)
    expect(bounds.centreLon).toBeCloseTo(7.7005, 6)
  })

  it('falls back to route points when there is no track', () => {
    const xml = `<gpx><rte><rtept lat="45" lon="7"/><rtept lat="45.001" lon="7.001"/></rte></gpx>`
    expect(parseGpx(xml).segments[0]).toHaveLength(2)
  })
})

describe('route preparation', () => {
  it('projects to local metres and resamples to the step limit', () => {
    const parsed = parseGpx(GPX)
    const projection = makeProjection(46.0, 7.7)
    const segments = prepareRoute(parsed.segments, projection, 25)

    expect(segments).toHaveLength(2)
    const first = segments[0]
    expect(first[0]).toEqual({ x: 0, y: 0 })
    for (let i = 1; i < first.length; i++) {
      expect(distanceMeters(first[i - 1], first[i])).toBeLessThanOrEqual(25.05)
    }
    // ~85 m north of the projection origin
    expect(first[first.length - 1].y).toBeGreaterThan(180)
  })

  it('keeps the endpoints when resampling', () => {
    const points = [
      { x: 0, y: 0 },
      { x: 30, y: 0 },
      { x: 30, y: 30 },
    ]
    const dense = resample(points, 10)
    expect(dense[0]).toEqual(points[0])
    expect(dense[dense.length - 1]).toEqual(points[2])
    expect(dense.length).toBeGreaterThan(points.length)
  })
})
