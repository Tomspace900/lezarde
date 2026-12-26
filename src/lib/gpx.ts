import type { RouteLoop, SunnySide } from '../../shared/types';
import { formatDuration } from './duration';

function escapeXml(str: string): string {
  return str.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

export async function downloadLoopGpx(loop: RouteLoop): Promise<void> {
  const pts = loop.fullCoords
    .map(([lon, lat]) => `      <trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"></trkpt>`)
    .join('\n');
  const sunTag = loop.hasDirectSun
    ? `${loop.sunPct}% soleil`
    : (loop.greenPct ?? 0) >= 8
      ? `${loop.greenPct}% parcs`
      : formatDuration(loop.durationMin);
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Lézarde" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>${escapeXml(loop.title)} (${sunTag})</name>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>`;

  const filename = `lezarde-${loop.id}.gpx`;
  const isIosOrStandalone =
    typeof navigator !== 'undefined' &&
    (/iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ||
      window.matchMedia('(display-mode: standalone)').matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true);

  if (isIosOrStandalone && typeof navigator.share === 'function' && typeof navigator.canShare === 'function') {
    for (const mime of ['application/gpx+xml', 'text/xml']) {
      try {
        const file = new File([gpx], filename, { type: mime });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: loop.title,
          });
          return;
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
      }
    }
  }

  const blob = new Blob([gpx], { type: 'application/gpx+xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function computeLoopProgress(
  coords: [number, number][],
  lat: number,
  lon: number,
  lastIdx = 0
): { remainingMeters: number; offTrackMeters: number; matchedIdx: number } {
  if (coords.length < 2) return { remainingMeters: 0, offTrackMeters: 0, matchedIdx: 0 };
  const mPerLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const cum = [0];
  for (let i = 1; i < coords.length; i++) {
    const seg = Math.hypot(
      (coords[i][1] - coords[i - 1][1]) * 111132,
      (coords[i][0] - coords[i - 1][0]) * mPerLon
    );
    cum.push(cum[i - 1] + seg);
  }

  // Prefer forward-biased local window around lastIdx so loops don't jump to the final vertex at start
  const windowStart = Math.max(0, lastIdx - 3);
  const windowEnd = Math.min(coords.length - 1, Math.max(lastIdx + 25, Math.floor(coords.length * 0.45)));

  let bestIdx = windowStart;
  let bestDist = Infinity;
  for (let i = windowStart; i <= windowEnd; i++) {
    const d = Math.hypot((coords[i][1] - lat) * 111132, (coords[i][0] - lon) * mPerLon);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }

  // Fallback to full scan only if user jumped far off the local window
  if (bestDist > 85) {
    for (let i = 0; i < coords.length; i++) {
      const d = Math.hypot((coords[i][1] - lat) * 111132, (coords[i][0] - lon) * mPerLon);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
  }

  const total = cum[cum.length - 1];
  return {
    remainingMeters: Math.max(0, total - cum[bestIdx]),
    offTrackMeters: bestDist,
    matchedIdx: bestIdx,
  };
}

export interface WalkGuidance {
  remainingMeters: number;
  offTrackMeters: number;
  matchedIdx: number;
  nextCueText: string | null;
  sunnySideLabel: string | null;
}

function formatSunnySideLabel(
  side: SunnySide | null | undefined,
  hasDirectSun: boolean,
  isShadeMode: boolean,
  inGreenery = false
): string | null {
  if (!hasDirectSun || !side) return null;
  if (inGreenery) {
    if (side === 'none') return 'Allée à l’ombre';
    return 'Allée au soleil';
  }
  if (isShadeMode) {
    if (side === 'left') return 'Trottoir droit à l’ombre';
    if (side === 'right') return 'Trottoir gauche à l’ombre';
    if (side === 'none') return 'Rue ombragée';
    return 'En plein soleil';
  }
  if (side === 'left') return 'Trottoir gauche au soleil';
  if (side === 'right') return 'Trottoir droit au soleil';
  if (side === 'both') return '2 trottoirs au soleil';
  return 'À l’ombre';
}

export function computeWalkGuidance(
  loop: RouteLoop,
  lat: number,
  lon: number,
  lastIdx = 0
): WalkGuidance {
  const prog = computeLoopProgress(loop.fullCoords, lat, lon, lastIdx);
  const coords = loop.fullCoords;
  if (coords.length < 2) {
    return { ...prog, nextCueText: null, sunnySideLabel: null };
  }

  const mPerLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const cum = new Float64Array(coords.length);
  for (let i = 1; i < coords.length; i++) {
    cum[i] =
      cum[i - 1] +
      Math.hypot(
        (coords[i][1] - coords[i - 1][1]) * 111132,
        (coords[i][0] - coords[i - 1][0]) * mPerLon
      );
  }
  const curDist = cum[prog.matchedIdx] ?? 0;

  // Locate current segment and upcoming street changes from flattened segments
  let segCursor = 0;
  let currentStreet: string | null = null;
  let currentSide: SunnySide | null = null;
  let currentInGreenery = false;
  let nextStreetCue: { dist: number; label: string } | null = null;

  for (const seg of loop.segments) {
    const segLenCoords = Math.max(0, seg.coords.length - 1);
    const segStartIdx = segCursor;
    const segEndIdx = Math.min(coords.length - 1, segCursor + segLenCoords);
    if (prog.matchedIdx >= segStartIdx && prog.matchedIdx <= segEndIdx) {
      currentStreet = seg.streetName ?? null;
      currentSide = seg.sunnySide ?? (seg.inSun ? 'both' : 'none');
      currentInGreenery = Boolean(seg.inGreenery);
    } else if (segStartIdx > prog.matchedIdx && seg.streetName && seg.streetName !== currentStreet) {
      const aheadDist = Math.round(cum[segStartIdx] - curDist);
      if (aheadDist > 15 && aheadDist <= 450 && !nextStreetCue) {
        nextStreetCue = { dist: aheadDist, label: seg.streetName };
      }
    }
    segCursor = segEndIdx;
  }

  // Check upcoming stop or spot within 400 m ahead along the route
  const findAheadPoi = (poiLat: number, poiLon: number, label: string): { dist: number; label: string } | null => {
    let bestPoiIdx = -1;
    let bestPoiD = Infinity;
    for (let i = prog.matchedIdx; i < coords.length; i++) {
      const d = Math.hypot((coords[i][1] - poiLat) * 111132, (coords[i][0] - poiLon) * mPerLon);
      if (d < bestPoiD) {
        bestPoiD = d;
        bestPoiIdx = i;
      }
    }
    if (bestPoiIdx >= prog.matchedIdx && bestPoiD < 95) {
      const ahead = Math.round(cum[bestPoiIdx] - curDist);
      if (ahead >= 10 && ahead <= 400) {
        return { dist: ahead, label };
      }
    }
    return null;
  };

  let bestLandmark: { dist: number; label: string } | null = loop.stop
    ? findAheadPoi(loop.stop.lat, loop.stop.lon, loop.stop.name)
    : null;
  for (const sp of loop.spots) {
    const cand = findAheadPoi(sp.lat, sp.lon, sp.name);
    if (cand && (!bestLandmark || cand.dist < bestLandmark.dist)) {
      bestLandmark = cand;
    }
  }

  let nextCueText: string | null = null;
  const pickedCue =
    bestLandmark && (!nextStreetCue || bestLandmark.dist <= nextStreetCue.dist + 40)
      ? bestLandmark
      : nextStreetCue;
  if (pickedCue) {
    const roundedDist = Math.max(10, Math.round(pickedCue.dist / 10) * 10);
    nextCueText = `Dans ${roundedDist} m · ${pickedCue.label}`;
  } else if (currentStreet) {
    nextCueText = `Sur ${currentStreet}`;
  }

  const sunnySideLabel = formatSunnySideLabel(
    currentSide,
    loop.hasDirectSun,
    loop.effectivePreference === 'shade',
    currentInGreenery
  );

  return {
    ...prog,
    nextCueText,
    sunnySideLabel,
  };
}
