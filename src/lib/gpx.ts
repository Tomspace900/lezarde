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
  lon: number
): { remainingMeters: number; offTrackMeters: number } {
  if (coords.length < 2) return { remainingMeters: 0, offTrackMeters: 0 };
  let bestIdx = 0;
  let bestDist = Infinity;
  const cum = [0];

  for (let i = 0; i < coords.length; i++) {
    const d = Math.hypot((coords[i][1] - lat) * 111132, (coords[i][0] - lon) * 79000);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
    if (i > 0) {
      const seg = Math.hypot(
        (coords[i][1] - coords[i - 1][1]) * 111132,
        (coords[i][0] - coords[i - 1][0]) * 79000
      );
      cum.push(cum[i - 1] + seg);
    }
  }
  const total = cum[cum.length - 1];
  return { remainingMeters: Math.max(0, total - cum[bestIdx]), offTrackMeters: bestDist };
}
