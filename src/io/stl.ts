/**
 * Binary STL writer: millimetres, Z up, one solid per file.
 * STL has no parts and no colour, which is why the 3MF path exists alongside it.
 */

import type { SolidMesh } from '../geometry/mesh'

export function meshToBinaryStl(mesh: SolidMesh, name = 'gpx-map'): ArrayBuffer {
  const triangles = mesh.indices.length / 3
  const buffer = new ArrayBuffer(84 + triangles * 50)
  const view = new DataView(buffer)
  const header = `${name} — generated locally in the browser`
  for (let i = 0; i < Math.min(header.length, 79); i++) {
    view.setUint8(i, header.charCodeAt(i) & 0x7f)
  }
  view.setUint32(80, triangles, true)

  const p = mesh.positions
  const idx = mesh.indices
  let offset = 84
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3
    const b = idx[i + 1] * 3
    const c = idx[i + 2] * 3

    const ax = p[a]
    const ay = p[a + 1]
    const az = p[a + 2]
    const bx = p[b]
    const by = p[b + 1]
    const bz = p[b + 2]
    const cx = p[c]
    const cy = p[c + 1]
    const cz = p[c + 2]

    let nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay)
    let ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az)
    let nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
    const len = Math.hypot(nx, ny, nz) || 1
    nx /= len
    ny /= len
    nz /= len

    view.setFloat32(offset, nx, true)
    view.setFloat32(offset + 4, ny, true)
    view.setFloat32(offset + 8, nz, true)
    view.setFloat32(offset + 12, ax, true)
    view.setFloat32(offset + 16, ay, true)
    view.setFloat32(offset + 20, az, true)
    view.setFloat32(offset + 24, bx, true)
    view.setFloat32(offset + 28, by, true)
    view.setFloat32(offset + 32, bz, true)
    view.setFloat32(offset + 36, cx, true)
    view.setFloat32(offset + 40, cy, true)
    view.setFloat32(offset + 44, cz, true)
    view.setUint16(offset + 48, 0, true)
    offset += 50
  }

  return buffer
}

export function downloadBuffer(buffer: BlobPart, filename: string, type = 'model/stl'): void {
  const blob = new Blob([buffer], { type })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}
