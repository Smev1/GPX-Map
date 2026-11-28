import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { parseGpx, type ParsedGpx } from './io/gpx'
import { fetchOsmFeatures, type OsmFeatures } from './io/osm'
import { makeProjection } from './geometry/projection'
import { prepareRoute } from './geometry/route'
import { heightAtLocal } from './geometry/heightmap'
import { fetchHeightSource } from './io/terrarium'
import { meshToBinaryStl, downloadBuffer } from './io/stl'
import { meshesTo3mf } from './io/threemf'
import { buildModel, computeLayout, type ModelOptions, type ModelResult } from './pipeline'
import type { Shape } from './geometry/mask'
import { clampGroundWidth, fitSelectionToTrack, requiredWidthAround, type MapSelection } from './selection'
import { Viewer } from './Viewer'
import { MapPicker, type Basemap } from './MapPicker'
import { sampleGpx } from './sample'
import {
  ArrowLeft,
  BoxIcon,
  ChevronDown,
  CircleIcon,
  DownloadIcon,
  HexIcon,
  LayersIcon,
  ResetIcon,
  SearchIcon,
  SquareIcon,
  TargetIcon,
  UploadIcon,
} from './icons'

const DEFAULTS: ModelOptions = {
  shape: 'square',
  widthMm: 180,
  gridN: 256,
  exaggeration: 2,
  baseMm: 3,
  trailWidthMm: 1.2,
  trailHeightMm: 1.5,
  marginMm: 0.15,
  slotMode: 'through',
  floorMm: 0.4,
  paddingPct: 0.08,
  roadStyle: 'indented',
  roadMm: 0.4,
}

const SIZE_PRESETS = [500, 1000, 2000, 5000, 10000]

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'gpx-map'
}

function formatVolume(mm3: number): string {
  return `${(mm3 / 1000).toFixed(1)} cm³`
}

function formatKm(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} m`
  return `${(meters / 1000).toFixed(meters % 1000 === 0 ? 0 : 1)} km`
}

interface FeatureNoteInput {
  selection: MapSelection | null
  features: OsmFeatures | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  showBuildings: boolean
  showWater: boolean
  showRoads: boolean
  showNature: boolean
}

const FEATURES_OFF = 'Buildings, streets, woods and water come from OpenStreetMap; switch them on to include them.'

function featureNoteFor({ selection, features, status, showBuildings, showWater, showRoads, showNature }: FeatureNoteInput): string {
  if (!selection || (!showBuildings && !showWater && !showRoads && !showNature)) return FEATURES_OFF
  if (status === 'loading') return 'Reading OpenStreetMap for this crop…'
  if (status === 'error') return 'OpenStreetMap is not answering, so the model would carry terrain and trail only.'
  if (!features) return FEATURES_OFF
  if (!features.detailSupported) {
    return `Buildings, streets and woods are only available up to about 10 km across; at this size the model carries ${features.water.length} water features.`
  }
  const { buildings, roads, nature, water } = features
  if (buildings.length + roads.length + nature.length + water.length === 0) {
    return 'Nothing from OpenStreetMap is mapped inside this crop.'
  }
  return `${buildings.length} buildings, ${roads.length} streets, ${nature.length} green areas and ${water.length} water features, from OpenStreetMap${features.truncated ? ' (capped for speed)' : ''}.`
}

function shapeIcon(shape: Shape) {
  if (shape === 'circle') return <CircleIcon />
  if (shape === 'hexagon') return <HexIcon />
  return <SquareIcon />
}

export default function App() {
  const [parsed, setParsed] = useState<ParsedGpx | null>(null)
  const [selection, setSelectionState] = useState<MapSelection | null>(null)
  const [options, setOptions] = useState<ModelOptions>(DEFAULTS)
  const [result, setResult] = useState<ModelResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [progress, setProgress] = useState<{ label: string; pct: number } | null>(null)
  const [showTerrain, setShowTerrain] = useState(true)
  const [showTrail, setShowTrail] = useState(true)
  const [showRoute, setShowRoute] = useState(true)
  const [showBuildings, setShowBuildings] = useState(true)
  const [showWater, setShowWater] = useState(true)
  const [showRoads, setShowRoads] = useState(true)
  const [showNature, setShowNature] = useState(true)
  const [features, setFeatures] = useState<OsmFeatures | null>(null)
  const [featureStatus, setFeatureStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [basemap, setBasemap] = useState<Basemap>('light')
  const [view, setView] = useState<'map' | '3d'>('map')
  const [focus, setFocus] = useState(0)
  const [flyTo, setFlyTo] = useState<{ lat: number; lon: number; id: number } | null>(null)
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [dropActive, setDropActive] = useState(false)
  const [printOpen, setPrintOpen] = useState(false)
  const [trailOpen, setTrailOpen] = useState(false)
  const [roadsOpen, setRoadsOpen] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const flyId = useRef(0)

  const today = useMemo(
    () => new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }),
    [],
  )

  const set = <K extends keyof ModelOptions>(key: K, value: ModelOptions[K]) =>
    setOptions((current) => ({ ...current, [key]: value }))

  const setSelection = useCallback((next: MapSelection | null) => {
    setSelectionState(next)
    setResult(null)
  }, [])

  const boundsFor = (sel: MapSelection) => {
    const half = sel.groundWidthM / 2
    const projection = makeProjection(sel.lat, sel.lon)
    const southWest = projection.toLatLon(-half, -half)
    const northEast = projection.toLatLon(half, half)
    return { minLat: southWest.lat, minLon: southWest.lon, maxLat: northEast.lat, maxLon: northEast.lon }
  }

  // Map features follow the crop box, debounced so dragging it does not fire a
  // tile read per pointermove.
  const featureKey = selection
    ? `${selection.lat.toFixed(4)},${selection.lon.toFixed(4)},${Math.round(selection.groundWidthM / 20)}`
    : ''
  useEffect(() => {
    if (!selection || (!showBuildings && !showWater && !showRoads && !showNature)) {
      setFeatures(null)
      setFeatureStatus('idle')
      return
    }
    const controller = new AbortController()
    const bounds = boundsFor(selection)
    const timer = setTimeout(() => {
      setFeatureStatus('loading')
      fetchOsmFeatures(bounds, controller.signal)
        .then((data) => {
          setFeatures(data)
          setFeatureStatus('ready')
        })
        .catch(() => {
          if (controller.signal.aborted) return
          setFeatures(null)
          setFeatureStatus('error')
        })
    }, 700)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [featureKey, showBuildings, showWater, showRoads, showNature])

  const trackLines = useMemo(
    () => (parsed ? parsed.segments.map((segment) => segment.map((p) => ({ lat: p.lat, lon: p.lon }))) : []),
    [parsed],
  )

  const featureGeoJson = useMemo(() => {
    if (!features) return null
    const polygon = (points: [number, number][]): GeoJSON.Feature => ({
      type: 'Feature',
      properties: {},
      geometry: { type: 'Polygon', coordinates: [points] },
    })
    return {
      buildings: {
        type: 'FeatureCollection',
        features: features.buildings.map((building) => polygon(building.points)),
      } as GeoJSON.FeatureCollection,
      water: {
        type: 'FeatureCollection',
        features: features.water.filter((body) => body.closed).map((body) => polygon(body.points)),
      } as GeoJSON.FeatureCollection,
      waterLines: {
        type: 'FeatureCollection',
        features: features.water
          .filter((body) => !body.closed)
          .map((body) => ({
            type: 'Feature',
            properties: {},
            geometry: { type: 'LineString', coordinates: body.points },
          })) as GeoJSON.Feature[],
      } as GeoJSON.FeatureCollection,
      roads: {
        type: 'FeatureCollection',
        features: features.roads.map((road) => ({
          type: 'Feature',
          properties: { widthM: road.widthM },
          geometry: { type: 'LineString', coordinates: road.points },
        })) as GeoJSON.Feature[],
      } as GeoJSON.FeatureCollection,
      nature: {
        type: 'FeatureCollection',
        features: features.nature.map((area) =>
          polygon(area.points),
        ),
      } as GeoJSON.FeatureCollection,
    }
  }, [features])

  const loadTracks = useCallback(
    (tracks: ParsedGpx) => {
      setParsed(tracks)
      setError(null)
      setResult(null)
      setSelectionState(fitSelectionToTrack(tracks.segments.flat(), options.shape, options.paddingPct))
      setView('map')
    },
    [options.shape, options.paddingPct],
  )

  const loadFile = useCallback(
    async (file: File) => {
      setError(null)
      setResult(null)
      try {
        const tracks = parseGpx(await file.text())
        if (tracks.segments.length === 0) throw new Error('No track points found in that file')
        loadTracks({ ...tracks, name: tracks.name === 'GPX route' ? file.name : tracks.name })
      } catch (cause) {
        setParsed(null)
        setSelectionState(null)
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    },
    [loadTracks],
  )

  const fitToRoute = () => {
    if (!parsed) return
    setSelection(fitSelectionToTrack(parsed.segments.flat(), options.shape, options.paddingPct))
    setFocus((value) => value + 1)
  }

  const changeShape = (shape: Shape) => {
    set('shape', shape)
    if (selection && parsed) {
      const required = requiredWidthAround(selection, shape, parsed.segments.flat())
      if (required > selection.groundWidthM) {
        setSelection({ ...selection, groundWidthM: clampGroundWidth(required) })
      }
    }
  }

  const cycleShape = () => {
    const order: Shape[] = ['square', 'circle', 'hexagon']
    changeShape(order[(order.indexOf(options.shape) + 1) % order.length])
  }

  const cycleSize = () => {
    if (!selection) return
    const next = SIZE_PRESETS.find((size) => size > selection.groundWidthM + 1) ?? SIZE_PRESETS[0]
    setSelection({ ...selection, groundWidthM: next })
  }

  const runSearch = async () => {
    const place = query.trim()
    if (!place) return
    setSearching(true)
    setError(null)
    try {
      const response = await fetch(
        `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(place)}`,
      )
      if (!response.ok) throw new Error(`Place search failed (${response.status})`)
      const hits = (await response.json()) as { lat: string; lon: string }[]
      const hit = hits[0]
      if (!hit) throw new Error(`No place found for “${place}”`)
      const lat = Number(hit.lat)
      const lon = Number(hit.lon)
      flyId.current += 1
      setFlyTo({ lat, lon, id: flyId.current })
      setSelection({ lat, lon, groundWidthM: selection?.groundWidthM ?? 1000 })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSearching(false)
    }
  }

  const reset = () => {
    setOptions(DEFAULTS)
    setShowTerrain(true)
    setShowTrail(true)
    setShowRoute(true)
    setShowBuildings(true)
    setShowWater(true)
    setShowRoads(true)
    setShowNature(true)
    setError(null)
    if (parsed) {
      setSelection(fitSelectionToTrack(parsed.segments.flat(), DEFAULTS.shape, DEFAULTS.paddingPct))
      setFocus((value) => value + 1)
    }
  }

  const generate = useCallback(async () => {
    if (!parsed || !selection) return
    setBusy(true)
    setError(null)
    setResult(null)
    setProgress({ label: 'Starting', pct: 2 })
    try {
      const projection = makeProjection(selection.lat, selection.lon)
      const local = prepareRoute(parsed.segments, projection, 20)
      const crop = { centreM: { x: 0, y: 0 }, groundWidthM: selection.groundWidthM }
      const layout = computeLayout(local, options, crop)

      const half = layout.groundWidthM / 2 + 6 / layout.scale
      const southWest = projection.toLatLon(layout.centreM.x - half, layout.centreM.y - half)
      const northEast = projection.toLatLon(layout.centreM.x + half, layout.centreM.y + half)

      // The tile reader caches per box, so re-asking here is cheap and guarantees
      // the geometry matches the crop the model is built from.
      let mapFeatures: OsmFeatures | null = null
      if (showBuildings || showWater || showRoads || showNature) {
        setProgress({ label: 'Reading OpenStreetMap', pct: 5 })
        mapFeatures = await fetchOsmFeatures(boundsFor(selection)).catch(() => null)
        if (!mapFeatures) setError('OpenStreetMap data could not be loaded — building the terrain and trail only.')
      }
      const toLocal = (points: [number, number][]) =>
        points.map(([lon, lat]) => projection.toLocal(lat, lon))
      const featureInput = mapFeatures
        ? {
            buildings: showBuildings
              ? mapFeatures.buildings.map((building) => ({ ring: toLocal(building.points), heightM: building.heightM }))
              : [],
            water: showWater
              ? mapFeatures.water.map((body) => ({ ring: toLocal(body.points), closed: body.closed, widthM: body.widthM }))
              : [],
            roads: showRoads
              ? mapFeatures.roads.map((road) => ({ points: toLocal(road.points), widthM: road.widthM }))
              : [],
            nature: showNature ? mapFeatures.nature.map((area) => ({ ring: toLocal(area.points) })) : [],
          }
        : undefined

      setProgress({ label: 'Fetching elevation', pct: 8 })
      const source = await fetchHeightSource(
        { minLat: southWest.lat, minLon: southWest.lon, maxLat: northEast.lat, maxLon: northEast.lon },
        options.gridN,
        (done, total) =>
          setProgress({
            label: `Elevation tiles ${done}/${total}`,
            pct: 8 + (done / Math.max(total, 1)) * 32,
          }),
      )

      const model = await buildModel(
        {
          segmentsM: local,
          heightAt: (x, y) => heightAtLocal(source, projection, x, y),
          options,
          selection: crop,
          features: featureInput,
        },
        (stage, done) => setProgress({ label: stage, pct: 40 + done * 58 }),
      )
      setResult(model)
      setView('3d')
      setProgress({ label: 'Ready', pct: 100 })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setProgress(null)
    } finally {
      setBusy(false)
    }
  }, [parsed, selection, options, showBuildings, showWater, showRoads, showNature])

  const download = (kind: 'terrain' | 'trail' | 'water' | 'nature' | 'both') => {
    if (!result || !parsed) return
    const mesh = kind === 'both' ? result.combined : result[kind]
    if (!mesh) return
    const base = slug(parsed.name)
    downloadBuffer(meshToBinaryStl(mesh, `${base}-${kind}`), `${base}-${kind}.stl`)
  }

  const download3mf = () => {
    if (!result || !parsed) return
    const parts = [
      { name: 'Terrain', mesh: result.terrain, color: '#b3c4aa' },
      { name: 'Trail', mesh: result.trail, color: '#c9622f' },
    ]
    if (result.water) parts.push({ name: 'Water', mesh: result.water, color: '#7fa8c4' })
    if (result.nature) parts.push({ name: 'Green', mesh: result.nature, color: '#7f9e63' })
    const base = slug(parsed.name)
    downloadBuffer(meshesTo3mf(parts, parsed.name), `${base}.3mf`, 'model/3mf')
  }

  const areaLabel = selection ? formatKm(selection.groundWidthM) : '—'
  const scaleLabel = selection ? `1 : ${Math.round((selection.groundWidthM * 1000) / options.widthMm).toLocaleString()}` : '—'
  const featureNote = featureNoteFor({
    selection,
    features,
    status: featureStatus,
    showBuildings,
    showWater,
    showRoads,
    showNature,
  })
  const featureSummary = features
    ? `${features.buildings.length} buildings · ${features.roads.length} streets · ${features.nature.length} green · ${features.water.length} water`
    : `${areaLabel} covered · ${scaleLabel}`

  return (
    <div
      className="shell"
      onDragOver={(event) => {
        event.preventDefault()
        setDropActive(true)
      }}
      onDragLeave={(event) => {
        if (event.currentTarget === event.target) setDropActive(false)
      }}
      onDrop={(event) => {
        event.preventDefault()
        setDropActive(false)
        const file = event.dataTransfer.files?.[0]
        if (file) void loadFile(file)
      }}
    >
      <div className="map-layer">
        <MapPicker
          track={trackLines}
          shape={options.shape}
          selection={selection}
          basemap={basemap}
          showRoute={showRoute}
          features={featureGeoJson}
          showBuildings={showBuildings}
          showWater={showWater}
          showRoads={showRoads}
          showNature={showNature}
          focusSignal={focus}
          flyTo={flyTo}
          onChange={setSelection}
        />
      </div>

      <div className="brand">
        <span className="brand-mark">
          <BoxIcon />
        </span>
        <span className="brand-name">GPX Map</span>
      </div>

      <nav className="top-nav">
        <div className="search-pill">
          <SearchIcon />
          <input
            value={query}
            placeholder="Search a new place…"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void runSearch()
            }}
          />
          <button type="button" className="btn-dark" onClick={() => void runSearch()} disabled={searching || !query.trim()}>
            {searching ? 'Searching…' : 'Search'}
          </button>
        </div>
        <button type="button" className="pill nav" onClick={() => fileInput.current?.click()}>
          GPX
        </button>
        <button type="button" className="pill nav" onClick={() => setView('3d')} disabled={!result}>
          3D View
        </button>
        <button type="button" className="pill nav" onClick={fitToRoute} disabled={!parsed}>
          Fit box
        </button>
      </nav>

      <div className="top-actions">
        <span className="pill status">
          {areaLabel} area · {parsed ? parsed.name : 'no route loaded'}
        </span>
        <button type="button" className="pill cta" onClick={() => download('terrain')} disabled={!result}>
          <DownloadIcon /> Export STL
        </button>
      </div>

      <div className="rail">
        <button
          type="button"
          className="rail-btn"
          onClick={() => setBasemap(basemap === 'light' ? 'detail' : 'light')}
        >
          <LayersIcon /> {basemap === 'light' ? 'Light' : 'Detail'}
        </button>
        <button type="button" className="rail-btn" onClick={cycleSize} disabled={!selection}>
          {areaLabel} <ChevronDown />
        </button>
        <button type="button" className="rail-btn" onClick={cycleShape}>
          {shapeIcon(options.shape)} <ChevronDown />
        </button>
        <button type="button" className="rail-btn" onClick={fitToRoute} disabled={!parsed} title="Fit the box to the route">
          <TargetIcon />
        </button>
      </div>

      <aside className="panel">
        <div className="panel-scroll">
          <header className="route-head">
            <h1>{parsed?.name ?? 'No route yet'}</h1>
            <p>{today}</p>
            <button type="button" className="text-link" onClick={() => fileInput.current?.click()}>
              {parsed ? 'Change GPX file' : 'Upload a GPX file'}
            </button>
            <button type="button" className="text-link" style={{ marginLeft: 12 }} onClick={() => loadTracks(parseGpx(sampleGpx))}>
              Try a sample
            </button>
          </header>

          <Section
            title="Print detail"
            open={printOpen}
            onToggle={() => setPrintOpen((value) => !value)}
            summary={`${options.gridN} grid · ${options.exaggeration}× height · ${options.baseMm} mm base`}
          >
            <div className="field">
              <span className="field-head">Shape</span>
              <div className="segmented">
                {(['square', 'circle', 'hexagon'] as Shape[]).map((shape) => (
                  <button
                    key={shape}
                    type="button"
                    className={options.shape === shape ? 'active' : ''}
                    onClick={() => changeShape(shape)}
                  >
                    {shape}
                  </button>
                ))}
              </div>
            </div>
            <Slider label="Model width" value={options.widthMm} min={60} max={250} step={5} unit="mm" onChange={(v) => set('widthMm', v)} />
            <Slider
              label="Vertical exaggeration"
              value={options.exaggeration}
              min={1}
              max={6}
              step={0.25}
              unit="×"
              onChange={(v) => set('exaggeration', v)}
            />
            <Slider label="Base height" value={options.baseMm} min={3} max={8} step={0.5} unit="mm" onChange={(v) => set('baseMm', v)} />
            <div className="field">
              <span className="field-head">Elevation grid</span>
              <div className="segmented">
                {[128, 256, 384].map((n) => (
                  <button key={n} type="button" className={options.gridN === n ? 'active' : ''} onClick={() => set('gridN', n)}>
                    {n}
                  </button>
                ))}
              </div>
            </div>
          </Section>

          <Section title="Map features" open summary={featureSummary}>
            <p className="note">
              This crop covers {areaLabel} of ground at {scaleLabel}. {featureNote}
            </p>
            <div className="field">
              <div className="field-head">
                <span style={{ color: 'var(--muted)' }}>Area width</span>
                <span>{areaLabel}</span>
              </div>
              <input
                type="range"
                min={0.2}
                max={20}
                step={0.1}
                value={selection ? Math.round(selection.groundWidthM / 100) / 10 : 1}
                disabled={!selection}
                onChange={(event) => {
                  if (!selection) return
                  setSelection({ ...selection, groundWidthM: clampGroundWidth(Number(event.target.value) * 1000) })
                }}
              />
            </div>
            <div className="toggle-list">
              <ToggleRow label="Terrain" checked={showTerrain} onChange={setShowTerrain} />
              <ToggleRow label="Buildings" checked={showBuildings} onChange={setShowBuildings} />
              <ToggleRow label="Streets" checked={showRoads} onChange={setShowRoads} />
              <ToggleRow label="Green areas" checked={showNature} onChange={setShowNature} />
              <ToggleRow label="Water" checked={showWater} onChange={setShowWater} />
              <ToggleRow label="Trail piece" checked={showTrail} onChange={setShowTrail} />
              <ToggleRow label="Route line" checked={showRoute} onChange={setShowRoute} />
            </div>
          </Section>

          <Section
            title="Trail settings"
            open={trailOpen}
            onToggle={() => setTrailOpen((value) => !value)}
            summary={`${options.trailWidthMm} mm wide · ${options.trailHeightMm} mm high · separate piece`}
          >
            <Slider label="Trail width" value={options.trailWidthMm} min={0.6} max={3} step={0.1} unit="mm" onChange={(v) => set('trailWidthMm', v)} />
            <Slider label="Trail height" value={options.trailHeightMm} min={0.8} max={3} step={0.1} unit="mm" onChange={(v) => set('trailHeightMm', v)} />
            <div className="field">
              <span className="field-head">Slot type</span>
              <div className="segmented">
                <button type="button" className={options.slotMode === 'through' ? 'active' : ''} onClick={() => set('slotMode', 'through')}>
                  Through
                </button>
                <button type="button" className={options.slotMode === 'shelf' ? 'active' : ''} onClick={() => set('slotMode', 'shelf')}>
                  Shelf
                </button>
              </div>
            </div>
            <Slider label="Slot margin" value={options.marginMm} min={0} max={0.5} step={0.05} unit="mm" onChange={(v) => set('marginMm', v)} />
            {options.slotMode === 'shelf' && (
              <Slider label="Shelf floor" value={options.floorMm} min={0.2} max={2} step={0.1} unit="mm" onChange={(v) => set('floorMm', v)} />
            )}
          </Section>

          <Section
            title="Streets"
            open={roadsOpen}
            onToggle={() => setRoadsOpen((value) => !value)}
            summary={`${options.roadStyle === 'raised' ? 'Raised' : 'Indented'} ${options.roadMm} mm`}
          >
            <div className="field">
              <span className="field-head">Street profile</span>
              <div className="segmented">
                <button type="button" className={options.roadStyle === 'indented' ? 'active' : ''} onClick={() => set('roadStyle', 'indented')}>
                  Indented
                </button>
                <button type="button" className={options.roadStyle === 'raised' ? 'active' : ''} onClick={() => set('roadStyle', 'raised')}>
                  Raised
                </button>
              </div>
            </div>
            <Slider
              label={options.roadStyle === 'raised' ? 'Street height' : 'Street depth'}
              value={options.roadMm}
              min={0.2}
              max={1}
              step={0.05}
              unit="mm"
              onChange={(v) => set('roadMm', v)}
            />
          </Section>
        </div>

        <div className="panel-footer">
          <div className="mini">
            <button type="button" onClick={() => download('both')} disabled={!result}>
              <DownloadIcon /> Export
            </button>
            <button type="button" onClick={() => fileInput.current?.click()}>
              <UploadIcon /> Import
            </button>
            <button type="button" onClick={reset}>
              <ResetIcon /> Reset
            </button>
          </div>
          {error && <p className="error">{error}</p>}
          {busy && progress && (
            <div className="progress">
              <div className="bar" style={{ width: `${Math.min(progress.pct, 100)}%` }} />
            </div>
          )}
          <button type="button" className="generate" disabled={!parsed || !selection || busy} onClick={() => void generate()}>
            {busy ? progress?.label ?? 'Generating…' : 'Generate 3D Model'}
          </button>
        </div>
      </aside>

      {view === '3d' && result && (
        <section className="overlay">
          <header className="overlay-head">
            <button type="button" className="pill nav" onClick={() => setView('map')}>
              <ArrowLeft /> Back to map
            </button>
            <span className="overlay-title">{parsed?.name}</span>
            <span className="spacer" />
            <button type="button" className="pill cta" onClick={() => download('terrain')}>
              Terrain STL
            </button>
            <button type="button" className="pill cta" onClick={() => download('trail')}>
              Trail STL
            </button>
            {result.water && (
              <button type="button" className="pill cta" onClick={() => download('water')}>
                Water STL
              </button>
            )}
            {result.nature && (
              <button type="button" className="pill cta" onClick={() => download('nature')}>
                Green STL
              </button>
            )}
            <button type="button" className="pill cta" onClick={download3mf}>
              3MF
            </button>
          </header>
          <div className="overlay-body">
            <div className="canvas-card">
              <Viewer
                terrain={result.terrain}
                trail={result.trail}
                water={result.water}
                nature={result.nature}
                showTerrain={showTerrain}
                showTrail={showTrail}
                showWater={showWater}
                showNature={showNature}
              />
            </div>
            <aside className="side-card">
              <h2>Model</h2>
              <dl className="stats">
                <div>
                  <dt>Size</dt>
                  <dd>
                    {result.stats.widthMm.toFixed(1)} × {result.stats.depthMm.toFixed(1)} × {result.stats.heightMm.toFixed(1)} mm
                  </dd>
                </div>
                <div>
                  <dt>Ground covered</dt>
                  <dd>{(result.stats.groundWidthM / 1000).toFixed(2)} km</dd>
                </div>
                <div>
                  <dt>Scale</dt>
                  <dd>1 : {Math.round(1000 / result.stats.scaleMmPerM).toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Route</dt>
                  <dd>{(result.stats.routeLengthMm / result.stats.scaleMmPerM / 1000).toFixed(2)} km</dd>
                </div>
                <div>
                  <dt>Terrain</dt>
                  <dd>
                    {result.stats.terrainTriangles.toLocaleString()} tris · {formatVolume(result.stats.terrainVolumeMm3)}
                  </dd>
                </div>
                <div>
                  <dt>Trail piece</dt>
                  <dd>
                    {result.stats.trailTriangles.toLocaleString()} tris · {formatVolume(result.stats.trailVolumeMm3)}
                  </dd>
                </div>
                <div>
                  <dt>Slot clearance</dt>
                  <dd>{result.stats.minClearanceMm.toFixed(2)} mm</dd>
                </div>
                {result.stats.buildingCount > 0 && (
                  <div>
                    <dt>Buildings</dt>
                    <dd>{result.stats.buildingCount.toLocaleString()} footprints</dd>
                  </div>
                )}
                {result.stats.roadCount > 0 && (
                  <div>
                    <dt>Streets</dt>
                    <dd>
                      {result.stats.roadCount.toLocaleString()} {options.roadStyle === 'raised' ? 'raised' : 'carved'}
                    </dd>
                  </div>
                )}
                {result.stats.natureCount > 0 && (
                  <div>
                    <dt>Green areas</dt>
                    <dd>
                      {result.stats.natureCount} areas · {formatVolume(result.stats.natureVolumeMm3)}
                    </dd>
                  </div>
                )}
                {result.stats.waterCount > 0 && (
                  <div>
                    <dt>Water piece</dt>
                    <dd>
                      {result.stats.waterCount} bodies · {formatVolume(result.stats.waterVolumeMm3)}
                    </dd>
                  </div>
                )}
              </dl>
              {result.warnings.length > 0 && (
                <ul className="warnings">
                  {result.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              )}
              <div className="downloads">
                <button type="button" className="primary" onClick={() => download('terrain')}>
                  Download terrain STL
                </button>
                <button type="button" onClick={() => download('trail')}>
                  Download trail STL
                </button>
                {result.water && (
                  <button type="button" onClick={() => download('water')}>
                    Download water STL
                  </button>
                )}
                {result.nature && (
                  <button type="button" onClick={() => download('nature')}>
                    Download green areas STL
                  </button>
                )}
                <button type="button" onClick={() => download('both')}>
                  Both in one STL
                </button>
                <button type="button" onClick={download3mf}>
                  Download 3MF for colour printing
                </button>
              </div>
            </aside>
          </div>
        </section>
      )}

      {dropActive && <div className="drop-hint">Drop your GPX file</div>}

      <input
        ref={fileInput}
        className="hidden-input"
        type="file"
        accept=".gpx,application/gpx+xml,text/xml"
        onChange={(event) => {
          const file = event.target.files?.[0]
          if (file) void loadFile(file)
          event.target.value = ''
        }}
      />
    </div>
  )
}

interface SectionProps {
  title: string
  summary: string
  open: boolean
  onToggle?: () => void
  children?: ReactNode
}

function Section({ title, summary, open, onToggle, children }: SectionProps) {
  return (
    <section className="card-section">
      <button type="button" className="section-head" onClick={onToggle} disabled={!onToggle}>
        <span>{title}</span>
        {onToggle && <ChevronDown className={open ? 'open' : ''} />}
      </button>
      {open ? <div className="section-body">{children}</div> : <p className="section-summary">{summary}</p>}
    </section>
  )
}

function ToggleRow({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <div className="toggle-row">
      <span className="toggle-label">{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className={`switch${checked ? ' on' : ''}`}
        onClick={() => onChange(!checked)}
      />
    </div>
  )
}

interface SliderProps {
  label: string
  value: number
  min: number
  max: number
  step: number
  unit: string
  onChange: (value: number) => void
}

function Slider({ label, value, min, max, step, unit, onChange }: SliderProps) {
  return (
    <div className="field">
      <div className="field-head">
        <span style={{ color: 'var(--muted)' }}>{label}</span>
        <span>
          {value}
          {unit}
        </span>
      </div>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} />
    </div>
  )
}
