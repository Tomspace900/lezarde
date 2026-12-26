import { Compass, NavigationArrow, Signpost, Sun, Tree } from '@phosphor-icons/react';
import type { RouteLoop } from '../../shared/types';
import type { WalkFollowMode } from '../lib/walkCameraController';
import { WeatherIcon } from './Icons';

interface WalkHudProps {
  loop: RouteLoop;
  gpsStatus: string;
  metricsText: string;
  nextCueText?: string | null;
  sunnySideLabel?: string | null;
  followGps: boolean;
  followMode?: WalkFollowMode;
  onFollow: () => void;
  onStop: () => void;
}

export function WalkHud({
  loop,
  gpsStatus,
  metricsText,
  nextCueText,
  sunnySideLabel,
  followGps,
  followMode = 'chase',
  onFollow,
  onStop,
}: WalkHudProps) {
  const isShadeMode = loop.effectivePreference === 'shade';
  const isWarningStatus = /refusé|faible|du tracé/i.test(gpsStatus);
  const dotClass = isWarningStatus
    ? 'bg-[#F87171] ring-[#F87171]/25'
    : !loop.hasDirectSun
      ? 'bg-[#94A3B8] ring-[#94A3B8]/25'
      : isShadeMode
        ? 'bg-[#6EE7B7] ring-[#6EE7B7]/25'
        : 'bg-[#FBBF24] ring-[#FBBF24]/25';

  return (
    <section
      aria-label="Balade en direct"
      className="absolute bottom-[max(18px,env(safe-area-inset-bottom))] left-1/2 z-20 w-[min(calc(100dvw-max(24px,env(safe-area-inset-left)+env(safe-area-inset-right))),440px)] -translate-x-1/2 rounded-3xl bg-[#1F1B16]/95 px-4 py-3 text-[#FAF6EE] shadow-2xl backdrop-blur-md select-none"
    >
      {/* Row 1: Live status + compact action buttons */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`h-2 w-2 shrink-0 rounded-full ring-4 ${dotClass}`} aria-hidden="true" />
          <span className="truncate text-[11px] font-semibold tracking-wider text-[#FEF3C7] uppercase">
            {gpsStatus}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onFollow}
            aria-pressed={followGps}
            aria-label={
              !followGps
                ? 'Recentrer sur ma position'
                : followMode === 'north-up'
                  ? 'Suivi Nord actif — passer en suivi orienté'
                  : 'Suivi orienté actif — passer au Nord'
            }
            title={
              !followGps
                ? 'Recentrer sur ma position'
                : followMode === 'north-up'
                  ? 'Suivi Nord (toucher pour orienter)'
                  : 'Suivi orienté (toucher pour Nord)'
            }
            className={`inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border transition ${
              followGps
                ? 'border-[#E8921A] bg-[#E8921A] text-white'
                : 'border-white/20 bg-white/10 text-[#FAF6EE] hover:bg-white/20'
            }`}
          >
            {followGps && followMode === 'north-up' ? (
              <Compass weight="duotone" size={16} aria-hidden="true" />
            ) : (
              <NavigationArrow
                weight={followGps ? 'fill' : 'duotone'}
                size={16}
                aria-hidden="true"
              />
            )}
          </button>

          <button
            type="button"
            onClick={onStop}
            className="inline-flex min-h-9 cursor-pointer items-center justify-center rounded-full bg-[#FAF6EE] px-3.5 text-xs font-semibold text-[#1F1B16] transition hover:bg-white"
          >
            Terminer
          </button>
        </div>
      </div>

      {/* Row 2: Full-width title, metrics, and navigation cues */}
      <div className="mt-1.5 min-w-0">
        <h2 className="font-display truncate text-[16px] font-semibold text-white">{loop.title}</h2>
        <p className="mt-0.5 flex items-center gap-1.5 text-sm font-bold tabular-nums text-white">
          <WeatherIcon
            skyCondition={loop.skyCondition}
            size={15}
            className={
              !loop.hasDirectSun
                ? 'text-[#94A3B8]'
                : isShadeMode
                  ? 'text-[#6EE7B7]'
                  : 'text-[#FBBF24]'
            }
          />
          <span className="truncate">{metricsText}</span>
        </p>
        {(nextCueText || sunnySideLabel) && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {nextCueText && (
              <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-white/10 px-2.5 py-0.5 text-[11px] font-medium text-[#FAF6EE]">
                <Signpost
                  weight="duotone"
                  size={12}
                  className={`shrink-0 ${isShadeMode ? 'text-[#6EE7B7]' : 'text-[#FBBF24]'}`}
                  aria-hidden="true"
                />
                <span className="truncate">{nextCueText}</span>
              </span>
            )}
            {sunnySideLabel && (
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                  isShadeMode
                    ? 'bg-[#4D7C5F]/35 text-[#BBF7D0]'
                    : 'bg-[#E8921A]/25 text-[#FEF3C7]'
                }`}
              >
                {isShadeMode ? (
                  <Tree weight="duotone" size={12} className="shrink-0" aria-hidden="true" />
                ) : (
                  <Sun weight="fill" size={12} className="shrink-0 text-[#FBBF24]" aria-hidden="true" />
                )}
                <span>{sunnySideLabel}</span>
              </span>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
