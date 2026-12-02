/**
 * The charger's on-screen clock, which is zone bookkeeping rather than weather.
 *
 * The charger gets UTC from /time/second and the zone from the time_zone and
 * zone_offset fields of /weather/current; despite where they travel, the clock
 * and the weather know nothing about each other. Living here rather than in
 * server.js is what lets the rules be tested without booting anything.
 */
'use strict';

const { containerEnv } = require('./s6env');

// The option's default value. It means "follow Home Assistant" and is not a
// zone, so it must never be rejected as an unknown one and fall back to UTC.
const HA_TIMEZONE = 'Home Assistant timezone';

/** Whether Node.js knows this zone, which is what the clock needs from it. */
function isTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Home Assistant's own zone, and UTC only when even that is unusable.
 *
 * @param {string} timeZone Home Assistant's zone, or '' while it is unknown.
 */
function homeTimezone(timeZone) {
  const zone = timeZone || containerEnv('TZ') || 'UTC';
  return isTimeZone(zone) ? zone : 'UTC';
}

/**
 * Seconds east of UTC in the chosen zone right now. Worked out per request
 * rather than configured, so the clock follows daylight saving changes.
 */
function zoneOffset(timeZone, at = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(at).map((p) => [p.type, Number(p.value)]));
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day,
    parts.hour, parts.minute, parts.second);
  return Math.round((wall - Math.floor(at.getTime() / 1000) * 1000) / 1000);
}

/**
 * @param {object} opts
 * @param {() => string} opts.homeZone Home Assistant's zone, '' until the
 *                                     weather module has read it.
 * @param {Function} opts.log
 */
function createClock({ homeZone, log }) {
  let loggedTimezone = '';
  let warnedTimezone = '';

  /**
   * @param {string} wanted The configured zone, or HA_TIMEZONE to follow Home
   *                        Assistant. Passed in rather than read here so the
   *                        option handling stays in server.js.
   */
  function resolveTimezone(wanted) {
    wanted = String(wanted);
    const chosen = Boolean(wanted) && wanted !== HA_TIMEZONE;
    let zone = chosen && isTimeZone(wanted) ? wanted : '';
    if (!zone) {
      // Anything that is not a zone the clock can use follows Home Assistant,
      // which is what that default means. A label reworded in config.yaml is
      // therefore harmless rather than an hour wrong, and is reported once.
      if (chosen && warnedTimezone !== wanted) {
        warnedTimezone = wanted;
        log(`time zone "${wanted}" is not an IANA zone; following Home Assistant.`);
      }
      zone = homeTimezone(homeZone());
    }
    if (zone !== loggedTimezone) {
      loggedTimezone = zone;
      log(`charger clock time zone: ${zone} (UTC offset ${zoneOffset(zone)} s)`);
    }
    return zone;
  }

  return { resolveTimezone };
}

module.exports = { HA_TIMEZONE, createClock, homeTimezone, isTimeZone, zoneOffset };
