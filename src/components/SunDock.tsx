import { Slider } from '@base-ui/react/slider';
import { Tabs } from '@base-ui/react/tabs';
import { Check, Clock, Star, Sun, SunHorizon, Wind } from '@phosphor-icons/react';
import type { SkyCondition, SunPosition, WeatherDay, WeatherHourSlot } from '../../shared/types';
import {
  compassDirectionLabel,
  formatMinutes,
  getInstantInTimeZone,
  getSunPositionClient,
  parseTimeToMinutes,
} from '../lib/sun';
import { WeatherIcon } from './Icons';

export interface DaylightFallbackContext {
  dateStr: string;
  lat: number;
  lon: number;
  timeZone: string;
}

interface SunDockProps {
  day: WeatherDay | undefined;
  otherDay?: WeatherDay | undefined;
  selectedDayIdx: number;
  onSelectDay: (idx: number) => void;
  sunFallback?: DaylightFallbackContext;
  minutesOfDay: number;
  sun: SunPosition;
  weatherSlot: WeatherHourSlot | undefined;
  skyCondition: SkyCondition;
  hasDirectSun: boolean;
  effectivePreference?: 'sun' | 'shade';
  timezoneLabel?: string;
  isNowActive?: boolean;
  onSelectMinutes: (mins: number, immediate?: boolean) => void;
  onJumpNow: () => void;
  className?: string;
}

function getDaylightTrackBounds(
  day: WeatherDay | undefined,
  fallback?: DaylightFallbackContext
): {
  startHour: number;
  endHour: number;
  trackMin: number;
  trackMax: number;
} {
  let startHour = 8;
  let endHour = 20;

  const srMin = parseTimeToMinutes(day?.sunrise);
  const ssMin = parseTimeToMinutes(day?.sunset);
  if (srMin !== null && ssMin !== null) {
    startHour = Math.max(5, Math.min(9, Math.floor(srMin / 60)));
    endHour = Math.min(23, Math.max(17, Math.ceil(ssMin / 60)));
  } else if (fallback) {
    let firstDayHour: number | null = null;
    let lastDayHour: number | null = null;
    for (let h = 4; h <= 23; h++) {
      const instant = getInstantInTimeZone(fallback.dateStr, h * 60 + 30, fallback.timeZone);
      if (getSunPositionClient(instant, fallback.lat, fallback.lon).isDay) {
        if (firstDayHour === null) firstDayHour = h;
        lastDayHour = h;
      }
    }
    if (firstDayHour !== null && lastDayHour !== null) {
      startHour = Math.max(5, Math.min(9, firstDayHour));
      endHour = Math.min(23, Math.max(17, lastDayHour + 1));
    }
  }

  let safeEnd = Math.max(startHour + 4, endHour);
  if (safeEnd - startHour > 12 && (safeEnd - startHour) % 2 !== 0) {
    if (safeEnd < 23) safeEnd += 1;
    else if (startHour > 5) startHour -= 1;
  }

  return {
    startHour,
    endHour: safeEnd,
    trackMin: startHour * 60,
    trackMax: safeEnd * 60,
  };
}

function formatSunEdgeTime(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}h${String(m).padStart(2, '0')}`;
}

function segmentColorClass(slot: WeatherHourSlot | undefined, geoIsDay = false): string {
  if (!slot) return geoIsDay ? 'bg-[#FBBF24]/75' : 'bg-[#1E293B]/42';
  if (slot.skyCondition === 'night') return 'bg-[#1E293B]/42';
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
  otherDay,
  selectedDayIdx,
  onSelectDay,
  sunFallback,
  minutesOfDay,
  sun,
  weatherSlot,
  skyCondition,
  hasDirectSun,
  effectivePreference = 'sun',
  timezoneLabel,
  isNowActive = false,
  onSelectMinutes,
  onJumpNow,
  className = '',
}: SunDockProps) {
  const { startHour, endHour, trackMin, trackMax } = getDaylightTrackBounds(day, sunFallback);
  const trackSpan = trackMax - trackMin;
  const segmentHours: number[] = [];
  for (let h = startHour; h < endHour; h++) segmentHours.push(h);

  const hourSpan = endHour - startHour;
  const displayStep = hourSpan > 12 ? 2 : 1;
  const displayHours: number[] = [];
  for (let h = startHour; h <= endHour; h += displayStep) {
    displayHours.push(h);
  }
  if (displayHours[displayHours.length - 1] !== endHour) {
    displayHours.push(endHour);
  }

  const selectedHour = Math.floor(minutesOfDay / 60);
  const clampedMinutes = Math.max(trackMin, Math.min(trackMax, minutesOfDay));

  const slotByHour = new Map<number, WeatherHourSlot>();
  if (day) {
    for (const h of day.hours) {
      slotByHour.set(h.hour, h);
    }
  }

  const dayHasAnyDirectSun = day
    ? day.hours.some((h) => h.isDay && (h.skyCondition === 'sunny' || h.skyCondition === 'partly-cloudy'))
    : true;

  const isGeoHourDay = (hour: number): boolean => {
    if (day || !sunFallback) return false;
    const instant = getInstantInTimeZone(sunFallback.dateStr, hour * 60 + 30, sunFallback.timeZone);
    return getSunPositionClient(instant, sunFallback.lat, sunFallback.lon).isDay;
  };

  const srMin = parseTimeToMinutes(day?.sunrise);
  const ssMin = parseTimeToMinutes(day?.sunset);
  const sunriseTitle = srMin !== null ? `Lever du soleil : ${formatMinutes(srMin)}` : 'Lever du soleil';
  const sunsetTitle = ssMin !== null ? `Coucher du soleil : ${formatMinutes(ssMin)}` : 'Coucher du soleil';

  const bestWindow = day?.bestWindow ?? null;
  const inBestWindow = bestWindow
    ? selectedHour >= bestWindow.startHour && selectedHour <= Math.max(bestWindow.startHour, bestWindow.endHour - 1)
    : false;

  const leastBad = day?.leastBadSlot ?? null;
  const onLeastBad = leastBad ? selectedHour === leastBad.hour : false;
  const mobileScaleHours = Array.from(
    new Set([0, 0.25, 0.5, 0.75, 1].map((frac) => Math.round(startHour + hourSpan * frac)))
  );
  const otherDayBest = otherDay?.bestWindow ?? null;
  const otherDayShortLabel = otherDay?.label === "Aujourd'hui" ? 'Auj.' : 'Dem.';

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
  const showOtherDaySunDot = !dayHasAnyDirectSun && Boolean(otherDayBest);

  return (
    <section
      aria-label="Timeline soleil et météo"
      className={`flex flex-col gap-1.5 rounded-2xl border border-[#1F1B16]/10 bg-[#FAF6EE]/94 px-2.5 py-2 shadow-lg backdrop-blur-xl min-[388px]:px-3 md:gap-2 md:px-3.5 md:py-2.5 ${className}`}
    >
      {/* Top Micro-Row */}
      <div className="flex items-center justify-between gap-1 min-[388px]:gap-1.5 md:gap-2">
        {/* Left: Weather Icon + Time + Live Dot + Temperature/Condition Pill */}
        <div className="flex min-w-0 items-center gap-1 md:gap-1.5">
          <WeatherIcon
            skyCondition={effectiveSky}
            weatherLabel={weatherSlot?.weatherLabel}
            size={18}
          />

          <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-bold tabular-nums text-[#1F1B16] min-[388px]:text-[12.5px] md:text-[13px]">
            {formatMinutes(minutesOfDay)}
            {isNowActive && (
              <span
                title="Heure actuelle"
                aria-label="Heure actuelle"
                className="h-1.5 w-1.5 rounded-full bg-[#4D7C5F]"
              />
            )}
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
            className={`inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap min-[388px]:gap-1 min-[388px]:text-[10.5px] md:px-2 md:text-[11px] ${
              hasDirectSun
                ? 'bg-[#FEF3C7] text-[#9A5508]'
                : 'bg-[#4A5D73]/12 text-[#334155]'
            }`}
          >
            <span className="tabular-nums">{weatherBadgeText}</span>
            {hasDirectSun && (
              <span className="hidden text-[#9A5508]/75 min-[340px]:inline">· {compassDir}</span>
            )}
          </span>

          {weatherSlot && weatherSlot.wind >= 20 && (
            <span
              title={`Vent : ${Math.round(weatherSlot.wind)} km/h`}
              className="hidden shrink-0 items-center gap-1 rounded-full bg-[#4A5D73]/12 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-[#334155] sm:inline-flex"
            >
              <Wind weight="bold" size={12} className="shrink-0 text-[#4A5D73]" aria-hidden="true" />
              <span>{Math.round(weatherSlot.wind)} km/h</span>
            </span>
          )}
        </div>

        {/* Right: Desktop Other-Day Sun CTA + Maintenant + Best-Window + Auj./Dem. */}
        <div className="flex shrink-0 items-center gap-1">
          {!dayHasAnyDirectSun && otherDayBest ? (
            <button
              type="button"
              onClick={() => onSelectDay(selectedDayIdx === 0 ? 1 : 0)}
              aria-label={`Profiter ${otherDayShortLabel === 'Auj.' ? "d'aujourd'hui" : 'de demain'} (${otherDayBest.startHour}h–${otherDayBest.endHour}h)`}
              className="hidden h-8 cursor-pointer items-center gap-1 rounded-full bg-[#E8921A] px-2.5 text-[11px] font-bold whitespace-nowrap text-white shadow-xs transition hover:bg-[#d17f11] md:inline-flex"
            >
              <Sun weight="duotone" size={12} className="shrink-0 text-[#FAF6EE]" aria-hidden="true" />
              <span>
                {otherDayShortLabel} {otherDayBest.startHour}h–{otherDayBest.endHour}h
              </span>
            </button>
          ) : null}

          {!isNowActive && (
            <button
              type="button"
              onClick={onJumpNow}
              aria-label="Régler sur l’heure actuelle"
              title="Revenir à maintenant"
              className="inline-flex h-6.5 w-6.5 cursor-pointer items-center justify-center gap-1 rounded-full border border-[#1F1B16]/12 bg-white/95 text-[11px] font-semibold whitespace-nowrap text-[#1F1B16] transition hover:border-[#1F1B16]/35 hover:bg-white min-[388px]:h-7 min-[388px]:w-7 md:h-8 md:w-8 lg:w-auto lg:px-2.5"
            >
              <Clock weight="bold" size={13} className="shrink-0 text-[#5C544B]" aria-hidden="true" />
              <span className="hidden lg:inline">Maintenant</span>
            </button>
          )}

          {bestWindow ? (
            inBestWindow ? (
              <span
                className={`hidden items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap md:inline-flex ${
                  effectivePreference === 'shade'
                    ? 'border-[#4D7C5F]/25 bg-[#4D7C5F]/12 text-[#2F523D]'
                    : 'border-[#E8921A]/35 bg-[#FEF3C7] text-[#9A5508]'
                }`}
              >
                <Check weight="bold" size={12} className="shrink-0" aria-hidden="true" />
                Meilleur
              </span>
            ) : (
              <button
                type="button"
                onClick={() => onSelectMinutes(bestWindow.startHour * 60 + 30, true)}
                className="inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-full border border-[#E8921A]/45 bg-[#FEF3C7] px-1.5 text-[10px] font-semibold whitespace-nowrap text-[#9A5508] transition hover:bg-[#FDE68A] min-[388px]:h-7 min-[388px]:text-[10.5px] md:h-8 md:px-2.5 md:text-[11px]"
              >
                <Star weight="fill" size={11} className="shrink-0 text-[#E8921A]" aria-hidden="true" />
                <span>{bestWindow.startHour}h–{bestWindow.endHour}h</span>
              </button>
            )
          ) : leastBad ? (
            onLeastBad ? (
              !otherDayBest && (
                <span className="hidden items-center gap-1 rounded-full border border-[#4A5D73]/25 bg-[#4A5D73]/12 px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap text-[#334155] lg:inline-flex">
                  <Check weight="bold" size={12} className="shrink-0" aria-hidden="true" />
                  Accalmie
                </span>
              )
            ) : (
              <button
                type="button"
                onClick={() => onSelectMinutes(leastBad.hour * 60 + 15, true)}
                className="inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-full border border-[#4A5D73]/30 bg-[#4A5D73]/10 px-1.5 text-[10px] font-semibold whitespace-nowrap text-[#334155] transition hover:border-[#4A5D73]/50 hover:bg-[#4A5D73]/16 min-[388px]:h-7 min-[388px]:text-[10.5px] md:h-8 md:px-2.5 md:text-[11px]"
              >
                <WeatherIcon
                  skyCondition={leastBad.rainMm >= 0.2 ? 'rain' : 'overcast'}
                  weatherLabel={leastBad.weatherLabel}
                  size={13}
                />
                <span>{leastBad.label}</span>
              </button>
            )
          ) : null}

          <Tabs.Root value={String(selectedDayIdx)} onValueChange={(v) => onSelectDay(Number(v))}>
            <Tabs.List className="inline-flex rounded-full bg-[#EAE0CF]/85 p-0.5" aria-label="Jour">
              <Tabs.Tab
                value="0"
                className="inline-flex min-h-6.5 cursor-pointer items-center gap-1 rounded-full px-1.5 text-[10px] font-semibold text-[#5C544B] transition hover:text-[#1F1B16] data-[active]:bg-white data-[active]:text-[#1F1B16] data-[active]:shadow-xs min-[388px]:min-h-7 min-[388px]:text-[10.5px] md:min-h-7.5 md:px-2.5 md:text-[11px]"
              >
                <span>Auj.</span>
                {showOtherDaySunDot && selectedDayIdx === 1 && (
                  <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#E8921A] md:hidden" />
                )}
              </Tabs.Tab>
              <Tabs.Tab
                value="1"
                className="inline-flex min-h-6.5 cursor-pointer items-center gap-1 rounded-full px-1.5 text-[10px] font-semibold text-[#5C544B] transition hover:text-[#1F1B16] data-[active]:bg-white data-[active]:text-[#1F1B16] data-[active]:shadow-xs min-[388px]:min-h-7 min-[388px]:text-[10.5px] md:min-h-7.5 md:px-2.5 md:text-[11px]"
              >
                <span>Dem.</span>
                {showOtherDaySunDot && selectedDayIdx === 0 && (
                  <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#E8921A] md:hidden" />
                )}
              </Tabs.Tab>
            </Tabs.List>
          </Tabs.Root>
        </div>
      </div>

      {/* Unified Color-Coded Scrubbable Day Track flanked by Sunrise & Sunset Horizon icons + times */}
      <div className="flex items-center gap-1.5">
        <span
          title={sunriseTitle}
          aria-label={sunriseTitle}
          className="inline-flex w-7.5 shrink-0 flex-col items-center justify-center gap-0.5 leading-none"
        >
          <SunHorizon weight="duotone" size={14} className="text-[#E8921A]" aria-hidden="true" />
          {srMin !== null && (
            <span className="text-[9.5px] font-semibold tabular-nums text-[#9A5508]">
              {formatSunEdgeTime(srMin)}
            </span>
          )}
        </span>

        <Slider.Root
          min={trackMin}
          max={trackMax}
          step={15}
          value={clampedMinutes}
          onValueChange={(val) => onSelectMinutes(Array.isArray(val) ? val[0] : val, false)}
          aria-label="Heure de la balade"
          className="relative flex flex-1 touch-none items-center px-1 py-1.5 select-none md:py-1"
        >
          <Slider.Control className="flex w-full cursor-pointer items-center">
            <Slider.Track className="relative h-2.5 w-full rounded-full bg-[#EAE0CF]">
              {/* Segmented Sunshine Curve Bar */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 flex overflow-hidden rounded-full"
              >
                {segmentHours.map((hour) => {
                  const widthPct = (60 / trackSpan) * 100;
                  const slot = slotByHour.get(hour);
                  return (
                    <span
                      key={hour}
                      style={{ width: `${widthPct}%` }}
                      className={`h-full border-r border-[#FAF6EE]/65 last:border-r-0 ${segmentColorClass(slot, isGeoHourDay(hour))}`}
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

        <span
          title={sunsetTitle}
          aria-label={sunsetTitle}
          className="inline-flex w-7.5 shrink-0 flex-col items-center justify-center gap-0.5 leading-none"
        >
          <SunHorizon weight="duotone" size={14} className="text-[#4A5D73]" aria-hidden="true" />
          {ssMin !== null && (
            <span className="text-[9.5px] font-semibold tabular-nums text-[#4A5D73]">
              {formatSunEdgeTime(ssMin)}
            </span>
          )}
        </span>
      </div>

      {/* Mobile Slim Passive Hour Scale */}
      <div
        aria-hidden="true"
        className="flex items-center justify-between px-9 text-[9.5px] leading-none font-medium tabular-nums text-[#5C544B] md:hidden"
      >
        {mobileScaleHours.map((h) => (
          <span key={h}>{h}h</span>
        ))}
      </div>

      {/* Desktop Clickable Hour Ticks Row */}
      <div
        className="hidden gap-0.5 md:grid"
        style={{ gridTemplateColumns: `repeat(${displayHours.length}, minmax(0, 1fr))` }}
        role="group"
        aria-label="Choisir une heure de la journée"
      >
        {displayHours.map((hour) => {
          const slot = slotByHour.get(hour);
          const geoDay = isGeoHourDay(hour);
          const isSelected = selectedHour === hour;
          const isRecommended = slot?.tier === 'recommended';
          const isLeastBad = slot?.tier === 'least-bad';
          const isNoSun = slot
            ? slot.skyCondition === 'rain' || slot.skyCondition === 'overcast' || slot.skyCondition === 'night'
            : !geoDay;

          const ariaLabel = slot
            ? `${hour}h, ${slot.weatherLabel}, ${Math.round(slot.temp)} degrés${
                isRecommended ? ', meilleur créneau' : isLeastBad ? ', accalmie relative' : ''
              }`
            : geoDay
              ? `${hour}h, estimation solaire de jour`
              : `${hour}h, nuit`;

          return (
            <button
              key={hour}
              type="button"
              aria-pressed={isSelected}
              aria-label={ariaLabel}
              onClick={() => onSelectMinutes(hour * 60, true)}
              className={`flex min-h-7.5 cursor-pointer flex-col items-center justify-center rounded-lg px-0.5 py-0.5 leading-none transition md:min-h-10 md:gap-0.5 md:py-1 ${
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
                  <WeatherIcon skyCondition={geoDay ? 'sunny' : 'night'} size={14} />
                </span>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}
