import { Popover } from '@base-ui/react/popover';
import { AirplaneTilt, CheckCircle, Question, WaveSine } from '@phosphor-icons/react';
import type { WeatherHourSlot, WeatherObservation } from '../../shared/types';

interface WeatherBadgeProps {
  text: string;
  compassDir: string;
  hasDirectSun: boolean;
  slot: WeatherHourSlot | undefined;
  /** Live observation, passed only when the selected time is now. */
  observation?: WeatherObservation;
  observationsPending?: boolean;
}

const CONFIDENCE = {
  high: {
    Icon: CheckCircle,
    tone: 'text-[#4D7C5F]',
    title: 'Prévision fiable',
    detail: 'Les modèles météo sont d’accord sur ce créneau.',
  },
  medium: {
    Icon: WaveSine,
    tone: 'text-[#4A5D73]',
    title: 'Fiabilité moyenne',
    detail: 'Les modèles météo diffèrent un peu sur ce créneau.',
  },
  low: {
    Icon: Question,
    tone: 'text-[#9A5508]',
    title: 'Prévision incertaine',
    detail: 'Les modèles météo se contredisent : le soleil peut jouer à cache-cache.',
  },
} as const;

function formatObservation({ observedAt, distanceKm, summary }: WeatherObservation): string {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(observedAt)) / 60_000));
  const where = distanceKm < 1 ? 'tout près' : `à ${distanceKm} km`;
  return `Observé il y a ${minutes} min ${where} : ${summary}`;
}

/** Temperature / sky pill of the SunDock. Opens the forecast's reliability and latest observation. */
export function WeatherBadge({
  text,
  compassDir,
  hasDirectSun,
  slot,
  observation,
  observationsPending = false,
}: WeatherBadgeProps) {
  const tone = hasDirectSun ? 'bg-[#FEF3C7] text-[#9A5508]' : 'bg-[#4A5D73]/12 text-[#334155]';
  const pill = `inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap min-[388px]:gap-1 min-[388px]:text-[10.5px] md:px-2 md:text-[11px] ${tone}`;
  const skyPill = (
    <span className={pill}>
      <span className="tabular-nums">{text}</span>
      {hasDirectSun && (
        <span className="hidden text-[#9A5508]/75 min-[340px]:inline">· {compassDir}</span>
      )}
    </span>
  );

  if (!slot?.isDay || !slot.confidence) return skyPill;

  const { Icon, tone: statusTone, title, detail } = CONFIDENCE[slot.confidence];
  return (
    <Popover.Root>
      <Popover.Trigger
        aria-label={`${text}, ${title.toLowerCase()}. Voir le détail`}
        // With a mouse, hover alone drives it: a click must not close what hover just opened.
        // Touch and keyboard still toggle it by pressing the trigger.
        openOnHover
        delay={120}
        closeDelay={120}
        onClick={(event) => {
          const { nativeEvent } = event;
          if (nativeEvent instanceof PointerEvent && nativeEvent.pointerType === 'mouse') {
            event.preventBaseUIHandler();
          }
        }}
        // Pill and status share one compact trigger, the pseudo-element extends its touch target
        className="relative inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full transition before:absolute before:-inset-x-1 before:-inset-y-2.5 before:content-[''] hover:brightness-97"
      >
        {skyPill}
        <Icon weight="bold" size={15} className={`shrink-0 ${statusTone}`} aria-hidden="true" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="start"
          sideOffset={10}
          collisionPadding={12}
          className="z-40"
        >
          <Popover.Popup className="w-[min(270px,calc(100dvw-24px))] rounded-2xl border border-[#1F1B16]/12 bg-[#FAF6EE]/98 p-3 text-[11.5px] leading-relaxed text-[#5C544B] shadow-xl backdrop-blur-xl outline-none">
            <Popover.Title className="flex items-center gap-1.5 text-[12.5px] font-bold text-[#1F1B16]">
              <Icon
                weight="duotone"
                size={16}
                className={`shrink-0 ${statusTone}`}
                aria-hidden="true"
              />
              {title}
            </Popover.Title>
            <Popover.Description className="mt-1">
              {slot.weatherLabel}, environ {slot.sunshineMin} min de soleil dans l’heure. {detail}
            </Popover.Description>
            {observationsPending && (
              <p role="status" className="mt-1.5 border-t border-[#1F1B16]/10 pt-1.5">
                Observations en direct en cours de chargement…
              </p>
            )}
            {observation && (
              <p className="mt-1.5 flex gap-1.5 border-t border-[#1F1B16]/10 pt-1.5">
                <AirplaneTilt
                  weight="duotone"
                  size={14}
                  className="mt-0.5 shrink-0 text-[#4A5D73]"
                  aria-hidden="true"
                />
                <span>{formatObservation(observation)}</span>
              </p>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
