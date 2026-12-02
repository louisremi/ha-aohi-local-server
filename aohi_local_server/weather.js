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
'use strict';

const { S6_ENV_DIR } = require('./s6env');

// Home Assistant condition → weatherapi.com code, text and icon. The codes are
// the ones the real cloud sent, so the firmware sees exactly what it always did.
// Home Assistant reports a few things weatherapi has no code for; those are
// mapped to the nearest equivalent it can draw.
//
// The icon is weatherapi's own numbering, which is per code rather than derived
// from it — code 1003 is icon 116 — so it belongs beside the code it draws.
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

// weatherapi's codes, in the order the condition sweep walks them, with the text
// and icon it sends for each. The firmware picks its glyph from the code, and
// not from `text` or `icon`: a night-time 1135 (Fog) was drawn as a bright sun.
// So the only way to learn which glyphs it really has is to send each code and
// watch the screen.
const SWEEP = [
  { code: 1000, text: 'Sunny', icon: 113 },
  { code: 1003, text: 'Partly cloudy', icon: 116 },
  { code: 1006, text: 'Cloudy', icon: 119 },
  { code: 1009, text: 'Overcast', icon: 122 },
  { code: 1030, text: 'Mist', icon: 143 },
  { code: 1135, text: 'Fog', icon: 248 },
  { code: 1183, text: 'Light rain', icon: 296 },
  { code: 1189, text: 'Moderate rain', icon: 302 },
  { code: 1195, text: 'Heavy rain', icon: 308 },
  { code: 1087, text: 'Thundery outbreaks possible', icon: 200 },
  { code: 1276, text: 'Moderate or heavy rain with thunder', icon: 389 },
  { code: 1204, text: 'Light sleet', icon: 317 },
  { code: 1213, text: 'Light snow', icon: 326 },
  { code: 1225, text: 'Heavy snow', icon: 338 },
  { code: 1237, text: 'Ice pellets', icon: 350 },
  { code: 1240, text: 'Light rain shower', icon: 353 },
];
const SWEEP_MS = 10 * 1000;

// weatherapi publishes a separate icon set for night; only that segment of the
// path changes, the number stays.
const iconUrl = (icon, night) =>
  `//cdn.weatherapi.com/weather/64x64/${night ? 'night' : 'day'}/${icon}.png`;

// Served until the first reading arrives, and used for its temperatures if that
// reading carries none.
const PLACEHOLDER = {
  condition: {
    text: CONDITIONS.sunny.text,
    code: CONDITIONS.sunny.code,
    icon: iconUrl(CONDITIONS.sunny.icon, false),
  },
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
 * "1189" forces code 1189 with weatherapi's own text; "1189:Sunny" forces the
 * same code with the text given. Sending one code under two texts is how to tell
 * a firmware that draws from `code` apart from one that draws from `text`.
 * Anything that does not begin with a code is worth one log line, not a crash.
 */
function parseOverride(value, log) {
  const typed = String(value || '').trim();
  if (!typed) return null;
  const [head, ...rest] = typed.split(':');
  const code = Number(head.trim());
  if (!Number.isInteger(code) || code <= 0) {
    log(`condition_override "${typed}" is not a weatherapi code; ignoring it.`);
    return null;
  }
  // An unfamiliar code still gets a text and an icon, because the response shape
  // is fixed: the number stands in for the text, which the display never shows,
  // and Sunny's icon will do, since the firmware draws from the code anyway.
  const known = SWEEP.find((c) => c.code === code);
  const given = rest.join(':').trim();
  return {
    code,
    text: given || (known && known.text) || String(code),
    icon: known ? known.icon : SWEEP[0].icon,
  };
}

/**
 * @param {object} opts
 * @param {string} opts.baseUrl  Home Assistant API root, with trailing slash.
 * @param {string} opts.token    Supervisor or long-lived access token.
 * @param {string} opts.entityId Weather entity to read; blank picks the first.
 * @param {string} opts.city     City to display; blank uses Home Assistant's
 *                               location name.
 * @param {string} opts.conditionOverride  "code" or "code:text" to force.
 * @param {boolean} opts.conditionSweep    Cycle weatherapi's codes on the display.
 * @param {Function} opts.log
 * @param {Function} opts.vlog
 * @param {number} [opts.refreshMs] Next refresh delay; the default is never
 *                                  shortened outside tests.
 */
function createWeather({
  baseUrl, token, entityId, city, log, vlog,
  conditionOverride, conditionSweep, refreshMs = REFRESH_MS,
}) {
  const enabled = Boolean(baseUrl && token);
  const override = parseOverride(conditionOverride, log);
  let location = null;
  let chosen = entityId || '';
  let reading = null;
  let lastError = '';
  let timer = null;
  let sweepIndex = 0;
  let sweepTimer = null;

  async function get(path) {
    const res = await fetch(new URL(path, baseUrl), {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`${path} returned HTTP ${res.status}`);
    return res.json();
  }

  // Location and time zone change about never, so they are fetched once. The
  // flag is what records that, not a field: a Home Assistant with no location
  // name set would otherwise be asked again on every single refresh.
  async function loadLocation() {
    if (location) return;
    const config = await get('config');
    location = {
      name: String(config.location_name || ''),
      timeZone: String(config.time_zone || ''),
    };
    vlog(`Home Assistant is at "${location.name}", time zone ${location.timeZone || '(none)'}`);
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
    await loadLocation();
    const id = await pickEntity();
    const state = await get(`states/${id}`);
    const known = CONDITIONS[state.state];
    // "unavailable", "unknown" or anything unexpected: no reading to show, and
    // the caller keeps the previous one rather than inventing a condition.
    if (!known) throw new Error(`${id} is "${state.state}"`);

    // Night drives which icon set is drawn. clear-night is night by definition;
    // otherwise ask the sun, and assume day if it cannot be reached.
    let night = Boolean(known.night);
    if (!night) {
      const sun = await get('states/sun.sun').catch(() => null);
      night = sun ? sun.state === 'below_horizon' : false;
    }

    // temperature is optional on a Home Assistant weather entity, so a null here
    // is a real answer, not a failure: the caller decides what to show instead.
    const attrs = state.attributes || {};
    const value = Number(attrs.temperature);
    const celsius = Number.isFinite(value)
      ? (attrs.temperature_unit === '°F' ? (value - 32) * 5 / 9 : value)
      : null;

    return {
      condition: { text: known.text, code: known.code, icon: iconUrl(known.icon, night) },
      temp_c: celsius === null ? null : round1(celsius),
      temp_f: celsius === null ? null : round1(celsius * 9 / 5 + 32),
    };
  }

  // A condition this add-on can draw but no temperature to put beside it would
  // be a real reading with an invented number, so a missing temperature keeps
  // the last one shown — or the stand-in's, if there has never been a reading.
  function withTemperatures(next) {
    if (next.temp_c !== null) return next;
    const previous = reading || PLACEHOLDER;
    return { ...next, temp_c: previous.temp_c, temp_f: previous.temp_f };
  }

  function schedule(delay) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(refresh, delay);
    timer.unref();
  }

  async function refresh() {
    if (!enabled) return;
    try {
      reading = withTemperatures(await loadReading());
      if (lastError) log('weather from Home Assistant is back.');
      else vlog(`weather from Home Assistant: ${reading.condition.text}, ${reading.temp_c}°C`);
      lastError = '';
      schedule(refreshMs);
    } catch (err) {
      // Logged once per distinct failure rather than every retry: a weather
      // integration that stays down would otherwise fill the log daily.
      if (err.message !== lastError) log(`weather from Home Assistant unavailable: ${err.message}`);
      lastError = err.message;
      schedule(RETRY_MS);
    }
  }

  // The sweep is about the display, not about Home Assistant, so it runs even
  // when there is no API to read and whether or not a charger is asking. The
  // timer is unref'd so it can never be the reason the process stays alive.
  function startSweep() {
    if (!conditionSweep || sweepTimer) return;
    if (override) log('condition_sweep is on, so condition_override is ignored.');
    log(`condition sweep: a weatherapi code every ${SWEEP_MS / 1000} s, `
      + 'shown as the city. Turn it off once the display has been filmed.');
    sweepTimer = setInterval(() => {
      sweepIndex = (sweepIndex + 1) % SWEEP.length;
    }, SWEEP_MS);
    sweepTimer.unref();
  }

  /**
   * What override and sweep put on the display, or null when neither is set.
   * The sweep wins: it is the thing actually walking the codes.
   */
  function forcedDisplay() {
    if (conditionSweep) {
      const frame = SWEEP[sweepIndex];
      // The code is the label: every frame of a filmed display names itself, and
      // weather_city is overridden so it cannot hide that. Day icons throughout,
      // because this walks codes rather than a real sky and the icon is ignored.
      return {
        city: String(frame.code),
        condition: { text: frame.text, code: frame.code, icon: iconUrl(frame.icon, false) },
      };
    }
    if (override) {
      return {
        condition: {
          text: override.text,
          code: override.code,
          icon: iconUrl(override.icon, false),
        },
      };
    }
    return null;
  }

  return {
    start() {
      startSweep();
      if (!enabled) {
        log('no Home Assistant API access, so the charger will show a fixed Sunny, 20°C. '
          + 'Run as the add-on to pick the weather up from Home Assistant. '
          + `Looked in the environment and in ${S6_ENV_DIR}.`);
        return;
      }
      refresh();
    },
    /** What to put in the cloud's weather/current response. */
    snapshot() {
      const shown = reading || PLACEHOLDER;
      const forced = forcedDisplay();
      return {
        city: (forced && forced.city) || city || (location && location.name) || 'Local',
        condition: forced ? forced.condition : shown.condition,
        temp_c: shown.temp_c,
        temp_f: shown.temp_f,
      };
    },
    /** Home Assistant's time zone, if it has been read yet. */
    timeZone: () => (location && location.timeZone) || '',
  };
}

module.exports = { createWeather, CONDITIONS, iconUrl };
