import {
  Bread,
  Cloud,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSun,
  Coffee,
  ForkKnife,
  Moon,
  Sun,
  Tree,
  Wine,
} from '@phosphor-icons/react';
import type { SkyCondition, StopCategory } from '../../shared/types';

interface WeatherIconProps {
  skyCondition: SkyCondition;
  weatherLabel?: string;
  size?: number;
  className?: string;
}

export function WeatherIcon({
  skyCondition,
  weatherLabel,
  size = 16,
  className = '',
}: WeatherIconProps) {
  const label = weatherLabel?.toLowerCase() ?? '';
  const hasCustomColor = /\btext-/.test(className);

  switch (skyCondition) {
    case 'sunny':
      return (
        <Sun
          weight="duotone"
          size={size}
          aria-hidden="true"
          className={`shrink-0 ${hasCustomColor ? '' : 'text-[#E8921A]'} ${className}`.trim()}
        />
      );
    case 'partly-cloudy':
      return (
        <CloudSun
          weight="duotone"
          size={size}
          aria-hidden="true"
          className={`shrink-0 ${hasCustomColor ? '' : 'text-[#E8921A]'} ${className}`.trim()}
        />
      );
    case 'overcast': {
      const Icon = label.includes('brouillard') ? CloudFog : Cloud;
      return (
        <Icon
          weight="duotone"
          size={size}
          aria-hidden="true"
          className={`shrink-0 ${hasCustomColor ? '' : 'text-[#4A5D73]'} ${className}`.trim()}
        />
      );
    }
    case 'rain': {
      const Icon = label.includes('orage') ? CloudLightning : CloudRain;
      return (
        <Icon
          weight="duotone"
          size={size}
          aria-hidden="true"
          className={`shrink-0 ${hasCustomColor ? '' : 'text-[#4A5D73]'} ${className}`.trim()}
        />
      );
    }
    case 'night':
    default:
      return (
        <Moon
          weight="duotone"
          size={size}
          aria-hidden="true"
          className={`shrink-0 ${hasCustomColor ? '' : 'text-[#4A5D73]'} ${className}`.trim()}
        />
      );
  }
}

interface StopIconProps {
  category: Exclude<StopCategory, 'none'>;
  size?: number;
  className?: string;
}

export function StopIcon({ category, size = 15, className = '' }: StopIconProps) {
  const cls = `shrink-0 ${className}`.trim();
  switch (category) {
    case 'cafe':
      return <Coffee weight="duotone" size={size} aria-hidden="true" className={cls} />;
    case 'restaurant':
      return <ForkKnife weight="duotone" size={size} aria-hidden="true" className={cls} />;
    case 'bakery':
      return <Bread weight="duotone" size={size} aria-hidden="true" className={cls} />;
    case 'bar':
      return <Wine weight="duotone" size={size} aria-hidden="true" className={cls} />;
    case 'park':
      return <Tree weight="duotone" size={size} aria-hidden="true" className={cls} />;
  }
}

interface SunLoaderProps {
  variant?: 'card' | 'compact' | 'inline';
  label?: string;
  sublabel?: string;
  showBar?: boolean;
  className?: string;
}

/**
 * Lézarde Design System loader: warm rotating Phosphor Sun inside a soft golden halo,
 * optionally paired with an indeterminate sunlit progress bar.
 */
export function SunLoader({
  variant = 'card',
  label,
  sublabel,
  showBar = true,
  className = '',
}: SunLoaderProps) {
  if (variant === 'inline') {
    return (
      <span className={`inline-flex items-center gap-1.5 ${className}`.trim()}>
        <Sun
          weight="duotone"
          size={15}
          aria-hidden="true"
          className="lezarde-sun-spin shrink-0 text-[#E8921A]"
        />
        {label && <span>{label}</span>}
      </span>
    );
  }

  if (variant === 'compact') {
    return (
      <div
        role="status"
        aria-live="polite"
        className={`flex items-center gap-3 rounded-2xl border border-[#FBBF24]/45 bg-[#FAF6EE]/96 px-3.5 py-3 shadow-lg backdrop-blur-xl ${className}`.trim()}
      >
        <div className="relative flex h-9 w-9 shrink-0 items-center justify-center">
          <span
            aria-hidden="true"
            className="lezarde-halo-pulse absolute inset-0 rounded-full bg-[#FEF3C7] ring-1 ring-[#FBBF24]/55"
          />
          <Sun
            weight="duotone"
            size={21}
            aria-hidden="true"
            className="lezarde-sun-spin relative text-[#E8921A]"
          />
        </div>

        <div className="min-w-0 flex-1">
          {label && (
            <p className="truncate text-[13px] font-semibold text-[#1F1B16]">{label}</p>
          )}
          {sublabel && (
            <p className="mt-0.5 truncate text-[11px] font-medium text-[#5C544B]">{sublabel}</p>
          )}
          {showBar && (
            <div
              aria-hidden="true"
              className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#EAE0CF]"
            >
              <div className="lezarde-progress-bar h-full w-2/5 rounded-full bg-gradient-to-r from-[#E8921A] via-[#FBBF24] to-[#E8921A]" />
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className={`flex flex-col items-center gap-3 rounded-2xl border border-[#FBBF24]/45 bg-white/95 px-5 py-6 text-center shadow-xs ${className}`.trim()}
    >
      <div className="relative flex h-12 w-12 items-center justify-center">
        <span
          aria-hidden="true"
          className="lezarde-halo-pulse absolute inset-0 rounded-full bg-[#FEF3C7] ring-1 ring-[#FBBF24]/60"
        />
        <Sun
          weight="duotone"
          size={28}
          aria-hidden="true"
          className="lezarde-sun-spin relative text-[#E8921A]"
        />
      </div>

      <div className="flex flex-col gap-0.5">
        {label && (
          <p className="font-display text-[15px] font-semibold text-[#1F1B16]">{label}</p>
        )}
        {sublabel && (
          <p className="text-xs font-medium text-[#5C544B]">{sublabel}</p>
        )}
      </div>

      {showBar && (
        <div
          aria-hidden="true"
          className="h-1.5 w-full max-w-[230px] overflow-hidden rounded-full bg-[#EAE0CF]"
        >
          <div className="lezarde-progress-bar h-full w-2/5 rounded-full bg-gradient-to-r from-[#E8921A] via-[#FBBF24] to-[#E8921A]" />
        </div>
      )}
    </div>
  );
}

interface GoogleMapsPinProps {
  className?: string;
}

export function GoogleMapsPin({ className = 'h-4 w-auto shrink-0' }: GoogleMapsPinProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 92.3 132.3"
      aria-hidden="true"
      className={className}
    >
      <path
        fill="#1a73e8"
        d="M60.2 2.2C55.8.8 51 0 46.1 0 32 0 19.3 6.4 10.8 16.5l21.8 18.3L60.2 2.2z"
      />
      <path
        fill="#ea4335"
        d="M10.8 16.5C4.1 24.5 0 34.9 0 46.1c0 8.7 1.7 15.7 4.6 22l28-33.3-21.8-18.3z"
      />
      <path
        fill="#4285f4"
        d="M46.2 28.5c9.8 0 17.7 7.9 17.7 17.7 0 4.3-1.6 8.3-4.2 11.4 0 0 13.9-16.6 27.5-32.7-5.6-10.8-15.3-19-27-22.7L32.6 34.8c3.3-3.8 8.1-6.3 13.6-6.3"
      />
      <path
        fill="#fbbc04"
        d="M46.2 63.8c-9.8 0-17.7-7.9-17.7-17.7 0-4.3 1.5-8.3 4.1-11.3l-28 33.3c4.8 10.6 12.8 19.2 21 29.9l34.1-40.5c-3.3 3.9-8.1 6.3-13.5 6.3"
      />
      <path
        fill="#34a853"
        d="M59.1 109.2c15.4-24.1 33.3-35 33.3-63 0-7.7-1.9-14.9-5.2-21.3L25.6 98c2.6 3.4 5.3 7.3 7.9 11.3 9.4 14.5 6.8 23.1 12.8 23.1s3.4-8.7 12.8-23.2"
      />
    </svg>
  );
}

/** Crisp Phosphor-matched inline SVGs for MapLibre DOM markers (zero emojis) */
export const SUN_MARKER_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" fill="#E8921A" viewBox="0 0 256 256" aria-hidden="true" style="flex-shrink:0"><path d="M120,40V16a8,8,0,0,1,16,0V40a8,8,0,0,1-16,0Zm8,24a64,64,0,1,0,64,64A64.07,64.07,0,0,0,128,64ZM58.34,69.66A8,8,0,0,0,69.66,58.34l-16-16A8,8,0,0,0,42.34,53.66Zm0,116.68-16,16a8,8,0,0,0,11.32,11.32l16-16a8,8,0,0,0-11.32-11.32ZM192,72a8,8,0,0,0,5.66-2.34l16-16a8,8,0,0,0-11.32-11.32l-16,16A8,8,0,0,0,192,72Zm5.66,114.34a8,8,0,0,0-11.32,11.32l16,16a8,8,0,0,0,11.32-11.32ZM48,128a8,8,0,0,0-8-8H16a8,8,0,0,0,0,16H40A8,8,0,0,0,48,128Zm80,80a8,8,0,0,0-8,8v24a8,8,0,0,0,16,0V216A8,8,0,0,0,128,208Zm112-88H216a8,8,0,0,0,0,16h24a8,8,0,0,0,0-16Z"/></svg>';

/** Stylized teardrop map pins for Start (ink) and Destination (sun orange with flag) */
export const START_PIN_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="28" viewBox="0 0 22 28" aria-hidden="true" style="display:block;overflow:visible"><path d="M11 1.5c-5.2 0-9.4 4.1-9.4 9.2 0 6 6.3 12.3 8.5 15.2.4.6 1.4.6 1.8 0 2.2-2.9 8.5-9.2 8.5-15.2 0-5.1-4.2-9.2-9.4-9.2Z" fill="#1F1B16" stroke="#FFFFFF" stroke-width="1.6" stroke-linejoin="round"/><circle cx="11" cy="10.7" r="3.1" fill="#FAF6EE"/></svg>';

export const DEST_FLAG_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="28" viewBox="0 0 22 28" aria-hidden="true" style="display:block;overflow:visible"><path d="M11 1.5c-5.2 0-9.4 4.1-9.4 9.2 0 6 6.3 12.3 8.5 15.2.4.6 1.4.6 1.8 0 2.2-2.9 8.5-9.2 8.5-15.2 0-5.1-4.2-9.2-9.4-9.2Z" fill="#E8921A" stroke="#FFFFFF" stroke-width="1.6" stroke-linejoin="round"/><path d="M8.3 15.4V7.3" stroke="#FFFFFF" stroke-width="1.4" stroke-linecap="round"/><path d="M8.3 7.6c1.7-.9 3.5.8 5.7-.1v4.3c-2.2.9-4-.8-5.7.1Z" fill="#FFFFFF"/></svg>';

/** Minimal white-haloed chevron pointing North (0 deg) so MapLibre setRotation(bearingDeg) aligns directly */
export const ROUTE_CHEVRON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" style="display:block"><path d="M5 13 L10 7 L15 13" fill="none" stroke="#FFFFFF" stroke-width="4.4" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 13 L10 7 L15 13" fill="none" stroke="#1F1B16" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export const STOP_MARKER_SVGS: Record<Exclude<StopCategory, 'none'>, string> = {
  cafe: '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="currentColor" viewBox="0 0 256 256" aria-hidden="true" style="flex-shrink:0"><path d="M208,88v48a88,88,0,0,1-51.3,80H83.3A88,88,0,0,1,32,136V88Z" opacity="0.2"/><path d="M80,56V24a8,8,0,0,1,16,0V56a8,8,0,0,1-16,0Zm40,8a8,8,0,0,0,8-8V24a8,8,0,0,0-16,0V56A8,8,0,0,0,120,64Zm32,0a8,8,0,0,0,8-8V24a8,8,0,0,0-16,0V56A8,8,0,0,0,152,64Zm96,56v8a40,40,0,0,1-37.51,39.91,96.59,96.59,0,0,1-27,40.09H208a8,8,0,0,1,0,16H32a8,8,0,0,1,0-16H56.54A96.3,96.3,0,0,1,24,136V88a8,8,0,0,1,8-8H208A40,40,0,0,1,248,120ZM200,96H40v40a80.27,80.27,0,0,0,45.12,72h69.76A80.27,80.27,0,0,0,200,136Zm32,24a24,24,0,0,0-16-22.62V136a95.78,95.78,0,0,1-1.2,15A24,24,0,0,0,232,128Z"/></svg>',
  restaurant:
    '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="currentColor" viewBox="0 0 256 256" aria-hidden="true" style="flex-shrink:0"><path d="M208,40V168H152S152,64,208,40Z" opacity="0.2"/><path d="M72,88V40a8,8,0,0,1,16,0V88a8,8,0,0,1-16,0ZM216,40V224a8,8,0,0,1-16,0V176H152a8,8,0,0,1-8-8,268.75,268.75,0,0,1,7.22-56.88c9.78-40.49,28.32-67.63,53.63-78.47A8,8,0,0,1,216,40ZM200,53.9c-32.17,24.57-38.47,84.42-39.7,106.1H200ZM119.89,38.69a8,8,0,1,0-15.78,2.63L112,88.63a32,32,0,0,1-64,0l7.88-47.31a8,8,0,1,0-15.78-2.63l-8,48A8.17,8.17,0,0,0,32,88a48.07,48.07,0,0,0,40,47.32V224a8,8,0,0,0,16,0V135.32A48.07,48.07,0,0,0,128,88a8.17,8.17,0,0,0-.11-1.31Z"/></svg>',
  bakery:
    '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="currentColor" viewBox="0 0 256 256" aria-hidden="true" style="flex-shrink:0"><path d="M208,111v89a8,8,0,0,1-8,8H144a8,8,0,0,0,8-8V111a32,32,0,0,0-8-63h56a32,32,0,0,1,8,63Z" opacity="0.2"/><path d="M240,80a40,40,0,0,0-40-40H48a40,40,0,0,0-16,76.65V200a16,16,0,0,0,16,16H200a16,16,0,0,0,16-16V116.65A40.06,40.06,0,0,0,240,80ZM48,120a8,8,0,0,0,0-16,24,24,0,0,1,0-48h96a24,24,0,0,1,0,48,8,8,0,0,0,0,16v80H48Zm152-16a8,8,0,0,0,0,16v80H160V116.65A40,40,0,0,0,176,56h24a24,24,0,0,1,0,48Z"/></svg>',
  bar: '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="currentColor" viewBox="0 0 256 256" aria-hidden="true" style="flex-shrink:0"><path d="M182.48,162.5a79.77,79.77,0,0,1-109,0A55.86,55.86,0,0,1,58.3,105.93l1.57-5.31h0C72.49,95.21,95.2,91.4,128,108c35.86,18.16,59.67,11.89,71.42,5.84h0A55.72,55.72,0,0,1,182.48,162.5Z" opacity="0.2"/><path d="M205.33,103.67,183.56,29.74A8,8,0,0,0,175.89,24H80.11a8,8,0,0,0-7.67,5.74L50.67,103.67a63.46,63.46,0,0,0,17.42,64.67A87.41,87.41,0,0,0,120,191.63V232H88a8,8,0,1,0,0,16h80a8,8,0,1,0,0-16H136V191.63a87.39,87.39,0,0,0,51.91-23.29A63.48,63.48,0,0,0,205.33,103.67ZM86.09,40h83.82L190,108.19c.09.3.17.6.25.9-21.42,7.68-45.54-1.6-58.63-8.23C106.43,88.11,86.43,86.49,71.68,88.93ZM177,156.65a71.69,71.69,0,0,1-98,0,47.55,47.55,0,0,1-13-48.46l.45-1.52c12-4.06,31.07-5.14,57.93,8.47,11.15,5.65,29.16,12.85,48.43,12.85a68.64,68.64,0,0,0,19.05-2.6A47.2,47.2,0,0,1,177,156.65Z"/></svg>',
  park: '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="currentColor" viewBox="0 0 256 256" aria-hidden="true" style="flex-shrink:0"><path d="M232,127.82c.09,33.94-28.41,63.3-62.34,64.16a63.72,63.72,0,0,1-41.66-14,63.71,63.71,0,0,1-41.65,14c-33.93-.86-62.44-30.22-62.35-64.16a64,64,0,0,1,40.13-59.2,68,68,0,0,1,127.74,0A64,64,0,0,1,232,127.82Z" opacity="0.2"/><path d="M198.1,62.59a76,76,0,0,0-140.2,0A71.71,71.71,0,0,0,16,127.8C15.9,166,48,199,86.14,200A72.22,72.22,0,0,0,120,192.47V232a8,8,0,0,0,16,0V192.47A72.17,72.17,0,0,0,168,200l1.82,0C208,199,240.11,166,240,127.8A71.71,71.71,0,0,0,198.1,62.59ZM169.45,184a56.08,56.08,0,0,1-33.45-10v-41l43.58-21.78a8,8,0,1,0-7.16-14.32L136,115.06V88a8,8,0,0,0-16,0v51.06L83.58,120.84a8,8,0,1,0-7.16,14.32L120,156.94v17a56,56,0,0,1-33.45,10C56.9,183.23,31.92,157.52,32,127.84A55.79,55.79,0,0,1,67.11,76a8,8,0,0,0,4.53-4.67,60,60,0,0,1,112.72,0A8,8,0,0,0,188.89,76,55.79,55.79,0,0,1,224,127.84C224.08,157.52,199.1,183.23,169.45,184Z"/></svg>',
};
