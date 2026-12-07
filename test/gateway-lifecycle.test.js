import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createManagedGateway } from '../src/managed-gateway.js';

test('Gateway remembers explicit intent across restart, updates models and preserves disabled state', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bfy-gateway-life-'));
  const file = path.join(dir, 'state.json');
  let models = ['trae/model'], starts = 0, stops = 0;
  const make = () => createManagedGateway({ file, catalog: async () => models, open: async lanes => {
    starts++; return { host: '127.0.0.1', port: 18800, lanes: [...lanes], stop: async () => { stops++; } };
  } });
  let a = make(), b;
  try {
    await a.ready; assert.equal(starts, 0);
    await a.start(); assert.equal(a.status().enabled, true);
    await a.dispose(); assert.equal(stops, 1);
    b = make(); await b.ready;
    assert.equal(b.status().running, true); assert.equal(starts, 2);
    models = ['qodercn/model']; await b.updateCatalog(); assert.deepEqual(b.status().models, models);
    await b.stop(); await b.dispose();
    b = make(); await b.ready;
    assert.equal(b.status().enabled, false); assert.equal(b.status().running, false); assert.equal(starts, 2);
  } finally { await a.dispose(); await b?.dispose(); await fs.rm(dir, { recursive: true, force: true }); }
});

test('Gateway waits for connected models on restore and keeps corrupt preference bytes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bfy-gateway-restore-'));
  const file = path.join(dir, 'state.json');
  let models = [];
  const make = () => createManagedGateway({ file, catalog: async () => models, open: async lanes => ({ host: '127.0.0.1', port: 18800, lanes: [...lanes], stop: async () => {} }) });
  let gateway;
  try {
    await fs.writeFile(file, '{"version":1,"enabled":true}'); gateway = make(); await gateway.ready;
    assert.equal(gateway.status().enabled, true); assert.equal(gateway.status().running, false); assert.match(gateway.status().error, /连接账号/);
    models = ['trae/model']; await gateway.updateCatalog(); assert.equal(gateway.status().running, true);
    await gateway.dispose(); await fs.writeFile(file, 'BROKEN-PREFERENCES'); gateway = make(); await gateway.ready;
    assert.equal(await fs.readFile(file, 'utf8'), 'BROKEN-PREFERENCES'); assert.equal(gateway.status().running, false);
    await gateway.start();
    const backup = (await fs.readdir(dir)).find(f => f.includes('.invalid-'));
    assert.equal(await fs.readFile(path.join(dir, backup), 'utf8'), 'BROKEN-PREFERENCES');
  } finally { await gateway?.dispose(); await fs.rm(dir, { recursive: true, force: true }); }
});
