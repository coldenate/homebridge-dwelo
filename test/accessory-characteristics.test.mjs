import assert from 'node:assert/strict';
import test from 'node:test';

import { Characteristic, Service } from '@homebridge/hap-nodejs';

import { DweloDeviceState } from '../dist/DweloStatePoller.js';
import { DweloSwitchAccessory } from '../dist/DweloSwitchAccessory.js';
import { DweloThermostatAccessory, fToC } from '../dist/DweloThermostatAccessory.js';

const log = Object.assign(() => {}, {
  debug() {},
  error() {},
  info() {},
  log() {},
  success() {},
  warn() {},
});

const sensor = (sensorType, value) => ({
  deviceId: 1,
  gatewayId: 1,
  sensorType,
  timeIssued: '',
  uid: 1,
  value,
});

const api = { hap: { Characteristic, Service } };

test('reads Dwelo light sensors as switch state', async () => {
  const sensorState = {
    onUpdate() {},
    async readSensors() {
      return [sensor('light', 'on')];
    },
  };
  const accessory = new DweloSwitchAccessory(
    log,
    api,
    { toggleSwitch: async () => {} },
    sensorState,
    'Living Room',
    1,
  );

  const value = await accessory.getServices()[0]
    .getCharacteristic(Characteristic.On)
    .handleGetRequest();

  assert.equal(value, true);
});

const thermostatAccessory = (mode, failCool = false) => {
  const writes = [];
  const sensorState = new DweloDeviceState(1, { async sensors() { return []; } }, 120000);
  sensorState.updateSensors([
    sensor('mode', mode),
    sensor('setToHeat', '69'),
    sensor('setToCool', '74'),
    sensor('temperature', '74'),
  ]);
  const accessory = new DweloThermostatAccessory(
    log,
    api,
    {
      setThermostatMode: async (...args) => writes.push(['mode', ...args]),
      setThermostatHeatSetpointF: async (...args) => writes.push(['heat', ...args]),
      setThermostatCoolSetpointF: async (...args) => {
        writes.push(['cool', ...args]);
        if (failCool) {
          throw new Error('Dwelo unavailable');
        }
      },
    },
    sensorState,
    'Thermostat',
    1,
    {
      heat_setpoint_low: 35,
      heat_setpoint_high: 95,
      cool_setpoint_low: 50,
      cool_setpoint_high: 95,
      min_setpoint_differential: 5,
    },
    {
      displayUnits: 'fahrenheit',
      exposeHumidity: false,
      exposeBattery: false,
      logSensorInventory: false,
    },
  );
  return { sensorState, service: accessory.getServices()[0], writes };
};

test('keeps explicit auto thresholds when Home Assistant also sends their midpoint', async () => {
  const { service, writes } = thermostatAccessory('auto');

  await service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
    .handleSetRequest(Characteristic.TargetHeatingCoolingState.AUTO);
  await service.getCharacteristic(Characteristic.HeatingThresholdTemperature)
    .handleSetRequest(fToC(65));
  await service.getCharacteristic(Characteristic.CoolingThresholdTemperature)
    .handleSetRequest(fToC(73));
  await service.getCharacteristic(Characteristic.TargetTemperature)
    .handleSetRequest(fToC(69));

  assert.deepEqual(writes, [
    ['mode', 'auto', 1],
    ['heat', 65, 1],
    ['cool', 73, 1],
  ]);
});

test('uses target temperature in heat and cool modes', async () => {
  const heat = thermostatAccessory('heat');
  const cool = thermostatAccessory('cool');

  await heat.service.getCharacteristic(Characteristic.TargetTemperature)
    .handleSetRequest(fToC(65));
  await cool.service.getCharacteristic(Characteristic.TargetTemperature)
    .handleSetRequest(fToC(73));

  assert.deepEqual(heat.writes, [['heat', 65, 1]]);
  assert.deepEqual(cool.writes, [['cool', 73, 1]]);
});

test('keeps a successful thermostat write while Dwelo reports the stale target', async () => {
  const { sensorState, service } = thermostatAccessory('cool');
  const target = service.getCharacteristic(Characteristic.TargetTemperature);

  await target.handleSetRequest(fToC(73));
  assert.equal(Math.round((await target.handleGetRequest()) * 9 / 5 + 32), 73);

  sensorState.updateSensors([sensor('setToCool', '74')]);
  assert.equal(Math.round((await target.handleGetRequest()) * 9 / 5 + 32), 73);

  sensorState.updateSensors([sensor('setToCool', '73.0')]);
  sensorState.updateSensors([sensor('setToCool', '75')]);
  assert.equal(Math.round((await target.handleGetRequest()) * 9 / 5 + 32), 75);
});

test('updates cached mode before Home Assistant sends the auto midpoint', async () => {
  const { service, writes } = thermostatAccessory('cool');

  await service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
    .handleSetRequest(Characteristic.TargetHeatingCoolingState.AUTO);
  await service.getCharacteristic(Characteristic.TargetTemperature)
    .handleSetRequest(fToC(69));

  assert.deepEqual(writes, [['mode', 'auto', 1]]);
});

test('does not update the cached target when the Dwelo write fails', async () => {
  const { service } = thermostatAccessory('cool', true);
  const target = service.getCharacteristic(Characteristic.TargetTemperature);

  await assert.rejects(() => target.handleSetRequest(fToC(73)));

  assert.equal(Math.round((await target.handleGetRequest()) * 9 / 5 + 32), 74);
});

for (const [mode, active] of [['cool', 'COOL'], ['heat', 'HEAT']]) {
  for (const field of ['state', 'ThermostatOperatingState']) {
    test(`reports ${mode}2 through ${field} on HomeKit pushes and reads without changing the target`, async () => {
      const { sensorState, service, writes } = thermostatAccessory(mode);
      const current = service.getCharacteristic(Characteristic.CurrentHeatingCoolingState);
      const target = service.getCharacteristic(Characteristic.TargetHeatingCoolingState);
      const values = Characteristic.CurrentHeatingCoolingState;
      for (const code of ['idle', mode, mode + '2', mode + '2', 'idle', ' ' + mode.toUpperCase() + ' 2 ', 'idle']) {
        sensorState.updateSensors([sensor('mode', mode), sensor(field, code)]);
        const expected = code === 'idle' ? values.OFF : values[active];
        assert.equal(current.value, expected, 'push ' + code);
        assert.equal(await current.handleGetRequest(), expected, 'read ' + code);
        assert.equal(target.value, Characteristic.TargetHeatingCoolingState[active]);
      }
      assert.deepEqual(writes, []);
    });
  }
}
