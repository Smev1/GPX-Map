import { describe, expect, it } from 'vitest'
import { decodeMvt } from '../src/io/mvt'

/** Hand-rolled protobuf writer: enough to build one valid vector tile. */
function varint(value: number): number[] {
  const out: number[] = []
  let v = value
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v = Math.floor(v / 128)
  }
  out.push(v)
  return out
}

function tag(field: number, wire: number): number[] {
  return varint((field << 3) | wire)
}

function bytesField(field: number, data: number[]): number[] {
  return [...tag(field, 2), ...varint(data.length), ...data]
}

function packedField(field: number, values: number[]): number[] {
  return bytesField(field, values.flatMap(varint))
}

function stringField(field: number, value: string): number[] {
  return bytesField(field, [...new TextEncoder().encode(value)])
}

function intField(field: number, value: number): number[] {
  return [...tag(field, 0), ...varint(value)]
}

const zz = (n: number) => (n >= 0 ? n * 2 : -n * 2 - 1)

function tileBytes(): Uint8Array {
  // A 10×10 square: MoveTo (0,0), LineTo three more corners, ClosePath.
  const geometry = [9, zz(0), zz(0), 26, zz(10), zz(0), zz(0), zz(10), zz(-10), zz(0), 15]
  const feature = [...packedField(2, [0, 0]), ...intField(3, 3), ...packedField(4, geometry)]
  const value = intField(5, 12)
  const layer = [
    ...stringField(1, 'building'),
    ...bytesField(2, feature),
    ...stringField(3, 'render_height'),
    ...bytesField(4, value),
    ...intField(5, 4096),
  ]
  return new Uint8Array(bytesField(3, layer))
}

describe('vector tile decoding', () => {
  it('reads layer names, tags and polygon rings', () => {
    const layers = decodeMvt(tileBytes())
    expect(layers).toHaveLength(1)
    const [layer] = layers
    expect(layer.name).toBe('building')
    expect(layer.extent).toBe(4096)
    expect(layer.features).toHaveLength(1)
    expect(layer.features[0].type).toBe(3)
    expect(layer.features[0].tags.render_height).toBe(12)
    expect(layer.features[0].geometry).toEqual([
      [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
      ],
    ])
  })

  it('rejects nonsense instead of looping', () => {
    expect(() => decodeMvt(new Uint8Array([0x1a, 0x7f]))).toThrow()
  })
})
