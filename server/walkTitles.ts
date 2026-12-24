import type { SkyCondition } from '../shared/types.js';

const WEEKDAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];

export interface WalkTitleContext {
  /** Local date of the walk, YYYY-MM-DD */
  dateStr: string;
  /** Local hour of the walk, 0..23 */
  hour: number;
  isDay: boolean;
  hasDirectSun: boolean;
  skyCondition: SkyCondition;
  preference: 'sun' | 'shade';
}

function momentOf({ hour, isDay }: WalkTitleContext): string {
  if (!isDay) return hour >= 5 && hour < 12 ? 'avant l’aube' : 'nocturne';
  if (hour < 11) return 'du matin';
  if (hour < 14) return 'du midi';
  if (hour < 18) return 'de l’après-midi';
  return 'du soir';
}

function ambianceOf(ctx: WalkTitleContext): string | null {
  if (!ctx.isDay) return null;
  if (ctx.hasDirectSun) return ctx.preference === 'shade' ? 'au frais' : 'au soleil';
  if (ctx.skyCondition === 'rain') return 'sous la pluie';
  return 'sous les nuages';
}

/** Distinct names for walks without any landmark on the way, from the moment they take place. */
export function contextualWalkTitles(ctx: WalkTitleContext): string[] {
  const moment = momentOf(ctx);
  const weekday = WEEKDAYS[new Date(`${ctx.dateStr}T12:00:00Z`).getUTCDay()];
  return [
    `Balade ${moment}`,
    `Sortie du ${weekday}`,
    `Virée ${ambianceOf(ctx) ?? moment}`,
    `Promenade ${moment}`,
    `Escapade du ${weekday}`,
  ];
}
