import { useEffect, useState } from 'react';
import { GpsFix, X } from '@phosphor-icons/react';
import type { GeocodeResult } from '../../shared/types';

interface AddressInputProps {
  id: string;
  badge: string;
  badgeColorClass: string;
  value: string;
  committedLabel: string;
  placeholder: string;
  onChange: (val: string) => void;
  onSelect: (result: GeocodeResult) => void;
  onLocate?: () => void;
  onClear?: () => void;
}

export function AddressInput({
  id,
  badge,
  badgeColorClass,
  value,
  committedLabel,
  placeholder,
  onChange,
  onSelect,
  onLocate,
  onClear,
}: AddressInputProps) {
  const [suggestions, setSuggestions] = useState<GeocodeResult[]>([]);

  useEffect(() => {
    const q = value.trim();
    if (q.length < 3 || q === committedLabel) {
      setSuggestions([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`);
        const data = (await res.json()) as { results?: GeocodeResult[] };
        setSuggestions(data.results ?? []);
      } catch {
        setSuggestions([]);
      }
    }, 220);
    return () => window.clearTimeout(timer);
  }, [value, committedLabel]);

  return (
    <div className="relative flex items-center">
      <label htmlFor={id} className="sr-only">
        {placeholder}
      </label>
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute left-2.5 inline-flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-bold ${badgeColorClass}`}
      >
        {badge}
      </span>
      <input
        id={id}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="street-address"
        placeholder={placeholder}
        className="min-h-9.5 w-full rounded-xl border border-[#1F1B16]/15 bg-white/90 py-1.5 pr-9 pl-9 text-[13px] text-[#1F1B16] placeholder:text-[#5C544B]/70 focus:border-[#E8921A] focus:bg-white"
      />
      {onLocate && (
        <button
          type="button"
          onClick={onLocate}
          aria-label="Utiliser ma position actuelle"
          title="Ma position"
          className="absolute right-1 inline-flex h-7.5 w-7.5 cursor-pointer items-center justify-center rounded-lg text-[#5C544B] transition hover:bg-[#F3ECE0] hover:text-[#4A5D73]"
        >
          <GpsFix weight="bold" size={16} aria-hidden="true" />
        </button>
      )}
      {!onLocate && onClear && value && (
        <button
          type="button"
          onClick={() => {
            setSuggestions([]);
            onClear();
          }}
          aria-label="Effacer la destination"
          className="absolute right-1 inline-flex h-7.5 w-7.5 cursor-pointer items-center justify-center rounded-lg text-[#5C544B] transition hover:bg-[#F3ECE0] hover:text-[#1F1B16]"
        >
          <X weight="bold" size={14} aria-hidden="true" />
        </button>
      )}

      {suggestions.length > 0 && (
        <div
          role="listbox"
          className="absolute top-[calc(100%+4px)] right-0 left-0 z-40 overflow-hidden rounded-xl border border-[#DCD0BC] bg-white shadow-xl"
        >
          {suggestions.map((item) => (
            <button
              key={`${item.lat}-${item.lon}`}
              type="button"
              role="option"
              onClick={() => {
                setSuggestions([]);
                onSelect(item);
              }}
              className="block w-full cursor-pointer px-3 py-2 text-left text-xs text-[#1F1B16] transition hover:bg-[#FEF3C7]/60"
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
