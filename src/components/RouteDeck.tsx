import { useEffect, useRef, type TouchEvent } from 'react';
import { CaretUp, NavigationArrow, Play, Stop } from '@phosphor-icons/react';
import type { RouteLoop, RouteMode } from '../../shared/types';
import { SunLoader } from './Icons';
import { RouteCard } from './RouteCard';
import { formatDuration } from '../lib/duration';

interface RouteDeckProps {
  layout: 'mobile' | 'desktop';
  mode: RouteMode;
  loops: RouteLoop[];
  selectedLoopId: string | null;
  isDay: boolean;
  hasDirectSun: boolean;
  effectivePreference?: 'sun' | 'shade';
  canStartWalk: boolean;
  needsGps?: boolean;
  walkDisabledReason?: string;
  previewingLoopId?: string | null;
  loading: boolean;
  coldLoading?: boolean;
  error?: string;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  onSelectLoop: (id: string) => void;
  onStartWalk: (loop: RouteLoop) => void;
  onTogglePreview?: (loop: RouteLoop) => void;
  onRequestGps?: (loop?: RouteLoop) => void;
  onWalkBlocked?: (reason: string) => void;
  onRetry?: () => void;
}

export function RouteDeck({
  layout,
  mode,
  loops,
  selectedLoopId,
  isDay,
  hasDirectSun,
  effectivePreference = 'sun',
  canStartWalk,
  needsGps = false,
  walkDisabledReason,
  previewingLoopId = null,
  loading,
  coldLoading = false,
  error,
  collapsed = false,
  onToggleCollapsed,
  onSelectLoop,
  onStartWalk,
  onTogglePreview,
  onRequestGps,
  onWalkBlocked,
  onRetry,
}: RouteDeckProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const scrollTimerRef = useRef<number | null>(null);
  const programmaticScrollRef = useRef(false);
  const touchOriginRef = useRef<{ x: number; y: number } | null>(null);

  const handleDrawerTouchStart = (e: TouchEvent<HTMLElement>) => {
    const t = e.touches[0];
    if (t) touchOriginRef.current = { x: t.clientX, y: t.clientY };
  };

  const handleDrawerTouchEnd = (e: TouchEvent<HTMLElement>, direction: 'up' | 'down') => {
    const origin = touchOriginRef.current;
    touchOriginRef.current = null;
    if (!origin || !onToggleCollapsed) return;
    const t = e.changedTouches[0];
    if (!t) return;
    const dx = Math.abs(t.clientX - origin.x);
    const dy = t.clientY - origin.y;
    if (direction === 'up' && -dy > 28 && -dy > dx * 1.3) {
      onToggleCollapsed();
    } else if (direction === 'down' && dy > 42 && dy > dx * 1.5) {
      onToggleCollapsed();
    }
  };

  // Sync horizontal mobile carousel when selectedLoopId changes externally (e.g. map click)
  useEffect(() => {
    if (layout !== 'mobile' || !selectedLoopId) return;
    const container = scrollerRef.current;
    const card = cardRefs.current[selectedLoopId];
    if (!container || !card) return;

    const targetLeft = card.offsetLeft - (container.clientWidth - card.clientWidth) / 2;
    if (Math.abs(container.scrollLeft - targetLeft) < 8) return;

    programmaticScrollRef.current = true;
    container.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' });
    const resetTimer = window.setTimeout(() => {
      programmaticScrollRef.current = false;
    }, 360);
    return () => {
      window.clearTimeout(resetTimer);
      programmaticScrollRef.current = false;
    };
  }, [layout, selectedLoopId, loops.length]);

  // Cancel pending mobile scroll-snap timer whenever loops or selectedLoopId changes
  useEffect(() => {
    if (scrollTimerRef.current) {
      window.clearTimeout(scrollTimerRef.current);
      scrollTimerRef.current = null;
    }
  }, [loops, selectedLoopId]);

  useEffect(() => {
    return () => {
      if (scrollTimerRef.current) window.clearTimeout(scrollTimerRef.current);
    };
  }, []);

  const handleMobileScroll = () => {
    if (programmaticScrollRef.current) return;
    if (scrollTimerRef.current) window.clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = window.setTimeout(() => {
      const container = scrollerRef.current;
      if (!container || loops.length === 0) return;
      const centerX = container.scrollLeft + container.clientWidth / 2;

      let closestId: string | null = null;
      let minDist = Infinity;
      for (const loop of loops) {
        const el = cardRefs.current[loop.id];
        if (!el) continue;
        const cardCenter = el.offsetLeft + el.clientWidth / 2;
        const dist = Math.abs(cardCenter - centerX);
        if (dist < minDist) {
          minDist = dist;
          closestId = loop.id;
        }
      }
      if (closestId && closestId !== selectedLoopId) {
        onSelectLoop(closestId);
      }
    }, 90);
  };

  // 1. Loading state (shown BEFORE verdict card so moving the start point ALWAYS gives immediate feedback)
  if (loading && loops.length === 0) {
    const loadingTitle = coldLoading
      ? 'Exploration du quartier…'
      : mode === 'point-to-point'
        ? 'Calcul du trajet idéal…'
        : hasDirectSun
          ? 'Recherche des rues au soleil…'
          : 'Calcul des parcours…';
    const loadingSub = coldLoading
      ? 'Chargement des rues et de l’ensoleillement local'
      : hasDirectSun
        ? 'Analyse des ombres portées en temps réel'
        : 'Sélection des parcs et rues les plus agréables';

    return (
      <div className={layout === 'mobile' ? 'px-3' : ''}>
        <SunLoader
          variant={layout === 'mobile' ? 'compact' : 'card'}
          label={loadingTitle}
          sublabel={loadingSub}
          showBar
        />
      </div>
    );
  }

  // 2. Error / Empty state (no blocking verdict screen — rainy/overcast notice sits above routes)
  if (error || loops.length === 0) {
    return (
      <div className={layout === 'mobile' ? 'px-3' : ''}>
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-[#DCD0BC] bg-[#FAF6EE]/94 px-4 py-4 text-center text-xs text-[#5C544B] shadow-md backdrop-blur-xl md:bg-white/85 md:shadow-none">
          <p>{error ?? 'Aucune balade trouvée ici. Essaie une autre durée ou un autre point de départ.'}</p>
          {error && onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex min-h-8 cursor-pointer items-center justify-center rounded-full border border-[#1F1B16]/15 bg-white px-3.5 text-xs font-semibold text-[#1F1B16] shadow-xs transition hover:border-[#E8921A] hover:bg-[#FEF3C7]/50"
            >
              Réessayer
            </button>
          )}
        </div>
      </div>
    );
  }

  // 5A. Mobile Horizontal Swipeable Carousel (with smooth collapsible drawer & 1-tap Partir bar)
  if (layout === 'mobile') {
    const activeLoop = loops.find((l) => l.id === selectedLoopId) ?? loops[0];
    const isCollapsed = Boolean(collapsed && activeLoop);

    const collapsedMetrics = (() => {
      if (!activeLoop) return '';
      const km = (activeLoop.distanceMeters / 1000).toFixed(1).replace('.', ',');
      const isShade = hasDirectSun && activeLoop.effectivePreference === 'shade';
      const pct = isShade ? Math.max(0, 100 - activeLoop.sunPct) : activeLoop.sunPct;
      const greenPct = Math.max(0, Math.min(100, activeLoop.greenPct ?? 0));
      const parts = [formatDuration(activeLoop.durationMin), `${km} km`];
      if (hasDirectSun) {
        parts.push(`${pct}% ${isShade ? 'frais' : 'soleil'}`);
      } else if (greenPct >= 8) {
        parts.push(`${greenPct}% vert`);
      }
      return parts.join(' · ');
    })();

    const showCollapsedStartCta = Boolean(activeLoop && (canStartWalk || needsGps));

    return (
      <section aria-label="Itinéraires proposés" className="flex flex-col">
        {activeLoop && (
          <div
            inert={!isCollapsed}
            aria-hidden={!isCollapsed}
            className={`grid transition-[grid-template-rows,opacity,transform] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] ${
              isCollapsed
                ? 'grid-rows-[1fr] translate-y-0 opacity-100'
                : 'pointer-events-none grid-rows-[0fr] translate-y-1 opacity-0'
            }`}
          >
            <div className="min-h-0 overflow-hidden px-3">
              <div className="flex items-center gap-2 rounded-2xl border border-[#1F1B16]/12 bg-[#FAF6EE]/95 px-2.5 py-1.5 shadow-lg backdrop-blur-xl">
                <button
                  type="button"
                  onClick={onToggleCollapsed}
                  onTouchStart={handleDrawerTouchStart}
                  onTouchEnd={(e) => handleDrawerTouchEnd(e, 'up')}
                  aria-label="Afficher les parcours proposés"
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-xl px-1 py-0.5 text-left transition hover:bg-[#1F1B16]/5"
                >
                  <CaretUp weight="bold" size={16} className="shrink-0 text-[#5C544B]" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <p className="font-display truncate text-[13.5px] font-semibold leading-tight text-[#1F1B16]">
                      {activeLoop.title}
                    </p>
                    <p className="truncate text-[11px] font-medium tabular-nums text-[#5C544B]">
                      {collapsedMetrics}
                    </p>
                  </div>
                </button>

                {onTogglePreview && (
                  <button
                    type="button"
                    onClick={() => onTogglePreview(activeLoop)}
                    aria-label={
                      previewingLoopId === activeLoop.id
                        ? 'Arrêter la lecture'
                        : `Voir la balade : ${activeLoop.title}`
                    }
                    aria-pressed={previewingLoopId === activeLoop.id}
                    title={previewingLoopId === activeLoop.id ? 'Arrêter' : 'Voir la balade'}
                    className={`inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-xl border transition ${
                      previewingLoopId === activeLoop.id
                        ? 'border-[#E8921A] bg-[#FEF3C7] text-[#9A5508] hover:bg-[#FDE68A]'
                        : 'border-[#DCD0BC] bg-white text-[#1F1B16] hover:bg-[#F3ECE0]'
                    }`}
                  >
                    {previewingLoopId === activeLoop.id ? (
                      <Stop weight="fill" size={15} aria-hidden="true" />
                    ) : (
                      <Play weight="fill" size={15} aria-hidden="true" />
                    )}
                  </button>
                )}

                {showCollapsedStartCta && (
                  <button
                    type="button"
                    onClick={() => {
                      if (canStartWalk) {
                        onStartWalk(activeLoop);
                      } else if (needsGps && onRequestGps) {
                        onRequestGps(activeLoop);
                      }
                    }}
                    className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl bg-[#1F1B16] px-3 text-xs font-bold text-[#FAF6EE] shadow-xs transition hover:bg-[#332C24]"
                  >
                    <NavigationArrow
                      weight="fill"
                      size={14}
                      className="shrink-0 text-[#FAF6EE]"
                      aria-hidden="true"
                    />
                    <span>Partir</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        <div
          inert={isCollapsed}
          aria-hidden={isCollapsed}
          onTouchStart={handleDrawerTouchStart}
          onTouchEnd={(e) => handleDrawerTouchEnd(e, 'down')}
          className={`grid transition-[grid-template-rows,opacity,transform] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] ${
            isCollapsed
              ? 'pointer-events-none grid-rows-[0fr] translate-y-2 opacity-0'
              : 'grid-rows-[1fr] translate-y-0 opacity-100'
          }`}
        >
          <div className="min-h-0 overflow-hidden">
            <div
              ref={scrollerRef}
              onScroll={handleMobileScroll}
              className="no-scrollbar flex snap-x snap-mandatory gap-2.5 overflow-x-auto px-[7dvw] pb-0.5"
            >
              {loops.map((loop) => (
                <div
                  key={loop.id}
                  ref={(el) => {
                    if (el) cardRefs.current[loop.id] = el;
                    else delete cardRefs.current[loop.id];
                  }}
                  className="w-[86dvw] max-w-[360px] shrink-0 snap-center"
                >
                  <RouteCard
                    loop={loop}
                    isSelected={loop.id === selectedLoopId}
                    isDay={isDay}
                    canStartWalk={canStartWalk}
                    needsGps={needsGps}
                    walkDisabledReason={walkDisabledReason}
                    isPreviewing={previewingLoopId === loop.id}
                    variant="carousel"
                    onSelect={() => onSelectLoop(loop.id)}
                    onStartWalk={() => onStartWalk(loop)}
                    onTogglePreview={onTogglePreview ? () => onTogglePreview(loop) : undefined}
                    onRequestGps={onRequestGps ? () => onRequestGps(loop) : undefined}
                    onWalkBlocked={onWalkBlocked}
                  />
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>
    );
  }

  // 5B. Desktop Clean Vertical Stack
  return (
    <section className="flex flex-col gap-2" aria-labelledby="heading-routes-desktop">
      <div className="flex items-center justify-between">
        <h2
          id="heading-routes-desktop"
          className="text-[11px] font-bold tracking-wider text-[#5C544B] uppercase"
        >
          {mode === 'loop'
            ? hasDirectSun
              ? effectivePreference === 'shade'
                ? 'Tes balades au frais'
                : 'Tes balades au soleil'
              : 'Tes balades (sans soleil)'
            : hasDirectSun
              ? effectivePreference === 'shade'
                ? 'Tes trajets au frais'
                : 'Tes trajets au soleil'
              : 'Tes trajets (sans soleil)'}
        </h2>
        {loading && (
          <span
            aria-label="Actualisation des itinéraires"
            className="inline-flex items-center text-[10px] font-medium text-[#5C544B]"
          >
            <SunLoader variant="inline" label="Mise à jour" />
          </span>
        )}
      </div>

      <div className="flex flex-col gap-2">
        {loops.map((loop) => (
          <RouteCard
            key={loop.id}
            loop={loop}
            isSelected={loop.id === selectedLoopId}
            isDay={isDay}
            canStartWalk={canStartWalk}
            needsGps={needsGps}
            walkDisabledReason={walkDisabledReason}
            isPreviewing={previewingLoopId === loop.id}
            variant="stack"
            onSelect={() => onSelectLoop(loop.id)}
            onStartWalk={() => onStartWalk(loop)}
            onTogglePreview={onTogglePreview ? () => onTogglePreview(loop) : undefined}
            onRequestGps={onRequestGps ? () => onRequestGps(loop) : undefined}
            onWalkBlocked={onWalkBlocked}
          />
        ))}
      </div>
    </section>
  );
}
