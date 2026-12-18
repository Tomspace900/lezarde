import { Popover } from '@base-ui/react/popover';
import {
  CaretDown,
  Compass,
  DownloadSimple,
  Footprints,
  NavigationArrow,
  Sun,
  Tree,
  Waves,
  Wind,
} from '@phosphor-icons/react';
import type { RouteLoop } from '../../shared/types';
import { downloadLoopGpx } from '../lib/gpx';
import { GoogleMapsPin, StopIcon, WeatherIcon } from './Icons';

interface RouteCardProps {
  loop: RouteLoop;
  isSelected: boolean;
  isDay: boolean;
  canStartWalk: boolean;
  needsGps?: boolean;
  walkDisabledReason?: string;
  variant?: 'stack' | 'carousel';
  onSelect: () => void;
  onStartWalk: () => void;
  onRequestGps?: () => void;
  onWalkBlocked?: (reason: string) => void;
}

function detectIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

export function RouteCard({
  loop,
  isSelected,
  isDay,
  canStartWalk,
  needsGps = false,
  walkDisabledReason,
  variant = 'stack',
  onSelect,
  onStartWalk,
  onRequestGps,
  onWalkBlocked,
}: RouteCardProps) {
  const isCarousel = variant === 'carousel';
  const showDetails = isCarousel || isSelected;
  const isIos = detectIosDevice();

  const km = (loop.distanceMeters / 1000).toFixed(1).replace('.', ',');
  const sky = loop.skyCondition ?? (isDay ? 'sunny' : 'night');
  const hasDirectSun = loop.hasDirectSun && (sky === 'sunny' || sky === 'partly-cloudy');
  const isShadeMode = hasDirectSun && loop.effectivePreference === 'shade';
  const displayPct = isShadeMode ? Math.max(0, 100 - loop.sunPct) : loop.sunPct;

  const statusBadgeText =
    sky === 'sunny'
      ? `${displayPct}%`
      : sky === 'partly-cloudy'
        ? `~${displayPct}%`
        : null;

  const greenPct = Math.max(0, Math.min(100, loop.greenPct ?? 0));
  const waterfrontPct = Math.max(0, Math.min(100, loop.waterfrontPct ?? 0));
  const sunOutGreenPct = hasDirectSun
    ? Math.max(0, Math.min(100 - greenPct, loop.sunOutsideGreenPct ?? Math.max(0, loop.sunPct - greenPct)))
    : 0;
  const shadeOutGreenPct = Math.max(0, 100 - greenPct - sunOutGreenPct);
  const pedestrianPct = Math.max(0, Math.min(100, loop.pedestrianPct ?? 0));
  const pedOutGreenPct = Math.max(
    0,
    Math.min(100 - greenPct, loop.pedestrianOutsideGreenPct ?? Math.max(0, pedestrianPct - greenPct))
  );
  const showPedestrianInBadge = !statusBadgeText && greenPct < 8;
  const showBottomBar = hasDirectSun || greenPct >= 5 || pedOutGreenPct > 0;

  const badgeToneClass = (() => {
    const b = (loop.badge ?? '').toLowerCase();
    if (!b) return 'text-[#4A5D73]';
    if (b.includes('parc') || b.includes('nature') || b.includes('ombre') || b.includes('fraîcheur')) {
      return 'text-[#4D7C5F]';
    }
    if (
      b.includes('eau') ||
      b.includes('vent') ||
      b.includes('direct') ||
      b.includes('piéton') ||
      b.includes('variante') ||
      !hasDirectSun
    ) {
      return 'text-[#4A5D73]';
    }
    return 'text-[#B8680A]';
  })();

  const showWindChip = showDetails && Boolean(loop.shelteredFromWind) && loop.badge !== 'Abrité du vent';

  return (
    <article
      aria-label={`${loop.title}, ${loop.durationMin} minutes`}
      aria-current={isSelected ? 'true' : undefined}
      tabIndex={!showDetails ? 0 : undefined}
      role={!showDetails ? 'button' : undefined}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('a, button')) return;
        onSelect();
      }}
      onKeyDown={(e) => {
        if (!showDetails && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          onSelect();
        }
      }}
      className={`relative flex cursor-pointer flex-col overflow-hidden rounded-2xl border transition focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-[#E8921A] ${
        isCarousel
          ? isSelected
            ? isShadeMode
              ? 'gap-1.5 border-[#4D7C5F] bg-[#FAF6EE]/98 px-2.5 pt-2.5 pb-3.5 shadow-xl ring-1 ring-[#4D7C5F]/35 backdrop-blur-xl'
              : hasDirectSun
                ? 'gap-1.5 border-[#E8921A] bg-[#FAF6EE]/98 px-2.5 pt-2.5 pb-3.5 shadow-xl ring-1 ring-[#FBBF24]/50 backdrop-blur-xl'
                : 'gap-1.5 border-[#4A5D73] bg-[#FAF6EE]/98 px-2.5 pt-2.5 pb-3.5 shadow-xl ring-1 ring-[#4A5D73]/30 backdrop-blur-xl'
            : 'gap-1.5 border-[#1F1B16]/12 bg-[#FAF6EE]/92 px-2.5 pt-2.5 pb-3 shadow-lg backdrop-blur-xl'
          : isSelected
            ? isShadeMode
              ? 'gap-1.5 border-[#4D7C5F] bg-white px-3 pt-3 pb-3.5 shadow-md ring-2 ring-[#4D7C5F]/25'
              : hasDirectSun
                ? 'gap-1.5 border-[#E8921A] bg-white px-3 pt-3 pb-3.5 shadow-md ring-2 ring-[#FBBF24]/35'
                : 'gap-1.5 border-[#4A5D73] bg-white px-3 pt-3 pb-3.5 shadow-md ring-2 ring-[#4A5D73]/25'
            : isShadeMode
              ? 'gap-1 border-[#1F1B16]/10 bg-white/90 px-3 py-2.5 hover:border-[#4D7C5F]/60'
              : hasDirectSun
                ? 'gap-1 border-[#1F1B16]/10 bg-white/90 px-3 py-2.5 hover:border-[#E8921A]/60'
                : 'gap-1 border-[#1F1B16]/10 bg-white/90 px-3 py-2.5 hover:border-[#4A5D73]/60'
      }`}
    >
      {/* Header Row: Badge + Title + Sun/Green Score Pill */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          {loop.badge && (
            <span className={`mb-0.5 inline-block text-[10px] font-bold tracking-wide uppercase ${badgeToneClass}`}>
              {loop.badge}
            </span>
          )}
          <h3 className="font-display truncate text-[15px] font-semibold leading-snug tracking-[-0.01em] text-[#1F1B16]">
            {loop.title}
          </h3>
        </div>
        {statusBadgeText ? (
          <span
            title={isShadeMode ? 'Part estimée du trajet à l’ombre / au frais' : 'Part estimée du trajet au soleil'}
            className={`inline-flex shrink-0 items-center gap-1 rounded-full font-bold tabular-nums ${
              showDetails ? 'px-2.5 py-0.5 text-[14px]' : 'px-2.5 py-0.5 text-[13px]'
            } ${
              isShadeMode ? 'bg-[#4D7C5F]/15 text-[#2F523D]' : 'bg-[#FEF3C7] text-[#9A5508]'
            }`}
          >
            {isShadeMode ? (
              <Tree weight="duotone" size={15} className="shrink-0 text-[#4D7C5F]" aria-hidden="true" />
            ) : (
              <WeatherIcon skyCondition={sky} size={15} />
            )}
            <span>{statusBadgeText}</span>
          </span>
        ) : greenPct >= 8 ? (
          <span
            title="Part du parcours dans des parcs, jardins ou bois"
            className={`inline-flex shrink-0 items-center gap-1 rounded-full bg-[#4D7C5F]/15 font-bold tabular-nums text-[#2F523D] ${
              showDetails ? 'px-2.5 py-0.5 text-[13px]' : 'px-2 py-0.5 text-[12px]'
            }`}
          >
            <Tree weight="duotone" size={14} className="shrink-0 text-[#4D7C5F]" aria-hidden="true" />
            <span>{greenPct}%</span>
          </span>
        ) : (
          <span
            title="Part du trajet sur rues piétonnes, allées et sentiers"
            className={`inline-flex shrink-0 items-center gap-1 rounded-full bg-[#4A5D73]/12 font-bold tabular-nums text-[#334155] ${
              showDetails ? 'px-2.5 py-0.5 text-[12.5px]' : 'px-2 py-0.5 text-[11.5px]'
            }`}
          >
            <Footprints weight="duotone" size={13} className="shrink-0 text-[#4A5D73]" aria-hidden="true" />
            <span>{pedestrianPct}% piéton</span>
          </span>
        )}
      </div>

      {/* Single-line Metrics */}
      <p className="flex items-center gap-x-1.5 overflow-hidden whitespace-nowrap text-xs tabular-nums text-[#5C544B]">
        <span>{loop.durationMin} min</span>
        <span aria-hidden="true">·</span>
        <span>{km} km</span>
        {loop.elevationGainM !== undefined && loop.elevationGainM >= 15 && (
          <>
            <span aria-hidden="true">·</span>
            <span title="Dénivelé positif cumulé" className="font-medium text-[#5C544B]">
              D+ {loop.elevationGainM} m
            </span>
          </>
        )}
        {!showPedestrianInBadge && (
          <>
            <span aria-hidden="true">·</span>
            <span
              title="Part du trajet sur rues piétonnes, allées et sentiers"
              className="font-medium text-[#5C544B]"
            >
              {pedestrianPct}% piéton
            </span>
          </>
        )}
        {hasDirectSun && greenPct >= 8 && (
          <>
            <span aria-hidden="true">·</span>
            <span
              title="Part du parcours dans des parcs, jardins ou bois"
              className="inline-flex items-center gap-0.5 font-semibold text-[#4D7C5F]"
            >
              <Tree weight="duotone" size={13} className="shrink-0" aria-hidden="true" />
              {greenPct}% vert
            </span>
          </>
        )}
        {waterfrontPct >= 15 && (
          <>
            <span aria-hidden="true">·</span>
            <span
              title="Part du parcours en bord d’eau"
              className="inline-flex items-center gap-0.5 font-semibold text-[#3B6B8C]"
            >
              <Waves weight="duotone" size={13} className="shrink-0" aria-hidden="true" />
              {waterfrontPct}% eau
            </span>
          </>
        )}
      </p>

      {/* Stop & Wind Shelter Chips (spots live on the 3D map) */}
      {showDetails && (loop.stop || showWindChip) && (
        <div className={`flex gap-1 ${isCarousel ? 'no-scrollbar overflow-x-auto' : 'flex-wrap'}`}>
          {showWindChip && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#4A5D73]/12 px-2 py-0.5 text-[11px] font-medium whitespace-nowrap text-[#334155]">
              <Wind weight="bold" size={11} className="shrink-0 text-[#4A5D73]" aria-hidden="true" />
              Abrité du vent
            </span>
          )}
          {loop.stop && (
            <span
              className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap ${
                loop.stop.category === 'park' || isShadeMode
                  ? 'bg-[#4D7C5F]/15 text-[#2F523D]'
                  : hasDirectSun
                    ? 'bg-[#FEF3C7] text-[#854D0E]'
                    : 'bg-[#4A5D73]/12 text-[#334155]'
              }`}
            >
              <StopIcon category={loop.stop.category} size={13} />
              <span className="max-w-[130px] truncate">{loop.stop.name}</span>
              {loop.stop.outdoor && loop.stop.category !== 'park' && sky !== 'rain' && (
                <span>· Terrasse</span>
              )}
              {hasDirectSun && (
                <span>
                  · {isShadeMode ? `${Math.max(0, 100 - loop.stop.sunPct)}%` : `${loop.stop.sunPct}%`}
                </span>
              )}
              {loop.stop.openStatus === 'open' && (
                <span className="inline-flex items-center gap-1 text-[10px] font-bold text-[#2F523D]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#4D7C5F]" aria-hidden="true" />
                  Ouvert
                </span>
              )}
              {hasDirectSun && (
                isShadeMode ? (
                  <Tree weight="fill" size={11} className="shrink-0 text-[#4D7C5F]" aria-hidden="true" />
                ) : (
                  <Sun weight="fill" size={11} className="shrink-0 text-[#E8921A]" aria-hidden="true" />
                )
              )}
            </span>
          )}
        </div>
      )}

      {/* Bottom-Edge 3-Color Composition Bar */}
      {showBottomBar && (
        <div
          className={`absolute inset-x-0 bottom-0 flex ${isSelected ? 'h-[6px]' : 'h-[4px]'} ${
            isShadeMode ? 'bg-[#E8921A]/22' : 'bg-[#4A5D73]/22'
          }`}
          aria-hidden="true"
        >
          {hasDirectSun ? (
            isShadeMode ? (
              <>
                {greenPct > 0 && (
                  <div className="h-full bg-[#4D7C5F]" style={{ width: `${greenPct}%` }} />
                )}
                {shadeOutGreenPct > 0 && (
                  <div className="h-full bg-[#4A5D73]" style={{ width: `${shadeOutGreenPct}%` }} />
                )}
              </>
            ) : (
              <>
                {sunOutGreenPct > 0 && (
                  <div
                    className="h-full bg-gradient-to-r from-[#E8921A] to-[#FBBF24]"
                    style={{ width: `${sunOutGreenPct}%` }}
                  />
                )}
                {greenPct > 0 && (
                  <div className="h-full bg-[#4D7C5F]" style={{ width: `${greenPct}%` }} />
                )}
              </>
            )
          ) : (
            <>
              {greenPct > 0 && (
                <div className="h-full bg-[#4D7C5F]" style={{ width: `${greenPct}%` }} />
              )}
              {pedOutGreenPct > 0 && (
                <div
                  className="h-full bg-[#4A5D73]/75"
                  style={{ width: `${pedOutGreenPct}%` }}
                />
              )}
            </>
          )}
        </div>
      )}

      {/* Action Buttons Row */}
      {showDetails && (
        <div className="mt-0.5 flex items-center gap-1.5">
          <button
            type="button"
            title={!canStartWalk ? walkDisabledReason : undefined}
            aria-label={
              !canStartWalk && walkDisabledReason
                ? `${isShadeMode ? 'Partir au frais' : hasDirectSun ? 'Partir lézarder' : 'Partir marcher'} — ${walkDisabledReason}`
                : undefined
            }
            onClick={(e) => {
              e.stopPropagation();
              if (canStartWalk) {
                onStartWalk();
              } else if (needsGps && onRequestGps) {
                onRequestGps();
              } else if (walkDisabledReason && onWalkBlocked) {
                onWalkBlocked(walkDisabledReason);
              }
            }}
            className={`inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[#1F1B16] px-3.5 text-[13px] font-bold text-[#FAF6EE] transition hover:bg-[#332C24] ${
              isCarousel ? 'min-h-10' : 'min-h-11'
            }`}
          >
            <NavigationArrow
              weight="duotone"
              size={16}
              className="shrink-0 text-[#FAF6EE]"
              aria-hidden="true"
            />
            {isShadeMode ? 'Partir au frais' : hasDirectSun ? 'Partir lézarder' : 'Partir marcher'}
          </button>

          {isIos && loop.appleMapsUrl ? (
            <Popover.Root>
              <Popover.Trigger
                onClick={(e) => e.stopPropagation()}
                aria-label={`Ouvrir ${loop.title} dans Plans ou Google Maps`}
                className={`inline-flex shrink-0 cursor-pointer items-center justify-center gap-1 rounded-xl border border-[#DCD0BC] bg-white px-2.5 text-xs font-semibold text-[#1F1B16] transition hover:bg-[#F3ECE0] ${
                  isCarousel ? 'min-h-10' : 'min-h-11'
                }`}
              >
                <Compass weight="duotone" size={16} className="shrink-0 text-[#1F1B16]" aria-hidden="true" />
                <span>Plans</span>
                <CaretDown weight="bold" size={11} className="shrink-0 opacity-60" aria-hidden="true" />
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner side="top" align="end" sideOffset={6} className="z-50">
                  <Popover.Popup
                    onClick={(e) => e.stopPropagation()}
                    className="flex min-w-[168px] flex-col gap-1 rounded-xl border border-[#1F1B16]/12 bg-[#FAF6EE]/98 p-1.5 shadow-xl backdrop-blur-xl outline-none"
                  >
                    <a
                      href={loop.appleMapsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-9 items-center gap-2 rounded-lg px-2.5 text-xs font-semibold text-[#1F1B16] transition hover:bg-[#EAE0CF]/70"
                    >
                      <Compass weight="duotone" size={15} className="shrink-0 text-[#2563EB]" aria-hidden="true" />
                      Apple Plans
                    </a>
                    <a
                      href={loop.gmapsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-9 items-center gap-2 rounded-lg px-2.5 text-xs font-semibold text-[#1F1B16] transition hover:bg-[#EAE0CF]/70"
                    >
                      <GoogleMapsPin className="h-4 w-auto shrink-0" />
                      Google Maps
                    </a>
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          ) : (
            <a
              href={loop.gmapsUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-[#DCD0BC] bg-white px-2.5 text-xs font-semibold text-[#1F1B16] transition hover:bg-[#F3ECE0] ${
                isCarousel ? 'min-h-10' : 'min-h-11'
              }`}
            >
              <GoogleMapsPin className="h-4 w-auto shrink-0" />
              Maps
            </a>
          )}

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void downloadLoopGpx(loop);
            }}
            aria-label={`Télécharger le tracé GPX de ${loop.title}`}
            title="Télécharger le tracé GPX"
            className={`inline-flex shrink-0 cursor-pointer items-center justify-center rounded-xl border border-[#DCD0BC] bg-white text-[#1F1B16] transition hover:bg-[#F3ECE0] ${
              isCarousel ? 'h-10 w-10' : 'h-11 w-11'
            }`}
          >
            <DownloadSimple weight="bold" size={16} aria-hidden="true" />
          </button>
        </div>
      )}
    </article>
  );
}
