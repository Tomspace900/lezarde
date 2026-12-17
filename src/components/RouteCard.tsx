import { DownloadSimple, NavigationArrow, Sun } from '@phosphor-icons/react';
import type { RouteLoop } from '../../shared/types';
import { downloadLoopGpx } from '../lib/gpx';
import { GoogleMapsPin, StopIcon, WeatherIcon } from './Icons';

interface RouteCardProps {
  loop: RouteLoop;
  isSelected: boolean;
  isDay: boolean;
  canStartWalk: boolean;
  walkDisabledReason?: string;
  variant?: 'stack' | 'carousel';
  onSelect: () => void;
  onStartWalk: () => void;
}

function normalizeLabel(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function RouteCard({
  loop,
  isSelected,
  isDay,
  canStartWalk,
  walkDisabledReason,
  variant = 'stack',
  onSelect,
  onStartWalk,
}: RouteCardProps) {
  const isCarousel = variant === 'carousel';
  const showDetails = isCarousel || isSelected;

  const km = (loop.distanceMeters / 1000).toFixed(1).replace('.', ',');
  const sky = loop.skyCondition ?? (isDay ? 'sunny' : 'night');
  const hasDirectSun = loop.hasDirectSun && (sky === 'sunny' || sky === 'partly-cloudy');

  const statusBadgeText =
    sky === 'sunny'
      ? `${loop.sunPct}%`
      : sky === 'partly-cloudy'
        ? `~${loop.sunPct}%`
        : sky === 'rain'
          ? 'Pluie'
          : sky === 'overcast'
            ? 'Couvert'
            : 'Nuit';

  const subtleNote =
    sky === 'rain'
      ? 'Pluie à cette heure — parcours calme (0% soleil)'
      : sky === 'overcast'
        ? 'Ciel couvert — parcours agréable sans soleil direct'
        : null;

  const titleNorm = normalizeLabel(loop.title);
  const stopNorm = loop.stop ? normalizeLabel(loop.stop.name) : '';
  const maxSpots = isCarousel ? (loop.stop ? 1 : 2) : loop.stop ? 2 : 3;
  const visibleSpots = showDetails
    ? loop.spots
        .filter((sp) => {
          const spNorm = normalizeLabel(sp.name);
          if (!spNorm) return false;
          if (stopNorm && (spNorm === stopNorm || stopNorm.includes(spNorm) || spNorm.includes(stopNorm))) {
            return false;
          }
          if (titleNorm.includes(spNorm)) return false;
          return true;
        })
        .slice(0, maxSpots)
    : [];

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
      className={`flex cursor-pointer flex-col rounded-2xl border transition focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-[#E8921A] ${
        isCarousel
          ? isSelected
            ? hasDirectSun
              ? 'gap-2 border-[#E8921A] bg-[#FAF6EE]/98 p-3 shadow-xl ring-1 ring-[#FBBF24]/50 backdrop-blur-xl'
              : 'gap-2 border-[#4A5D73] bg-[#FAF6EE]/98 p-3 shadow-xl ring-1 ring-[#4A5D73]/30 backdrop-blur-xl'
            : 'gap-2 border-[#1F1B16]/12 bg-[#FAF6EE]/92 p-3 shadow-lg backdrop-blur-xl'
          : isSelected
            ? hasDirectSun
              ? 'gap-2 border-[#E8921A] bg-white p-3 shadow-md ring-2 ring-[#FBBF24]/35'
              : 'gap-2 border-[#4A5D73] bg-white p-3 shadow-md ring-2 ring-[#4A5D73]/25'
            : hasDirectSun
              ? 'gap-1.5 border-[#1F1B16]/10 bg-white/90 px-3 py-2 hover:border-[#E8921A]/60'
              : 'gap-1.5 border-[#1F1B16]/10 bg-white/90 px-3 py-2 hover:border-[#4A5D73]/60'
      }`}
    >
      {/* Header Row: Badge + Title + Sun Score Pill */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          {loop.badge && (
            <span
              className={`mb-0.5 inline-block text-[10px] font-bold tracking-wide uppercase ${
                hasDirectSun ? 'text-[#E8921A]' : 'text-[#4A5D73]'
              }`}
            >
              {loop.badge}
            </span>
          )}
          <h3 className="font-display truncate text-[15px] font-semibold leading-snug tracking-[-0.01em] text-[#1F1B16]">
            {loop.title}
          </h3>
        </div>
        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded-full font-bold tabular-nums ${
            showDetails ? 'px-2.5 py-0.5 text-[14px]' : 'px-2.5 py-0.5 text-[13px]'
          } ${hasDirectSun ? 'bg-[#FEF3C7] text-[#9A5508]' : 'bg-[#4A5D73]/15 text-[#4A5D73]'}`}
        >
          <WeatherIcon skyCondition={sky} size={15} />
          <span>{statusBadgeText}</span>
        </span>
      </div>

      {/* Metrics Line */}
      <p className="flex flex-wrap items-center gap-x-1.5 text-xs tabular-nums text-[#5C544B]">
        <span>{loop.durationMin} min</span>
        <span aria-hidden="true">·</span>
        <span>{km} km</span>
        <span aria-hidden="true">·</span>
        <span className="font-semibold text-[#4D7C5F]">{loop.pleasantPct}% calme</span>
      </p>

      {/* Sun Bar or Subtle Rainy/Overcast Note */}
      {hasDirectSun ? (
        <div
          className={`${showDetails ? 'h-1.5' : 'h-1'} w-full overflow-hidden rounded-full bg-[#4A5D73]/20`}
          aria-hidden="true"
        >
          <div
            className="h-full rounded-full bg-gradient-to-r from-[#E8921A] to-[#FBBF24]"
            style={{ width: `${loop.sunPct}%` }}
          />
        </div>
      ) : (
        showDetails && subtleNote && <p className="truncate text-[11px] font-medium text-[#4A5D73]">{subtleNote}</p>
      )}

      {/* Stop & Spots Chips */}
      {showDetails && (loop.stop || visibleSpots.length > 0) && (
        <div className={`flex gap-1 ${isCarousel ? 'no-scrollbar overflow-x-auto' : 'flex-wrap'}`}>
          {loop.stop && (
            <span
              className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap ${
                loop.stop.category === 'park'
                  ? 'bg-[#4D7C5F]/15 text-[#2F523D]'
                  : hasDirectSun
                    ? 'bg-[#FEF3C7] text-[#854D0E]'
                    : 'bg-[#4A5D73]/12 text-[#334155]'
              }`}
            >
              <StopIcon category={loop.stop.category} size={13} />
              <span>
                {loop.stop.name}
                {loop.stop.outdoor && loop.stop.category !== 'park' && sky !== 'rain' ? ' · Terrasse' : ''}
                {hasDirectSun ? ` · ${loop.stop.sunPct}%` : ''}
              </span>
              {hasDirectSun && (
                <Sun weight="fill" size={11} className="shrink-0 text-[#E8921A]" aria-hidden="true" />
              )}
            </span>
          )}
          {visibleSpots.map((sp) => (
            <span
              key={sp.name}
              className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${
                sp.type === 'park' ? 'bg-[#4D7C5F]/12 text-[#355A44]' : 'bg-[#F3ECE0] text-[#5C544B]'
              }`}
            >
              <span>
                {sp.name}
                {hasDirectSun ? ` · ${sp.sunPct}%` : ''}
              </span>
              {hasDirectSun && (
                <Sun weight="fill" size={11} className="shrink-0 text-[#E8921A]" aria-hidden="true" />
              )}
            </span>
          ))}
        </div>
      )}

      {/* Action Buttons Row */}
      {showDetails && (
        <div className="mt-0.5 flex items-center gap-1.5">
          <button
            type="button"
            disabled={!canStartWalk}
            title={!canStartWalk ? walkDisabledReason : undefined}
            aria-label={
              !canStartWalk && walkDisabledReason
                ? `${hasDirectSun ? 'Partir lézarder' : 'Partir marcher'} — ${walkDisabledReason}`
                : undefined
            }
            onClick={(e) => {
              e.stopPropagation();
              if (!canStartWalk) return;
              onStartWalk();
            }}
            className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl px-3.5 text-[13px] font-bold transition ${
              isCarousel ? 'min-h-10' : 'min-h-11'
            } ${
              canStartWalk
                ? 'cursor-pointer bg-[#1F1B16] text-[#FAF6EE] hover:bg-[#332C24]'
                : 'cursor-not-allowed border border-[#1F1B16]/10 bg-[#EAE0CF]/75 text-[#5C544B]/65'
            }`}
          >
            <NavigationArrow
              weight="duotone"
              size={16}
              className={
                !canStartWalk
                  ? 'shrink-0 text-[#5C544B]/55'
                  : hasDirectSun
                    ? 'shrink-0 text-[#FBBF24]'
                    : 'shrink-0 text-[#94A3B8]'
              }
              aria-hidden="true"
            />
            {hasDirectSun ? 'Partir lézarder' : 'Partir marcher'}
          </button>

          <a
            href={loop.gmapsUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-[#DCD0BC] bg-white px-3 text-xs font-semibold text-[#1F1B16] transition hover:bg-[#F3ECE0] ${
              isCarousel ? 'min-h-10' : 'min-h-11'
            }`}
          >
            <GoogleMapsPin className="h-4 w-auto shrink-0" />
            Maps
          </a>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              downloadLoopGpx(loop);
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
