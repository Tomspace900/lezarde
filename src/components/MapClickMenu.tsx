import { useEffect } from 'react';
import { Flag, MapPin, X } from '@phosphor-icons/react';
import type { MapPickedLocation } from './BordeauxMap';

interface MapClickMenuProps {
  point: MapPickedLocation;
  addressLabel: string;
  onSetStart: () => void;
  onSetDestination: () => void;
  onClose: () => void;
}

export function MapClickMenu({
  point,
  addressLabel,
  onSetStart,
  onSetDestination,
  onClose,
}: MapClickMenuProps) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);
  const menuW = 232;
  const menuH = 128;
  const minLeft = window.innerWidth >= 768 ? 404 : 12;
  const left = Math.max(minLeft, Math.min(window.innerWidth - menuW - 12, point.x - menuW / 2));
  const top =
    point.y > menuH + 28
      ? point.y - menuH - 18
      : Math.min(window.innerHeight - menuH - 16, point.y + 18);

  return (
    <div
      role="dialog"
      aria-label="Actions pour ce point sur la carte"
      style={{ left, top, width: menuW }}
      className="absolute z-30 flex flex-col gap-1.5 rounded-2xl border border-[#1F1B16]/12 bg-[#FAF6EE]/96 p-2.5 shadow-2xl backdrop-blur-md"
    >
      <div className="flex items-start justify-between gap-2 px-1">
        <p className="line-clamp-2 text-[11px] font-medium leading-snug text-[#5C544B]">{addressLabel}</p>
        <button
          type="button"
          onClick={onClose}
          aria-label="Fermer le menu"
          className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#5C544B] transition hover:bg-[#EAE0CF] hover:text-[#1F1B16]"
        >
          <X weight="bold" size={15} aria-hidden="true" />
        </button>
      </div>

      <div className="flex flex-col gap-1">
        <button
          type="button"
          onClick={onSetStart}
          className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-xl bg-[#1F1B16] px-3 text-xs font-semibold text-[#FAF6EE] transition hover:bg-[#332C24]"
        >
          <MapPin weight="duotone" size={15} className="shrink-0 text-[#FBBF24]" aria-hidden="true" />
          Partir d’ici
        </button>

        <button
          type="button"
          onClick={onSetDestination}
          className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-xl border border-[#DCD0BC] bg-white px-3 text-xs font-semibold text-[#1F1B16] transition hover:border-[#E8921A] hover:bg-[#FEF3C7]/60"
        >
          <Flag weight="duotone" size={15} className="shrink-0 text-[#E8921A]" aria-hidden="true" />
          Aller ici (trajet A → B)
        </button>
      </div>
    </div>
  );
}
