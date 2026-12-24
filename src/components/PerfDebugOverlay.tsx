import { useEffect, useRef, useState } from 'react';
import type * as maplibregl from 'maplibre-gl';
import {
  ArrowClockwise,
  Check,
  CheckCircle,
  Copy,
  Gauge,
  Play,
  Stop,
  Warning,
  X,
  XCircle,
} from '@phosphor-icons/react';
import type { SunPosition } from '../../shared/types';
import type { MapQualityTier } from '../lib/mapQuality';
import {
  perfTelemetry,
  performHardRefresh,
  type PerfDebugOverrides,
  type PerfTelemetrySnapshot,
} from '../lib/perfDebug';
import {
  AUTO_TEST_SUITES,
  formatAutoTestMarkdown,
  runAutoTestSuites,
  type AutoTestFullReport,
  type AutoTestProgress,
  type AutoTestStatus,
  type AutoTestSuiteId,
  type AutoTestSuiteResult,
} from '../lib/perfBenchmark';

interface PerfDebugOverlayProps {
  overrides: PerfDebugOverrides;
  onChangeOverrides: (next: PerfDebugOverrides) => void;
  qualityTier: MapQualityTier;
  onChangeQualityTier: (tier: MapQualityTier) => void;
  getMapInstance: () => maplibregl.Map | null;
  onSetBenchSunOverride: (sun: SunPosition | null) => void;
  walkingMode?: boolean;
}

interface WindowAutoTestApi {
  runAll: () => Promise<AutoTestFullReport | null>;
  runSuite: (id: AutoTestSuiteId) => Promise<AutoTestFullReport | null>;
  getSnapshot: () => PerfTelemetrySnapshot;
  hardRefresh: () => Promise<void>;
}

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function fpsBadgeClasses(fps: number): string {
  if (fps >= 50) return 'bg-[#22C55E]/22 text-[#86EFAC] border-[#22C55E]/40';
  if (fps >= 30) return 'bg-[#F59E0B]/22 text-[#FCD34D] border-[#F59E0B]/40';
  return 'bg-[#EF4444]/25 text-[#FCA5A5] border-[#EF4444]/45';
}

function fpsTextClass(fps: number): string {
  if (fps >= 50) return 'text-[#86EFAC]';
  if (fps >= 30) return 'text-[#FCD34D]';
  return 'text-[#FCA5A5]';
}

function shortenGpuName(raw: string): string {
  if (!raw) return 'GPU inconnu';
  const angleMatch = raw.match(/ANGLE\s*\([^,]+,\s*([^,)]+)/i);
  if (angleMatch?.[1]) return angleMatch[1].trim();
  return raw.replace(/^Google\s+/i, '').slice(0, 40);
}

function StatusIcon({ status }: { status: AutoTestStatus }) {
  if (status === 'pass') {
    return <CheckCircle weight="fill" size={14} className="shrink-0 text-[#86EFAC]" aria-hidden="true" />;
  }
  if (status === 'warn') {
    return <Warning weight="fill" size={14} className="shrink-0 text-[#FCD34D]" aria-hidden="true" />;
  }
  return <XCircle weight="fill" size={14} className="shrink-0 text-[#FCA5A5]" aria-hidden="true" />;
}

export function PerfDebugOverlay({
  overrides,
  onChangeOverrides,
  qualityTier,
  onChangeQualityTier,
  getMapInstance,
  onSetBenchSunOverride,
  walkingMode = false,
}: PerfDebugOverlayProps) {
  const [expanded, setExpanded] = useState(false);
  const [snap, setSnap] = useState<PerfTelemetrySnapshot>(() => perfTelemetry.getSnapshot());
  const [refreshing, setRefreshing] = useState(false);
  const [copiedReport, setCopiedReport] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<AutoTestProgress | null>(null);
  const [resultsById, setResultsById] = useState<Partial<Record<AutoTestSuiteId, AutoTestSuiteResult>>>({});
  const [lastReport, setLastReport] = useState<AutoTestFullReport | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const qualityTierRef = useRef(qualityTier);
  qualityTierRef.current = qualityTier;
  const overridesRef = useRef(overrides);
  overridesRef.current = overrides;

  useEffect(() => {
    return perfTelemetry.subscribe(setSnap);
  }, []);

  useEffect(() => {
    perfTelemetry.setExpanded(expanded);
    return () => perfTelemetry.setExpanded(false);
  }, [expanded]);

  const runSuites = async (suiteIds: AutoTestSuiteId[]): Promise<AutoTestFullReport | null> => {
    if (abortRef.current) {
      abortRef.current.abort();
    }
    const map = getMapInstance();
    if (!map) return null;

    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setProgress({
      suiteId: suiteIds[0],
      suiteLabel: 'Initialisation',
      stepIndex: 0,
      totalSteps: suiteIds.length,
      detail: 'Préparation…',
    });

    try {
      const report = await runAutoTestSuites(
        suiteIds,
        {
          map,
          getQualityTier: () => qualityTierRef.current,
          setQualityTier: onChangeQualityTier,
          getOverrides: () => overridesRef.current,
          setOverrides: onChangeOverrides,
          setBenchSun: onSetBenchSunOverride,
        },
        controller.signal,
        setProgress,
        (res) => {
          setResultsById((prev) => ({ ...prev, [res.id]: res }));
        }
      );
      if (report && !controller.signal.aborted) {
        setLastReport(report);
      }
      return report;
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setRunning(false);
      setProgress(null);
    }
  };

  // Expose programmatic API on window.__lezardeAutoTest for automated browser agents
  const runSuitesRef = useRef(runSuites);
  runSuitesRef.current = runSuites;
  useEffect(() => {
    const api: WindowAutoTestApi = {
      runAll: () => runSuitesRef.current(AUTO_TEST_SUITES.map((s) => s.id)),
      runSuite: (id) => runSuitesRef.current([id]),
      getSnapshot: () => perfTelemetry.getSnapshot(),
      hardRefresh: () => performHardRefresh(),
    };
    const w = window as unknown as { __lezardeAutoTest?: WindowAutoTestApi };
    w.__lezardeAutoTest = api;
    return () => {
      abortRef.current?.abort();
      delete w.__lezardeAutoTest;
    };
  }, []);

  const copyTextWithFallback = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        return document.execCommand('copy');
      } finally {
        document.body.removeChild(ta);
      }
    }
  };

  const handleCopy = async () => {
    const completedSuites = AUTO_TEST_SUITES.map((m) => resultsById[m.id]).filter(
      (r): r is AutoTestSuiteResult => Boolean(r)
    );
    const text =
      completedSuites.length > 0 && lastReport
        ? formatAutoTestMarkdown({ ...lastReport, suites: completedSuites })
        : perfTelemetry.buildReportJson(overrides);
    if (await copyTextWithFallback(text)) {
      setCopiedReport(true);
      window.setTimeout(() => setCopiedReport(false), 1800);
    }
  };

  const handleHardRefresh = () => {
    setRefreshing(true);
    void performHardRefresh();
  };

  const anchorPositionClass = walkingMode
    ? 'top-[calc(max(12px,env(safe-area-inset-top))+98px)] left-[max(12px,env(safe-area-inset-left))] md:top-[max(14px,env(safe-area-inset-top))] md:left-[max(14px,env(safe-area-inset-left))]'
    : 'top-[calc(max(12px,env(safe-area-inset-top))+98px)] left-[max(12px,env(safe-area-inset-left))] md:top-[max(14px,env(safe-area-inset-top))] md:left-[calc(max(14px,env(safe-area-inset-left))+394px)]';

  if (!expanded) {
    return (
      <div className={`fixed z-50 select-none ${anchorPositionClass}`}>
        <button
          type="button"
          onClick={() => setExpanded(true)}
          aria-label="Ouvrir le panneau Auto-Tests Performance"
          className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-[#FAF6EE]/18 bg-[#1A1815]/90 px-2.5 text-[11px] font-semibold text-[#FAF6EE] shadow-lg backdrop-blur-md transition hover:bg-[#1A1815]"
        >
          <Gauge weight="bold" size={14} className="shrink-0 text-[#E8921A]" aria-hidden="true" />
          <span>Auto-Test</span>
          <span
            className={`inline-flex items-center rounded-full border px-1.5 py-0.5 font-mono text-[10.5px] leading-none font-bold tabular-nums ${fpsBadgeClasses(
              snap.fps
            )}`}
          >
            {snap.fps} fps
          </span>
        </button>
      </div>
    );
  }

  const completedCount = AUTO_TEST_SUITES.filter((s) => Boolean(resultsById[s.id])).length;
  const abResult = resultsById['ab-perf'];

  return (
    <section
      aria-label="Panneau Auto-Tests Performance 3D"
      className={`fixed z-50 flex max-h-[68dvh] w-[calc(100vw-20px)] flex-col overflow-hidden rounded-2xl border border-[#FAF6EE]/16 bg-[#1A1815]/92 text-[#FAF6EE] shadow-2xl backdrop-blur-md select-none md:w-[356px] ${
        walkingMode
          ? 'top-[calc(max(12px,env(safe-area-inset-top))+96px)] left-[10px] md:top-[max(14px,env(safe-area-inset-top))] md:left-[max(14px,env(safe-area-inset-left))]'
          : 'top-[calc(max(12px,env(safe-area-inset-top))+96px)] left-[10px] md:top-[max(14px,env(safe-area-inset-top))] md:left-[calc(max(14px,env(safe-area-inset-left))+394px)]'
      }`}
    >
      {/* HEADER + LIVE TELEMETRY */}
      <div className="shrink-0 border-b border-white/10 px-3 pt-2.5 pb-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className={`font-mono text-[18px] leading-none font-bold tabular-nums ${fpsTextClass(snap.fps)}`}>
              {snap.fps}
              <span className="ml-0.5 text-[10px] font-semibold opacity-75">FPS</span>
            </span>
            <span className="font-mono text-[10.5px] text-[#FAF6EE]/70 tabular-nums">
              1% {snap.fpsLow} · P95 {snap.frameP95Ms.toFixed(1)}ms
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={handleHardRefresh}
              disabled={refreshing}
              title="Purger SW + CacheStorage et recharger"
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-white/10 px-1.5 text-[10px] font-semibold text-[#FAF6EE] transition hover:bg-white/18 disabled:opacity-50"
            >
              <ArrowClockwise
                weight="bold"
                size={12}
                className={refreshing ? 'animate-spin' : ''}
                aria-hidden="true"
              />
              <span className="hidden sm:inline">Hard</span>
            </button>
            <button
              type="button"
              onClick={() => void handleCopy()}
              title="Copier le rapport Markdown / JSON"
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-white/10 px-1.5 text-[10px] font-semibold text-[#FAF6EE] transition hover:bg-white/18"
            >
              {copiedReport ? (
                <Check weight="bold" size={12} className="text-[#86EFAC]" aria-hidden="true" />
              ) : (
                <Copy weight="bold" size={12} aria-hidden="true" />
              )}
              <span>{copiedReport ? 'Copié' : completedCount > 0 ? 'Rapport' : 'JSON'}</span>
            </button>
            <button
              type="button"
              onClick={() => setExpanded(false)}
              aria-label="Fermer le panneau Auto-Tests"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg bg-white/10 text-[#FAF6EE] transition hover:bg-white/20"
            >
              <X weight="bold" size={13} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[10px] text-[#FAF6EE]/65 tabular-nums">
          <span className="truncate" title={snap.webglRenderer}>
            {shortenGpuName(snap.webglRenderer)}
          </span>
          <span className="shrink-0">
            {snap.qualityTier.toUpperCase()} · z{snap.zoom.toFixed(1)} · p{Math.round(snap.pitch)}°
            {snap.terrainActive ? ' · DEM' : ''}
          </span>
        </div>

        {/* Compact live hardware bar */}
        <div className="mt-1.5 grid grid-cols-4 gap-1 font-mono text-[9.5px] tabular-nums">
          <div className="rounded-md bg-black/30 px-1.5 py-1">
            <div className="text-[8.5px] text-[#FAF6EE]/50">Calls/Tris</div>
            <div className="font-semibold">
              {snap.drawCalls}/{formatCompactCount(snap.triangles)}
            </div>
          </div>
          <div className="rounded-md bg-black/30 px-1.5 py-1">
            <div className="text-[8.5px] text-[#FAF6EE]/50">Tiles</div>
            <div className="font-semibold">
              {snap.tilesVisible}/{snap.tilesLoaded}
            </div>
          </div>
          <div className="rounded-md bg-black/30 px-1.5 py-1">
            <div className="text-[8.5px] text-[#FAF6EE]/50">ML / 3D</div>
            <div className="font-semibold">
              {snap.maplibreRestMs.toFixed(0)}/{snap.threeMainMs.toFixed(1)}ms
            </div>
          </div>
          <div className="rounded-md bg-black/30 px-1.5 py-1">
            <div className="text-[8.5px] text-[#FAF6EE]/50">
              {snap.gpuMs !== null ? 'GPU' : 'DPR'}
            </div>
            <div className="font-semibold">
              {snap.gpuMs !== null
                ? `${snap.gpuMs.toFixed(1)}ms`
                : `@${snap.effectiveDpr.toFixed(1)}`}
            </div>
          </div>
        </div>
      </div>

      {/* SCROLLABLE AUTO-TEST SUITES */}
      <div className="flex-1 space-y-2 overflow-y-auto overscroll-contain px-3 py-2.5">
        {/* Master Run-All Button */}
        <div className="flex items-center justify-between gap-2 rounded-xl border border-[#E8921A]/30 bg-[#E8921A]/12 px-2.5 py-2">
          <div className="min-w-0">
            <div className="text-[11px] font-bold text-[#FAF6EE]">
              Suite complète ({AUTO_TEST_SUITES.length} auto-tests)
            </div>
            <div className="text-[9.5px] text-[#FAF6EE]/65">
              Dézoom · Bascules · Scrub · Fuites · A/B (~64 s)
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              if (running) {
                abortRef.current?.abort();
              } else {
                void runSuites(AUTO_TEST_SUITES.map((s) => s.id));
              }
            }}
            className={`inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-[11px] font-bold transition ${
              running
                ? 'bg-[#EF4444] text-white hover:bg-[#DC2626]'
                : 'bg-[#E8921A] text-[#1A1815] hover:bg-[#F59E0B]'
            }`}
          >
            {running ? (
              <>
                <Stop weight="fill" size={12} aria-hidden="true" />
                <span>Stop</span>
              </>
            ) : (
              <>
                <Play weight="fill" size={12} aria-hidden="true" />
                <span>Tout lancer</span>
              </>
            )}
          </button>
        </div>

        {/* Live Progress Strip */}
        {running && progress && (
          <div className="space-y-1 rounded-xl border border-white/10 bg-black/30 px-2.5 py-2">
            <div className="flex items-center justify-between font-mono text-[10px] text-[#FCD34D]">
              <span className="truncate">
                {progress.suiteLabel} ({progress.stepIndex}/{progress.totalSteps})
              </span>
              <span className="ml-2 shrink-0 text-[#FAF6EE]/70">{progress.detail}</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full bg-[#E8921A] transition-all duration-200"
                style={{
                  width: `${Math.max(8, Math.round((progress.stepIndex / Math.max(1, progress.totalSteps)) * 100))}%`,
                }}
              />
            </div>
          </div>
        )}

        {/* Individual Granular Auto-Test Cards */}
        <div className="space-y-1.5">
          {AUTO_TEST_SUITES.map((suite) => {
            const res = resultsById[suite.id];
            const isActive = running && progress?.suiteId === suite.id;
            return (
              <div
                key={suite.id}
                className={`rounded-xl border px-2.5 py-2 transition ${
                  isActive
                    ? 'border-[#E8921A]/60 bg-[#E8921A]/10'
                    : 'border-white/10 bg-white/4'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold">
                      {res && <StatusIcon status={res.status} />}
                      <span className="truncate">{suite.label}</span>
                      <span className="shrink-0 font-mono text-[9.5px] text-[#FAF6EE]/45">
                        ~{suite.approxSec}s
                      </span>
                    </div>
                    <p className="mt-0.5 text-[9.5px] leading-snug text-[#FAF6EE]/60">
                      {res ? res.summary : suite.shortDesc}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={running}
                    onClick={() => void runSuites([suite.id])}
                    aria-label={`Lancer ${suite.label}`}
                    className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-white/10 px-2 text-[10px] font-semibold text-[#FAF6EE] transition hover:bg-white/18 disabled:opacity-35"
                  >
                    <Play weight="fill" size={10} aria-hidden="true" />
                    <span>Run</span>
                  </button>
                </div>
                {res && res.errors.length > 0 && (
                  <div className="mt-1.5 rounded-lg bg-[#EF4444]/15 px-2 py-1 font-mono text-[9.5px] text-[#FCA5A5]">
                    {res.errors[0]}
                    {res.errors.length > 1 ? ` (+${res.errors.length - 1})` : ''}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Inline A/B Table when Benchmark A/B has completed */}
        {abResult?.abRows && abResult.abRows.length > 0 && (
          <div className="rounded-xl border border-white/10 bg-black/35 p-2 font-mono text-[9.5px] tabular-nums">
            <div className="mb-1 text-[9px] font-bold tracking-wide text-[#FAF6EE]/65 uppercase">
              Résultats A/B (11 configs)
            </div>
            <div className="grid grid-cols-[1fr_34px_34px_40px] gap-1 border-b border-white/10 pb-1 text-[8.5px] text-[#FAF6EE]/50 uppercase">
              <span>Scénario</span>
              <span className="text-right">FPS</span>
              <span className="text-right">1%</span>
              <span className="text-right">P95</span>
            </div>
            {abResult.abRows.map((r) => (
              <div
                key={r.id}
                className="grid grid-cols-[1fr_34px_34px_40px] gap-1 border-b border-white/5 py-0.5 last:border-b-0"
              >
                <span className="truncate text-[#FAF6EE]/85" title={r.label}>
                  {r.label}
                </span>
                <span className={`text-right font-bold ${fpsTextClass(r.fpsAvg)}`}>
                  {r.fpsAvg.toFixed(0)}
                </span>
                <span className="text-right text-[#FAF6EE]/70">{r.fpsLow1Pct.toFixed(0)}</span>
                <span className="text-right text-[#FAF6EE]/85">{r.frameP95Ms.toFixed(1)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
