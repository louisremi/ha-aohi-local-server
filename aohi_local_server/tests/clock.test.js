'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createClock, HA_TIMEZONE, isTimeZone, zoneOffset } = require('../clock');

/** A clock whose Home Assistant zone is fixed, which is all it needs from weather. */
function clockFollowing(homeZone) {
  const lines = [];
  const clock = createClock({
    homeZone: () => homeZone,
    log: (...args) => lines.push(args.join(' ')),
  });
  return { clock, lines };
}

test('an explicit IANA zone wins over Home Assistant', () => {
  const { clock } = clockFollowing('Europe/Paris');
  assert.equal(clock.resolveTimezone('Asia/Kolkata'), 'Asia/Kolkata');
});

test('the default follows Home Assistant', () => {
  const { clock } = clockFollowing('Europe/Paris');
  assert.equal(clock.resolveTimezone(HA_TIMEZONE), 'Europe/Paris');
});

// The label in config.yaml and the copy here used to have to match exactly. When
// they did not, the default was treated as an unknown zone and the clock ran on
// UTC without an error; following Home Assistant is what makes the rename safe.
test('an unrecognised zone follows Home Assistant rather than UTC', () => {
  const { clock, lines } = clockFollowing('Europe/Paris');

  assert.equal(clock.resolveTimezone('Home Assistant time zone'), 'Europe/Paris');
  assert.match(lines.join('\n'), /is not an IANA zone/);
});

test("follows the Supervisor's TZ until Home Assistant has answered", (t) => {
  const previous = process.env.TZ;
  process.env.TZ = 'Asia/Kolkata';
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });

  const { clock } = clockFollowing('');
  assert.equal(clock.resolveTimezone(HA_TIMEZONE), 'Asia/Kolkata');
});

test('isTimeZone tells real zones from the option labels', () => {
  assert.equal(isTimeZone('Europe/Paris'), true);
  assert.equal(isTimeZone('Home Assistant timezone'), false);
});

test('zoneOffset follows daylight saving in Europe/Paris', () => {
  assert.equal(zoneOffset('Europe/Paris', new Date('2025-12-15T12:00:00Z')), 3600);
  assert.equal(zoneOffset('Europe/Paris', new Date('2025-07-15T12:00:00Z')), 7200);
});

test('zoneOffset keeps Asia/Kolkata at +05:30 all year', () => {
  assert.equal(zoneOffset('Asia/Kolkata', new Date('2025-01-15T12:00:00Z')), 19800);
  assert.equal(zoneOffset('Asia/Kolkata', new Date('2025-07-15T12:00:00Z')), 19800);
});

test('zoneOffset is negative west of UTC', () => {
  assert.equal(zoneOffset('America/St_Johns', new Date('2025-12-15T12:00:00Z')), -12600);
});
