import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { SolidMesh } from './geometry/mesh'

interface ViewerProps {
  terrain: SolidMesh | null
  trail: SolidMesh | null
  showTerrain: boolean
  showTrail: boolean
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

export function Viewer({ terrain, trail, showTerrain, showTrail }: ViewerProps) {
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
    scene.background = new THREE.Color('#0d1116')

    const camera = new THREE.PerspectiveCamera(38, host.clientWidth / Math.max(host.clientHeight, 1), 1, 8000)
    camera.up.set(0, 0, 1)
    camera.position.set(200, -240, 180)

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.target.set(0, 0, 8)

    scene.add(new THREE.HemisphereLight('#cfe0ff', '#1b2028', 1.35))
    const key = new THREE.DirectionalLight('#ffffff', 2.3)
    key.position.set(-180, -240, 300)
    scene.add(key)
    const rim = new THREE.DirectionalLight('#9dbcff', 0.7)
    rim.position.set(220, 180, 120)
    scene.add(rim)

    const content = new THREE.Group()
    scene.add(content)

    let frame = 0
    const tick = () => {
      controls.update()
      renderer.render(scene, camera)
      frame = requestAnimationFrame(tick)
    }
    tick()

    const observer = new ResizeObserver(() => {
      const width = host.clientWidth
      const height = host.clientHeight
      if (width === 0 || height === 0) return
      renderer.setSize(width, height)
      camera.aspect = width / height
      camera.updateProjectionMatrix()
    })
    observer.observe(host)

    stateRef.current = { renderer, camera, controls, content }

    return () => {
      cancelAnimationFrame(frame)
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

    const terrainMesh = terrain ? buildMesh(terrain, '#93a68c', 'terrain') : null
    const trailMesh = trail ? buildMesh(trail, '#e8722c', 'trail') : null
    if (terrainMesh) state.content.add(terrainMesh)
    if (trailMesh) state.content.add(trailMesh)

    if (state.content.children.length === 0) return
    const box = new THREE.Box3().setFromObject(state.content)
    const size = box.getSize(new THREE.Vector3()).length()
    const centre = box.getCenter(new THREE.Vector3())
    state.controls.target.copy(centre)
    const direction = new THREE.Vector3(0.85, -1.15, 0.9).normalize().multiplyScalar(size * 1.1)
    state.camera.position.copy(centre).add(direction)
    state.camera.near = size / 200
    state.camera.far = size * 30
    state.camera.updateProjectionMatrix()
    state.controls.update()
  }, [terrain, trail])

  useEffect(() => {
    const state = stateRef.current
    if (!state) return
    state.content.children.forEach((child) => {
      child.visible = child.name === 'trail' ? showTrail : showTerrain
    })
  }, [showTerrain, showTrail, terrain, trail])

  return <div className="viewer" ref={hostRef} />
}
