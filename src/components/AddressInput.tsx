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
  const [statusNote, setStatusNote] = useState<string | null>(null);

  useEffect(() => {
    const q = value.trim();
    if (q.length < 3 || q === committedLabel) {
      setSuggestions([]);
      setStatusNote(null);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { results?: GeocodeResult[] };
        if (controller.signal.aborted) return;
        const list = Array.isArray(data.results) ? data.results : [];
        setSuggestions(list);
        setStatusNote(list.length === 0 ? 'Aucun résultat trouvé dans la zone couverte.' : null);
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        setSuggestions([]);
        setStatusNote('Recherche momentanément indisponible.');
      }
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [value, committedLabel]);

  return (
    <div className="flex flex-col">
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
          enterKeyHint="search"
          placeholder={placeholder}
          className="min-h-9.5 w-full rounded-xl border border-[#1F1B16]/15 bg-white/90 py-1.5 pr-9 pl-9 text-[16px] text-[#1F1B16] placeholder:text-[#5C544B]/70 focus:border-[#E8921A] focus:bg-white md:text-[13px]"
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
              setStatusNote(null);
              onClear();
            }}
            aria-label="Effacer la destination"
            className="absolute right-1 inline-flex h-7.5 w-7.5 cursor-pointer items-center justify-center rounded-lg text-[#5C544B] transition hover:bg-[#F3ECE0] hover:text-[#1F1B16]"
          >
            <X weight="bold" size={14} aria-hidden="true" />
          </button>
        )}
      </div>

      {suggestions.length > 0 && (
        <div
          role="listbox"
          className="mt-1.5 overflow-hidden rounded-xl border border-[#DCD0BC] bg-white shadow-md"
        >
          {suggestions.map((item) => (
            <button
              key={`${item.label}-${item.lat}-${item.lon}`}
              type="button"
              role="option"
              onClick={() => {
                setSuggestions([]);
                setStatusNote(null);
                onSelect(item);
              }}
              className="block w-full cursor-pointer border-b border-[#F3ECE0] px-3 py-2 text-left text-xs text-[#1F1B16] transition last:border-b-0 hover:bg-[#FEF3C7]/60"
            >
              {item.label}
            </button>
          ))}
        </div>
      )}

      {suggestions.length === 0 && statusNote && (
        <p role="status" className="mt-1 px-1 text-[11px] font-medium text-[#5C544B]">
          {statusNote}
        </p>
      )}
    </div>
  );
}
