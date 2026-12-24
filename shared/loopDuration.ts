/** Notches of the loop duration slider, in minutes. The router treats them as a trend, not a limit. */
export const LOOP_DURATION_STEPS = [10, 20, 30, 45, 60] as const;
export type LoopDuration = (typeof LOOP_DURATION_STEPS)[number];
export const DEFAULT_LOOP_DURATION_MIN = 30;
export const MIN_LOOP_DURATION_MIN = LOOP_DURATION_STEPS[0];
export const MAX_LOOP_DURATION_MIN = LOOP_DURATION_STEPS[LOOP_DURATION_STEPS.length - 1];
