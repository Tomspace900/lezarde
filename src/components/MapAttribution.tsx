import { Popover } from '@base-ui/react/popover';
import { Info } from '@phosphor-icons/react';

interface MapAttributionProps {
  side?: 'top' | 'bottom';
  align?: 'start' | 'end';
  className?: string;
}

export function MapAttribution({
  side = 'bottom',
  align = 'start',
  className = '',
}: MapAttributionProps) {
  return (
    <Popover.Root>
      <Popover.Trigger
        aria-label="Crédits cartographiques et sources de données"
        title="Crédits carte"
        className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-[#1F1B16]/12 bg-[#FAF6EE]/92 text-[#5C544B] shadow-sm backdrop-blur-md transition hover:bg-white hover:text-[#1F1B16] ${className}`.trim()}
      >
        <Info weight="bold" size={14} aria-hidden="true" />
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          side={side}
          align={align}
          sideOffset={8}
          collisionPadding={12}
          className="z-40"
        >
          <Popover.Popup className="w-[min(270px,calc(100dvw-24px))] rounded-2xl border border-[#1F1B16]/12 bg-[#FAF6EE]/98 p-3 text-[11px] leading-relaxed text-[#5C544B] shadow-xl backdrop-blur-xl outline-none">
            <p className="mb-1 text-[10px] font-bold tracking-wider text-[#1F1B16] uppercase">
              Crédits &amp; données
            </p>
            <p className="flex flex-wrap items-center gap-x-1 gap-y-0.5">
              <a
                href="https://openfreemap.org"
                target="_blank"
                rel="noopener noreferrer"
                className="font-semibold text-[#1F1B16] underline decoration-[#1F1B16]/25 underline-offset-2 hover:decoration-[#1F1B16]"
              >
                OpenFreeMap
              </a>
              <span aria-hidden="true">·</span>
              <a
                href="https://openmaptiles.org"
                target="_blank"
                rel="noopener noreferrer"
                className="font-semibold text-[#1F1B16] underline decoration-[#1F1B16]/25 underline-offset-2 hover:decoration-[#1F1B16]"
              >
                © OpenMapTiles
              </a>
              <span aria-hidden="true">·</span>
              <a
                href="https://www.openstreetmap.org/copyright"
                target="_blank"
                rel="noopener noreferrer"
                className="font-semibold text-[#1F1B16] underline decoration-[#1F1B16]/25 underline-offset-2 hover:decoration-[#1F1B16]"
              >
                Données © contributeurs OpenStreetMap
              </a>
            </p>
            <p className="mt-1.5 border-t border-[#1F1B16]/10 pt-1.5 text-[10.5px] text-[#5C544B]">
              Bâtiments IGN / OSM · Météo{' '}
              <a
                href="https://open-meteo.com"
                target="_blank"
                rel="noopener noreferrer"
                className="font-semibold text-[#1F1B16] underline decoration-[#1F1B16]/25 underline-offset-2 hover:decoration-[#1F1B16]"
              >
                Open-Meteo
              </a>
              {' '}(Météo-France, DWD, ECMWF, Met Office, NOAA, Environnement Canada) · Observations NOAA
              Aviation Weather Center et EUMETSAT
            </p>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
