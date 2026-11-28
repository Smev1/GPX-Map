import { describe, expect, it } from 'vitest'
import { zoomForBounds } from '../src/io/osm'

function boxAt(lat: number, lon: number, widthM: number) {
  const dLat = widthM / 2 / 110574
  const dLon = widthM / 2 / (111320 * Math.cos((lat * Math.PI) / 180))
  return { minLat: lat - dLat, minLon: lon - dLon, maxLat: lat + dLat, maxLon: lon + dLon }
}

describe('tile zoom', () => {
  it('uses the building zoom for a city-sized crop', () => {
    expect(zoomForBounds(boxAt(48.8566, 2.3522, 1000))).toBe(14)
  })

  it('steps down for a wide crop so a 3×3 block still covers it', () => {
    const zoom = zoomForBounds(boxAt(48.8566, 2.3522, 20000))
    expect(zoom).toBeLessThan(13)
    expect(zoom).toBeGreaterThanOrEqual(10)
  })
})
