import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { linuxPowerSettings, linuxPowerViolations } from './ubuntu-power.ts';

test('reads Ubuntu power settings from sysfs and reports each unmet condition', t => {
  const sysfs = mkdtempSync(join(tmpdir(), 'reactions-629-power-'));
  t.after(() => rmSync(sysfs, { recursive: true, force: true }));
  const set = (file: string, value: string) => {
    const path = join(sysfs, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${value}\n`);
  };
  const cpuRoot = 'devices/system/cpu';
  const supplies = 'class/power_supply';
  for (const cpu of [0, 1]) {
    set(`${cpuRoot}/cpu${cpu}/cpufreq/scaling_governor`, 'performance');
    set(`${cpuRoot}/cpu${cpu}/cpufreq/boost`, '0');
  }
  set(`${cpuRoot}/cpufreq/boost`, '0');
  set(`${supplies}/AC/type`, 'Mains');
  set(`${supplies}/AC/online`, '1');
  set(`${supplies}/BAT/type`, 'Battery');
  set(`${supplies}/BAT/online`, '1');
  set('firmware/acpi/platform_profile', 'balanced');

  const power = linuxPowerSettings(sysfs, 2);
  assert.deepEqual(power, { logicalCpus: 2, governors: { performance: [0, 1] }, boost: '0',
    policyBoost: { 0: [0, 1] }, ac: [{ supply: 'AC', online: true }] });
  assert.deepEqual(linuxPowerViolations(power), []);
  const violations: [Partial<typeof power>, string][] = [
    [{ governors: { performance: [0] } }, 'CPU governor is not performance on every CPU: {"performance":[0]}'],
    [{ ac: [{ supply: 'AC', online: false }] }, 'not on AC power'],
    [{ boost: '1' }, 'boost is 1, required 0'],
    [{ policyBoost: { 0: [1] } }, 'per-CPU boost is not 0 on every CPU: {"0":[1]}'],
  ];
  for (const [change, violation] of violations)
    assert.deepEqual(linuxPowerViolations({ ...power, ...change }), [violation]);

  set(`${supplies}/OTHER/type`, 'Mains');
  assert.equal(linuxPowerSettings(sysfs, 2).ac, null);
  rmSync(join(sysfs, supplies, 'OTHER', 'type'));
  assert.equal(linuxPowerSettings(sysfs, 2).ac, null);

  rmSync(sysfs, { recursive: true });
  assert.deepEqual(linuxPowerViolations(linuxPowerSettings(sysfs, 2)), [
    'CPU governor is not performance on every CPU: "unreadable"', 'not on AC power',
    'boost is unreadable, required 0', 'per-CPU boost is not 0 on every CPU: "unreadable"',
  ]);
});
