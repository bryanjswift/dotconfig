import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {
  defaultConfig,
  externalIdFor,
  loadConfig,
  readRepoSettings,
  resolveMode,
} from '../config.ts';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pi-delta-config-'));
after(() => rmSync(tmp, {recursive: true, force: true}));

describe('loadConfig', () => {
  it('is enabled by default (S3.1, S4.3)', () => {
    const {config, warnings} = loadConfig({agentDir: tmp});
    assert.equal(config.enabled, true);
    assert.equal(config.defaultMode, 'manual');
    assert.equal(config.stateDir, path.join(tmp, 'delta'));
    assert.deepEqual(warnings, []);
  });

  it('reads the file and lets PI_DELTA override enabled (S3.1)', () => {
    const dir = path.join(tmp, 'a');
    mkdirSync(dir);
    writeFileSync(
      path.join(dir, 'delta.json'),
      JSON.stringify({enabled: false, toolOutputLimit: 5000, stateDir: 's'}),
    );
    let loaded = loadConfig({agentDir: dir});
    assert.equal(loaded.config.enabled, false);
    assert.equal(loaded.config.toolOutputLimit, 5000);
    assert.equal(loaded.config.stateDir, path.join(dir, 's'));
    loaded = loadConfig({agentDir: dir, env: {PI_DELTA: '1'}});
    assert.equal(loaded.config.enabled, true);
    loaded = loadConfig({agentDir: tmp, env: {PI_DELTA: 'off'}});
    assert.equal(loaded.config.enabled, false);
  });

  it('reads streamIntervalMs: 1000 by default, 0 turns streaming off (S3.6, S5.3)', () => {
    assert.equal(loadConfig({agentDir: tmp}).config.streamIntervalMs, 1000);
    const dir = path.join(tmp, 'stream');
    mkdirSync(dir);
    writeFileSync(
      path.join(dir, 'delta.json'),
      JSON.stringify({streamIntervalMs: 0}),
    );
    assert.equal(loadConfig({agentDir: dir}).config.streamIntervalMs, 0);
    for (const bad of [-1, 1.5, '500', 60_001]) {
      writeFileSync(
        path.join(dir, 'delta.json'),
        JSON.stringify({streamIntervalMs: bad}),
      );
      const loaded = loadConfig({agentDir: dir});
      assert.equal(loaded.config.streamIntervalMs, 1000);
      assert.match(loaded.warnings[0] ?? '', /streamIntervalMs/);
    }
  });

  it('falls back on a malformed file without throwing (S3.6, S4.3)', () => {
    const dir = path.join(tmp, 'b');
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'delta.json'), '{nope');
    const {config, warnings} = loadConfig({agentDir: dir});
    assert.deepEqual(config, defaultConfig(dir));
    assert.equal(warnings.length, 1);
    writeFileSync(
      path.join(dir, 'delta.json'),
      JSON.stringify({defaultMode: 'organization', remoteActivity: 'off'}),
    );
    const second = loadConfig({agentDir: dir});
    assert.equal(second.config.defaultMode, 'manual');
    assert.equal(second.config.remoteActivity, 'off');
    assert.equal(second.warnings.length, 1);
  });
});

describe('repository settings and mode', () => {
  const config = defaultConfig(tmp);

  it('reads .delta/settings.json, never requiring it (S4.2, S4.5)', () => {
    const root = path.join(tmp, 'repo');
    mkdirSync(path.join(root, '.delta'), {recursive: true});
    assert.deepEqual(readRepoSettings(path.join(tmp, 'none')), {
      kind: 'absent',
    });
    writeFileSync(
      path.join(root, '.delta', 'settings.json'),
      JSON.stringify({threads: {mode: 'organization', organization: 'org-9'}}),
    );
    const settings = readRepoSettings(root);
    assert.deepEqual(settings, {
      kind: 'valid',
      mode: 'organization',
      organization: 'org-9',
    });
    assert.equal(resolveMode(config, true, settings).mode, 'organization');
    writeFileSync(path.join(root, '.delta', 'settings.json'), '[1');
    const bad = readRepoSettings(root);
    assert.equal(bad.kind, 'invalid');
    assert.equal(resolveMode(config, true, bad).mode, 'manual');
  });

  it('is manual unless the settings file or defaultMode opts in (S4.3, S4.4)', () => {
    assert.equal(resolveMode(config, true, {kind: 'absent'}).mode, 'manual');
    assert.equal(resolveMode(config, true, {kind: 'valid'}).mode, 'manual');
    assert.equal(
      resolveMode(config, true, {kind: 'valid', mode: 'private'}).mode,
      'private',
    );
    const optedIn = {...config, defaultMode: 'private' as const};
    assert.equal(resolveMode(optedIn, true, {kind: 'absent'}).mode, 'private');
    assert.equal(resolveMode(optedIn, false, {kind: 'absent'}).mode, 'manual');
  });
});

describe('externalIdFor', () => {
  it('is the session ID at generation 0, suffixed after', () => {
    assert.equal(externalIdFor('abc', 0), 'abc');
    assert.equal(externalIdFor('abc', 2), 'abc.g2');
  });
});
