import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { SolidMesh } from './geometry/mesh'

interface ViewerProps {
  terrain: SolidMesh | null
  trail: SolidMesh | null
  water: SolidMesh | null
  nature: SolidMesh | null
  showTerrain: boolean
  showTrail: boolean
  showWater: boolean
  showNature: boolean
}

interface SceneState {
  renderer: THREE.WebGLRenderer
  camera: THREE.PerspectiveCamera
  controls: OrbitControls
  content: THREE.Group
}

function buildMesh(mesh: SolidMesh, color: string, name: string): THREE.Mesh {
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3))
  geometry.setIndex(new THREE.BufferAttribute(mesh.indices, 1))
  geometry.computeVertexNormals()
  const material = new THREE.MeshStandardMaterial({
    color,
    roughness: 0.82,
    metalness: 0.02,
  })
  const object = new THREE.Mesh(geometry, material)
  object.name = name
  return object
}

function frame(content: THREE.Group, camera: THREE.PerspectiveCamera, controls: OrbitControls) {
  const box = new THREE.Box3().setFromObject(content)
  const size = box.getSize(new THREE.Vector3()).length()
  const centre = box.getCenter(new THREE.Vector3())
  controls.target.copy(centre)
  const direction = new THREE.Vector3(0.85, -1.15, 0.9).normalize().multiplyScalar(size * 1.85)
  camera.position.copy(centre).add(direction)
  camera.near = size / 200
  camera.far = size * 30
  camera.updateProjectionMatrix()
  controls.update()
}

export function Viewer({ terrain, trail, water, nature, showTerrain, showTrail, showWater, showNature }: ViewerProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const stateRef = useRef<SceneState | null>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const renderer = new THREE.WebGLRenderer({ antialias: true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(host.clientWidth, host.clientHeight)
    host.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    scene.background = new THREE.Color('#f2f5ef')

    const camera = new THREE.PerspectiveCamera(38, host.clientWidth / Math.max(host.clientHeight, 1), 1, 8000)
    camera.up.set(0, 0, 1)
    camera.position.set(200, -240, 180)

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.target.set(0, 0, 8)

    scene.add(new THREE.HemisphereLight('#ffffff', '#c8d3c2', 2.1))
    const key = new THREE.DirectionalLight('#ffffff', 2.4)
    key.position.set(-180, -240, 300)
    scene.add(key)
    const fill = new THREE.DirectionalLight('#dfe9d9', 0.75)
    fill.position.set(240, 160, 90)
    scene.add(fill)

    const content = new THREE.Group()
    scene.add(content)

    let raf = 0
    const tick = () => {
      controls.update()
      renderer.render(scene, camera)
      raf = requestAnimationFrame(tick)
    }
    tick()

    const observer = new ResizeObserver(() => {
      const width = host.clientWidth
      const height = host.clientHeight
      if (width === 0 || height === 0) return
      renderer.setSize(width, height)
      camera.aspect = width / height
      camera.updateProjectionMatrix()
      // The overlay opens at a different size than the canvas was created with,
      // so re-frame rather than leaving the model cropped.
      if (content.children.length > 0) frame(content, camera, controls)
    })
    observer.observe(host)

    stateRef.current = { renderer, camera, controls, content }

    return () => {
      cancelAnimationFrame(raf)
      observer.disconnect()
      controls.dispose()
      for (const child of content.children) {
        const mesh = child as THREE.Mesh
        mesh.geometry?.dispose()
        const material = mesh.material as THREE.Material | THREE.Material[]
        if (Array.isArray(material)) material.forEach((m) => m.dispose())
        else material?.dispose()
      }
      renderer.dispose()
      host.removeChild(renderer.domElement)
      stateRef.current = null
    }
  }, [])

  useEffect(() => {
    const state = stateRef.current
    if (!state) return

    for (const child of [...state.content.children]) {
      state.content.remove(child)
      const mesh = child as THREE.Mesh
      mesh.geometry?.dispose()
      const material = mesh.material as THREE.Material | THREE.Material[]
      if (Array.isArray(material)) material.forEach((m) => m.dispose())
      else material?.dispose()
    }

    const terrainMesh = terrain ? buildMesh(terrain, '#b3c4aa', 'terrain') : null
    const trailMesh = trail ? buildMesh(trail, '#c9622f', 'trail') : null
    const waterMesh = water ? buildMesh(water, '#7fa8c4', 'water') : null
    const natureMesh = nature ? buildMesh(nature, '#7f9e63', 'nature') : null
    if (terrainMesh) state.content.add(terrainMesh)
    if (natureMesh) state.content.add(natureMesh)
    if (trailMesh) state.content.add(trailMesh)
    if (waterMesh) state.content.add(waterMesh)

    if (state.content.children.length === 0) return
    frame(state.content, state.camera, state.controls)
  }, [terrain, trail, water, nature])

  useEffect(() => {
    const state = stateRef.current
    if (!state) return
    const visible: Record<string, boolean> = {
      terrain: showTerrain,
      trail: showTrail,
      water: showWater,
      nature: showNature,
    }
    state.content.children.forEach((child) => {
      child.visible = visible[child.name] ?? showTerrain
    })
  }, [showTerrain, showTrail, showWater, showNature, terrain, trail, water, nature])

  return <div className="viewer" ref={hostRef} />
}
