/**
 * GPX parsing. Dependency-free and DOMParser-free so it runs in Node tests and
 * in the browser alike, and tolerant of attribute order and namespaces.
 */

export interface TrackPoint {
  lat: number
  lon: number
  ele?: number
}

export interface ParsedGpx {
  name: string
  segments: TrackPoint[][]
  pointCount: number
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([\w:-]+)\s*=\s*"([^"]*)"/g
  let match: RegExpExecArray | null
  while ((match = re.exec(tag))) attrs[match[1]] = match[2]
  return attrs
}

function toPoints(block: string): TrackPoint[] {
  const points: TrackPoint[] = []
  // Handles both <trkpt .../> and <trkpt ...><ele>..</ele></trkpt>.
  const re = /<(?:trkpt|rtept)\b([^>]*)>/g
  let match: RegExpExecArray | null
  while ((match = re.exec(block))) {
    const raw = match[1]
    const selfClosing = /\/\s*$/.test(raw)
    const attrs = parseAttributes(raw)
    const lat = Number(attrs.lat)
    const lon = Number(attrs.lon)
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue

    let ele: number | undefined
    if (!selfClosing) {
      const rest = block.slice(re.lastIndex, re.lastIndex + 200)
      const eleMatch = /^\s*<ele>\s*([-\d.eE+]+)\s*<\/ele>/.exec(rest)
      if (eleMatch) ele = Number(eleMatch[1])
    }
    points.push({ lat, lon, ele: Number.isFinite(ele as number) ? ele : undefined })
  }
  return points
}

export function parseGpx(xml: string): ParsedGpx {
  const name =
    /<trk>[\s\S]*?<name>\s*([^<]+?)\s*<\/name>/.exec(xml)?.[1] ??
    /<metadata>[\s\S]*?<name>\s*([^<]+?)\s*<\/name>/.exec(xml)?.[1] ??
    'GPX route'

  const segments: TrackPoint[][] = []

  // Every <trkseg> is its own segment (multi-day files, paused recordings).
  const segRe = /<trkseg\b[^>]*>([\s\S]*?)<\/trkseg>/g
  let segMatch: RegExpExecArray | null
  while ((segMatch = segRe.exec(xml))) {
    const points = toPoints(segMatch[1])
    if (points.length >= 2) segments.push(points)
  }

  // Route points are a second valid source.
  if (segments.length === 0) {
    const rteRe = /<rte\b[^>]*>([\s\S]*?)<\/rte>/g
    let rteMatch: RegExpExecArray | null
    while ((rteMatch = rteRe.exec(xml))) {
      const points = toPoints(rteMatch[1])
      if (points.length >= 2) segments.push(points)
    }
  }

  // A file that only has waypoints still deserves a shot.
  if (segments.length === 0) {
    const waypoints = toPoints(xml.replace(/<wpt\b/g, '<trkpt').replace(/<\/wpt>/g, '</trkpt>'))
    if (waypoints.length >= 2) segments.push(waypoints)
  }

  const pointCount = segments.reduce((sum, seg) => sum + seg.length, 0)
  return { name, segments, pointCount }
}

export function trackBounds(segments: TrackPoint[][]) {
  let minLat = Infinity
  let minLon = Infinity
  let maxLat = -Infinity
  let maxLon = -Infinity
  for (const segment of segments) {
    for (const p of segment) {
      if (p.lat < minLat) minLat = p.lat
      if (p.lat > maxLat) maxLat = p.lat
      if (p.lon < minLon) minLon = p.lon
      if (p.lon > maxLon) maxLon = p.lon
    }
  }
  return {
    minLat,
    minLon,
    maxLat,
    maxLon,
    centreLat: (minLat + maxLat) / 2,
    centreLon: (minLon + maxLon) / 2,
  }
}
