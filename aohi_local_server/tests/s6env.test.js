'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { containerEnv } = require('../s6env');

function envDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aohi-s6env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('containerEnv reads the process environment first', (t) => {
  const name = 'AOHI_TEST_S6ENV_FIRST';
  const dir = envDir(t);
  fs.writeFileSync(path.join(dir, name), 'from the directory\n');
  process.env[name] = 'from the environment';
  t.after(() => { delete process.env[name]; });

  assert.equal(containerEnv(name, dir), 'from the environment');
});

test('containerEnv falls back to the directory and trims it', (t) => {
  const name = 'AOHI_TEST_S6ENV_DIR';
  delete process.env[name];
  const dir = envDir(t);
  fs.writeFileSync(path.join(dir, name), '  from the directory\n');

  assert.equal(containerEnv(name, dir), 'from the directory');
});

test('containerEnv is empty when neither source has the variable', (t) => {
  const name = 'AOHI_TEST_S6ENV_MISSING';
  delete process.env[name];

  assert.equal(containerEnv(name, envDir(t)), '');
});
