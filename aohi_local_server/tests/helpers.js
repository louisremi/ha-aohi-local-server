/**
 * Fixtures for the tests: a fake Home Assistant behind a stubbed global.fetch,
 * and a small polling helper. Nothing here opens a socket, and no charger is
 * involved — weather.js only knows Home Assistant through fetch.
 */
'use strict';

const { createWeather } = require('../weather');

const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

// One global fetch stub for the whole file, dispatching on the fake's host, so
// a timer left behind by an earlier test can never reach the real network — or
// another test's fixture. Its host is gone by then, so the request fails.
const fakes = new Map();
let nextHost = 0;

global.fetch = (url) => {
  const { host } = new URL(String(url));
  const fake = fakes.get(host);
  if (!fake) return Promise.reject(new Error(`no fake Home Assistant at ${host}`));
  return fake(String(url));
};

/**
 * The Home Assistant API weather.js talks to. `reading` is either a state
 * object or a function of the 1-based read number, which is how a test makes
 * the first reading good and a later one fail.
 */
function createFake({
  entityId = 'weather.home',
  locationName = 'Nasbrico',
  timeZone = 'Europe/Paris',
  config = null,
  sun = 'above_horizon',
  reading = { state: 'sunny', attributes: { temperature: 10 } },
} = {}) {
  const calls = [];
  let reads = 0;

  async function fetch(url) {
    const path = new URL(url).pathname.replace(/^\/api\//, '');
    calls.push(path);

    if (path === 'config') {
      if (config === 'unreachable') throw new TypeError('fetch failed');
      if (config === 'http404') return response({ message: 'Not found' }, 404);
      return response({ location_name: locationName, time_zone: timeZone });
    }
    if (path === 'states') return response([]);
    if (path === 'states/sun.sun') return response({ state: sun });
    if (path === `states/${entityId}`) {
      reads += 1;
      const next = typeof reading === 'function' ? reading(reads) : reading;
      if (next === 'unreachable') throw new TypeError('fetch failed');
      if (next === 'http404') return response({ message: 'Not found' }, 404);
      return response(next);
    }
    return response({ message: 'Not found' }, 404);
  }

  return { fetch, calls, reads: () => reads };
}

/** Register a fake for one test and hand back what weather.js needs. */
function fakeHomeAssistant(t, options) {
  const host = `ha-${++nextHost}.test`;
  const fake = createFake(options);
  fakes.set(host, fake.fetch);
  t.after(() => fakes.delete(host));
  return { baseUrl: `http://${host}/api/`, ...fake };
}

/** Start a weather reader against `ha`, with a refresh fast enough for a test. */
function startWeather(ha, overrides = {}) {
  const lines = [];
  const weather = createWeather({
    baseUrl: ha.baseUrl,
    token: 'test-token',
    entityId: 'weather.home',
    city: '',
    log: (...args) => lines.push(args.join(' ')),
    vlog: () => {},
    refreshMs: 10,
    ...overrides,
  });
  weather.start();
  return { weather, lines };
}

async function waitFor(condition, description, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${description}`);
}

module.exports = { fakeHomeAssistant, startWeather, waitFor };
