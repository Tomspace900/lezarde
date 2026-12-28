/**
 * Monthly foliage of deciduous trees in temperate latitudes (January first): 0 = bare, 1 = full leaf.
 * Shared by the routing shade model and the 3D map so both agree on what a tree shades.
 */
const TEMPERATE_LEAF_BY_MONTH = [0, 0, 0.1, 0.55, 1, 1, 1, 1, 1, 0.85, 0.35, 0] as const;

const TROPIC_LAT = 23.5;

export function leafAmount(month1to12: number, lat: number): number {
  if (Math.abs(lat) < TROPIC_LAT) return 1;
  const month = Math.min(12, Math.max(1, Math.round(month1to12)));
  const northernIndex = lat >= 0 ? month - 1 : (month + 5) % 12;
  return TEMPERATE_LEAF_BY_MONTH[northernIndex];
}

/** Share of direct sun that goes through one isolated tree crown */
export const TREE_TRANSMISSION = { evergreen: 0.2, leafy: 0.25, bare: 0.65 } as const;

export function deciduousTreeTransmission(leaf: number): number {
  return TREE_TRANSMISSION.bare + (TREE_TRANSMISSION.leafy - TREE_TRANSMISSION.bare) * leaf;
}

/** True in the half of the year when leaves turn and fall, false when they bud and grow */
export function isLeafFall(month1to12: number, lat: number): boolean {
  return lat >= 0 ? month1to12 >= 8 : month1to12 >= 2 && month1to12 < 8;
}
