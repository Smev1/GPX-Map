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
  /** OpenStreetMap footprints for the crop, drawn under the crop box */
  features: {
    buildings: GeoJSON.FeatureCollection
    water: GeoJSON.FeatureCollection
    waterLines: GeoJSON.FeatureCollection
    roads: GeoJSON.FeatureCollection
    nature: GeoJSON.FeatureCollection
  } | null
  showBuildings: boolean
  showWater: boolean
  showRoads: boolean
  showNature: boolean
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
  features,
  showBuildings,
  showWater,
  showRoads,
  showNature,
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
  const routeKmCache = useRef<{ track: LatLonPoint[][] | null; km: number }>({ track: null, km: 0 })

  const latest = useRef({ track, shape, selection, basemap, showRoute, features, showBuildings, showWater, showRoads, showNature, onChange })
  latest.current = { track, shape, selection, basemap, showRoute, features, showBuildings, showWater, showRoads, showNature, onChange }

  const syncRef = useRef<() => void>(() => {})

  const ringCoords = (sel: MapSelection, currentShape: Shape) =>
    selectionOutline(sel, currentShape).map((p) => [p.lon, p.lat] as [number, number])

  const installLayers = () => {
    const map = mapRef.current
    if (!map) return

    if (!map.getSource('route')) map.addSource('route', { type: 'geojson', data: EMPTY_ROUTE })
    if (!map.getSource('ends')) map.addSource('ends', { type: 'geojson', data: EMPTY_ROUTE })
    if (!map.getSource('crop')) map.addSource('crop', { type: 'geojson', data: EMPTY_CROP })
    // A polygon source gets tile-clipped and MapLibre drops corners at the seams,
    // which draws a diagonal through the box; a closed LineString does not.
    if (!map.getSource('crop-outline')) map.addSource('crop-outline', { type: 'geojson', data: EMPTY_CROP })
    if (!map.getSource('features-buildings')) map.addSource('features-buildings', { type: 'geojson', data: EMPTY_CROP })
    if (!map.getSource('features-water')) map.addSource('features-water', { type: 'geojson', data: EMPTY_CROP })
    if (!map.getSource('features-water-line'))
      map.addSource('features-water-line', { type: 'geojson', data: EMPTY_ROUTE })
    if (!map.getSource('features-roads')) map.addSource('features-roads', { type: 'geojson', data: EMPTY_ROUTE })
    if (!map.getSource('features-nature')) map.addSource('features-nature', { type: 'geojson', data: EMPTY_CROP })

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
        source: 'crop-outline',
        layout: { 'line-join': 'round' },
        paint: { 'line-color': '#22321f', 'line-width': 1.8, 'line-dasharray': [4, 3.2] },
      })
    }
    // Feature fills sit under the crop box so the box outline and route stay readable.
    // Green goes lowest, then buildings, then water over both.
    const featureFills = [
      { id: 'features-buildings', color: '#b9ada1', opacity: 0.55, before: 'crop-line' },
      { id: 'features-water', color: '#8bb4cc', opacity: 0.75, before: 'crop-line' },
      { id: 'features-nature', color: '#a7c48f', opacity: 0.55, before: 'features-buildings' },
    ] as const
    for (const fill of featureFills) {
      if (map.getLayer(fill.id)) continue
      map.addLayer(
        {
          id: fill.id,
          type: 'fill',
          source: fill.id,
          paint: { 'fill-color': fill.color, 'fill-opacity': fill.opacity },
        },
        fill.before,
      )
    }
    if (!map.getLayer('features-water-line')) {
      map.addLayer(
        {
          id: 'features-water-line',
          type: 'line',
          source: 'features-water-line',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#8bb4cc', 'line-width': 3, 'line-opacity': 0.85 },
        },
        'crop-line',
      )
    }
    if (!map.getLayer('features-roads')) {
      map.addLayer(
        {
          id: 'features-roads',
          type: 'line',
          source: 'features-roads',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: {
            'line-color': '#8d8478',
            'line-opacity': 0.8,
            'line-width': ['interpolate', ['linear'], ['get', 'widthM'], 7, 0.7, 24, 2.6],
          },
        },
        'crop-line',
      )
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
    const outlineSource = map.getSource('crop-outline') as maplibregl.GeoJSONSource | undefined
    const buildingsSource = map.getSource('features-buildings') as maplibregl.GeoJSONSource | undefined
    const waterSource = map.getSource('features-water') as maplibregl.GeoJSONSource | undefined
    const waterLineSource = map.getSource('features-water-line') as maplibregl.GeoJSONSource | undefined
    const roadsSource = map.getSource('features-roads') as maplibregl.GeoJSONSource | undefined
    const natureSource = map.getSource('features-nature') as maplibregl.GeoJSONSource | undefined
    const {
      features: mapFeatures,
      showBuildings: withBuildings,
      showWater: withWater,
      showRoads: withRoads,
      showNature: withNature,
    } = latest.current
    buildingsSource?.setData(withBuildings && mapFeatures ? mapFeatures.buildings : EMPTY_CROP)
    waterSource?.setData(withWater && mapFeatures ? mapFeatures.water : EMPTY_CROP)
    waterLineSource?.setData(withWater && mapFeatures ? mapFeatures.waterLines : EMPTY_ROUTE)
    roadsSource?.setData(withRoads && mapFeatures ? mapFeatures.roads : EMPTY_ROUTE)
    natureSource?.setData(withNature && mapFeatures ? mapFeatures.nature : EMPTY_CROP)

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
      const ring = ringCoords(currentSelection, currentShape)
      cropSource?.setData({
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } }],
      })
      outlineSource?.setData({
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [...ring, ring[0]] } },
        ],
      })
    } else {
      cropSource?.setData(EMPTY_CROP)
      outlineSource?.setData(EMPTY_CROP)
    }
  }

  const routeKm = (track: LatLonPoint[][]) => {
    if (routeKmCache.current.track !== track) routeKmCache.current = { track, km: trackLengthKm(track) }
    return routeKmCache.current.km
  }

  // Markers are reused and only moved: this runs on every pointermove of a drag.
  const placeMarkers = () => {
    const map = mapRef.current
    if (!map) return
    const { selection: currentSelection } = latest.current

    if (!currentSelection) {
      for (const marker of handleMarkers.current) marker.remove()
      handleMarkers.current = []
      badgeMarker.current?.remove()
      badgeMarker.current = null
      coordMarker.current?.remove()
      coordMarker.current = null
      return
    }

    const corners = selectionEdgeHandles(currentSelection)
    if (handleMarkers.current.length !== corners.length) {
      for (const marker of handleMarkers.current) marker.remove()
      handleMarkers.current = corners.map((corner) => {
        const element = document.createElement('div')
        element.className = 'crop-handle'
        element.addEventListener('pointerdown', (event) => beginHandleDrag(event, element))
        return new maplibregl.Marker({ element, anchor: 'center' }).setLngLat([corner.lon, corner.lat]).addTo(map)
      })
    }
    corners.forEach((corner, index) => handleMarkers.current[index].setLngLat([corner.lon, corner.lat]))

    const projection = makeProjection(currentSelection.lat, currentSelection.lon)
    const h = currentSelection.groundWidthM / 2
    const distance = routeKm(latest.current.track)
    const bottom = projection.toLatLon(0, -h)
    const left = projection.toLatLon(-h, 0)

    if (distance > 0) {
      if (!badgeMarker.current) {
        const element = document.createElement('div')
        element.className = 'crop-badge'
        badgeMarker.current = new maplibregl.Marker({ element, anchor: 'top' }).setLngLat([bottom.lon, bottom.lat]).addTo(map)
      }
      const element = badgeMarker.current.getElement()
      const label = `${distance.toFixed(2)} km trail`
      if (element.textContent !== label) element.innerHTML = `<span>${label}</span>`
      badgeMarker.current.setLngLat([bottom.lon, bottom.lat])
    } else if (badgeMarker.current) {
      badgeMarker.current.remove()
      badgeMarker.current = null
    }

    if (!coordMarker.current) {
      const element = document.createElement('div')
      element.className = 'crop-coord'
      coordMarker.current = new maplibregl.Marker({ element, anchor: 'right' }).setLngLat([left.lon, left.lat]).addTo(map)
    }
    const coordElement = coordMarker.current.getElement()
    const coordLabel = `${currentSelection.lat.toFixed(2)}° ${currentSelection.lon.toFixed(2)}°`
    if (coordElement.textContent !== coordLabel) coordElement.innerHTML = `<span>${coordLabel}</span>`
    coordMarker.current.setLngLat([left.lon, left.lat])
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
    const rect = map.getContainer().getBoundingClientRect()

    const onMove = (moveEvent: PointerEvent) => {
      const point: [number, number] = [moveEvent.clientX - rect.left, moveEvent.clientY - rect.top]
      const lngLat = map.unproject(point)
      latest.current.onChange(
        resizeFromCorner(latest.current.selection ?? startSelection, { lat: lngLat.lat, lon: lngLat.lng }),
      )
    }
    const onUp = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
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
  }, [track, shape, selection, showRoute, features, showBuildings, showWater, showRoads, showNature])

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
