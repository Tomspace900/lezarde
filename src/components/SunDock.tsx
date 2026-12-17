import { Slider } from '@base-ui/react/slider';
import { Check, CloudRain, Star } from '@phosphor-icons/react';
import type { SkyCondition, SunPosition, WeatherDay, WeatherHourSlot } from '../../shared/types';
import { compassDirectionLabel, formatMinutes } from '../lib/sun';
import { WeatherIcon } from './Icons';

interface SunDockProps {
  day: WeatherDay | undefined;
  minutesOfDay: number;
  sun: SunPosition;
  weatherSlot: WeatherHourSlot | undefined;
  skyCondition: SkyCondition;
  hasDirectSun: boolean;
  timezoneLabel?: string;
  onSelectMinutes: (mins: number, immediate?: boolean) => void;
  className?: string;
}

const TRACK_MIN = 540; // 9h00
const TRACK_MAX = 1140; // 19h00
const TRACK_SPAN = TRACK_MAX - TRACK_MIN; // 600 min (10 hours)
const TRACK_SEGMENT_HOURS = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18] as const;
const DISPLAY_HOURS = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19] as const;

function segmentColorClass(slot: WeatherHourSlot | undefined): string {
  if (!slot || slot.skyCondition === 'night') return 'bg-[#1E293B]/42';
  switch (slot.tier) {
    case 'recommended':
      return 'bg-[#E8921A]';
    case 'possible':
      return 'bg-[#FBBF24]';
    case 'least-bad':
      return 'bg-[#4A5D73]/55';
    case 'unfavorable':
    default:
      return 'bg-[#4A5D73]/20';
  }
}

export function SunDock({
  day,
  minutesOfDay,
  sun,
  weatherSlot,
  skyCondition,
  hasDirectSun,
  timezoneLabel,
  onSelectMinutes,
  className = '',
}: SunDockProps) {
  const selectedHour = Math.floor(minutesOfDay / 60);
  const clampedMinutes = Math.max(TRACK_MIN, Math.min(TRACK_MAX, minutesOfDay));

  const slotByHour = new Map<number, WeatherHourSlot>();
  if (day) {
    for (const h of day.hours) {
      slotByHour.set(h.hour, h);
    }
  }

  const bestWindow = day?.bestWindow ?? null;
  const inBestWindow = bestWindow
    ? selectedHour >= bestWindow.startHour && selectedHour <= Math.max(bestWindow.startHour, bestWindow.endHour - 1)
    : false;

  const leastBad = day?.leastBadSlot ?? null;
  const onLeastBad = leastBad ? selectedHour === leastBad.hour : false;

  const effectiveSky: SkyCondition = !sun.isDay ? 'night' : skyCondition;

  const weatherBadgeText =
    effectiveSky === 'night'
      ? 'Nuit'
      : effectiveSky === 'rain'
        ? `Pluie${weatherSlot ? ` · ${Math.round(weatherSlot.temp)}°` : ''}`
        : effectiveSky === 'overcast'
          ? `Couvert${weatherSlot ? ` · ${Math.round(weatherSlot.temp)}°` : ''}`
          : weatherSlot
            ? `${Math.round(weatherSlot.temp)}°`
            : `${Math.round(sun.altitudeDeg)}°`;

  const compassDir = compassDirectionLabel(sun.azimuthDeg);

  return (
    <section
      aria-label="Timeline soleil et météo"
      className={`flex flex-col gap-1.5 rounded-2xl border border-[#1F1B16]/10 bg-[#FAF6EE]/94 px-3 py-2 shadow-lg backdrop-blur-xl md:gap-2 md:px-3.5 md:py-2.5 ${className}`}
    >
      {/* Top Micro-Row */}
      <div className="flex items-center justify-between gap-2">
        {/* Left: Weather Icon + Time + Temperature/Condition Pill */}
        <div className="flex min-w-0 items-center gap-1.5">
          <WeatherIcon
            skyCondition={effectiveSky}
            weatherLabel={weatherSlot?.weatherLabel}
            size={20}
          />

          <span className="shrink-0 text-[13px] font-bold tabular-nums text-[#1F1B16]">
            {formatMinutes(minutesOfDay)}
          </span>

          {timezoneLabel && (
            <span
              title="Heure locale de la ville affichée"
              className="hidden shrink-0 text-[10px] font-semibold text-[#5C544B] sm:inline"
            >
              {timezoneLabel}
            </span>
          )}

          <span
            className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap ${
              hasDirectSun
                ? 'bg-[#FEF3C7] text-[#9A5508]'
                : 'bg-[#4A5D73]/12 text-[#334155]'
            }`}
          >
            <span className="tabular-nums">{weatherBadgeText}</span>
            {hasDirectSun && (
              <span className="hidden text-[#9A5508]/75 min-[360px]:inline">· {compassDir}</span>
            )}
          </span>
        </div>

        {/* Right: Compact Best-Window / Accalmie Status Pill */}
        <div className="shrink-0">
          {bestWindow ? (
            inBestWindow ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-[#4D7C5F]/25 bg-[#4D7C5F]/10 px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap text-[#2F523D]">
                <Check weight="bold" size={12} className="shrink-0" aria-hidden="true" />
                Meilleur moment
              </span>
            ) : (
              <button
                type="button"
                onClick={() => onSelectMinutes(bestWindow.startHour * 60 + 30, true)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[#E8921A] px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap text-white shadow-xs transition hover:bg-[#d17f11]"
              >
                <Star weight="fill" size={11} className="shrink-0" aria-hidden="true" />
                Meilleur : {bestWindow.startHour}h–{bestWindow.endHour}h
              </button>
            )
          ) : leastBad ? (
            onLeastBad ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-[#4A5D73]/25 bg-[#4A5D73]/12 px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap text-[#334155]">
                <Check weight="bold" size={12} className="shrink-0" aria-hidden="true" />
                Moins pire
              </span>
            ) : (
              <button
                type="button"
                onClick={() => onSelectMinutes(leastBad.hour * 60 + 15, true)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[#4A5D73]/30 bg-white/90 px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap text-[#334155] transition hover:border-[#4A5D73] hover:bg-white"
              >
                <CloudRain weight="duotone" size={13} className="shrink-0 text-[#4A5D73]" aria-hidden="true" />
                Accalmie : {leastBad.label}
              </button>
            )
          ) : null}
        </div>
      </div>

      {/* Unified Color-Coded Scrubbable Day Track */}
      <Slider.Root
        min={TRACK_MIN}
        max={TRACK_MAX}
        step={15}
        value={clampedMinutes}
        onValueChange={(val) => onSelectMinutes(Array.isArray(val) ? val[0] : val, false)}
        aria-label="Heure de la balade"
        className="relative flex w-full touch-none items-center py-1 select-none"
      >
        <Slider.Control className="flex w-full cursor-pointer items-center">
          <Slider.Track className="relative h-2.5 w-full rounded-full bg-[#EAE0CF]">
            {/* Segmented Sunshine Curve Bar */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex overflow-hidden rounded-full"
            >
              {TRACK_SEGMENT_HOURS.map((hour) => {
                const widthPct = (60 / TRACK_SPAN) * 100;
                const slot = slotByHour.get(hour);
                return (
                  <span
                    key={hour}
                    style={{ width: `${widthPct}%` }}
                    className={`h-full border-r border-[#FAF6EE]/65 last:border-r-0 ${segmentColorClass(slot)}`}
                  />
                );
              })}
            </div>

            <Slider.Thumb
              aria-label="Heure de la balade"
              aria-valuetext={formatMinutes(clampedMinutes)}
              className={`h-5 w-5 rounded-full border-[3px] border-white shadow-md ring-1 ring-[#1F1B16]/15 transition-transform hover:scale-110 active:scale-110 focus-visible:outline-3 focus-visible:outline-offset-2 ${
                hasDirectSun
                  ? 'bg-[#E8921A] focus-visible:outline-[#E8921A]'
                  : 'bg-[#4A5D73] focus-visible:outline-[#4A5D73]'
              }`}
            />
          </Slider.Track>
        </Slider.Control>
      </Slider.Root>

      {/* Clickable Hour Ticks Row */}
      <div
        className="grid grid-cols-11 gap-0.5"
        role="group"
        aria-label="Choisir une heure de la journée"
      >
        {DISPLAY_HOURS.map((hour) => {
          const slot = slotByHour.get(hour);
          const isSelected = selectedHour === hour;
          const isRecommended = slot?.tier === 'recommended';
          const isLeastBad = slot?.tier === 'least-bad';
          const isNoSun =
            !slot ||
            slot.skyCondition === 'rain' ||
            slot.skyCondition === 'overcast' ||
            slot.skyCondition === 'night';

          const ariaLabel = slot
            ? `${hour}h, ${slot.weatherLabel}, ${Math.round(slot.temp)} degrés${
                isRecommended ? ', meilleur créneau' : isLeastBad ? ', accalmie relative' : ''
              }`
            : `${hour}h, nuit`;

          return (
            <button
              key={hour}
              type="button"
              aria-pressed={isSelected}
              aria-label={ariaLabel}
              onClick={() => onSelectMinutes(hour * 60, true)}
              className={`flex min-h-6.5 cursor-pointer flex-col items-center justify-center rounded-lg px-0.5 py-0.5 leading-none transition md:min-h-10 md:gap-0.5 md:py-1 ${
                isSelected
                  ? isNoSun
                    ? 'bg-[#4A5D73]/15 font-bold text-[#1F1B16] ring-1 ring-[#4A5D73]/50'
                    : 'bg-[#FEF3C7] font-bold text-[#1F1B16] ring-1 ring-[#E8921A]/60'
                  : 'text-[#5C544B] hover:bg-[#EAE0CF]/65 hover:text-[#1F1B16]'
              }`}
            >
              <span className="inline-flex items-center justify-center gap-0.5 text-[10px] tabular-nums md:text-[11px]">
                {isRecommended && (
                  <Star
                    weight="fill"
                    size={8}
                    className="hidden shrink-0 text-[#E8921A] sm:inline md:h-2.5 md:w-2.5"
                    aria-hidden="true"
                  />
                )}
                <span className={isRecommended && !isSelected ? 'font-semibold text-[#9A5508]' : ''}>
                  {hour}h
                </span>
              </span>
              {isRecommended && (
                <span
                  aria-hidden="true"
                  className="mt-0.5 h-1 w-1 rounded-full bg-[#E8921A] sm:hidden"
                />
              )}
              {slot ? (
                <span className="hidden items-center gap-0.5 text-[10px] font-medium text-[#5C544B] md:inline-flex">
                  <WeatherIcon
                    skyCondition={slot.skyCondition}
                    weatherLabel={slot.weatherLabel}
                    size={14}
                  />
                  <span className="tabular-nums">{Math.round(slot.temp)}°</span>
                </span>
              ) : (
                <span className="hidden items-center gap-0.5 text-[10px] font-medium text-[#5C544B] md:inline-flex">
                  <WeatherIcon skyCondition="night" size={14} />
                </span>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}
