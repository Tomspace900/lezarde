import { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Check, Cube, MapTrifold } from '@phosphor-icons/react';
import { QUALITY_PRESETS, type MapQualityTier } from '../lib/mapQuality';

interface QualitySelectorProps {
  value: MapQualityTier;
  onChange: (tier: MapQualityTier) => void;
  side?: 'top' | 'left' | 'bottom' | 'right';
  align?: 'start' | 'center' | 'end';
  className?: string;
}

const ORDERED_TIERS: MapQualityTier[] = ['2d', '3d', '3d-plus'];

export function QualitySelector({
  value,
  onChange,
  side = 'left',
  align = 'end',
  className = '',
}: QualitySelectorProps) {
  const [open, setOpen] = useState(false);
  const current = QUALITY_PRESETS[value];

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        aria-label={`Qualité de la carte : ${current.label}`}
        title={`Niveau de détail : ${current.label} (${current.description})`}
        className={`inline-flex h-9 min-w-9 cursor-pointer items-center justify-center gap-1 rounded-full border border-[#1F1B16]/12 bg-[#FAF6EE]/92 px-2.5 text-[11px] font-bold tracking-tight text-[#1F1B16] tabular-nums shadow-sm backdrop-blur-md transition hover:bg-white ${className}`.trim()}
      >
        {value === '2d' ? (
          <MapTrifold weight="duotone" size={14} className="shrink-0 text-[#4A5D73]" aria-hidden="true" />
        ) : (
          <Cube weight="duotone" size={14} className="shrink-0 text-[#E8921A]" aria-hidden="true" />
        )}
        <span>{current.shortLabel}</span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner side={side} align={align} sideOffset={8} className="z-50">
          <Popover.Popup className="w-[220px] rounded-2xl border border-[#1F1B16]/12 bg-[#FAF6EE]/98 p-1.5 shadow-xl backdrop-blur-md">
            <div className="px-2.5 pt-1 pb-1.5 text-[10px] font-bold tracking-wider text-[#6B6156] uppercase">
              Affichage de la carte
            </div>
            <div className="flex flex-col gap-0.5" role="radiogroup" aria-label="Niveau de détail 3D">
              {ORDERED_TIERS.map((tier) => {
                const preset = QUALITY_PRESETS[tier];
                const active = tier === value;
                return (
                  <button
                    key={tier}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => {
                      onChange(tier);
                      setOpen(false);
                    }}
                    className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition ${
                      active
                        ? 'bg-[#1F1B16] text-[#FAF6EE]'
                        : 'text-[#1F1B16] hover:bg-[#EFE7D8]'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-xs font-bold">
                        {tier === '2d' ? (
                          <MapTrifold
                            weight="duotone"
                            size={14}
                            className={active ? 'text-[#FAF6EE]' : 'text-[#4A5D73]'}
                            aria-hidden="true"
                          />
                        ) : (
                          <Cube
                            weight="duotone"
                            size={14}
                            className={active ? 'text-[#F3BC6B]' : 'text-[#E8921A]'}
                            aria-hidden="true"
                          />
                        )}
                        <span>{preset.label}</span>
                      </div>
                      <p
                        className={`mt-0.5 truncate text-[11px] ${
                          active ? 'text-[#FAF6EE]/75' : 'text-[#6B6156]'
                        }`}
                      >
                        {preset.description}
                      </p>
                    </div>
                    {active && <Check weight="bold" size={14} className="shrink-0 text-[#FAF6EE]" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
