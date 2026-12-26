import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyHourWeather, type HourConditions } from '../server/weather/classify.js';
import { clearSkyDni, clearSkyOverHour } from '../server/weather/clearSky.js';
import {
  confidenceFor,
  fuseHour,
  modelSunVisibility,
  type FusedHour,
  type ModelHour,
} from '../server/weather/fusion.js';
import { buildWeatherResponse, getLocalWeather, type WeatherInputs } from '../server/weather/index.js';
import { parseMetarSky } from '../server/weather/metarSky.js';
import { applyNowcast, sunFromMetar } from '../server/weather/nowcast.js';
import { selectReports } from '../server/weather/providers/metar.js';
import { pickBestWindowStartMinutes, pickLeastBadStartMinutes } from '../src/lib/bestTime.js';

const NOON = Date.UTC(2026, 5, 21, 12);
const clearSky = clearSkyOverHour(NOON, 45, 0);

function sky(partial: Partial<ModelHour>): ModelHour {
  return { low: 0, mid: 0, high: 0, total: null, dni: null, precipMm: 0, ...partial };
}

function fused(sun: number, partial: Partial<FusedHour> = {}): FusedHour {
  return {
    sun, spread: 0, aboveLow: 1, low: 0, mid: 0, high: 0, total: 1 - sun, precipMm: 0, ...partial,
  };
}

function conditions(partial: Partial<HourConditions>): HourConditions {
  return {
    isDay: true, sun: 1, cloudCover: 0, cloudLow: 0, cloudHigh: 0, rainMm: 0, rainProb: 0,
    weatherCode: 0, temp: 18, feelsLike: 18, wind: 5, ...partial,
  };
}

test('clear-sky radiation is zero at night and realistic at noon', () => {
  assert.equal(clearSkyDni(-3), 0);
  assert.ok(clearSkyDni(60) > 850 && clearSkyDni(60) < 1000);
});

test('a full cirrus veil keeps the sun, a low stratus hides it', () => {
  const cirrus = fuseHour([{ hour: sky({ high: 1 }), weight: 1 }], clearSky);
  const stratus = fuseHour([{ hour: sky({ low: 0.9 }), weight: 1 }], clearSky);
  assert.ok(cirrus && cirrus.sun >= 0.65);
  assert.ok(stratus && stratus.sun < 0.25);
});

test('total cover is rebuilt from layers when a model does not publish it', () => {
  const result = fuseHour([{ hour: sky({ low: 0.5, mid: 0.5, total: null }), weight: 1 }], clearSky);
  assert.equal(result?.total, 0.75);
});

test('weights are renormalised over the models that answered', () => {
  const missing = sky({ low: null, mid: null, high: null, precipMm: null });
  const alone = fuseHour([{ hour: sky({ low: 0.4 }), weight: 0.2 }], clearSky);
  const withGap = fuseHour(
    [{ hour: sky({ low: 0.4 }), weight: 0.2 }, { hour: missing, weight: 0.8 }],
    clearSky
  );
  assert.deepEqual(withGap, alone);
  assert.equal(fuseHour([{ hour: missing, weight: 1 }], clearSky), null);
});

test('radiation is ignored when the sun is too low', () => {
  const lowSun = { altitudeDeg: 2, dni: 90 };
  assert.equal(modelSunVisibility(sky({ dni: 0 }), lowSun), 1);
});

test('disagreement between models lowers confidence', () => {
  const split = fuseHour(
    [{ hour: sky({ low: 1 }), weight: 1 }, { hour: sky({}), weight: 1 }],
    clearSky
  );
  assert.ok(split);
  assert.equal(confidenceFor(split.sun, split.spread), 'low');
  assert.equal(confidenceFor(0.98, 0.15), 'high');
});

test('METAR layers, precipitation and trend groups are read correctly', () => {
  const showers = parseMetarSky('LFXX 011000Z 24012KT 9999 -SHRA SCT035 BKN050 OVC080///CB 12/10 Q1008');
  assert.deepEqual(showers, { low: 0.75, mid: 1, high: 0, precipitating: true, cover: 'overcast' });

  const trend = parseMetarSky('LFXX 011000Z 24012KT 9999 FEW032 12/10 Q1008 TEMPO RA BKN010');
  assert.equal(trend?.precipitating, false);
  assert.equal(trend?.low, 0.2);

  assert.equal(parseMetarSky('LFXX 011000Z AUTO 24012KT 9999 NCD 12/10 Q1008')?.high, null);
  assert.equal(parseMetarSky('LFXX 011000Z AUTO 24012KT 9999 12/10 Q1008'), null);
  assert.equal(parseMetarSky('LFXX 011000Z 24012KT CAVOK 12/10 Q1008 RERA')?.precipitating, false);
});

test('CAVOK does not contradict a mid-level overcast it cannot rule out', () => {
  const cavok = parseMetarSky('LFXX 011000Z AUTO 24012KT CAVOK 12/10 Q1008');
  assert.ok(cavok);
  assert.ok(sunFromMetar(cavok, fused(0.1, { mid: 1, aboveLow: 0.25 })) <= 0.25);
  assert.equal(sunFromMetar(cavok, fused(0.1, { low: 1 })), 1);
});

test('observations correct the near future, fade out, and leave the past alone', () => {
  const hours = [-1, 0, 1, 2, 3, 4, 5].map((k) => ({
    startMs: NOON + k * 3_600_000,
    fused: fused(0.2, { low: 0.9 }),
  }));
  const few = parseMetarSky('LFXX 011200Z 24012KT 9999 FEW032 12/10 Q1008');
  assert.ok(few);
  const out = applyNowcast(hours, {
    nowMs: NOON + 15 * 60_000,
    stations: [{ sky: few, distanceKm: 0 }],
    satellite: { startMs: NOON - 3_600_000, ratio: 0.95 },
  });
  assert.equal(out[0], 0.2);
  assert.ok(out[1] > 0.6);
  for (let i = 2; i < 6; i++) assert.ok(out[i] < out[i - 1] && out[i] > 0.2);
  assert.equal(out[6], 0.2);
});

test('only recent reports from nearby stations are kept, nearest first', () => {
  const report = (icaoId: string, lat: number, ageMin: number, rawOb = 'XXXX 011200Z CAVOK') => ({
    icaoId, lat, lon: 0, obsTime: (NOON - ageMin * 60_000) / 1000, rawOb,
  });
  const kept = selectReports(
    [report('FAR1', 46, 10), report('OLD1', 45, 90), report('SECO', 45.2, 10), report('NEAR', 45.05, 40),
      report('NEAR', 45.05, 10, 'XXXX 011200Z OVC010')],
    45, 0, NOON
  );
  assert.deepEqual(kept.map((k) => k.stationId), ['NEAR', 'SECO']);
  assert.equal(kept[0].sky.low, 1);
});

test('classification follows expected sunshine, not total cloud cover', () => {
  const veiled = classifyHourWeather(conditions({ sun: 0.9, cloudCover: 100, cloudHigh: 100 }));
  assert.equal(veiled.skyCondition, 'sunny');
  assert.equal(veiled.weatherLabel, 'Soleil voilé');

  const gaps = classifyHourWeather(conditions({ sun: 0.5, cloudCover: 89, cloudLow: 80 }));
  assert.equal(gaps.skyCondition, 'partly-cloudy');
  assert.equal(gaps.hasDirectSun, true);
});

test('showers with sun stay walkable, steady rain does not', () => {
  const showers = classifyHourWeather(conditions({ sun: 0.45, rainMm: 0.4, rainProb: 70, weatherCode: 80 }));
  assert.equal(showers.skyCondition, 'partly-cloudy');
  assert.equal(showers.weatherLabel, 'Averses et éclaircies');

  const rain = classifyHourWeather(conditions({ sun: 0.05, rainMm: 1.2, rainProb: 90, weatherCode: 61 }));
  assert.equal(rain.skyCondition, 'rain');
  assert.equal(rain.sunshineFactor, 0);
});

/** One UTC summer day, dry and clear, that each test overrides hour by hour. */
function dayInputs(edit: (hourly: WeatherInputs['base']['hourly']) => void): WeatherInputs {
  const all = (v: number) => Array.from({ length: 24 }, () => v);
  const hourly = {
    time: all(0).map((_, h) => `2026-06-21T${String(h).padStart(2, '0')}:00`),
    temperature_2m: all(20), apparent_temperature: all(20),
    cloud_cover: all(0), cloud_cover_low: all(0), cloud_cover_mid: all(0), cloud_cover_high: all(0),
    direct_radiation: all(600), direct_normal_irradiance: all(950), sunshine_duration: all(3600),
    precipitation_probability: all(0), precipitation: all(0),
    wind_speed_10m: all(5), wind_direction_10m: all(90), weather_code: all(0),
  };
  edit(hourly);
  return { base: { timezone: 'UTC', hourly }, models: null, metars: [], satellite: null, observationsPending: false };
}

const slotAt = (inputs: WeatherInputs, hour: number) => {
  const slot = buildWeatherResponse(inputs, 45, 0, NOON).days[0].hours.find((h) => h.hour === hour);
  assert.ok(slot);
  return slot;
};

test('a single model without any observation still gives a full forecast', () => {
  const response = buildWeatherResponse(dayInputs(() => {}), 45, 0, NOON);
  assert.equal(response.days[0].verdict.canWalkInSun, true);
  assert.equal(response.observation, undefined);
  assert.deepEqual(response.sources?.map((s) => s.id), ['best_match']);
  assert.equal(slotAt(dayInputs(() => {}), 13).skyCondition, 'sunny');
});

test('hourly sums published at 15h describe the 14h slot', () => {
  const inputs = dayInputs((h) => {
    h.precipitation[15] = 2;
    h.precipitation_probability[15] = 90;
    h.direct_normal_irradiance[15] = 0;
  });
  assert.equal(slotAt(inputs, 14).rainMm, 2);
  assert.equal(slotAt(inputs, 14).rainProb, 90);
  assert.equal(slotAt(inputs, 15).rainMm, 0);
  assert.ok(slotAt(inputs, 14).sunshineFactor < slotAt(inputs, 15).sunshineFactor);
});

test('an hour of showers and sun is offered for a walk', () => {
  const inputs = dayInputs((h) => {
    h.direct_normal_irradiance.fill(430);
    h.cloud_cover_low.fill(50);
    h.precipitation.fill(0.4);
    h.precipitation_probability.fill(70);
    h.weather_code.fill(80);
  });
  const slot = slotAt(inputs, 13);
  assert.equal(slot.weatherLabel, 'Averses et éclaircies');
  assert.notEqual(slot.tier, 'unfavorable');
});

test('slow observations do not hold the forecast, and complete it on request', async (t) => {
  const forecast = dayInputs(() => {}).base;
  let releaseMetar = () => {};
  const metarReady = new Promise<void>((resolve) => (releaseMetar = resolve));
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    if (input.includes('aviationweather.gov')) {
      await metarReady;
      const obsTime = Math.floor(Date.now() / 1000) - 60;
      return Response.json([{ icaoId: 'NEAR', lat: 45, lon: 0, obsTime, rawOb: 'NEAR 011200Z FEW030' }]);
    }
    if (input.includes('satellite-api')) return Response.json({ hourly: { time: [] } });
    return Response.json(forecast);
  });

  const first = await getLocalWeather(45, 0);
  assert.equal(first.observationsPending, true);
  assert.equal(first.observation, undefined);

  const final = getLocalWeather(45, 0, true);
  releaseMetar();
  assert.equal((await final).observationsPending, undefined);
  assert.equal((await final).observation?.stationId, 'NEAR');
  assert.equal((await getLocalWeather(45, 0)).observation?.stationId, 'NEAR');
});

test('bestWindow expands contiguously up to 4 hours and records peakHour', () => {
  const inputs = dayInputs((h) => {
    h.direct_normal_irradiance.fill(0);
    h.cloud_cover_low.fill(100);
    h.direct_radiation.fill(0);
    h.sunshine_duration.fill(0);
    for (const hr of [11, 12, 13, 14, 15, 16]) {
      const idx = hr + 1;
      h.direct_normal_irradiance[idx] = hr === 14 ? 950 : 880;
      h.cloud_cover_low[idx] = hr === 14 ? 0 : 12;
      h.direct_radiation[idx] = 600;
      h.sunshine_duration[idx] = 3600;
      h.temperature_2m[idx] = hr === 14 ? 22 : 20;
      h.apparent_temperature[idx] = hr === 14 ? 22 : 20;
    }
  });
  const day = buildWeatherResponse(inputs, 45, 0, NOON).days[0];
  assert.ok(day.bestWindow);
  assert.equal(day.bestWindow.endHour - day.bestWindow.startHour, 4);
  assert.equal(day.bestWindow.peakHour, 14);
});

test('leastBadSlot includes a clear context-aware shortLabel', () => {
  const overcastInputs = dayInputs((h) => {
    h.direct_normal_irradiance.fill(0);
    h.direct_radiation.fill(0);
    h.sunshine_duration.fill(0);
    h.cloud_cover.fill(95);
    h.cloud_cover_low.fill(95);
    h.weather_code.fill(3);
  });
  const overcastDay = buildWeatherResponse(overcastInputs, 45, 0, NOON).days[0];
  assert.equal(overcastDay.bestWindow, null);
  assert.equal(overcastDay.leastBadSlot?.shortLabel, 'Moins couvert');

  const rainInputs = dayInputs((h) => {
    h.direct_normal_irradiance.fill(0);
    h.direct_radiation.fill(0);
    h.sunshine_duration.fill(0);
    h.cloud_cover.fill(100);
    h.cloud_cover_low.fill(100);
    h.precipitation.fill(1.5);
    h.precipitation_probability.fill(85);
    h.weather_code.fill(61);
    h.precipitation[14] = 0;
    h.precipitation_probability[14] = 20;
    h.weather_code[14] = 3;
  });
  const rainDay = buildWeatherResponse(rainInputs, 45, 0, NOON).days[0];
  assert.equal(rainDay.leastBadSlot?.shortLabel, 'Accalmie');
  assert.equal(rainDay.leastBadSlot?.hour, 13);
});

test('pickBestWindowStartMinutes places a 1h sunset-edge slot at :00 and centers multi-hour slots', () => {
  const oneHourDay = buildWeatherResponse(dayInputs(() => {}), 45, 0, NOON).days[0];
  oneHourDay.sunrise = '2026-12-26T08:40';
  oneHourDay.sunset = '2026-12-26T17:00';
  oneHourDay.bestWindow = {
    startHour: 16,
    endHour: 17,
    peakHour: 16,
    time: '2026-12-26T16:00',
    score: 60,
    temp: 10,
    weatherLabel: 'Ensoleillé',
    weatherIcon: 'sun',
    cloudCover: 10,
    skyCondition: 'sunny',
  };
  assert.equal(pickBestWindowStartMinutes(oneHourDay, 30), 16 * 60);
  assert.equal(pickBestWindowStartMinutes(oneHourDay, 60), 16 * 60);

  const multiHourDay = { ...oneHourDay };
  multiHourDay.bestWindow = { ...oneHourDay.bestWindow, startHour: 12, endHour: 16, peakHour: 14 };
  assert.equal(pickBestWindowStartMinutes(multiHourDay, 60), 14 * 60);

  const cloudyDay = { ...oneHourDay, bestWindow: null };
  cloudyDay.leastBadSlot = {
    hour: 13,
    time: '2026-12-26T13:00',
    label: '13h',
    temp: 10,
    rainMm: 0,
    rainProb: 10,
    weatherLabel: 'Couvert',
    weatherIcon: 'cloud',
    shortLabel: 'Moins couvert',
    reason: 'Créneau sec le moins couvert (10°C)',
  };
  assert.equal(pickLeastBadStartMinutes(cloudyDay, 30), 13 * 60);
});
