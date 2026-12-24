import { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Slider } from '@base-ui/react/slider';
import { Tabs } from '@base-ui/react/tabs';
import { Toggle } from '@base-ui/react/toggle';
import { ToggleGroup } from '@base-ui/react/toggle-group';
import {
  ArrowsClockwise,
  ArrowsDownUp,
  CaretDown,
  GpsFix,
  MapPin,
  MapPinPlus,
  Path,
  Timer,
  X,
} from '@phosphor-icons/react';
import type { GeocodeResult, RouteMode, StartPoint, StopCategory } from '../../shared/types';
import { LOOP_DURATION_STEPS, type LoopDuration } from '../../shared/loopDuration';
import { formatDuration } from '../lib/duration';
import { AddressInput } from './AddressInput';
import { StopIcon } from './Icons';

const DURATION_HINTS: Record<LoopDuration, string> = {
  10: 'La bouffée d’air',
  20: 'La boucle rapide',
  30: 'La vraie pause',
  45: 'Le grand tour',
  60: 'La sortie complète',
};
const LAST_STEP = LOOP_DURATION_STEPS.length - 1;

function loopDurationLabel(minutes: number): string {
  return `~ ${formatDuration(minutes)}`;
}

function spokenLoopDuration(minutes: number): string {
  return `environ ${formatDuration(minutes)}`;
}

const STOP_OPTIONS: {
  id: Exclude<StopCategory, 'none'>;
  label: string;
}[] = [
  { id: 'cafe', label: 'Café' },
  { id: 'restaurant', label: 'Resto' },
  { id: 'bakery', label: 'Boulangerie' },
  { id: 'bar', label: 'Bar' },
  { id: 'park', label: 'Parc' },
];

function shortenAddress(label: string): string {
  const firstPart = label.split(',')[0]?.trim() ?? label;
  return firstPart || label;
}

interface FilterChipsBarProps {
  mode: RouteMode;
  start: StartPoint;
  startInput: string;
  isStartGps?: boolean;
  destination: StartPoint | null;
  destInput: string;
  durationMin: number;
  stopType: StopCategory;
  onModeChange: (mode: RouteMode) => void;
  onStartInputChange: (val: string) => void;
  onSelectStart: (item: GeocodeResult) => void;
  onLocate: () => void;
  onDestInputChange: (val: string) => void;
  onSelectDest: (item: GeocodeResult) => void;
  onExitPointToPoint: () => void;
  onSwapEndpoints: () => void;
  onDurationChange: (min: number) => void;
  onStopChange: (stop: StopCategory) => void;
  locationOpen?: boolean;
  onLocationOpenChange?: (open: boolean) => void;
  variant?: 'floating' | 'embedded';
}

export function FilterChipsBar({
  mode,
  start,
  startInput,
  isStartGps = false,
  destination,
  destInput,
  durationMin,
  stopType,
  onModeChange,
  onStartInputChange,
  onSelectStart,
  onLocate,
  onDestInputChange,
  onSelectDest,
  onExitPointToPoint,
  onSwapEndpoints,
  onDurationChange,
  onStopChange,
  locationOpen,
  onLocationOpenChange,
  variant = 'floating',
}: FilterChipsBarProps) {
  const [internalLocOpen, setInternalLocOpen] = useState(false);
  const [popoverMode, setPopoverMode] = useState<RouteMode>(mode);
  const [durationOpen, setDurationOpen] = useState(false);
  /** Value under the thumb while dragging: routes are only recomputed on release */
  const [draftStep, setDraftStep] = useState<number | null>(null);
  const [stopOpen, setStopOpen] = useState(false);

  const isLocOpen = locationOpen !== undefined ? locationOpen : internalLocOpen;
  const setLocOpen = onLocationOpenChange ?? setInternalLocOpen;

  const shortStart = isStartGps ? 'Ma position' : shortenAddress(start.label);
  const shortDest = destination ? shortenAddress(destination.label) : null;

  const hasActiveDestination = mode === 'point-to-point' && destination !== null;
  const locationChipText = hasActiveDestination && shortDest ? `${shortStart} → ${shortDest}` : shortStart;

  const activeStopOption = STOP_OPTIONS.find((s) => s.id === stopType) ?? null;

  const baseChipClass =
    variant === 'floating'
      ? 'border-[#1F1B16]/12 bg-[#FAF6EE]/94 text-[#1F1B16] shadow-sm backdrop-blur-md hover:bg-white'
      : 'border-[#1F1B16]/12 bg-white/95 text-[#1F1B16] shadow-xs hover:border-[#E8921A]/60 hover:bg-white';

  const locationChipIcon = isStartGps ? (
    <GpsFix weight="fill" size={15} className="shrink-0 text-[#2563EB]" aria-hidden="true" />
  ) : (
    <MapPin weight="fill" size={15} className="shrink-0 text-[#1F1B16]" aria-hidden="true" />
  );

  const handleLocationOpenChange = (nextOpen: boolean) => {
    setLocOpen(nextOpen);
    if (nextOpen) {
      setPopoverMode(mode);
      if (mode === 'loop') {
        onStartInputChange('');
      }
    } else {
      setPopoverMode(mode);
      if (isStartGps) {
        if (startInput.length > 0) onStartInputChange('');
      } else if (startInput.trim() !== start.label) {
        onStartInputChange(start.label);
      }
      const committedDest = destination?.label ?? '';
      if (destInput.trim() !== committedDest) {
        onDestInputChange(committedDest);
      }
    }
  };

  const isEmbedded = variant === 'embedded';
  const isTouch = window.matchMedia('(pointer: coarse)').matches;
  const committedIdx = LOOP_DURATION_STEPS.findIndex((step) => step >= durationMin);
  const shownIdx = draftStep ?? (committedIdx === -1 ? LAST_STEP : committedIdx);
  const shownStep = LOOP_DURATION_STEPS[shownIdx];

  const locationChip = (
    <Popover.Root open={isLocOpen} onOpenChange={handleLocationOpenChange}>
      {hasActiveDestination ? (
        <div
          className={`inline-flex h-9 min-w-0 items-center overflow-hidden rounded-full border text-xs font-semibold transition ${
            isEmbedded ? 'flex-1' : 'min-w-[116px] flex-1'
          } ${baseChipClass}`}
        >
          <Popover.Trigger
            className="inline-flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 pr-1.5 pl-2.5 transition hover:bg-[#1F1B16]/4"
            aria-label="Modifier le départ ou l’arrivée"
          >
            {locationChipIcon}
            <span className="truncate">{locationChipText}</span>
            <CaretDown weight="bold" size={13} className="shrink-0 opacity-60" aria-hidden="true" />
          </Popover.Trigger>
          <button
            type="button"
            onClick={onExitPointToPoint}
            aria-label="Retirer l’arrivée et revenir en boucle"
            title="Retirer l’arrivée"
            className="inline-flex h-full w-7 shrink-0 cursor-pointer items-center justify-center border-l border-[#1F1B16]/12 text-[#5C544B] transition hover:bg-[#F3ECE0] hover:text-[#1F1B16]"
          >
            <X weight="bold" size={13} aria-hidden="true" />
          </button>
        </div>
      ) : (
        <Popover.Trigger
          className={`inline-flex h-9 min-w-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-semibold transition ${
            isEmbedded ? 'flex-1 justify-between' : 'min-w-[116px] flex-1 justify-between'
          } ${baseChipClass}`}
          aria-label="Choisir le départ, la destination ou le mode de trajet"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            {locationChipIcon}
            <span className="truncate">{locationChipText}</span>
          </span>
          <CaretDown weight="bold" size={13} className="shrink-0 opacity-60" aria-hidden="true" />
        </Popover.Trigger>
      )}

      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className="z-40"
        >
          <Popover.Popup className="w-[min(340px,calc(100dvw-24px))] rounded-2xl border border-[#1F1B16]/12 bg-[#FAF6EE]/98 p-3 shadow-2xl backdrop-blur-xl outline-none">
            <div className="flex flex-col gap-2.5">
              {/* Boucle vs Point A -> B (local to popover until destination chosen) */}
              <Tabs.Root
                value={popoverMode}
                onValueChange={(val) => {
                  const next = val as RouteMode;
                  setPopoverMode(next);
                  if (next === 'loop') {
                    if (mode === 'point-to-point') {
                      onModeChange('loop');
                    }
                    onStartInputChange('');
                  } else {
                    const committedStart = isStartGps ? '' : start.label;
                    if (startInput !== committedStart) {
                      onStartInputChange(committedStart);
                    }
                  }
                }}
              >
                <Tabs.List
                  className="grid grid-cols-2 gap-1 rounded-xl bg-[#EAE0CF]/75 p-1"
                  aria-label="Type de trajet"
                >
                  <Tabs.Tab
                    value="loop"
                    className="inline-flex min-h-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-xs font-semibold text-[#5C544B] transition hover:text-[#1F1B16] data-[active]:bg-white data-[active]:text-[#1F1B16] data-[active]:shadow-xs"
                  >
                    <ArrowsClockwise weight="bold" size={15} aria-hidden="true" />
                    Boucle
                  </Tabs.Tab>
                  <Tabs.Tab
                    value="point-to-point"
                    className="inline-flex min-h-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-xs font-semibold text-[#5C544B] transition hover:text-[#1F1B16] data-[active]:bg-white data-[active]:text-[#1F1B16] data-[active]:shadow-xs"
                  >
                    <Path weight="bold" size={15} aria-hidden="true" />
                    Point A → B
                  </Tabs.Tab>
                </Tabs.List>
              </Tabs.Root>

              {/* Start & optional Destination */}
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-1.5">
                  <div className="min-w-0 flex-1">
                    <AddressInput
                      id={`start-address-${variant}`}
                      leadingIcon="start"
                      showRoleIconWhenFocused={popoverMode === 'point-to-point'}
                      isGpsActive={isStartGps}
                      value={startInput}
                      committedLabel={start.label}
                      placeholder={
                        popoverMode === 'point-to-point'
                          ? 'Départ (adresse ou ma position)…'
                          : 'Changer de départ (adresse, ville…)…'
                      }
                      biasLat={start.lat}
                      biasLon={start.lon}
                      autoFocus={popoverMode === 'loop'}
                      onChange={onStartInputChange}
                      onSelect={(item) => {
                        onSelectStart(item);
                        if (popoverMode === 'loop') setLocOpen(false);
                      }}
                      onLocate={() => {
                        onLocate();
                        if (popoverMode === 'loop') setLocOpen(false);
                      }}
                    />
                  </div>

                  {popoverMode === 'point-to-point' && destination && (
                    <button
                      type="button"
                      onClick={onSwapEndpoints}
                      aria-label="Inverser départ et destination"
                      title="Inverser départ et destination"
                      className="inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-[#1F1B16]/12 bg-white text-[#5C544B] transition hover:bg-[#F3ECE0] hover:text-[#1F1B16]"
                    >
                      <ArrowsDownUp weight="bold" size={16} aria-hidden="true" />
                    </button>
                  )}
                </div>

                {popoverMode === 'point-to-point' && (
                  <AddressInput
                    id={`dest-address-${variant}`}
                    leadingIcon="dest"
                    showRoleIconWhenFocused
                    value={destInput}
                    committedLabel={destination?.label ?? ''}
                    placeholder="Arrivée (adresse ou carte)…"
                    biasLat={start.lat}
                    biasLon={start.lon}
                    autoFocus={!destination}
                    onChange={onDestInputChange}
                    onSelect={(item) => {
                      onSelectDest(item);
                      setLocOpen(false);
                    }}
                    onClear={() => onDestInputChange('')}
                  />
                )}
              </div>

              <p className="text-[11px] text-[#5C544B]">
                {isTouch
                  ? 'Astuce : reste appuyé sur la carte pour y placer ton départ.'
                  : 'Astuce : tu peux aussi cliquer directement sur la carte pour poser un point.'}
              </p>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );

  const durationChip = mode === 'loop' && (
    <Popover.Root open={durationOpen} onOpenChange={setDurationOpen}>
      <Popover.Trigger
        className={`inline-flex h-9 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2.5 text-xs font-semibold whitespace-nowrap tabular-nums transition ${baseChipClass}`}
        aria-label={`Durée de la boucle : ${spokenLoopDuration(durationMin)}`}
      >
        <Timer weight="bold" size={15} className="shrink-0" aria-hidden="true" />
        <span>{loopDurationLabel(durationMin)}</span>
        <CaretDown weight="bold" size={13} className="shrink-0 opacity-60" aria-hidden="true" />
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className="z-40"
        >
          <Popover.Popup className="w-[244px] rounded-2xl border border-[#1F1B16]/12 bg-[#FAF6EE]/98 p-2.5 shadow-2xl backdrop-blur-xl outline-none">
            <p className="flex items-baseline justify-between gap-2 px-1">
              <span className="text-[11px] font-bold tracking-wider text-[#5C544B] uppercase">Durée</span>
              <span className="text-sm font-bold tabular-nums text-[#1F1B16]">
                {loopDurationLabel(shownStep)}
              </span>
            </p>
            <Slider.Root
              min={0}
              max={LAST_STEP}
              step={1}
              value={shownIdx}
              onValueChange={(idx) => setDraftStep(idx)}
              onValueCommitted={(idx) => {
                setDraftStep(null);
                onDurationChange(LOOP_DURATION_STEPS[idx]);
              }}
              className="touch-none px-3 select-none"
            >
              <Slider.Control className="flex h-11 w-full cursor-pointer items-center">
                <Slider.Track className="relative h-1.5 w-full rounded-full bg-[#EAE0CF]">
                  <Slider.Indicator className="rounded-full bg-[#1F1B16]" />
                  {LOOP_DURATION_STEPS.map((step, idx) => (
                    <span
                      key={step}
                      aria-hidden="true"
                      style={{ left: `${(idx / LAST_STEP) * 100}%` }}
                      className={`absolute top-1/2 h-1 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full ${
                        idx <= shownIdx ? 'bg-[#FAF6EE]' : 'bg-[#5C544B]/55'
                      }`}
                    />
                  ))}
                  <Slider.Thumb
                    aria-label="Durée de la boucle"
                    getAriaValueText={(_, idx) => spokenLoopDuration(LOOP_DURATION_STEPS[idx])}
                    className="h-5 w-5 rounded-full border-[3px] border-white bg-[#1F1B16] shadow-md ring-1 ring-[#1F1B16]/15 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-[#E8921A]"
                  />
                </Slider.Track>
              </Slider.Control>
            </Slider.Root>
            <div
              aria-hidden="true"
              className="flex justify-between px-1 text-[10px] font-medium tabular-nums text-[#5C544B]"
            >
              <span>{loopDurationLabel(LOOP_DURATION_STEPS[0])}</span>
              <span>{loopDurationLabel(LOOP_DURATION_STEPS[LAST_STEP])}</span>
            </div>
            <p className="mt-1.5 px-1 text-[11px] leading-snug text-[#5C544B]">
              {DURATION_HINTS[shownStep]}
            </p>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );

  const stopChip = (
    <Popover.Root open={stopOpen} onOpenChange={setStopOpen}>
      {activeStopOption ? (
        <div className="inline-flex h-9 shrink-0 items-center overflow-hidden rounded-full border border-[#1F1B16] bg-[#1F1B16] text-xs font-semibold text-[#FAF6EE] shadow-xs">
          <Popover.Trigger
            className="inline-flex h-full cursor-pointer items-center gap-1.5 pr-1.5 pl-2.5 whitespace-nowrap transition hover:bg-white/10"
            aria-label={`Changer l’arrêt : ${activeStopOption.label}`}
          >
            <StopIcon category={activeStopOption.id} size={14} className="text-[#FAF6EE]" />
            <span>{activeStopOption.label}</span>
          </Popover.Trigger>
          <button
            type="button"
            onClick={() => onStopChange('none')}
            aria-label={`Retirer l’arrêt ${activeStopOption.label}`}
            title="Retirer l’arrêt"
            className="inline-flex h-full w-7 cursor-pointer items-center justify-center border-l border-white/18 text-[#FAF6EE]/80 transition hover:bg-white/15 hover:text-white"
          >
            <X weight="bold" size={13} aria-hidden="true" />
          </button>
        </div>
      ) : (
        <Popover.Trigger
          className={`inline-flex h-9 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2.5 text-xs font-semibold whitespace-nowrap transition ${baseChipClass}`}
          aria-label="Ajouter un arrêt sur le chemin"
        >
          <MapPinPlus weight="bold" size={15} className="shrink-0" aria-hidden="true" />
          <span>Arrêt</span>
          {isEmbedded && (
            <CaretDown weight="bold" size={13} className="shrink-0 opacity-60" aria-hidden="true" />
          )}
        </Popover.Trigger>
      )}

      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align="end"
          sideOffset={8}
          collisionPadding={12}
          className="z-40"
        >
          <Popover.Popup className="w-[248px] rounded-2xl border border-[#1F1B16]/12 bg-[#FAF6EE]/98 p-2.5 shadow-2xl backdrop-blur-xl outline-none">
            <p className="mb-1.5 px-1 text-[11px] font-bold tracking-wider text-[#5C544B] uppercase">
              Un arrêt en chemin ?
            </p>
            <ToggleGroup
              value={stopType === 'none' ? [] : [stopType]}
              onValueChange={(vals) => {
                onStopChange((vals[0] as StopCategory | undefined) ?? 'none');
                setStopOpen(false);
              }}
              aria-label="Choisir un type d’arrêt"
              className="flex flex-wrap gap-1.5"
            >
              {STOP_OPTIONS.map((opt) => (
                <Toggle
                  key={opt.id}
                  value={opt.id}
                  className="inline-flex min-h-8.5 cursor-pointer items-center gap-1.5 rounded-full border border-[#1F1B16]/12 bg-white px-3 text-xs font-semibold text-[#5C544B] transition hover:border-[#E8921A]/70 hover:text-[#1F1B16] data-[pressed]:border-[#1F1B16] data-[pressed]:bg-[#1F1B16] data-[pressed]:text-[#FAF6EE]"
                >
                  <StopIcon category={opt.id} size={15} />
                  <span>{opt.label}</span>
                </Toggle>
              ))}
            </ToggleGroup>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );

  if (isEmbedded) {
    return (
      <div className="flex min-w-0 flex-col gap-1.5" role="toolbar" aria-label="Paramètres de la balade">
        <div className="flex min-w-0 items-center gap-1.5">
          {locationChip}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {durationChip}
          {stopChip}
        </div>
      </div>
    );
  }

  return (
    <div
      className="no-scrollbar flex min-w-0 items-center gap-1.5 overflow-x-auto"
      role="toolbar"
      aria-label="Paramètres de la balade"
    >
      {locationChip}
      {durationChip}
      {stopChip}
    </div>
  );
}
