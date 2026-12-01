'use strict';

/**
 * The weather the charger shows on its display, taken from Home Assistant.
 *
 * The charger polls /weather/current every few minutes and paints the city, the
 * condition and the temperature it gets back. The real cloud filled those in
 * from weatherapi.com; here they come from a Home Assistant weather entity, so
 * the display follows whatever Home Assistant already knows.
 *
 * Two rules shape this module:
 *
 *   - the charger must never be left without an answer, so a fixed Sunny/20°C
 *     stand-in is served until the first reading arrives, and the last good one
 *     is kept if Home Assistant later stops answering;
 *   - the response shape is the cloud's, not Home Assistant's. Conditions are
 *     translated to weatherapi.com codes, because that is what the firmware was
 *     built against and all it knows how to draw.
 */

// Home Assistant condition → weatherapi.com code and text. The codes are the
// ones the real cloud sent, so the firmware sees exactly what it always did.
// Home Assistant reports a few things weatherapi has no code for; those are
// mapped to the nearest equivalent it can draw.
const CONDITIONS = {
  'clear-night': { code: 1000, text: 'Clear', night: true },
  cloudy: { code: 1006, text: 'Cloudy' },
  exceptional: { code: 1009, text: 'Overcast' },
  fog: { code: 1135, text: 'Fog' },
  hail: { code: 1237, text: 'Ice pellets' },
  lightning: { code: 1087, text: 'Thundery outbreaks possible' },
  'lightning-rainy': { code: 1276, text: 'Moderate or heavy rain with thunder' },
  partlycloudy: { code: 1003, text: 'Partly cloudy' },
  pouring: { code: 1195, text: 'Heavy rain' },
  rainy: { code: 1189, text: 'Moderate rain' },
  snowy: { code: 1213, text: 'Light snow' },
  'snowy-rainy': { code: 1204, text: 'Light sleet' },
  sunny: { code: 1000, text: 'Sunny' },
  windy: { code: 1003, text: 'Partly cloudy' },
  'windy-variant': { code: 1006, text: 'Cloudy' },
};

// weatherapi.com draws each code with a numbered icon, and a separate set for
// night. Only the day/night segment changes, the number stays.
const ICONS = {
  1000: 113, 1003: 116, 1006: 119, 1009: 122, 1087: 200, 1135: 248,
  1189: 302, 1195: 308, 1204: 317, 1213: 326, 1237: 350, 1276: 389,
};

const iconUrl = (code, night) =>
  `//cdn.weatherapi.com/weather/64x64/${night ? 'night' : 'day'}/${ICONS[code] || 113}.png`;

const PLACEHOLDER = {
  condition: { text: 'Sunny', code: 1000, icon: iconUrl(1000, false) },
  temp_c: 20,
  temp_f: 68,
};

// The charger asks far more often than Home Assistant's weather changes, and a
// weather integration that is briefly down must not slow it down.
const REFRESH_MS = 5 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const TIMEOUT_MS = 10 * 1000;

const round1 = (n) => Math.round(n * 10) / 10;

/**
 * @param {object} opts
 * @param {string} opts.baseUrl  Home Assistant API root, with trailing slash.
 * @param {string} opts.token    Supervisor or long-lived access token.
 * @param {string} opts.entityId Weather entity to read; blank picks the first.
 * @param {string} opts.city     City to display; blank uses Home Assistant's
 *                               location name.
 * @param {Function} opts.log
 * @param {Function} opts.vlog
 */
function createWeather({ baseUrl, token, entityId, city, log, vlog }) {
  const enabled = Boolean(baseUrl && token);
  let site = { location_name: '', time_zone: '' };
  let chosen = entityId || '';
  let reading = null;
  let lastError = '';
  let timer = null;

  async function get(path) {
    const res = await fetch(new URL(path, baseUrl), {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`${path} returned HTTP ${res.status}`);
    return res.json();
  }

  // Location and time zone change about never, so they are fetched once.
  async function loadSite() {
    if (site.location_name) return;
    const config = await get('config');
    site = {
      location_name: String(config.location_name || ''),
      time_zone: String(config.time_zone || ''),
    };
    vlog(`Home Assistant is at "${site.location_name}", time zone ${site.time_zone || '(none)'}`);
  }

  async function pickEntity() {
    if (chosen) return chosen;
    const states = await get('states');
    const found = states.find((s) => String(s.entity_id || '').startsWith('weather.'));
    if (!found) throw new Error('no weather entity exists in Home Assistant');
    chosen = found.entity_id;
    log(`weather comes from ${chosen}; set "weather_entity" to choose another.`);
    return chosen;
  }

  async function loadReading() {
    await loadSite();
    const id = await pickEntity();
    const state = await get(`states/${id}`);
    const known = CONDITIONS[state.state];
    // "unavailable", "unknown" or anything unexpected: no reading to show, and
    // the caller keeps the previous one rather than inventing a condition.
    if (!known) throw new Error(`${id} is "${state.state}"`);

    const attrs = state.attributes || {};
    const value = Number(attrs.temperature);
    const celsius = Number.isFinite(value)
      ? (attrs.temperature_unit === '°F' ? (value - 32) * 5 / 9 : value)
      : null;
    const tempC = celsius === null ? PLACEHOLDER.temp_c : round1(celsius);

    // Night drives which icon set is drawn. clear-night is night by definition;
    // otherwise ask the sun, and assume day if it cannot be reached.
    let night = Boolean(known.night);
    if (!night) {
      const sun = await get('states/sun.sun').catch(() => null);
      night = sun ? sun.state === 'below_horizon' : false;
    }

    return {
      condition: { text: known.text, code: known.code, icon: iconUrl(known.code, night) },
      temp_c: tempC,
      temp_f: round1(tempC * 9 / 5 + 32),
    };
  }

  function plan(delay) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, delay);
    timer.unref();
  }

  async function run() {
    if (!enabled) return;
    try {
      reading = await loadReading();
      if (lastError) log('weather from Home Assistant is back.');
      else vlog(`weather from Home Assistant: ${reading.condition.text}, ${reading.temp_c}°C`);
      lastError = '';
      plan(REFRESH_MS);
    } catch (err) {
      // Logged once per distinct failure rather than every retry: a weather
      // integration that stays down would otherwise fill the log daily.
      if (err.message !== lastError) log(`weather from Home Assistant unavailable: ${err.message}`);
      lastError = err.message;
      plan(RETRY_MS);
    }
  }

  return {
    start() {
      if (!enabled) {
        log('no Home Assistant API access, so the charger will show a fixed Sunny, 20°C. '
          + 'Run as the add-on to pick the weather up from Home Assistant.');
        return;
      }
      run();
    },
    /** What to put in the cloud's weather/current response. */
    snapshot() {
      const shown = reading || PLACEHOLDER;
      return {
        city: city || site.location_name || 'Local',
        condition: shown.condition,
        temp_c: shown.temp_c,
        temp_f: shown.temp_f,
      };
    },
    /** Home Assistant's time zone, if it has been read yet. */
    timeZone: () => site.time_zone,
  };
}

module.exports = { createWeather, PLACEHOLDER, iconUrl, CONDITIONS };
