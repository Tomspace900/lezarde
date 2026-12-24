import { getSunPosition } from '../sun.js';

const RAD = Math.PI / 180;

/** Kasten & Young (1989) relative air mass. */
function airMass(altitudeDeg: number): number {
  return 1 / (Math.sin(altitudeDeg * RAD) + 0.50572 * Math.pow(altitudeDeg + 6.07995, -1.6364));
}

/** Clear-sky direct normal irradiance (W/m²), Meinel model. */
export function clearSkyDni(altitudeDeg: number): number {
  if (altitudeDeg <= 0) return 0;
  return 1353 * Math.pow(0.7, Math.pow(airMass(altitudeDeg), 0.678));
}

export interface ClearSkyHour {
  altitudeDeg: number;
  dni: number;
}

/** Clear-sky means over the hour starting at `startMs`, sampled every 10 minutes. */
export function clearSkyOverHour(startMs: number, lat: number, lon: number): ClearSkyHour {
  let dni = 0;
  for (let i = 0; i < 6; i++) {
    const { altitudeDeg } = getSunPosition(new Date(startMs + (i * 10 + 5) * 60_000), lat, lon);
    dni += clearSkyDni(altitudeDeg) / 6;
  }
  return {
    altitudeDeg: getSunPosition(new Date(startMs + 30 * 60_000), lat, lon).altitudeDeg,
    dni,
  };
}
