import { useEffect, useRef } from 'react';
import { CaretRight, Flag, Sun } from '@phosphor-icons/react';
import type { RouteLoop, RouteMode, SkyCondition, StartPoint, WeatherDay } from '../../shared/types';
import { SunLoader, WeatherIcon } from './Icons';
import { RouteCard } from './RouteCard';

interface RouteDeckProps {
  layout: 'mobile' | 'desktop';
  mode: RouteMode;
  destination: StartPoint | null;
  day: WeatherDay | undefined;
  otherDay: WeatherDay | undefined;
  loops: RouteLoop[];
  selectedLoopId: string | null;
  isDay: boolean;
  hasDirectSun: boolean;
  canStartWalk: boolean;
  walkDisabledReason?: string;
  loading: boolean;
  coldLoading?: boolean;
  error?: string;
  showRainyRoutes: boolean;
  onShowRainyRoutes: () => void;
  onSwitchDay: () => void;
  onSelectLoop: (id: string) => void;
  onStartWalk: (loop: RouteLoop) => void;
  onRetry?: () => void;
  onOpenLocationPicker?: () => void;
}

function roundTempsInText(text: string): string {
  return text.replace(/(-?\d+)[.,](\d+)\s*°(C?)/g, (_m, intPart: string, decPart: string, unit: string) => {
    const rounded = Math.round(Number(`${intPart}.${decPart}`));
    return `${rounded}°${unit}`;
  });
}

export function RouteDeck({
  layout,
  mode,
  destination,
  day,
  otherDay,
  loops,
  selectedLoopId,
  isDay,
  hasDirectSun,
  canStartWalk,
  walkDisabledReason,
  loading,
  coldLoading = false,
  error,
  showRainyRoutes,
  onShowRainyRoutes,
  onSwitchDay,
  onSelectLoop,
  onStartWalk,
  onRetry,
  onOpenLocationPicker,
}: RouteDeckProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const scrollTimerRef = useRef<number | null>(null);
  const programmaticScrollRef = useRef(false);

  const showVerdictCard = Boolean(day && !day.verdict.canWalkInSun && !showRainyRoutes);

  // Sync horizontal mobile carousel when selectedLoopId changes externally (e.g. map click or dot click)
  useEffect(() => {
    if (layout !== 'mobile' || showVerdictCard || !selectedLoopId) return;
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
  }, [layout, showVerdictCard, selectedLoopId, loops.length]);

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

  // 1. Missing destination in point-to-point mode
  if (mode === 'point-to-point' && !destination) {
    const destHint = (
      <>
        Choisis ton arrivée dans le menu{' '}
        <strong className="inline-flex items-center gap-0.5 align-baseline text-[#1F1B16]">
          <Flag weight="fill" size={14} className="inline shrink-0 self-center text-[#E8921A]" aria-hidden="true" />
          Trajet
        </strong>{' '}
        ou clique sur la carte puis <strong className="text-[#1F1B16]">« Aller ici »</strong>.
      </>
    );

    return (
      <div className={layout === 'mobile' ? 'px-3' : ''}>
        <div className="rounded-2xl border border-dashed border-[#E8921A]/55 bg-[#FAF6EE]/95 px-3.5 py-3 text-center text-xs text-[#5C544B] shadow-md backdrop-blur-xl md:bg-[#FEF3C7]/45 md:shadow-none">
          {onOpenLocationPicker ? (
            <button
              type="button"
              onClick={onOpenLocationPicker}
              className="cursor-pointer text-xs leading-relaxed text-[#5C544B] hover:text-[#1F1B16]"
            >
              {destHint}
            </button>
          ) : (
            <p className="leading-relaxed">{destHint}</p>
          )}
        </div>
      </div>
    );
  }

  // 2. Loading state (shown BEFORE verdict card so moving the start point ALWAYS gives immediate feedback)
  if (loading && loops.length === 0) {
    const loadingTitle = coldLoading
      ? 'Exploration du quartier…'
      : mode === 'point-to-point'
        ? 'Calcul du trajet idéal…'
        : hasDirectSun
          ? 'Recherche des rues au soleil…'
          : 'Calcul des parcours calmes…';
    const loadingSub = coldLoading
      ? 'Chargement des rues et de l’ensoleillement local'
      : hasDirectSun
        ? 'Analyse des ombres portées en temps réel'
        : 'Sélection des rues piétonnes les plus agréables';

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

  // 3. Honest Rainy / Overcast Editorial Verdict Mode
  if (showVerdictCard && day) {
    const verdictSky: SkyCondition = day.verdict.status === 'rain' ? 'rain' : 'overcast';
    const headline = roundTempsInText(day.verdict.headline);
    const subline = day.verdict.subline
      ? roundTempsInText(day.verdict.subline)
      : day.leastBadSlot
        ? `Le moins pire : ${day.leastBadSlot.label} (${day.leastBadSlot.reason})`
        : null;

    const otherDayPhrase = otherDay?.label === "Aujourd'hui" ? "d'aujourd'hui" : 'de demain';
    const calmCount = loops.length > 0 ? loops.length : 3;

    return (
      <div className={layout === 'mobile' ? 'px-3' : ''}>
        <section
          aria-label="Bilan météo du jour"
          className="flex flex-col gap-2.5 rounded-2xl border border-[#4A5D73]/25 bg-[#FAF6EE]/96 p-3.5 shadow-lg backdrop-blur-xl md:bg-white md:shadow-sm"
        >
          <div className="flex items-start gap-2.5">
            <WeatherIcon
              skyCondition={verdictSky}
              weatherLabel={day.leastBadSlot?.weatherLabel}
              size={20}
              className="mt-0.5"
            />
            <div className="min-w-0 flex-1">
              <h2 className="font-display text-[15px] font-semibold leading-snug text-[#1F1B16] md:text-[16px]">
                {headline}
              </h2>
              {subline && (
                <p className="mt-1 text-xs font-medium text-[#4A5D73]">{subline}</p>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            {otherDay?.bestWindow && (
              <button
                type="button"
                onClick={onSwitchDay}
                className="inline-flex min-h-10.5 w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[#E8921A] px-3.5 text-[13px] font-bold text-white shadow-xs transition hover:bg-[#d17f11]"
              >
                <Sun weight="duotone" size={15} className="shrink-0 text-[#FEF3C7]" aria-hidden="true" />
                <span>
                  Profiter {otherDayPhrase} ({otherDay.bestWindow.startHour}h–{otherDay.bestWindow.endHour}h)
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={onShowRainyRoutes}
              className="inline-flex min-h-8 w-fit cursor-pointer items-center gap-0.5 self-start rounded-lg px-1 text-xs font-semibold text-[#4A5D73] transition hover:text-[#1F1B16]"
            >
              <span>Voir quand même {calmCount} parcours calmes</span>
              <CaretRight weight="bold" size={13} className="shrink-0" aria-hidden="true" />
            </button>
          </div>
        </section>
      </div>
    );
  }

  // 4. Error / Empty state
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

  // 5A. Mobile Horizontal Swipeable Carousel
  if (layout === 'mobile') {
    return (
      <section aria-label="Itinéraires proposés" className="flex flex-col">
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
                walkDisabledReason={walkDisabledReason}
                variant="carousel"
                onSelect={() => onSelectLoop(loop.id)}
                onStartWalk={() => onStartWalk(loop)}
              />
            </div>
          ))}
        </div>

        {/* Pagination Dots + subtle background-refresh indicator */}
        {(loops.length > 1 || loading) && (
          <div className="flex items-center justify-center gap-1.5 pt-1.5">
            {loops.length > 1 && (
              <div
                className="flex items-center justify-center gap-1.5"
                role="tablist"
                aria-label="Choisir un itinéraire"
              >
                {loops.map((loop, idx) => {
                  const active = loop.id === selectedLoopId;
                  return (
                    <button
                      key={loop.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      aria-label={`Itinéraire ${idx + 1} : ${loop.title}`}
                      onClick={() => onSelectLoop(loop.id)}
                      className="inline-flex h-5 cursor-pointer items-center justify-center px-0.5"
                    >
                      <span
                        className={`block h-1.5 rounded-full transition-all duration-200 ${
                          active
                            ? hasDirectSun
                              ? 'w-5 bg-[#E8921A] shadow-xs'
                              : 'w-5 bg-[#4A5D73] shadow-xs'
                            : 'w-1.5 bg-[#1F1B16]/28 hover:bg-[#1F1B16]/50'
                        }`}
                      />
                    </button>
                  );
                })}
              </div>
            )}
            {loading && (
              <span aria-label="Actualisation des itinéraires" className="ml-1 inline-flex items-center">
                <SunLoader variant="inline" />
              </span>
            )}
          </div>
        )}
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
              ? 'Tes balades au soleil'
              : 'Balades calmes (sans soleil)'
            : hasDirectSun
              ? 'Tes trajets au soleil'
              : 'Trajets calmes (sans soleil)'}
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
            walkDisabledReason={walkDisabledReason}
            variant="stack"
            onSelect={() => onSelectLoop(loop.id)}
            onStartWalk={() => onStartWalk(loop)}
          />
        ))}
      </div>
    </section>
  );
}
