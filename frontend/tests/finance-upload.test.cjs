const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const dbSource = fs.readFileSync(path.join(__dirname, '..', 'db.js'), 'utf8');
const tests = [];

function test(name, run) { tests.push({ name, run }); }

class MockReplication {
  constructor() { this.listeners = new Map(); }
  on(event, handler) {
    const handlers = this.listeners.get(event) || [];
    handlers.push(handler);
    this.listeners.set(event, handlers);
    return this;
  }
  emit(event, payload) {
    for (const handler of this.listeners.get(event) || []) handler(payload);
  }
  catch() { return Promise.resolve(); }
  cancel() { this.emit('cancel'); }
}

function createHarness({ remoteChanges = [], configOverrides = {} } = {}) {
  const replications = [];
  const remoteInstances = [];
  const constructorCalls = [];
  const storage = { reads: 0, writes: [], removals: [] };
  const logs = [];
  const localDb = {};
  const window = {
    __CONFIG__: {
      localDbName: 'finance', usersDbName: 'finance-users',
      storageNamespace: 'finance-tracker', couchDbName: 'finance',
      couchHost: 'desktop-precsos.tail3a0fb4.ts.net',
      approvedCouchHosts: ['desktop-precsos.tail3a0fb4.ts.net'],
      allowRemoteFinanceSync: false, allowRemoteUserSync: false
    },
    dispatchEvent() {}
  };
  Object.assign(window.__CONFIG__, configOverrides);
  class PouchDB {
    constructor(name, options) {
      constructorCalls.push({ name, options });
      if (name === 'finance') return localDb;
      const remote = {
        name, options, closed: false,
        async info() { return { update_seq: 17 }; },
        async changes(query) { this.lastChangesQuery = query; return { results: remoteChanges }; },
        async close() { this.closed = true; }
      };
      remoteInstances.push(remote);
      return remote;
    }
    static replicate(source, target, options) {
      const replication = new MockReplication();
      replications.push({ source, target, options, replication });
      return replication;
    }
  }
  const sessionStorage = {
    getItem() { storage.reads += 1; return JSON.stringify({ username: 'old', password: 'old-secret' }); },
    setItem(key, value) { storage.writes.push([key, value]); },
    removeItem(key) { storage.removals.push(key); }
  };
  vm.runInNewContext(dbSource, {
    window,
    PouchDB,
    sessionStorage,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    console: {
      warn(...args) { logs.push(args); },
      error(...args) { logs.push(args); },
      debug(...args) { logs.push(args); }
    },
    Date, Math
  }, { filename: 'frontend/db.js' });
  return { window, localDb, replications, remoteInstances, constructorCalls, storage, logs };
}

function beginUpload(harness) {
  return harness.window.financeUpload.upload('operator', 'test-secret');
}

async function waitForReplicationStart() {
  await new Promise(resolve => setImmediate(resolve));
}

test('module load and restored CouchDB session credentials do not start replication', () => {
  const harness = createHarness();
  assert.equal(harness.replications.length, 0);
  assert.equal(harness.storage.reads, 0);
  assert.deepEqual(harness.storage.writes, []);
  assert.equal(harness.window.financeUpload.status().state, 'not-started');
});

test('local login alone has no finance upload or replication call', () => {
  const login = fs.readFileSync(path.join(root, 'frontend/pages/login.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'frontend/app.js'), 'utf8');
  assert.doesNotMatch(login, /financeUpload|PouchDB\.replicate|\.sync\(/);
  const loginHandler = app.slice(app.indexOf('async function loginUser'), app.indexOf('function logoutUser'));
  assert.doesNotMatch(loginHandler, /financeUpload|PouchDB\.replicate|\.sync\(/);
});

test('explicit upload uses one-way finite finance replication and never targets users', async () => {
  const harness = createHarness();
  const pending = beginUpload(harness);
  await waitForReplicationStart();
  const call = harness.replications[0];

  assert.equal(harness.replications.length, 1, JSON.stringify(harness.window.financeUpload.status()));
  assert.equal(call.source, harness.localDb);
  assert.equal(call.target.name, 'https://desktop-precsos.tail3a0fb4.ts.net:8443/finance');
  assert.equal(call.options.live, false);
  assert.equal(call.options.retry, false);
  assert.equal(call.options.conflicts, true);
  assert.equal(call.options.style, 'all_docs');
  assert.equal(typeof call.options.filter, 'function');
  assert.equal(call.options.filter({ _id: 'live:test', _rev: '1-live' }), true);
  assert.equal(call.options.filter({
    _id: 'deleted:test', _rev: '2-deleted', _deleted: true
  }), false);
  assert.equal(call.options.filter({
    _id: 'mf-market-nav:153772:2026-12-18',
    _rev: '1-nav', docType: 'mf-market-nav'
  }), false);
  assert.equal(call.options.filter({
    _id: 'mf-market-nav:legacy:2026-12-18',
    _rev: '1-legacy'
  }), false);

  assert.equal(call.options.filter({
    _id: 'market-index:^BSESN:2026-12-18',
    _rev: '1-market',
    docType: 'market-index-quote'
  }), false);

  assert.equal(call.options.filter({
    _id: 'legacy-market-quote:2026-12-18',
    _rev: '1-legacy',
    docType: 'market-index-quote'
  }), false);

  assert.equal(call.options.filter({
    _id: 'market-index:legacy:2026-12-18',
    _rev: '1-legacy'
  }), false);
  assert.equal(harness.constructorCalls.some(item => String(item.name).includes('finance-users')), false);
  assert.equal(harness.window.__CONFIG__.allowRemoteFinanceSync, false);
  assert.equal(harness.window.__CONFIG__.allowRemoteUserSync, false);

  call.replication.emit('complete', { docs_read: 3, docs_written: 3 });
  assert.equal((await pending).state, 'completed');
  assert.equal(harness.remoteInstances[0].closed, true);
});

test('upload is not reported complete before the finite replication complete event', async () => {
  const harness = createHarness();
  let settled = false;
  const pending = beginUpload(harness).then(result => {
    settled = true;
    return result;
  });
  await waitForReplicationStart();
  const call = harness.replications[0];
  call.replication.emit('change', { docs_read: 2, docs_written: 1 });
  await Promise.resolve();

  assert.equal(settled, false);
  assert.equal(harness.window.financeUpload.status().state, 'uploading');
  call.replication.emit('complete', { docs_read: 2, docs_written: 1 });
  assert.equal((await pending).state, 'completed');
});

test('authentication failure is reported without exposing credentials', async () => {
  const harness = createHarness();
  const pending = beginUpload(harness);
  await waitForReplicationStart();
  harness.replications[0].replication.emit('error', Object.assign(new Error('unauthorized'), { status: 401 }));

  assert.equal((await pending).state, 'auth-failed');
  assert.equal(harness.storage.writes.length, 0);
  assert.doesNotMatch(JSON.stringify(harness.logs), /private-test-secret/);
  assert.equal(harness.remoteInstances[0].closed, true);
});

test('replication error after writes is reported as partial failure', async () => {
  const harness = createHarness();
  const pending = beginUpload(harness);
  await waitForReplicationStart();
  const replication = harness.replications[0].replication;
  replication.emit('change', { docs_read: 2, docs_written: 1 });
  replication.emit('error', new Error('isolated replication error'));

  const result = await pending;
  assert.equal(result.state, 'partial-failure');
  assert.match(result.detail, /Retry manually/);
});

test('conflicts are surfaced after completion and never declared clean success', async () => {
  const harness = createHarness();
  const pending = beginUpload(harness);
  await waitForReplicationStart();
  const replication = harness.replications[0].replication;
  replication.emit('denied', Object.assign(new Error('conflict'), { status: 409, name: 'conflict' }));
  replication.emit('complete', { docs_written: 0 });

  const result = await pending;
  assert.equal(result.state, 'completed-with-conflicts');
  assert.match(result.detail, /No conflict was overwritten automatically/);
});

test('retry occurs only after a second explicit user invocation', async () => {
  const harness = createHarness();
  const first = beginUpload(harness);
  await waitForReplicationStart();
  harness.replications[0].replication.emit('error', new Error('offline'));
  assert.equal((await first).state, 'failed');
  assert.equal(harness.replications.length, 1);

  const second = beginUpload(harness);
  await waitForReplicationStart();
  assert.equal(harness.replications.length, 2);
  harness.replications[1].replication.emit('complete', { docs_written: 2 });
  assert.equal((await second).state, 'completed');
});

test('cancellation calls the replication handle and reports cancelled', async () => {
  const harness = createHarness();
  const pending = beginUpload(harness);
  await waitForReplicationStart();

  assert.equal(harness.window.financeUpload.cancel(), true);
  assert.equal((await pending).state, 'cancelled');
});

test('a conflict discovered in CouchDB changes after completion is surfaced', async () => {
  const harness = createHarness({
    remoteChanges: [{ id: 'expense:conflict', doc: { _id: 'expense:conflict', _conflicts: ['2-remote'] } }]
  });
  const pending = beginUpload(harness);
  await waitForReplicationStart();
  const replication = harness.replications[0].replication;
  replication.emit('complete', { docs_written: 1 });

  const result = await pending;
  assert.equal(result.state, 'completed-with-conflicts');
  assert.equal(harness.remoteInstances[0].lastChangesQuery.conflicts, true);
});

test('cancel while connecting prevents replication from starting', async () => {
  const harness = createHarness();
  const pending = harness.window.financeUpload.upload('operator', 'test-secret');
  assert.equal(harness.window.financeUpload.cancel(), true);

  assert.equal((await pending).state, 'cancelled');
  assert.equal(harness.replications.length, 0);
});

test('production flags stay false and UI clears password after the operation', () => {
  const config = fs.readFileSync(path.join(root, 'frontend/config.js'), 'utf8');
  const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(config, /allowRemoteFinanceSync:\s*false/);
  assert.match(config, /allowRemoteUserSync:\s*false/);
  assert.match(index, /finally\s*\{\s*usernameField\.value\s*=\s*'';\s*passwordField\.value\s*=\s*'';/);
  assert.match(index, /finance-users<\/code> database is never included/);
});

test('remote database allowlist contains finance only', () => {
  assert.match(dbSource, /const PRODUCTION_DATABASES = Object\.freeze\(\['finance'\]\);/);
  assert.doesNotMatch(dbSource, /const PRODUCTION_DATABASES = Object\.freeze\(\['finance',\s*'finance-users'\]\)/);
});

test('unapproved CouchDB hostname is rejected before remote connection', async () => {
  const harness = createHarness({
    configOverrides: { couchHost: 'unapproved.example' }
  });

  const result = await beginUpload(harness);

  assert.notEqual(result.state, 'completed');
  assert.equal(harness.remoteInstances.length, 0);
  assert.equal(harness.constructorCalls.some(item => String(item.name).startsWith('https://')), false);
});

test('CouchDB hostname containing an unexpected port is rejected', async () => {
  const harness = createHarness({
    configOverrides: { couchHost: 'desktop-precsos.tail3a0fb4.ts.net:9999' }
  });

  const result = await beginUpload(harness);

  assert.notEqual(result.state, 'completed');
  assert.equal(harness.remoteInstances.length, 0);
});

test('finance-users cannot be configured as the production upload target', () => {
  assert.throws(
    () => createHarness({ configOverrides: { couchDbName: 'finance-users' } }),
    /Production database\/storage configuration is invalid/
  );
});
(async () => {
  let failures = 0;
  for (const { name, run } of tests) {
    try {
      await run();
      process.stdout.write(`PASS ${name}\n`);
    } catch (error) {
      failures += 1;
      process.stderr.write(`FAIL ${name}\n${error.stack || error}\n`);
    }
  }
  process.stdout.write(`Tests: ${tests.length}; passed: ${tests.length - failures}; failed: ${failures}\n`);
  if (failures) process.exitCode = 1;
})();
