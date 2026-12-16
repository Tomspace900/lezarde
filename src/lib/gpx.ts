import type { RouteLoop } from '../../shared/types';

function escapeXml(str: string): string {
  return str.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

export function downloadLoopGpx(loop: RouteLoop): void {
  const pts = loop.fullCoords
    .map(([lon, lat]) => `      <trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"></trkpt>`)
    .join('\n');
  const sunTag = loop.hasDirectSun ? `${loop.sunPct}% soleil` : 'parcours calme';
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Lézarde" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>${escapeXml(loop.title)} (${sunTag})</name>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>`;
  const blob = new Blob([gpx], { type: 'application/gpx+xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `lezarde-${loop.id}.gpx`;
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
