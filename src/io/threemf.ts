/**
 * 3MF writer: terrain, trail and water as separate coloured objects in one file.
 *
 * A 3MF is a ZIP of XML. Parts keep their colour, so a multi-colour printer can
 * load them in one job; STL cannot say "blue water", which is why this exists
 * alongside it. Entries are stored uncompressed (method 0), which the format
 * allows and every slicer reads.
 */

import { meshBounds, type SolidMesh } from '../geometry/mesh'

export interface ThreeMfObject {
  name: string
  mesh: SolidMesh
  /** #rrggbb */
  color: string
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
</Types>
`

const RELS = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>
`

const GAP_MM = 4

const XML_ESCAPES: Record<string, string> = {
  '<': '&lt;',
  '>': '&gt;',
  '&': '&amp;',
  '"': '&quot;',
  "'": '&apos;',
}

function escapeXml(text: string): string {
  return text.replace(/[<>&"']/g, (character) => XML_ESCAPES[character])
}

function num(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')
}

function displayColor(color: string): string {
  const hex = color.replace('#', '').padEnd(6, '0').slice(0, 6)
  return `#${hex.toUpperCase()}FF`
}

/**
 * Model XML with one object per part, laid out side by side on the plate so the
 * parts do not overlap in the slicer. Each part sits on z = 0 as printed.
 */
export function modelXml(objects: ThreeMfObject[], title = 'GPX Map'): string {
  const parts = objects.map((object, index) => {
    const bounds = meshBounds(object.mesh)
    return { ...object, id: index + 2, bounds }
  })
  const materials = parts
    .map((part) => `      <base name="${escapeXml(part.name)}" displaycolor="${displayColor(part.color)}"/>`)
    .join('\n')

  let cursor = 0
  const items = parts
    .map((part) => {
      const tx = cursor - part.bounds.minX
      const ty = -part.bounds.minY
      const tz = -part.bounds.minZ
      cursor += part.bounds.width + GAP_MM
      return `    <item objectid="${part.id}" transform="1 0 0 0 1 0 0 0 1 ${num(tx)} ${num(ty)} ${num(tz)}"/>`
    })
    .join('\n')

  const bodies = parts
    .map((part) => {
      const p = part.mesh.positions
      const vertices: string[] = []
      for (let i = 0; i < p.length; i += 3) {
        vertices.push(`          <vertex x="${num(p[i])}" y="${num(p[i + 1])}" z="${num(p[i + 2])}"/>`)
      }
      const idx = part.mesh.indices
      const triangles: string[] = []
      for (let i = 0; i < idx.length; i += 3) {
        triangles.push(`          <triangle v1="${idx[i]}" v2="${idx[i + 1]}" v3="${idx[i + 2]}"/>`)
      }
      return [
        `    <object id="${part.id}" type="model" name="${escapeXml(part.name)}" pid="1" pindex="${part.id - 2}">`,
        '      <mesh>',
        '        <vertices>',
        ...vertices,
        '        </vertices>',
        '        <triangles>',
        ...triangles,
        '        </triangles>',
        '      </mesh>',
        '    </object>',
      ].join('\n')
    })
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <metadata name="Title">${escapeXml(title)}</metadata>
  <metadata name="Application">GPX Map</metadata>
  <resources>
    <basematerials id="1">
${materials}
    </basematerials>
${bodies}
  </resources>
  <build>
${items}
  </build>
</model>
`
}

function crcTable(): Uint32Array {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
}

const CRC = crcTable()

function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) c = CRC[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

interface ZipEntry {
  name: Uint8Array
  data: Uint8Array
  crc: number
  offset: number
}

/** ZIP with stored (uncompressed) entries — the only kind 3MF needs here. */
function zipStore(files: { name: string; text: string }[]): ArrayBuffer {
  const encoder = new TextEncoder()
  const entries: ZipEntry[] = files.map((file) => {
    const data = encoder.encode(file.text)
    return { name: encoder.encode(file.name), data, crc: crc32(data), offset: 0 }
  })

  let size = 0
  for (const entry of entries) size += 30 + entry.name.length + entry.data.length
  const centralSize = entries.reduce((sum, entry) => sum + 46 + entry.name.length, 0)
  const buffer = new ArrayBuffer(size + centralSize + 22)
  const view = new DataView(buffer)
  const bytes = new Uint8Array(buffer)
  let offset = 0

  for (const entry of entries) {
    entry.offset = offset
    view.setUint32(offset, 0x04034b50, true)
    view.setUint16(offset + 4, 20, true)
    view.setUint16(offset + 6, 0, true)
    view.setUint16(offset + 8, 0, true)
    view.setUint16(offset + 10, 0, true)
    view.setUint16(offset + 12, 33, true)
    view.setUint32(offset + 14, entry.crc, true)
    view.setUint32(offset + 18, entry.data.length, true)
    view.setUint32(offset + 22, entry.data.length, true)
    view.setUint16(offset + 26, entry.name.length, true)
    view.setUint16(offset + 28, 0, true)
    offset += 30
    bytes.set(entry.name, offset)
    offset += entry.name.length
    bytes.set(entry.data, offset)
    offset += entry.data.length
  }

  const centralStart = offset
  for (const entry of entries) {
    view.setUint32(offset, 0x02014b50, true)
    view.setUint16(offset + 4, 20, true)
    view.setUint16(offset + 6, 20, true)
    view.setUint16(offset + 8, 0, true)
    view.setUint16(offset + 10, 0, true)
    view.setUint16(offset + 12, 0, true)
    view.setUint16(offset + 14, 33, true)
    view.setUint32(offset + 16, entry.crc, true)
    view.setUint32(offset + 20, entry.data.length, true)
    view.setUint32(offset + 24, entry.data.length, true)
    view.setUint16(offset + 28, entry.name.length, true)
    view.setUint16(offset + 30, 0, true)
    view.setUint16(offset + 32, 0, true)
    view.setUint16(offset + 34, 0, true)
    view.setUint16(offset + 36, 0, true)
    view.setUint32(offset + 38, 0, true)
    view.setUint32(offset + 42, entry.offset, true)
    offset += 46
    bytes.set(entry.name, offset)
    offset += entry.name.length
  }

  view.setUint32(offset, 0x06054b50, true)
  view.setUint16(offset + 4, 0, true)
  view.setUint16(offset + 6, 0, true)
  view.setUint16(offset + 8, entries.length, true)
  view.setUint16(offset + 10, entries.length, true)
  view.setUint32(offset + 12, offset - centralStart, true)
  view.setUint32(offset + 16, centralStart, true)
  view.setUint16(offset + 20, 0, true)

  return buffer
}

export function meshesTo3mf(objects: ThreeMfObject[], title = 'GPX Map'): ArrayBuffer {
  return zipStore([
    { name: '[Content_Types].xml', text: CONTENT_TYPES },
    { name: '_rels/.rels', text: RELS },
    { name: '3D/3dmodel.model', text: modelXml(objects, title) },
  ])
}
