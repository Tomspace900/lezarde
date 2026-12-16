import { NavigationArrow } from '@phosphor-icons/react';
import type { RouteLoop } from '../../shared/types';
import { WeatherIcon } from './Icons';

interface WalkHudProps {
  loop: RouteLoop;
  gpsStatus: string;
  metricsText: string;
  followGps: boolean;
  onFollow: () => void;
  onStop: () => void;
}

export function WalkHud({ loop, gpsStatus, metricsText, followGps, onFollow, onStop }: WalkHudProps) {
  return (
    <section
      aria-label="Balade en direct"
      className="absolute bottom-[max(18px,env(safe-area-inset-bottom))] left-1/2 z-20 w-[min(calc(100dvw-max(24px,env(safe-area-inset-left)+env(safe-area-inset-right))),440px)] -translate-x-1/2 rounded-3xl bg-[#1F1B16]/95 px-4 py-3.5 text-[#FAF6EE] shadow-2xl backdrop-blur-md select-none"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="mb-0.5 flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-[#FBBF24] ring-4 ring-[#FBBF24]/25" aria-hidden="true" />
            <span className="text-[11px] font-semibold tracking-wider text-[#FEF3C7] uppercase">{gpsStatus}</span>
          </div>
          <h2 className="font-display truncate text-[16px] font-semibold text-white">{loop.title}</h2>
          <p className="mt-0.5 flex items-center gap-1.5 text-sm font-bold tabular-nums text-white">
            <WeatherIcon
              skyCondition={loop.skyCondition}
              size={15}
              className={loop.hasDirectSun ? 'text-[#FBBF24]' : 'text-[#94A3B8]'}
            />
            <span className="truncate">{metricsText}</span>
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={onFollow}
            aria-pressed={followGps}
            aria-label="Recentrer sur ma position"
            className={`inline-flex h-10 w-10 cursor-pointer items-center justify-center rounded-full border transition ${
              followGps
                ? 'border-[#E8921A] bg-[#E8921A] text-white'
                : 'border-white/20 bg-white/10 text-[#FAF6EE] hover:bg-white/20'
            }`}
          >
            <NavigationArrow weight="duotone" size={17} aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={onStop}
            className="inline-flex min-h-10 cursor-pointer items-center justify-center rounded-full bg-[#FAF6EE] px-4 text-xs font-semibold text-[#1F1B16] transition hover:bg-white"
          >
            Terminer
          </button>
        </div>
      </div>
    </section>
  );
}
