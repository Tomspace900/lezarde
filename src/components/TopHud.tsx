import { Toggle } from '@base-ui/react/toggle';
import { Crosshair, DownloadSimple } from '@phosphor-icons/react';

interface TopHudProps {
  is3D: boolean;
  canInstallPwa: boolean;
  onToggle3D: (pressed: boolean) => void;
  onRecenter: () => void;
  onInstallPwa: () => void;
  /** When true, renders inline without absolute positioning (for Mobile Top Header Row 1) */
  inline?: boolean;
  className?: string;
}

export function TopHud({
  is3D,
  canInstallPwa,
  onToggle3D,
  onRecenter,
  onInstallPwa,
  inline = false,
  className = '',
}: TopHudProps) {
  const controls = (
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

      <Toggle
        pressed={is3D}
        onPressedChange={onToggle3D}
        aria-label="Basculer entre vue 3D et 2D"
        className="inline-flex min-h-9 cursor-pointer items-center justify-center rounded-full border border-[#1F1B16]/10 bg-[#FAF6EE]/92 px-3 text-xs font-semibold text-[#1F1B16] shadow-sm backdrop-blur-md transition hover:bg-white data-[pressed]:border-[#1F1B16] data-[pressed]:bg-[#1F1B16] data-[pressed]:text-[#FAF6EE] md:px-3.5"
      >
        {is3D ? '3D' : '2D'}
      </Toggle>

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
  );

  if (inline) {
    return controls;
  }

  return (
    <div
      className={`pointer-events-none absolute top-[max(12px,env(safe-area-inset-top))] right-[max(12px,env(safe-area-inset-right))] z-10 flex items-center justify-end md:top-[max(14px,env(safe-area-inset-top))] md:right-[max(14px,env(safe-area-inset-right))] ${className}`}
    >
      {controls}
    </div>
  );
}
