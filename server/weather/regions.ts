export interface WeightedModel {
  id: string;
  label: string;
  weight: number;
}

/**
 * Model line-ups by broad region. Open-Meteo answers `null` outside a model's domain, so a regional
 * model can be listed for a whole continent: fusion renormalises weights over what is available.
 *
 * European weights are rounded from a least-squares fit on a year of measured hourly sunshine at a few
 * French stations, then checked on other stations. Rescore any change with `scripts/weather-backtest.ts`.
 * Météo-France is represented by the cloud layers of AROME HD only: its direct radiation was the
 * least accurate of all the models tested. The other regions are not calibrated yet.
 */
const EUROPE: WeightedModel[] = [
  { id: 'ecmwf_ifs025', label: 'ECMWF', weight: 0.28 },
  { id: 'icon_d2', label: 'ICON-D2 (DWD)', weight: 0.22 },
  { id: 'icon_eu', label: 'ICON-EU (DWD)', weight: 0.18 },
  { id: 'meteofrance_arome_france_hd', label: 'AROME HD (Météo-France)', weight: 0.18 },
  { id: 'ukmo_seamless', label: 'UK Met Office', weight: 0.16 },
];

const NORTH_AMERICA: WeightedModel[] = [
  { id: 'ecmwf_ifs025', label: 'ECMWF', weight: 0.3 },
  { id: 'gfs_hrrr', label: 'HRRR (NOAA)', weight: 0.25 },
  { id: 'gem_seamless', label: 'GEM (Canada)', weight: 0.15 },
  { id: 'icon_seamless', label: 'ICON (DWD)', weight: 0.15 },
  { id: 'ukmo_seamless', label: 'UK Met Office', weight: 0.15 },
];

const WORLD: WeightedModel[] = [
  { id: 'ecmwf_ifs025', label: 'ECMWF', weight: 0.35 },
  { id: 'icon_seamless', label: 'ICON (DWD)', weight: 0.25 },
  { id: 'ukmo_seamless', label: 'UK Met Office', weight: 0.2 },
  { id: 'gfs_seamless', label: 'GFS (NOAA)', weight: 0.2 },
];

export function modelsForLocation(lat: number, lon: number): WeightedModel[] {
  if (lat >= 29.5 && lat <= 70.5 && lon >= -23.5 && lon <= 45) return EUROPE;
  if (lat >= 15 && lat <= 72 && lon >= -170 && lon <= -50) return NORTH_AMERICA;
  return WORLD;
}
