import { useEffect, useRef, useState } from 'react';
import { Crosshair, DownloadSimple } from '@phosphor-icons/react';
import type { MapQualityTier } from '../lib/mapQuality';
import { QualitySelector } from './QualitySelector';

interface CompassButtonProps {
  /** Subscribes to live map bearing updates without re-rendering App on every gesture frame */
  subscribeBearing: (listener: (bearingDeg: number) => void) => () => void;
  onResetNorth: () => void;
  className?: string;
}

/**
 * Google Maps-style compass: hidden while the map is aligned North (|bearing| <= 1.5°),
 * appearing automatically as soon as the user rotates the map.
 */
export function CompassButton({
  subscribeBearing,
  onResetNorth,
  className = '',
}: CompassButtonProps) {
  const needleRef = useRef<SVGSVGElement | null>(null);
  const [bearingDeg, setBearingDeg] = useState(0);

  useEffect(() => {
    return subscribeBearing((deg) => {
      if (needleRef.current) {
        needleRef.current.style.transform = `rotate(${-deg}deg)`;
      }
      setBearingDeg(deg);
    });
  }, [subscribeBearing]);

  const isRotated = Math.abs(bearingDeg) > 1.5;
  if (!isRotated) return null;

  return (
    <button
      type="button"
      onClick={onResetNorth}
      aria-label="Aligner la carte plein Nord"
      title="Aligner plein Nord"
      className={`inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-[#1F1B16]/12 bg-[#FAF6EE]/92 shadow-sm backdrop-blur-md transition hover:bg-white ${className}`.trim()}
    >
      <svg
        ref={needleRef}
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        width="18"
        height="18"
        aria-hidden="true"
        style={{ transform: `rotate(${-bearingDeg}deg)` }}
        className="will-change-transform"
      >
        {/* North pointer — Midi Doré */}
        <path
          d="M11.45 3.15a.58.58 0 0 1 1.1 0l2.15 7.42a.52.52 0 0 1-.5.67H9.8a.52.52 0 0 1-.5-.67l2.15-7.42Z"
          fill="#E8921A"
        />
        {/* South pointer — Ombre Ardoise */}
        <path
          d="M12.55 20.85a.58.58 0 0 1-1.1 0l-2.15-7.42a.52.52 0 0 1 .5-.67h4.4a.52.52 0 0 1 .5.67l-2.15 7.42Z"
          fill="#4A5D73"
          fillOpacity="0.48"
        />
      </svg>
    </button>
  );
}

interface TopHudProps {
  subscribeBearing: (listener: (bearingDeg: number) => void) => () => void;
  canInstallPwa: boolean;
  qualityTier: MapQualityTier;
  onQualityChange: (tier: MapQualityTier) => void;
  onResetNorth: () => void;
  onRecenter: () => void;
  onInstallPwa: () => void;
  className?: string;
}

export function TopHud({
  subscribeBearing,
  canInstallPwa,
  qualityTier,
  onQualityChange,
  onResetNorth,
  onRecenter,
  onInstallPwa,
  className = '',
}: TopHudProps) {
  return (
    <div
      className={`pointer-events-none absolute top-[max(12px,env(safe-area-inset-top))] right-[max(12px,env(safe-area-inset-right))] z-10 flex items-center justify-end md:top-[max(14px,env(safe-area-inset-top))] md:right-[max(14px,env(safe-area-inset-right))] ${className}`}
    >
      <div className="pointer-events-auto flex items-center gap-1.5 select-none">
        {canInstallPwa && (
          <button
            type="button"
            onClick={onInstallPwa}
            aria-label="Installer Lézarde sur ton écran"
            title="Installer Lézarde"
            className="inline-flex min-h-9 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[#1F1B16]/12 bg-[#FAF6EE]/92 px-2.5 text-xs font-semibold text-[#1F1B16] shadow-sm backdrop-blur-md transition hover:bg-white md:px-3"
          >
            <DownloadSimple weight="bold" size={14} className="shrink-0" aria-hidden="true" />
            <span className="hidden md:inline">Installer</span>
          </button>
        )}

        <CompassButton subscribeBearing={subscribeBearing} onResetNorth={onResetNorth} />

        <QualitySelector
          value={qualityTier}
          onChange={onQualityChange}
          side="bottom"
          align="end"
        />

        <button
          type="button"
          onClick={onRecenter}
          aria-label="Recentrer sur le trajet"
          title="Recentrer"
          className="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-[#1F1B16]/10 bg-[#FAF6EE]/92 text-[#1F1B16] shadow-sm backdrop-blur-md transition hover:bg-white"
        >
          <Crosshair weight="bold" size={17} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
