import { describe, expect, it } from 'vitest'
import { meshesTo3mf, modelXml, type ThreeMfObject } from '../src/io/threemf'
import type { SolidMesh } from '../src/geometry/mesh'

function triangle(z: number): SolidMesh {
  return {
    positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, z]),
    indices: new Uint32Array([0, 1, 2]),
  }
}

function readStoredZip(buffer: ArrayBuffer): Map<string, string> {
  const view = new DataView(buffer)
  const bytes = new Uint8Array(buffer)
  const decoder = new TextDecoder()
  let eocd = -1
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('no end of central directory')
  const count = view.getUint16(eocd + 10, true)
  let offset = view.getUint32(eocd + 16, true)
  const files = new Map<string, string>()
  for (let i = 0; i < count; i++) {
    if (view.getUint32(offset, true) !== 0x02014b50) throw new Error('bad central directory entry')
    const size = view.getUint32(offset + 20, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const localOffset = view.getUint32(offset + 42, true)
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength))

    if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error('bad local header')
    const localNameLength = view.getUint16(localOffset + 26, true)
    const localExtraLength = view.getUint16(localOffset + 28, true)
    const start = localOffset + 30 + localNameLength + localExtraLength
    files.set(name, decoder.decode(bytes.subarray(start, start + size)))

    offset += 46 + nameLength + extraLength + commentLength
  }
  return files
}

const parts: ThreeMfObject[] = [
  { name: 'Terrain', mesh: triangle(3), color: '#b3c4aa' },
  { name: 'Water', mesh: triangle(1), color: '#7fa8c4' },
]

describe('3MF export', () => {
  it('writes a zip with the three package parts', () => {
    const files = readStoredZip(meshesTo3mf(parts, 'Seine loop'))
    expect([...files.keys()].sort()).toEqual(['3D/3dmodel.model', '[Content_Types].xml', '_rels/.rels'])
    expect(files.get('[Content_Types].xml')).toContain('3dmanufacturing-3dmodel+xml')
    expect(files.get('_rels/.rels')).toContain('/3D/3dmodel.model')
  })

  it('gives each part its own object, material and place on the plate', () => {
    const xml = modelXml(parts, 'Seine loop')
    expect(xml).toContain('<metadata name="Title">Seine loop</metadata>')
    expect(xml).toContain('<base name="Terrain" displaycolor="#B3C4AAFF"/>')
    expect(xml).toContain('<base name="Water" displaycolor="#7FA8C4FF"/>')
    expect((xml.match(/<object /g) ?? []).length).toBe(2)
    expect((xml.match(/<item /g) ?? []).length).toBe(2)
    expect((xml.match(/<triangle /g) ?? []).length).toBe(2)
    expect((xml.match(/<vertex /g) ?? []).length).toBe(6)
    // The second part is pushed clear of the first so they never overlap.
    expect(xml).toMatch(/<item objectid="3" transform="1 0 0 0 1 0 0 0 1 14 0 0"\/>/)
  })
})
