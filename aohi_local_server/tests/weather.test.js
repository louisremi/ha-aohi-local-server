'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

// Every weather test drives weather.js through the stubbed global.fetch that
// helpers.js installs.
const { fakeHomeAssistant, startWeather, waitFor } = require('./helpers');

const icon = (number, night = false) =>
  `//cdn.weatherapi.com/weather/64x64/${night ? 'night' : 'day'}/${number}.png`;

// What each Home Assistant condition is meant to become on the display. Written
// out rather than imported from weather.js: the firmware draws these codes, so
// a change here is a change to what a real charger will paint.
const CONDITIONS = {
  'clear-night': { code: 1000, text: 'Clear', icon: 113, night: true },
  cloudy: { code: 1006, text: 'Cloudy', icon: 119 },
  exceptional: { code: 1009, text: 'Overcast', icon: 122 },
  fog: { code: 1135, text: 'Fog', icon: 248 },
  hail: { code: 1237, text: 'Ice pellets', icon: 350 },
  lightning: { code: 1087, text: 'Thundery outbreaks possible', icon: 200 },
  'lightning-rainy': { code: 1276, text: 'Moderate or heavy rain with thunder', icon: 389 },
  partlycloudy: { code: 1003, text: 'Partly cloudy', icon: 116 },
  pouring: { code: 1195, text: 'Heavy rain', icon: 308 },
  rainy: { code: 1189, text: 'Moderate rain', icon: 302 },
  snowy: { code: 1213, text: 'Light snow', icon: 326 },
  'snowy-rainy': { code: 1204, text: 'Light sleet', icon: 317 },
  sunny: { code: 1000, text: 'Sunny', icon: 113 },
  windy: { code: 1003, text: 'Partly cloudy', icon: 116 },
  'windy-variant': { code: 1006, text: 'Cloudy', icon: 119 },
};

/** Wait until the first reading has been applied; 10 °C is the fake's default. */
const firstReading = (weather) => waitFor(
  () => weather.snapshot().temp_c === 10, 'the first reading');

test('every Home Assistant condition maps to the code, text and icon', async (t) => {
  for (const [state, expected] of Object.entries(CONDITIONS)) {
    const ha = fakeHomeAssistant(t, {
      reading: { state, attributes: { temperature: 10 } },
      sun: 'above_horizon',
    });
    const { weather } = startWeather(ha);
    await firstReading(weather);

    assert.deepEqual(weather.snapshot().condition, {
      text: expected.text,
      code: expected.code,
      icon: icon(expected.icon, expected.night),
    }, state);
  }
});

test('clear-night is night even while the sun is up', async (t) => {
  const ha = fakeHomeAssistant(t, {
    reading: { state: 'clear-night', attributes: { temperature: 10 } },
    sun: 'above_horizon',
  });
  const { weather } = startWeather(ha);
  await firstReading(weather);

  assert.deepEqual(weather.snapshot().condition, {
    text: 'Clear',
    code: 1000,
    icon: icon(113, true),
  });
  assert.ok(!ha.calls.includes('states/sun.sun'), 'clear-night needs no sun state');
});

test('a sun below the horizon switches the icon path to night', async (t) => {
  const ha = fakeHomeAssistant(t, {
    reading: { state: 'sunny', attributes: { temperature: 10 } },
    sun: 'below_horizon',
  });
  const { weather } = startWeather(ha);
  await firstReading(weather);

  assert.equal(weather.snapshot().condition.icon, icon(113, true));
});

test('a Celsius temperature is rounded to one decimal', async (t) => {
  const ha = fakeHomeAssistant(t, {
    reading: { state: 'rainy', attributes: { temperature: 21.66 } },
  });
  const { weather } = startWeather(ha);
  await waitFor(() => weather.snapshot().temp_c === 21.7, 'the rounded reading');

  assert.equal(weather.snapshot().temp_c, 21.7);
  assert.equal(weather.snapshot().temp_f, 71);
});

test('a Fahrenheit temperature is converted to Celsius and back', async (t) => {
  const ha = fakeHomeAssistant(t, {
    reading: { state: 'rainy', attributes: { temperature: 71, temperature_unit: '°F' } },
  });
  const { weather } = startWeather(ha);
  await waitFor(() => weather.snapshot().temp_c === 21.7, 'the converted reading');

  assert.equal(weather.snapshot().temp_c, 21.7);
  assert.equal(weather.snapshot().temp_f, 71);
});

// The display must never show an invented temperature beside a real condition:
// a reading without one keeps whatever was already showing.
test('a later reading with no temperature keeps the one already showing', async (t) => {
  const ha = fakeHomeAssistant(t, {
    reading: (read) => (read === 1
      ? { state: 'rainy', attributes: { temperature: 5 } }
      : { state: 'pouring', attributes: {} }),
  });
  const { weather } = startWeather(ha);

  await waitFor(() => weather.snapshot().temp_c === 5, 'the first reading');
  await waitFor(() => weather.snapshot().condition.text === 'Heavy rain', 'the second reading');

  assert.equal(weather.snapshot().temp_c, 5);
  assert.equal(weather.snapshot().temp_f, 41);
});

test('the first reading falls back to the stand-in temperatures', async (t) => {
  const ha = fakeHomeAssistant(t, {
    reading: { state: 'pouring', attributes: {} },
  });
  const { weather } = startWeather(ha);
  await waitFor(() => weather.snapshot().condition.text === 'Heavy rain', 'the reading');

  assert.equal(weather.snapshot().temp_c, 20);
  assert.equal(weather.snapshot().temp_f, 68);
});

/** A good reading, then `failed` forever: the display must not change. */
async function lastGoodReadingSurvives(t, failed) {
  const ha = fakeHomeAssistant(t, {
    reading: (read) => (read === 1
      ? { state: 'rainy', attributes: { temperature: 5 } }
      : failed),
  });
  const { weather, lines } = startWeather(ha);

  await waitFor(() => weather.snapshot().temp_c === 5, 'the good reading');
  const good = weather.snapshot();

  await waitFor(
    () => lines.some((line) => line.includes('unavailable')), 'the failed refresh');
  assert.deepEqual(weather.snapshot(), good);
}

test('an unavailable state keeps the last good reading', async (t) => {
  await lastGoodReadingSurvives(t, { state: 'unavailable', attributes: {} });
});

test('an unknown state keeps the last good reading', async (t) => {
  await lastGoodReadingSurvives(t, { state: 'unknown', attributes: {} });
});

test('an entity that 404s keeps the last good reading', async (t) => {
  await lastGoodReadingSurvives(t, 'http404');
});

test('an unreachable Home Assistant keeps the last good reading', async (t) => {
  await lastGoodReadingSurvives(t, 'unreachable');
});

test('the configured city wins over the Home Assistant location', async (t) => {
  const ha = fakeHomeAssistant(t, {
    locationName: 'Nasbrico',
    reading: { state: 'sunny', attributes: { temperature: 10 } },
  });
  const { weather } = startWeather(ha, { city: 'Lyon' });
  await firstReading(weather);

  assert.equal(weather.snapshot().city, 'Lyon');
});

test("Home Assistant's location is used when no city is configured", async (t) => {
  const ha = fakeHomeAssistant(t, {
    locationName: 'Nasbrico',
    reading: { state: 'sunny', attributes: { temperature: 10 } },
  });
  const { weather } = startWeather(ha);
  await firstReading(weather);

  assert.equal(weather.snapshot().city, 'Nasbrico');
});

test('Local is used when there is no city and no Home Assistant location', async (t) => {
  const ha = fakeHomeAssistant(t, { config: 'unreachable' });
  const { weather, lines } = startWeather(ha);

  await waitFor(
    () => lines.some((line) => line.includes('unavailable')), 'the failed refresh');
  assert.equal(weather.snapshot().city, 'Local');
  assert.equal(weather.snapshot().temp_c, 20);
});
