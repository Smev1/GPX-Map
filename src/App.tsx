import { useCallback, useRef, useState } from 'react'
import { parseGpx, trackBounds, type ParsedGpx } from './io/gpx'
import { makeProjection } from './geometry/projection'
import { prepareRoute } from './geometry/route'
import { heightAtLocal } from './geometry/heightmap'
import { fetchHeightSource } from './io/terrarium'
import { meshToBinaryStl, downloadBuffer } from './io/stl'
import { buildModel, computeLayout, type ModelOptions, type ModelResult } from './pipeline'
import type { Shape } from './geometry/mask'
import { Viewer } from './Viewer'
import { sampleGpx } from './sample'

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
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'gpx-map'
}

function formatVolume(mm3: number): string {
  return `${(mm3 / 1000).toFixed(1)} cm³`
}

export default function App() {
  const [parsed, setParsed] = useState<ParsedGpx | null>(null)
  const [options, setOptions] = useState<ModelOptions>(DEFAULTS)
  const [result, setResult] = useState<ModelResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [progress, setProgress] = useState<{ label: string; pct: number } | null>(null)
  const [showTerrain, setShowTerrain] = useState(true)
  const [showTrail, setShowTrail] = useState(true)
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)

  const set = <K extends keyof ModelOptions>(key: K, value: ModelOptions[K]) =>
    setOptions((current) => ({ ...current, [key]: value }))

  const loadFile = useCallback(async (file: File) => {
    setError(null)
    setResult(null)
    try {
      const text = await file.text()
      const tracks = parseGpx(text)
      if (tracks.segments.length === 0) throw new Error('No track points found in that file')
      setParsed({ ...tracks, name: tracks.name === 'GPX route' ? file.name : tracks.name })
    } catch (cause) {
      setParsed(null)
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  const generate = useCallback(async () => {
    if (!parsed) return
    setBusy(true)
    setError(null)
    setResult(null)
    setProgress({ label: 'Starting', pct: 2 })
    try {
      const bounds = trackBounds(parsed.segments)
      const projection = makeProjection(bounds.centreLat, bounds.centreLon)
      const local = prepareRoute(parsed.segments, projection, 20)
      const layout = computeLayout(local, options)

      const half = layout.groundWidthM / 2 + 6 / layout.scale
      const southWest = projection.toLatLon(layout.centreM.x - half, layout.centreM.y - half)
      const northEast = projection.toLatLon(layout.centreM.x + half, layout.centreM.y + half)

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
        },
        (stage, done) => setProgress({ label: stage, pct: 40 + done * 58 }),
      )
      setResult(model)
      setProgress({ label: 'Ready', pct: 100 })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setProgress(null)
    } finally {
      setBusy(false)
    }
  }, [parsed, options])

  const download = (kind: 'terrain' | 'trail' | 'both') => {
    if (!result || !parsed) return
    const base = slug(parsed.name)
    const mesh = kind === 'terrain' ? result.terrain : kind === 'trail' ? result.trail : result.combined
    downloadBuffer(meshToBinaryStl(mesh, `${base}-${kind}`), `${base}-${kind}.stl`)
  }

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1>GPX Map</h1>
          <p>Terrain and trail pieces, generated in your browser. Nothing is uploaded.</p>
        </div>
        <div className="topbar-note">print flat · no supports · 0.12–0.2 mm layers</div>
      </header>

      <main>
        <aside className="panel">
          <section
            className={`dropzone${dragging ? ' dragging' : ''}`}
            onDragOver={(event) => {
              event.preventDefault()
              setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault()
              setDragging(false)
              const file = event.dataTransfer.files?.[0]
              if (file) void loadFile(file)
            }}
          >
            <input
              ref={fileInput}
              type="file"
              accept=".gpx,application/gpx+xml,text/xml"
              onChange={(event) => {
                const file = event.target.files?.[0]
                if (file) void loadFile(file)
              }}
            />
            <button type="button" className="primary" onClick={() => fileInput.current?.click()}>
              {parsed ? 'Choose another GPX' : 'Upload a GPX'}
            </button>
            <span className="hint">or drop it here</span>
            <button
              type="button"
              className="link"
              onClick={() => {
                const tracks = parseGpx(sampleGpx)
                setParsed(tracks)
                setResult(null)
                setError(null)
              }}
            >
              try a sample route
            </button>
            {parsed && (
              <p className="filemeta">
                {parsed.name} · {parsed.segments.length} segment{parsed.segments.length === 1 ? '' : 's'} ·{' '}
                {parsed.pointCount} points
              </p>
            )}
          </section>

          <section className="controls">
            <div className="row">
              <label>Shape</label>
              <div className="segmented">
                {(['square', 'circle', 'hexagon'] as Shape[]).map((shape) => (
                  <button
                    key={shape}
                    type="button"
                    className={options.shape === shape ? 'active' : ''}
                    onClick={() => set('shape', shape)}
                  >
                    {shape}
                  </button>
                ))}
              </div>
            </div>

            <Slider label="Model width" value={options.widthMm} min={60} max={250} step={5} unit="mm"
              onChange={(v) => set('widthMm', v)} />
            <Slider label="Vertical exaggeration" value={options.exaggeration} min={1} max={6} step={0.25} unit="×"
              onChange={(v) => set('exaggeration', v)} />
            <Slider label="Base height" value={options.baseMm} min={3} max={8} step={0.5} unit="mm"
              onChange={(v) => set('baseMm', v)} />

            <div className="row">
              <label>Grid</label>
              <div className="segmented">
                {[128, 256, 384].map((n) => (
                  <button key={n} type="button" className={options.gridN === n ? 'active' : ''} onClick={() => set('gridN', n)}>
                    {n}
                  </button>
                ))}
              </div>
            </div>

            <h2>Trail</h2>
            <Slider label="Trail width" value={options.trailWidthMm} min={0.6} max={3} step={0.1} unit="mm"
              onChange={(v) => set('trailWidthMm', v)} />
            <Slider label="Trail height" value={options.trailHeightMm} min={0.8} max={3} step={0.1} unit="mm"
              onChange={(v) => set('trailHeightMm', v)} />

            <h2>Slot fit</h2>
            <div className="row">
              <label>Slot type</label>
              <div className="segmented">
                <button type="button" className={options.slotMode === 'through' ? 'active' : ''} onClick={() => set('slotMode', 'through')}>
                  through
                </button>
                <button type="button" className={options.slotMode === 'shelf' ? 'active' : ''} onClick={() => set('slotMode', 'shelf')}>
                  shelf
                </button>
              </div>
            </div>
            <Slider label="Slot margin" value={options.marginMm} min={0} max={0.5} step={0.05} unit="mm"
              onChange={(v) => set('marginMm', v)} />
            {options.slotMode === 'shelf' && (
              <Slider label="Shelf floor" value={options.floorMm} min={0.2} max={2} step={0.1} unit="mm"
                onChange={(v) => set('floorMm', v)} />
            )}

            <button type="button" className="primary generate" disabled={!parsed || busy} onClick={() => void generate()}>
              {busy ? progress?.label ?? 'Generating…' : 'Generate model'}
            </button>
            {progress && busy && (
              <div className="progress">
                <div className="bar" style={{ width: `${Math.min(progress.pct, 100)}%` }} />
              </div>
            )}
            {error && <p className="error">{error}</p>}
          </section>

          {result && (
            <section className="controls results">
              <h2>Model</h2>
              <dl className="stats">
                <div><dt>Size</dt><dd>{result.stats.widthMm.toFixed(1)} × {result.stats.depthMm.toFixed(1)} × {result.stats.heightMm.toFixed(1)} mm</dd></div>
                <div><dt>Ground covered</dt><dd>{(result.stats.groundWidthM / 1000).toFixed(2)} km</dd></div>
                <div><dt>Scale</dt><dd>1 : {Math.round(1000 / result.stats.scaleMmPerM)}</dd></div>
                <div><dt>Route</dt><dd>{(result.stats.routeLengthMm / result.stats.scaleMmPerM / 1000).toFixed(2)} km</dd></div>
                <div><dt>Terrain</dt><dd>{result.stats.terrainTriangles.toLocaleString()} tris · {formatVolume(result.stats.terrainVolumeMm3)}</dd></div>
                <div><dt>Trail piece</dt><dd>{result.stats.trailTriangles.toLocaleString()} tris · {formatVolume(result.stats.trailVolumeMm3)}</dd></div>
                <div><dt>Slot clearance</dt><dd>{result.stats.minClearanceMm.toFixed(2)} mm</dd></div>
              </dl>
              {result.warnings.length > 0 && (
                <ul className="warnings">
                  {result.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              )}
              <div className="downloads">
                <button type="button" className="primary" onClick={() => download('terrain')}>Terrain STL</button>
                <button type="button" className="primary" onClick={() => download('trail')}>Trail STL</button>
                <button type="button" className="secondary" onClick={() => download('both')}>Both in one STL</button>
              </div>
            </section>
          )}
        </aside>

        <section className="stage">
          <Viewer terrain={result?.terrain ?? null} trail={result?.trail ?? null} showTerrain={showTerrain} showTrail={showTrail} />
          <div className="stage-overlay">
            <label><input type="checkbox" checked={showTerrain} onChange={(e) => setShowTerrain(e.target.checked)} /> terrain</label>
            <label><input type="checkbox" checked={showTrail} onChange={(e) => setShowTrail(e.target.checked)} /> trail</label>
          </div>
          {!result && (
            <div className="stage-empty">
              <p>Upload a GPX and generate to see the model here.</p>
              <p className="muted">The trail piece is cut from the same centreline as its slot, so it always fits.</p>
            </div>
          )}
        </section>
      </main>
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
    <div className="slider">
      <div className="slider-head">
        <label>{label}</label>
        <span>{value}{unit}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </div>
  )
}
