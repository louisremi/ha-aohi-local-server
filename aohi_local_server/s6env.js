'use strict';

/**
 * Reading the container's own environment, which under Home Assistant is not
 * where it looks.
 *
 * The base image runs s6-overlay as init, and s6-overlay starts services with an
 * empty environment: everything the container was given — SUPERVISOR_TOKEN, TZ,
 * and the rest — is moved into /run/s6/container_environment, and anything that
 * wants it back imports it with `with-contenv`. Add-on scripts written in bash
 * go through bashio, which does exactly that, so this never comes up for them.
 * A plain `node` command is run directly and sees none of it: the Supervisor's
 * token and the time zone both read as unset, which is how an add-on ends up
 * believing it has no API access.
 *
 * So: the process environment first, since that is correct whenever the image
 * runs outside s6, and the directory second.
 */

const fs = require('fs');
const path = require('path');

const S6_ENV_DIR = '/run/s6/container_environment';

/**
 * @param {string} name Variable to read.
 * @param {string} [dir] Directory to fall back to; only useful for tests.
 * @returns {string} The value, or '' when neither source has it.
 */
function containerEnv(name, dir = S6_ENV_DIR) {
  const direct = process.env[name];
  if (direct) return direct;
  try {
    return fs.readFileSync(path.join(dir, name), 'utf8').trim();
  } catch {
    return '';
  }
}

module.exports = { containerEnv, S6_ENV_DIR };
