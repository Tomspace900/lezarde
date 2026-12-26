import { Popover } from '@base-ui/react/popover';
import {
  CaretDown,
  Compass,
  DownloadSimple,
  NavigationArrow,
  Play,
  Stop,
  Sun,
  Tree,
  Waves,
  Wind,
} from '@phosphor-icons/react';
import type { RouteLoop } from '../../shared/types';
import { downloadLoopGpx } from '../lib/gpx';
import { GoogleMapsPin, StopIcon, WeatherIcon } from './Icons';
import { formatDuration } from '../lib/duration';

interface RouteCardProps {
  loop: RouteLoop;
  isSelected: boolean;
  isDay: boolean;
  canStartWalk: boolean;
  needsGps?: boolean;
  walkDisabledReason?: string;
  isPreviewing?: boolean;
  variant?: 'stack' | 'carousel';
  onSelect: () => void;
  onStartWalk: () => void;
  onTogglePreview?: () => void;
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
  isPreviewing = false,
  variant = 'stack',
  onSelect,
  onStartWalk,
  onTogglePreview,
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
  const showBottomBar = hasDirectSun || greenPct >= 8;

  const badgeToneClass = (() => {
    const b = (loop.badge ?? '').toLowerCase();
    if (!b) return 'text-[#4A5D73]';
    if (
      b.includes('parc') ||
      b.includes('bois') ||
      b.includes('nature') ||
      b.includes('ombre') ||
      b.includes('fraîcheur') ||
      b.includes('plein air') ||
      (b.includes('avec arrêt') && (isShadeMode || loop.stop?.category === 'park'))
    ) {
      return 'text-[#4D7C5F]';
    }
    if (
      hasDirectSun &&
      (b.includes('soleil') ||
        b.includes('éclaircies') ||
        (b.includes('avec arrêt') && !isShadeMode && loop.stop?.category !== 'park'))
    ) {
      return 'text-[#B8680A]';
    }
    return 'text-[#4A5D73]';
  })();

  const showWindChip =
    showDetails &&
    Boolean(loop.shelteredFromWind) &&
    loop.badge !== 'Abrité du vent' &&
    loop.badge !== 'Abrité';

  return (
    <article
      aria-label={`${loop.title}, ${formatDuration(loop.durationMin)}`}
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
          <h3 className="font-display line-clamp-2 text-[15px] font-semibold leading-snug tracking-[-0.01em] text-[#1F1B16]">
            {loop.title}
          </h3>
        </div>
        {statusBadgeText ? (
          <span
            title={
              sky === 'partly-cloudy'
                ? isShadeMode
                  ? `${displayPct} % du parcours à l’ombre · éclaircies partielles`
                  : `${displayPct} % du parcours exposé au soleil · éclaircies partielles`
                : isShadeMode
                  ? 'Part estimée du trajet à l’ombre / au frais'
                  : 'Part estimée du trajet au soleil'
            }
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
        ) : null}
      </div>

      {/* Single-line Metrics */}
      <p className="flex items-center gap-x-1.5 overflow-hidden whitespace-nowrap text-xs tabular-nums text-[#5C544B]">
        <span>{formatDuration(loop.durationMin)}</span>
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

      {/* Bottom-Edge Single-Height Progress Bar (Sun vs Shade, or Park Green without direct sun) */}
      {showBottomBar && (
        <div
          className={`absolute inset-x-0 bottom-0 ${isSelected ? 'h-[7px]' : 'h-[5px]'} ${
            hasDirectSun
              ? isShadeMode
                ? 'bg-[#E8921A]/22'
                : 'bg-[#4A5D73]/22'
              : 'bg-[#4A5D73]/18'
          }`}
          aria-hidden="true"
        >
          <div
            className={`h-full ${
              hasDirectSun
                ? isShadeMode
                  ? 'bg-[#4A5D73]'
                  : 'bg-gradient-to-r from-[#E8921A] to-[#FBBF24]'
                : 'bg-[#4D7C5F]'
            }`}
            style={{ width: `${hasDirectSun ? displayPct : greenPct}%` }}
          />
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

          {onTogglePreview && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onTogglePreview();
              }}
              aria-label={isPreviewing ? 'Arrêter la lecture' : `Voir la balade : ${loop.title}`}
              aria-pressed={isPreviewing}
              title={isPreviewing ? 'Arrêter' : 'Voir la balade'}
              className={`inline-flex shrink-0 cursor-pointer items-center justify-center rounded-xl border transition ${
                isCarousel ? 'h-10 w-10' : 'h-11 w-11'
              } ${
                isPreviewing
                  ? 'border-[#E8921A] bg-[#FEF3C7] text-[#9A5508] hover:bg-[#FDE68A]'
                  : 'border-[#DCD0BC] bg-white text-[#1F1B16] hover:bg-[#F3ECE0]'
              }`}
            >
              {isPreviewing ? (
                <Stop weight="fill" size={16} aria-hidden="true" />
              ) : (
                <Play weight="fill" size={16} aria-hidden="true" />
              )}
            </button>
          )}

          <Popover.Root>
            <Popover.Trigger
              onClick={(e) => e.stopPropagation()}
              aria-label={`Ouvrir ou exporter ${loop.title}`}
              className={`inline-flex shrink-0 cursor-pointer items-center justify-center gap-1 rounded-xl border border-[#DCD0BC] bg-white px-2.5 text-xs font-semibold text-[#1F1B16] transition hover:bg-[#F3ECE0] ${
                isCarousel ? 'min-h-10' : 'min-h-11'
              }`}
            >
              {isIos && loop.appleMapsUrl ? (
                <>
                  <Compass weight="duotone" size={16} className="shrink-0 text-[#1F1B16]" aria-hidden="true" />
                  <span>Plans</span>
                </>
              ) : (
                <>
                  <GoogleMapsPin className="h-4 w-auto shrink-0" />
                  <span>Maps</span>
                </>
              )}
              <CaretDown weight="bold" size={11} className="shrink-0 opacity-60" aria-hidden="true" />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner side="top" align="end" sideOffset={6} className="z-50">
                <Popover.Popup
                  onClick={(e) => e.stopPropagation()}
                  className="flex min-w-[178px] flex-col gap-1 rounded-xl border border-[#1F1B16]/12 bg-[#FAF6EE]/98 p-1.5 shadow-xl backdrop-blur-xl outline-none"
                >
                  {isIos && loop.appleMapsUrl && (
                    <a
                      href={loop.appleMapsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-9 items-center gap-2 rounded-lg px-2.5 text-xs font-semibold text-[#1F1B16] transition hover:bg-[#EAE0CF]/70"
                    >
                      <Compass weight="duotone" size={15} className="shrink-0 text-[#2563EB]" aria-hidden="true" />
                      Apple Plans
                    </a>
                  )}
                  <a
                    href={loop.gmapsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-9 items-center gap-2 rounded-lg px-2.5 text-xs font-semibold text-[#1F1B16] transition hover:bg-[#EAE0CF]/70"
                  >
                    <GoogleMapsPin className="h-4 w-auto shrink-0" />
                    Google Maps
                  </a>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void downloadLoopGpx(loop);
                    }}
                    className="inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-xs font-semibold text-[#1F1B16] transition hover:bg-[#EAE0CF]/70"
                  >
                    <DownloadSimple weight="bold" size={15} className="shrink-0 text-[#5C544B]" aria-hidden="true" />
                    Télécharger GPX
                  </button>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        </div>
      )}
    </article>
  );
}
