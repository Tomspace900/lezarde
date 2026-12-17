import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { City, Flag, GpsFix, MagnifyingGlass, MapPin, Signpost, X } from '@phosphor-icons/react';
import type { GeocodePlaceKind, GeocodeResult } from '../../shared/types';

interface AddressInputProps {
  id: string;
  leadingIcon?: 'start' | 'dest';
  /** Keep role landmark (Pin/Flag) visible while focused (true in Point A->B, false in Boucle) */
  showRoleIconWhenFocused?: boolean;
  isGpsActive?: boolean;
  value: string;
  committedLabel: string;
  placeholder: string;
  biasLat?: number;
  biasLon?: number;
  autoFocus?: boolean;
  onChange: (val: string) => void;
  onSelect: (result: GeocodeResult) => void;
  onLocate?: () => void;
  onClear?: () => void;
}

type DropdownOption =
  | { kind: 'locate'; key: string; title: string; subtitle: string }
  | {
      kind: 'place';
      key: string;
      title: string;
      subtitle: string;
      placeKind: GeocodePlaceKind;
      distanceText?: string;
      result: GeocodeResult;
    };

function normalizeQuery(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitAddressLabel(label: string): { title: string; subtitle: string } {
  const commaIdx = label.indexOf(',');
  if (commaIdx === -1) return { title: label, subtitle: '' };
  return {
    title: label.slice(0, commaIdx).trim(),
    subtitle: label.slice(commaIdx + 1).trim(),
  };
}

function formatShortDistance(meters?: number): string | undefined {
  if (meters === undefined || !Number.isFinite(meters) || meters >= 50_000) return undefined;
  if (meters < 1000) {
    const rounded = Math.max(50, Math.round(meters / 50) * 50);
    return `${rounded} m`;
  }
  const km = meters / 1000;
  return km < 10
    ? `${km.toFixed(1).replace('.', ',')} km`
    : `${Math.round(km)} km`;
}

export function AddressInput({
  id,
  leadingIcon = 'start',
  showRoleIconWhenFocused = false,
  isGpsActive = false,
  value,
  committedLabel,
  placeholder,
  biasLat,
  biasLon,
  autoFocus = false,
  onChange,
  onSelect,
  onLocate,
  onClear,
}: AddressInputProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const justFocusedRef = useRef(false);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const listboxId = useId();

  const [isFocused, setIsFocused] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [suggestions, setSuggestions] = useState<GeocodeResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  useEffect(() => {
    if (autoFocus) {
      const t = window.setTimeout(() => inputRef.current?.focus(), 20);
      return () => window.clearTimeout(t);
    }
  }, [autoFocus]);

  useEffect(() => {
    const q = value.trim();
    if (q.length < 2 || q === committedLabel) {
      setSuggestions([]);
      setSearching(false);
      setStatusNote(null);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q });
        if (biasLat !== undefined && biasLon !== undefined) {
          params.set('lat', biasLat.toFixed(4));
          params.set('lon', biasLon.toFixed(4));
        }
        const res = await fetch(`/api/geocode?${params.toString()}`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { results?: GeocodeResult[] };
        if (controller.signal.aborted) return;
        const list = Array.isArray(data.results) ? data.results : [];
        setSuggestions(list);
        setStatusNote(list.length === 0 ? 'Aucun résultat trouvé.' : null);
        setActiveIndex(list.length > 0 ? 0 : -1);
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        setSuggestions([]);
        setStatusNote('Recherche momentanément indisponible.');
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [value, committedLabel, biasLat, biasLon]);

  const options = useMemo<DropdownOption[]>(() => {
    const list: DropdownOption[] = [];

    if (onLocate) {
      const trimmed = value.trim();
      const normQ = normalizeQuery(trimmed);
      const isIdleInput = trimmed.length === 0 || trimmed === committedLabel;
      const matchesPositionKeyword =
        normQ.length >= 2 &&
        ('ma position'.startsWith(normQ) ||
          'position'.startsWith(normQ) ||
          'gps'.startsWith(normQ));

      const showLocate = isIdleInput ? !isGpsActive : matchesPositionKeyword;
      if (showLocate) {
        list.push({
          kind: 'locate',
          key: '__locate__',
          title: 'Ma position',
          subtitle: isGpsActive ? 'Actualiser le GPS' : 'Utiliser le GPS',
        });
      }
    }

    for (const item of suggestions) {
      const fallback = splitAddressLabel(item.label);
      const title = item.title || fallback.title;
      const subtitle = item.subtitle ?? fallback.subtitle;
      list.push({
        kind: 'place',
        key: `${item.label}-${item.lat}-${item.lon}`,
        title,
        subtitle,
        placeKind: item.kind ?? 'street',
        distanceText: formatShortDistance(item.distanceMeters),
        result: item,
      });
    }
    return list;
  }, [onLocate, value, committedLabel, isGpsActive, suggestions]);

  // Clamp activeIndex if option list shrinks
  useEffect(() => {
    if (activeIndex >= options.length) {
      setActiveIndex(options.length > 0 ? options.length - 1 : -1);
    }
  }, [options.length, activeIndex]);

  // Keep active option visible when navigating via keyboard
  useEffect(() => {
    if (activeIndex >= 0) {
      optionRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex]);

  const commitOption = (opt: DropdownOption) => {
    setSuggestions([]);
    setStatusNote(null);
    setIsOpen(false);
    setActiveIndex(-1);
    if (opt.kind === 'locate') {
      onLocate?.();
    } else {
      onSelect(opt.result);
    }
  };

  const handleClear = () => {
    setSuggestions([]);
    setStatusNote(null);
    setActiveIndex(-1);
    if (onClear) {
      onClear();
    } else {
      onChange('');
    }
    setIsOpen(true);
    inputRef.current?.focus();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      if (options.length === 0) return;
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setActiveIndex(0);
      } else {
        setActiveIndex((prev) => (prev + 1) % options.length);
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      if (options.length === 0) return;
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setActiveIndex(options.length - 1);
      } else {
        setActiveIndex((prev) => (prev <= 0 ? options.length - 1 : prev - 1));
      }
      return;
    }

    if (e.key === 'Enter') {
      if (!isOpen) return;
      if (activeIndex >= 0 && options[activeIndex]) {
        e.preventDefault();
        commitOption(options[activeIndex]);
      } else if (suggestions.length > 0) {
        e.preventDefault();
        const firstPlace = options.find((o) => o.kind === 'place');
        if (firstPlace) commitOption(firstPlace);
      }
      return;
    }

    if (e.key === 'Escape' && isOpen) {
      e.preventDefault();
      e.stopPropagation();
      setIsOpen(false);
      setActiveIndex(-1);
    }
  };

  const showGpsRestState = leadingIcon === 'start' && isGpsActive && !isFocused && value.length === 0;
  const displayedValue = showGpsRestState ? 'Ma position' : value;
  const showDropdown = isOpen && (options.length > 0 || Boolean(statusNote) || searching);
  const activeOptionId =
    showDropdown && activeIndex >= 0 && options[activeIndex]
      ? `${listboxId}-opt-${activeIndex}`
      : undefined;

  return (
    <div className="flex flex-col">
      <div className="relative flex items-center">
        <label htmlFor={id} className="sr-only">
          {placeholder}
        </label>

        {/* Left slot: role landmark at rest (blue GPS / ink Pin / sun Flag), search glass on focus in Loop mode */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-2.5 inline-flex h-5 w-5 items-center justify-center"
        >
          {leadingIcon === 'dest' ? (
            <Flag weight="fill" size={16} className="text-[#E8921A]" />
          ) : showGpsRestState ? (
            <GpsFix weight="fill" size={16} className="text-[#2563EB]" />
          ) : isFocused && !showRoleIconWhenFocused ? (
            <MagnifyingGlass weight="bold" size={15} className="text-[#5C544B]" />
          ) : (
            <MapPin weight="fill" size={16} className="text-[#1F1B16]" />
          )}
        </span>

        <input
          ref={inputRef}
          id={id}
          type="text"
          role="combobox"
          aria-expanded={showDropdown}
          aria-controls={showDropdown ? listboxId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={activeOptionId}
          value={displayedValue}
          onFocus={(e) => {
            setIsFocused(true);
            setIsOpen(true);
            setActiveIndex(-1);
            // Select existing address text on focus so typing immediately replaces it
            if (!isGpsActive && value.length > 0) {
              justFocusedRef.current = true;
              e.currentTarget.select();
            }
          }}
          onMouseUp={(e) => {
            if (justFocusedRef.current) {
              e.preventDefault();
              justFocusedRef.current = false;
            }
          }}
          onBlur={() => {
            justFocusedRef.current = false;
            setIsFocused(false);
            setIsOpen(false);
            setActiveIndex(-1);
          }}
          onChange={(e) => {
            justFocusedRef.current = false;
            onChange(e.target.value);
            setIsOpen(true);
          }}
          onKeyDown={(e) => {
            justFocusedRef.current = false;
            handleKeyDown(e);
          }}
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
          placeholder={placeholder}
          className={`min-h-9.5 w-full rounded-xl border border-[#1F1B16]/15 bg-white/95 py-1.5 pl-9 text-[16px] placeholder:text-[#5C544B]/70 focus:border-[#E8921A] focus:bg-white md:text-[13px] ${
            showGpsRestState ? 'font-semibold text-[#1D4ED8]' : 'font-medium text-[#1F1B16]'
          } ${!showGpsRestState && value.length > 0 ? 'pr-9' : 'pr-3'}`}
        />

        {/* Right slot: clear button whenever typed text is present (never on resting GPS state) */}
        {!showGpsRestState && value.length > 0 && (
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleClear}
            aria-label="Effacer le champ"
            title="Effacer"
            className="absolute right-1 inline-flex h-7.5 w-7.5 cursor-pointer items-center justify-center rounded-lg text-[#5C544B] transition hover:bg-[#F3ECE0] hover:text-[#1F1B16]"
          >
            <X weight="bold" size={14} aria-hidden="true" />
          </button>
        )}
      </div>

      {showDropdown && (
        <div className="mt-1.5 max-h-56 overflow-y-auto rounded-xl border border-[#DCD0BC] bg-white shadow-lg">
          {options.length > 0 && (
            <div id={listboxId} role="listbox" aria-label="Suggestions d’adresses">
              {options.map((opt, idx) => {
                const isActive = idx === activeIndex;
                const isLocate = opt.kind === 'locate';
                return (
                  <button
                    key={opt.key}
                    id={`${listboxId}-opt-${idx}`}
                    ref={(el) => {
                      optionRefs.current[idx] = el;
                    }}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={isActive}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => commitOption(opt)}
                    className={`flex min-h-11 w-full cursor-pointer items-center gap-2.5 border-b border-[#F3ECE0] px-3 py-2 text-left transition last:border-b-0 ${
                      isActive ? 'bg-[#FEF3C7]/85' : 'hover:bg-[#FAF6EE]'
                    }`}
                  >
                    {isLocate ? (
                      <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#2563EB]/12 text-[#2563EB]">
                        <GpsFix weight="fill" size={14} aria-hidden="true" />
                      </span>
                    ) : opt.placeKind === 'city' ? (
                      <City
                        weight="regular"
                        size={15}
                        className="ml-0.5 shrink-0 text-[#5C544B]"
                        aria-hidden="true"
                      />
                    ) : (
                      <Signpost
                        weight="regular"
                        size={15}
                        className="ml-0.5 shrink-0 text-[#5C544B]"
                        aria-hidden="true"
                      />
                    )}
                    <span className="min-w-0 flex-1">
                      <span
                        className={`block truncate text-xs font-semibold ${
                          isLocate ? 'text-[#1D4ED8]' : 'text-[#1F1B16]'
                        }`}
                      >
                        {opt.title}
                      </span>
                      {opt.subtitle && (
                        <span className="block truncate text-[11px] text-[#5C544B]">
                          {opt.subtitle}
                        </span>
                      )}
                    </span>
                    {opt.kind === 'place' && opt.distanceText && (
                      <span className="shrink-0 text-[11px] font-medium tabular-nums text-[#5C544B]/80">
                        {opt.distanceText}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {searching && suggestions.length === 0 && (
            <p className="px-3 py-2.5 text-[11px] font-medium text-[#5C544B]">
              Recherche d’adresses…
            </p>
          )}

          {!searching && suggestions.length === 0 && statusNote && (
            <p role="status" className="px-3 py-2.5 text-[11px] font-medium text-[#5C544B]">
              {statusNote}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
