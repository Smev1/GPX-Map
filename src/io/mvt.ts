/**
 * Minimal Mapbox Vector Tile decoder.
 *
 * Only what this app needs: layer names, feature tags, and geometry as lists of
 * points. No dependencies — the wire format is a few protobuf primitives, and
 * pulling a tile decoder plus protobuf in for four fields would cost more than
 * the whole feature.
 */

export type MvtValue = string | number | boolean

export interface MvtFeature {
  type: number
  tags: Record<string, MvtValue>
  /** point rings/paths in tile coordinates (y down, `extent` units per tile) */
  geometry: [number, number][][]
}

export interface MvtLayer {
  name: string
  extent: number
  features: MvtFeature[]
}

interface Reader {
  data: Uint8Array
  pos: number
}

const MOVE_TO = 1
const LINE_TO = 2
const CLOSE_PATH = 7

function varint(r: Reader): number {
  let result = 0
  let shift = 0
  while (r.pos < r.data.length) {
    const byte = r.data[r.pos++]
    result += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) return result
    shift += 7
    if (shift > 63) throw new Error('bad varint')
  }
  throw new Error('truncated varint')
}

function readTag(r: Reader): { field: number; wire: number } {
  const key = varint(r)
  return { field: key >>> 3, wire: key & 0x7 }
}

function readBytes(r: Reader): Uint8Array {
  const length = varint(r)
  const start = r.pos
  r.pos += length
  if (r.pos > r.data.length) throw new Error('truncated field')
  return r.data.subarray(start, r.pos)
}

function readString(r: Reader): string {
  return new TextDecoder().decode(readBytes(r))
}

function readPacked(r: Reader): number[] {
  const bytes = readBytes(r)
  const out: number[] = []
  const inner: Reader = { data: bytes, pos: 0 }
  while (inner.pos < bytes.length) out.push(varint(inner))
  return out
}

function skip(r: Reader, wire: number): void {
  if (wire === 0) varint(r)
  else if (wire === 1) r.pos += 8
  else if (wire === 2) readBytes(r)
  else if (wire === 5) r.pos += 4
  else throw new Error(`unsupported wire type ${wire}`)
}

function decodeValue(data: Uint8Array): MvtValue {
  const r: Reader = { data, pos: 0 }
  let value: MvtValue = ''
  while (r.pos < data.length) {
    const { field, wire } = readTag(r)
    if (field === 1 && wire === 2) value = readString(r)
    else if (field === 2 && wire === 5) {
      value = new DataView(data.buffer, data.byteOffset + r.pos, 4).getFloat32(0, true)
      r.pos += 4
    } else if (field === 3 && wire === 1) {
      value = new DataView(data.buffer, data.byteOffset + r.pos, 8).getFloat64(0, true)
      r.pos += 8
    } else if (field === 4 || field === 5) value = varint(r)
    else if (field === 6) {
      const raw = varint(r)
      value = raw % 2 === 0 ? raw / 2 : -(raw + 1) / 2
    } else if (field === 7) value = varint(r) !== 0
    else skip(r, wire)
  }
  return value
}

/** Decode the zigzag-delta geometry commands into rings of points. */
function decodeGeometry(commands: number[]): [number, number][][] {
  const rings: [number, number][][] = []
  let x = 0
  let y = 0
  let ring: [number, number][] = []
  let i = 0
  while (i < commands.length) {
    const command = commands[i]
    i++
    const id = command & 0x7
    const count = command >>> 3
    if (id === CLOSE_PATH) {
      if (ring.length > 0) {
        rings.push(ring)
        ring = []
      }
      continue
    }
    if (id !== MOVE_TO && id !== LINE_TO) throw new Error(`bad geometry command ${id}`)
    // A MoveTo always begins a new ring, which is what keeps the separate parts
    // of a multi-line or multi-polygon feature apart.
    if (id === MOVE_TO && ring.length > 0) {
      rings.push(ring)
      ring = []
    }
    for (let k = 0; k < count && i + 1 < commands.length; k++) {
      const dx = commands[i]
      const dy = commands[i + 1]
      i += 2
      x += dx % 2 === 0 ? dx / 2 : -(dx + 1) / 2
      y += dy % 2 === 0 ? dy / 2 : -(dy + 1) / 2
      ring.push([x, y])
    }
  }
  if (ring.length > 0) rings.push(ring)
  return rings
}

function decodeFeature(data: Uint8Array, keys: string[], values: MvtValue[]): MvtFeature {
  const r: Reader = { data, pos: 0 }
  let type = 0
  let tagIndexes: number[] = []
  let commands: number[] = []
  while (r.pos < data.length) {
    const { field, wire } = readTag(r)
    if (field === 2) tagIndexes = readPacked(r)
    else if (field === 3 && wire === 0) type = varint(r)
    else if (field === 4) commands = readPacked(r)
    else skip(r, wire)
  }
  const tags: Record<string, MvtValue> = {}
  for (let i = 0; i + 1 < tagIndexes.length; i += 2) {
    const key = keys[tagIndexes[i]]
    const value = values[tagIndexes[i + 1]]
    if (key !== undefined && value !== undefined) tags[key] = value
  }
  return { type, tags, geometry: decodeGeometry(commands) }
}

function decodeLayer(data: Uint8Array): MvtLayer {
  const r: Reader = { data, pos: 0 }
  const keys: string[] = []
  const values: MvtValue[] = []
  const featureBuffers: Uint8Array[] = []
  let name = ''
  let extent = 4096
  while (r.pos < data.length) {
    const { field, wire } = readTag(r)
    if (field === 1 && wire === 2) name = readString(r)
    else if (field === 2 && wire === 2) featureBuffers.push(readBytes(r))
    else if (field === 3 && wire === 2) keys.push(readString(r))
    else if (field === 4 && wire === 2) values.push(decodeValue(readBytes(r)))
    else if (field === 5 && wire === 0) extent = varint(r)
    else skip(r, wire)
  }
  return {
    name,
    extent,
    features: featureBuffers.map((buffer) => decodeFeature(buffer, keys, values)),
  }
}

export function decodeMvt(data: Uint8Array): MvtLayer[] {
  const r: Reader = { data, pos: 0 }
  const layers: MvtLayer[] = []
  while (r.pos < data.length) {
    const { field, wire } = readTag(r)
    if (field === 3 && wire === 2) layers.push(decodeLayer(readBytes(r)))
    else skip(r, wire)
  }
  return layers
}
