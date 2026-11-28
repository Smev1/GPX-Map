import { useEffect, useRef } from 'react'
import * as maplibregl from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
import type { Shape } from './geometry/mask'
import { makeProjection } from './geometry/projection'
import { resizeFromCorner, selectionEdgeHandles, selectionOutline, type MapSelection } from './selection'

export interface LatLonPoint {
  lat: number
  lon: number
}

export type Basemap = 'light' | 'detail'

interface MapPickerProps {
  track: LatLonPoint[][]
  shape: Shape
  selection: MapSelection | null
  basemap: Basemap
  showRoute: boolean
  /** bump to recentre the map on the current selection */
  focusSignal?: number
  /** request to fly the map somewhere (place search) */
  flyTo?: { lat: number; lon: number; id: number } | null
  onChange: (selection: MapSelection) => void
}

// Vite's dep pre-bundling rewrites import.meta.url, so point MapLibre at the
// worker explicitly instead of letting it guess the path.
maplibregl.setWorkerUrl(maplibreWorkerUrl)

const LIGHT_STYLE = 'https://tiles.openfreemap.org/styles/positron'

const DETAIL_STYLE = {
  version: 8 as const,
  sources: {
    osm: {
      type: 'raster' as const,
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      maxzoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    },
  },
  layers: [{ id: 'osm', type: 'raster' as const, source: 'osm' }],
}

const EMPTY_ROUTE: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] }
const EMPTY_CROP: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] }

function zoomFor(groundWidthM: number): number {
  if (groundWidthM > 20000) return 9
  if (groundWidthM > 5000) return 11
  if (groundWidthM > 1500) return 13
  return 14
}

function trackLengthKm(track: LatLonPoint[][]): number {
  let total = 0
  for (const segment of track) {
    for (let i = 1; i < segment.length; i++) {
      const a = segment[i - 1]
      const b = segment[i]
      const dLat = ((b.lat - a.lat) * Math.PI) / 180
      const dLon = ((b.lon - a.lon) * Math.PI) / 180
      const h =
        Math.sin(dLat / 2) ** 2 +
        Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2
      total += 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)))
    }
  }
  return total
}

/** Dashed crop box over a light vector basemap, with edge handles. */
export function MapPicker({
  track,
  shape,
  selection,
  basemap,
  showRoute,
  focusSignal = 0,
  flyTo = null,
  onChange,
}: MapPickerProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<maplibregl.Map | null>(null)
  const handleMarkers = useRef<maplibregl.Marker[]>([])
  const badgeMarker = useRef<maplibregl.Marker | null>(null)
  const coordMarker = useRef<maplibregl.Marker | null>(null)
  const trackRef = useRef<LatLonPoint[][] | null>(null)
  const hovering = useRef(false)
  const dragging = useRef(false)

  const latest = useRef({ track, shape, selection, basemap, showRoute, onChange })
  latest.current = { track, shape, selection, basemap, showRoute, onChange }

  const syncRef = useRef<() => void>(() => {})

  const ringCoords = (sel: MapSelection, currentShape: Shape) =>
    selectionOutline(sel, currentShape).map((p) => [p.lon, p.lat] as [number, number])

  const installLayers = () => {
    const map = mapRef.current
    if (!map) return

    if (!map.getSource('route')) map.addSource('route', { type: 'geojson', data: EMPTY_ROUTE })
    if (!map.getSource('ends')) map.addSource('ends', { type: 'geojson', data: EMPTY_ROUTE })
    if (!map.getSource('crop')) map.addSource('crop', { type: 'geojson', data: EMPTY_CROP })

    if (!map.getLayer('crop-fill')) {
      map.addLayer({
        id: 'crop-fill',
        type: 'fill',
        source: 'crop',
        paint: { 'fill-color': '#22321f', 'fill-opacity': 0.004 },
      })
    }
    if (!map.getLayer('crop-line')) {
      map.addLayer({
        id: 'crop-line',
        type: 'line',
        source: 'crop',
        layout: { 'line-join': 'round' },
        paint: { 'line-color': '#22321f', 'line-width': 1.8, 'line-dasharray': [4, 3.2] },
      })
    }
    if (!map.getLayer('route-line')) {
      map.addLayer({
        id: 'route-line',
        type: 'line',
        source: 'route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#2f5d3a', 'line-width': 3.2, 'line-opacity': 0.95 },
      })
    }
    if (!map.getLayer('route-ends')) {
      map.addLayer({
        id: 'route-ends',
        type: 'circle',
        source: 'ends',
        paint: {
          'circle-radius': 5.5,
          'circle-color': ['get', 'color'],
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 2,
        },
      })
    }
  }

  const syncSourceData = () => {
    const map = mapRef.current
    if (!map) return
    const { track: segments, shape: currentShape, selection: currentSelection, showRoute: withRoute } = latest.current

    const routeSource = map.getSource('route') as maplibregl.GeoJSONSource | undefined
    const endsSource = map.getSource('ends') as maplibregl.GeoJSONSource | undefined
    const cropSource = map.getSource('crop') as maplibregl.GeoJSONSource | undefined

    const lines = withRoute ? segments.filter((s) => s.length > 1) : []
    routeSource?.setData({
      type: 'FeatureCollection',
      features: lines.length
        ? [
            {
              type: 'Feature',
              properties: {},
              geometry: { type: 'MultiLineString', coordinates: lines.map((s) => s.map((p) => [p.lon, p.lat])) },
            },
          ]
        : [],
    })

    const first = segments.find((s) => s.length > 0)?.[0]
    const lastSegment = [...segments].reverse().find((s) => s.length > 0)
    const last = lastSegment?.[lastSegment.length - 1]
    const ends: GeoJSON.Feature[] = []
    if (withRoute && first) {
      ends.push({
        type: 'Feature',
        properties: { color: '#c9463f' },
        geometry: { type: 'Point', coordinates: [first.lon, first.lat] },
      })
    }
    if (withRoute && last) {
      ends.push({
        type: 'Feature',
        properties: { color: '#2f5d3a' },
        geometry: { type: 'Point', coordinates: [last.lon, last.lat] },
      })
    }
    endsSource?.setData({ type: 'FeatureCollection', features: ends })

    if (currentSelection) {
      cropSource?.setData({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {},
            geometry: { type: 'Polygon', coordinates: [ringCoords(currentSelection, currentShape)] },
          },
        ],
      })
    } else {
      cropSource?.setData(EMPTY_CROP)
    }
  }

  const placeMarkers = () => {
    const map = mapRef.current
    if (!map) return
    const { selection: currentSelection } = latest.current

    for (const marker of handleMarkers.current) marker.remove()
    handleMarkers.current = []
    badgeMarker.current?.remove()
    badgeMarker.current = null
    coordMarker.current?.remove()
    coordMarker.current = null

    if (!currentSelection) return

    for (const corner of selectionEdgeHandles(currentSelection)) {
      const element = document.createElement('div')
      element.className = 'crop-handle'
      element.addEventListener('pointerdown', (event) => beginHandleDrag(event, element))
      const marker = new maplibregl.Marker({ element, anchor: 'center' })
        .setLngLat([corner.lon, corner.lat])
        .addTo(map)
      handleMarkers.current.push(marker)
    }

    const projection = makeProjection(currentSelection.lat, currentSelection.lon)
    const h = currentSelection.groundWidthM / 2
    const routeKm = trackLengthKm(latest.current.track)

    if (routeKm > 0) {
      const bottom = projection.toLatLon(0, -h)
      const element = document.createElement('div')
      element.className = 'crop-badge'
      element.innerHTML = `<span>${routeKm.toFixed(2)} km trail</span>`
      badgeMarker.current = new maplibregl.Marker({ element, anchor: 'top' })
        .setLngLat([bottom.lon, bottom.lat])
        .addTo(map)
    }

    const left = projection.toLatLon(-h, 0)
    const coordEl = document.createElement('div')
    coordEl.className = 'crop-coord'
    coordEl.innerHTML = `<span>${currentSelection.lat.toFixed(2)}° ${currentSelection.lon.toFixed(2)}°</span>`
    coordMarker.current = new maplibregl.Marker({ element: coordEl, anchor: 'right' })
      .setLngLat([left.lon, left.lat])
      .addTo(map)
  }

  const refresh = () => {
    syncSourceData()
    placeMarkers()
  }
  syncRef.current = refresh

  const beginHandleDrag = (event: PointerEvent, element: HTMLElement) => {
    const map = mapRef.current
    const startSelection = latest.current.selection
    if (!map || !startSelection) return
    event.stopPropagation()
    event.preventDefault()

    const onMove = (moveEvent: PointerEvent) => {
      const rect = map.getContainer().getBoundingClientRect()
      const point: [number, number] = [moveEvent.clientX - rect.left, moveEvent.clientY - rect.top]
      const lngLat = map.unproject(point)
      latest.current.onChange(
        resizeFromCorner(latest.current.selection ?? startSelection, { lat: lngLat.lat, lon: lngLat.lng }),
      )
    }
    const onUp = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      element.releasePointerCapture?.(event.pointerId)
    }
    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
  }

  const beginBoxDrag = (domDown: PointerEvent) => {
    const map = mapRef.current
    const startSelection = latest.current.selection
    if (!map || !startSelection) return

    domDown.stopPropagation()
    domDown.preventDefault()
    dragging.current = true
    map.dragPan.disable()

    const projection = makeProjection(startSelection.lat, startSelection.lon)
    const rect = map.getContainer().getBoundingClientRect()
    const startLatLng = map.unproject([domDown.clientX - rect.left, domDown.clientY - rect.top])
    const from = projection.toLocal(startLatLng.lat, startLatLng.lng)

    const onMove = (moveEvent: PointerEvent) => {
      const latlng = map.unproject([moveEvent.clientX - rect.left, moveEvent.clientY - rect.top])
      const current = projection.toLocal(latlng.lat, latlng.lng)
      const centre = projection.toLatLon(current.x - from.x, current.y - from.y)
      latest.current.onChange({ ...startSelection, lat: centre.lat, lon: centre.lon })
    }
    const onUp = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      map.dragPan.enable()
      dragging.current = false
    }
    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const initial = latest.current.selection
    const map = new maplibregl.Map({
      container: host,
      style: LIGHT_STYLE,
      center: [initial?.lon ?? 8.2, initial?.lat ?? 46.5],
      zoom: initial ? zoomFor(initial.groundWidthM) : 3,
      dragRotate: false,
      attributionControl: { compact: true },
    })
    map.touchZoomRotate.disableRotation()
    mapRef.current = map

    map.on('load', () => {
      installLayers()
      syncRef.current()
    })

    // Capture-phase pointer handling keeps the box and its handles from starting
    // a map pan before their own gestures can claim the pointer.
    const canvas = map.getCanvasContainer()
    canvas.addEventListener(
      'pointerdown',
      (event: PointerEvent) => {
        // The resize handles live inside the canvas container too; let them claim
        // their own gesture instead of starting a box move.
        if ((event.target as HTMLElement | null)?.closest?.('.crop-handle')) return
        if (hovering.current) beginBoxDrag(event)
      },
      true,
    )

    map.on('mousemove', 'crop-fill', () => {
      hovering.current = true
      map.getCanvas().style.cursor = 'move'
    })
    map.on('mouseleave', 'crop-fill', () => {
      hovering.current = false
      map.getCanvas().style.cursor = ''
    })

    const observer = new ResizeObserver(() => map.resize())
    observer.observe(host)

    return () => {
      observer.disconnect()
      map.remove()
      mapRef.current = null
      handleMarkers.current = []
      badgeMarker.current = null
      coordMarker.current = null
    }
  }, [])

  // Basemap swap: the style replacement drops custom layers, so reinstall them.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const nextStyle = basemap === 'detail' ? DETAIL_STYLE : LIGHT_STYLE
    map.once('style.load', () => {
      installLayers()
      syncRef.current()
    })
    map.setStyle(nextStyle as never)
  }, [basemap])

  useEffect(() => {
    syncRef.current()
  }, [track, shape, selection, showRoute])

  // Only a new route re-frames the viewport, never a selection change.
  useEffect(() => {
    const map = mapRef.current
    const current = latest.current.selection
    if (!map || !current) return
    if (trackRef.current === track) return
    trackRef.current = track
    map.jumpTo({ center: [current.lon, current.lat], zoom: zoomFor(current.groundWidthM) })
  }, [track])

  useEffect(() => {
    if (focusSignal === 0) return
    const map = mapRef.current
    const current = latest.current.selection
    if (!map || !current) return
    map.easeTo({ center: [current.lon, current.lat] })
  }, [focusSignal])

  useEffect(() => {
    if (!flyTo) return
    mapRef.current?.flyTo({ center: [flyTo.lon, flyTo.lat], zoom: 15, duration: 1200 })
  }, [flyTo])

  return <div className="map-picker" ref={hostRef} />
}
