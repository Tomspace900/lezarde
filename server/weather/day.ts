import type {
  BestWindow,
  LeastBadSlot,
  PossibleWindow,
  WeatherDay,
  WeatherDayVerdict,
  WeatherHourSlot,
} from '../../shared/types.js';

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function fmtTempFr(temp: number): string {
  return String(temp).replace('.', ',');
}

function hasDirectSunCondition(slot: WeatherHourSlot): boolean {
  return slot.skyCondition === 'sunny' || slot.skyCondition === 'partly-cloudy';
}

function computeBestWindow(daytimeHours: WeatherHourSlot[]): {
  bestSlot: WeatherHourSlot | null;
  bestWindow: BestWindow | null;
} {
  const sunnyCandidates = daytimeHours.filter(
    (x) => hasDirectSunCondition(x) && x.walkScore >= 30
  );
  const bestSlot = sunnyCandidates.reduce<WeatherHourSlot | null>((best, cur) => {
    if (!best) return cur;
    if (cur.walkScore !== best.walkScore) return cur.walkScore > best.walkScore ? cur : best;
    if (cur.sunshineFactor !== best.sunshineFactor) {
      return cur.sunshineFactor > best.sunshineFactor ? cur : best;
    }
    return Math.abs(cur.hour - 14) < Math.abs(best.hour - 14) ? cur : best;
  }, null);

  if (!bestSlot) {
    return { bestSlot: null, bestWindow: null };
  }

  const bi = daytimeHours.findIndex((x) => x.hour === bestSlot.hour);
  const isEligibleNeighbor = (slot: WeatherHourSlot | null): slot is WeatherHourSlot =>
    slot !== null &&
    hasDirectSunCondition(slot) &&
    slot.isDay &&
    slot.walkScore >= 30 &&
    slot.walkScore >= bestSlot.walkScore * 0.78;

  // Expand contiguously both left and right from bestSlot up to 4 hours wide.
  let startIdx = bi;
  let endIdx = bi;
  const MAX_WINDOW_HOURS = 4;
  while (endIdx - startIdx + 1 < MAX_WINDOW_HOURS) {
    const leftSlot =
      startIdx > 0 && daytimeHours[startIdx - 1].hour === daytimeHours[startIdx].hour - 1
        ? daytimeHours[startIdx - 1]
        : null;
    const rightSlot =
      endIdx + 1 < daytimeHours.length &&
      daytimeHours[endIdx + 1].hour === daytimeHours[endIdx].hour + 1
        ? daytimeHours[endIdx + 1]
        : null;
    const leftOk = isEligibleNeighbor(leftSlot);
    const rightOk = isEligibleNeighbor(rightSlot);
    if (!leftOk && !rightOk) break;
    if (leftOk && (!rightOk || leftSlot.walkScore >= rightSlot.walkScore)) {
      startIdx -= 1;
    } else {
      endIdx += 1;
    }
  }

  const startSlot = daytimeHours[startIdx];
  const endHour = daytimeHours[endIdx].hour + 1;

  return {
    bestSlot,
    bestWindow: {
      startHour: startSlot.hour,
      endHour,
      peakHour: bestSlot.hour,
      time: startSlot.time,
      score: bestSlot.walkScore,
      temp: bestSlot.temp,
      weatherLabel: bestSlot.weatherLabel,
      weatherIcon: bestSlot.weatherIcon,
      cloudCover: bestSlot.cloudCover,
      skyCondition: bestSlot.skyCondition,
    },
  };
}

function computePossibleWindow(
  daytimeHours: WeatherHourSlot[],
  bestWindow: BestWindow
): PossibleWindow | null {
  const walkable = daytimeHours.filter((x) => x.tier === 'recommended' || x.tier === 'possible');
  if (walkable.length === 0) return null;

  interface Run {
    startHour: number;
    endHour: number;
    scoreSum: number;
    includesBest: boolean;
  }

  const runs: Run[] = [];
  let curStart = walkable[0].hour;
  let curPrevHour = walkable[0].hour;
  let curScoreSum = walkable[0].walkScore;

  const pushRun = (startHour: number, lastHour: number, scoreSum: number) => {
    const endHour = lastHour + 1;
    runs.push({
      startHour,
      endHour,
      scoreSum,
      includesBest: startHour <= bestWindow.startHour && endHour >= bestWindow.endHour,
    });
  };

  for (let i = 1; i < walkable.length; i++) {
    const slot = walkable[i];
    if (slot.hour === curPrevHour + 1) {
      curPrevHour = slot.hour;
      curScoreSum += slot.walkScore;
    } else {
      pushRun(curStart, curPrevHour, curScoreSum);
      curStart = slot.hour;
      curPrevHour = slot.hour;
      curScoreSum = slot.walkScore;
    }
  }
  pushRun(curStart, curPrevHour, curScoreSum);

  runs.sort((a, b) => {
    const lenDiff = b.endHour - b.startHour - (a.endHour - a.startHour);
    if (lenDiff !== 0) return lenDiff;
    if (a.includesBest !== b.includesBest) return a.includesBest ? -1 : 1;
    return b.scoreSum - a.scoreSum;
  });

  const widest = runs[0];
  const bestDuration = bestWindow.endHour - bestWindow.startHour;
  if (widest.endHour - widest.startHour <= bestDuration) {
    return null;
  }
  return {
    startHour: widest.startHour,
    endHour: widest.endHour,
  };
}

function describeLeastBadSlot(
  slot: WeatherHourSlot,
  dayStatus: 'rain' | 'overcast'
): { shortLabel: string; reason: string; sublineDetail: string } {
  const tempRounded = Math.round(slot.temp);

  if (slot.rainMm === 0 && slot.rainProb < 40 && slot.skyCondition !== 'rain') {
    if (dayStatus === 'rain') {
      return {
        shortLabel: 'Accalmie',
        reason: `Accalmie sèche (${tempRounded}°C)`,
        sublineDetail: `accalmie sèche, ${tempRounded}°C`,
      };
    }
    if (slot.cloudCover < 85) {
      return {
        shortLabel: 'Éclaircie',
        reason: `Éclaircie timide (${tempRounded}°C)`,
        sublineDetail: `moins couvert, ${tempRounded}°C`,
      };
    }
    return {
      shortLabel: 'Moins couvert',
      reason: `Créneau sec le moins couvert (${tempRounded}°C)`,
      sublineDetail: `sec mais couvert, ${tempRounded}°C`,
    };
  }

  if (slot.rainMm === 0) {
    return {
      shortLabel: 'Accalmie',
      reason: `Accalmie relative (${tempRounded}°C)`,
      sublineDetail: `accalmie relative, ${tempRounded}°C`,
    };
  }

  const rainStr = fmtTempFr(slot.rainMm);
  if (slot.rainMm <= 0.5) {
    return {
      shortLabel: 'Pluie faible',
      reason: `Pluie la plus faible (${rainStr} mm · ${tempRounded}°C)`,
      sublineDetail: `pluie faible, ${tempRounded}°C`,
    };
  }

  return {
    shortLabel: 'Moins pluvieux',
    reason: `Pluie la moins forte (${rainStr} mm · ${tempRounded}°C)`,
    sublineDetail: `${rainStr} mm, ${tempRounded}°C`,
  };
}

function computeLeastBadSlot(
  daytimeHours: WeatherHourSlot[],
  dayStatus: 'rain' | 'overcast'
): { slot: WeatherHourSlot; leastBad: LeastBadSlot; sublineDetail: string } | null {
  const coreHours = daytimeHours.filter((x) => x.hour >= 9 && x.hour <= 17);
  const daylightCore = coreHours.filter((x) => x.isDay);
  const pool = daylightCore.length > 0 ? daylightCore : coreHours.length > 0 ? coreHours : daytimeHours;
  if (pool.length === 0) return null;

  const picked = [...pool].sort(
    (a, b) =>
      a.rainMm - b.rainMm ||
      a.rainProb - b.rainProb ||
      a.cloudCover - b.cloudCover ||
      b.temp - a.temp ||
      Math.abs(a.hour - 13) - Math.abs(b.hour - 13)
  )[0];

  const { shortLabel, reason, sublineDetail } = describeLeastBadSlot(picked, dayStatus);
  return {
    slot: picked,
    sublineDetail,
    leastBad: {
      hour: picked.hour,
      time: picked.time,
      label: picked.label,
      temp: picked.temp,
      rainMm: picked.rainMm,
      rainProb: picked.rainProb,
      weatherLabel: picked.weatherLabel,
      weatherIcon: picked.weatherIcon,
      shortLabel,
      reason,
    },
  };
}

/** Assembles one day: selectable hours, best window, tiers and headline. Sets each slot's `tier`. */
export function buildWeatherDay(
  date: string,
  hours: WeatherHourSlot[],
  idx: number,
  sunriseIso: string | null,
  sunsetIso: string | null
): WeatherDay {
  const dayWord = idx === 0 ? "aujourd'hui" : 'demain';
  const parsedSunriseHour = sunriseIso ? Number(sunriseIso.split('T')[1]?.slice(0, 2)) : NaN;
  const parsedSunsetHour = sunsetIso ? Number(sunsetIso.split('T')[1]?.slice(0, 2)) : NaN;
  const minHour = Number.isFinite(parsedSunriseHour) ? clamp(Math.min(8, parsedSunriseHour), 5, 10) : 8;
  const maxHour = Number.isFinite(parsedSunsetHour) ? clamp(Math.max(19, parsedSunsetHour + 1), 17, 23) : 20;
  const daytimeHours = hours.filter(
    (x) => x.hour >= 5 && x.hour <= 23 && (x.isDay || (x.hour >= minHour && x.hour <= maxHour))
  );

  const { bestSlot, bestWindow } = computeBestWindow(daytimeHours);

  const activeDaySlots = daytimeHours.filter((x) => x.isDay);
  const sampleSlots = activeDaySlots.length > 0 ? activeDaySlots : daytimeHours;
  const rainHours = sampleSlots.filter((x) => x.skyCondition === 'rain').length;
  const nonSunnyStatus: 'rain' | 'overcast' =
    rainHours >= sampleSlots.length * 0.5 ? 'rain' : 'overcast';

  let possibleWindow: PossibleWindow | null = null;
  let leastBadSlot: LeastBadSlot | null = null;
  let leastBadSublineDetail: string | null = null;

  if (bestWindow) {
    for (const slot of daytimeHours) {
      if (slot.hour >= bestWindow.startHour && slot.hour < bestWindow.endHour) {
        slot.tier = 'recommended';
      } else if (hasDirectSunCondition(slot) && slot.walkScore >= 25) {
        slot.tier = 'possible';
      } else {
        slot.tier = 'unfavorable';
      }
    }
    possibleWindow = computePossibleWindow(daytimeHours, bestWindow);
  } else {
    for (const slot of daytimeHours) {
      slot.tier = 'unfavorable';
    }
    const leastBadResult = computeLeastBadSlot(daytimeHours, nonSunnyStatus);
    if (leastBadResult) {
      leastBadResult.slot.tier = 'least-bad';
      leastBadSlot = leastBadResult.leastBad;
      leastBadSublineDetail = leastBadResult.sublineDetail;
    }
  }

  let verdict: WeatherDayVerdict;
  if (bestWindow && bestSlot) {
    const status = bestSlot.skyCondition === 'sunny' ? 'sunny' : 'mixed';
    const tempStr = fmtTempFr(bestWindow.temp);
    const headline = possibleWindow
      ? `Meilleur moment : ${bestWindow.startHour}h – ${bestWindow.endHour}h · ${tempStr}°C`
      : status === 'sunny'
        ? `Un rayon perce entre ${bestWindow.startHour}h et ${bestWindow.endHour}h · ${tempStr}°C`
        : `Quelques éclaircies entre ${bestWindow.startHour}h et ${bestWindow.endHour}h · ${tempStr}°C`;
    const subline = possibleWindow
      ? `Balade au soleil possible de ${possibleWindow.startHour}h à ${possibleWindow.endHour}h`
      : bestWindow.weatherLabel;
    verdict = {
      status,
      canWalkInSun: true,
      headline,
      subline,
    };
  } else if (nonSunnyStatus === 'rain') {
    verdict = {
      status: 'rain',
      canWalkInSun: false,
      headline: `Pluie prévue ${dayWord} — pas de sortie au soleil`,
      subline:
        leastBadSlot && leastBadSublineDetail
          ? `Le moins pire : ${leastBadSlot.hour}h (${leastBadSublineDetail})`
          : 'Parcours agréables proposés sans recherche de soleil',
    };
  } else {
    verdict = {
      status: 'overcast',
      canWalkInSun: false,
      headline: `Ciel couvert ${dayWord} — pas de soleil direct`,
      subline:
        leastBadSlot && leastBadSublineDetail
          ? `Le moins pire : ${leastBadSlot.hour}h (${leastBadSublineDetail})`
          : 'Parcours agréables proposés sans recherche de soleil',
    };
  }

  return {
    date,
    label: idx === 0 ? "Aujourd'hui" : 'Demain',
    sunrise: sunriseIso,
    sunset: sunsetIso,
    hours: daytimeHours,
    bestWindow,
    possibleWindow,
    leastBadSlot,
    verdict,
  };
}
