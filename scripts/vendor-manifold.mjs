/**
 * Copy the manifold-3d browser runtime into public/vendor so the app loads it
 * from a normal static path instead of /node_modules/... (which preview proxies
 * and some static hosts refuse to serve).
 */
import { copyFile, mkdir, stat } from 'node:fs/promises'

const files = ['manifold.js', 'manifold.wasm']
await mkdir('public/vendor', { recursive: true })

for (const file of files) {
  const from = `node_modules/manifold-3d/${file}`
  const to = `public/vendor/${file}`
  await copyFile(from, to)
  const info = await stat(to)
  console.log(`vendor: ${to} (${(info.size / 1024).toFixed(0)} kB)`)
}
