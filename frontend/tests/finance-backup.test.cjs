const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const dbSource = fs.readFileSync(path.join(__dirname, '..', 'db.js'), 'utf8');
const tests = [];

function test(name, run) {
  tests.push({ name, run });
}

function createHarness({
  rows = [],
  readError = null,
  deferredRead = null,
  invalidResponse = false
} = {}) {
  const calls = [];
  const events = [];
  const constructorCalls = [];

  const database = {
    async allDocs(options) {
      calls.push(options);

      if (deferredRead) return deferredRead;
      if (readError) throw readError;
      if (invalidResponse) return { unexpected: true };

      return { rows };
    }
  };

  const window = {
    __CONFIG__: {
      localDbName: 'finance',
      usersDbName: 'finance-users',
      storageNamespace: 'finance-tracker',
      couchDbName: 'finance',
      allowRemoteFinanceSync: false,
      allowRemoteUserSync: false
    },
    dispatchEvent(event) {
      events.push(event);
    }
  };

  class PouchDB {
    constructor(name) {
      constructorCalls.push(name);
      return database;
    }
  }

  class CustomEvent {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  }

  const document = {
    body: {
      firstChild: null,
      insertBefore(element) { this.status = element; }
    },
    getElementById(id) {
      return id === 'financeDataLoadStatus' ? this.body.status || null : null;
    },
    createElement() {
      return {
        style: {},
        setAttribute(name, value) {
          this.attributes ||= {};
          this.attributes[name] = value;
        }
      };
    }
  };

  vm.runInNewContext(dbSource, {
    window,
    document,
    PouchDB,
    CustomEvent,
    sessionStorage: {
      getItem() { return null; },
      setItem() {},
      removeItem() {}
    },
    console: { warn() {}, error() {}, debug() {} },
    Date,
    Math
  }, { filename: 'frontend/db.js' });

  return { window, database, calls, events, constructorCalls };
}

test('exports all live documents with backup metadata', async () => {
  const rows = [
    { doc: { _id: 'expense:1', _rev: '1-a', amount: 250 } },
    { doc: { _id: 'budget:1', _rev: '2-b', amount: 5000 } }
  ];

  const harness = createHarness({ rows });
  const backup = await harness.window.financeBackup.create();

  assert.equal(backup.format, 'finance-tracker-live-record-backup');
  assert.equal(backup.formatVersion, 1);
  assert.equal(backup.database, 'finance');
  assert.equal(backup.documentCount, 2);
  assert.equal(backup.documents.length, 2);
  assert.equal(backup.documents[0]._id, 'expense:1');
  assert.equal(backup.documents[0]._rev, '1-a');
  assert.ok(backup.exportedAt);
  assert.equal(harness.calls.length, 1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(harness.calls[0])),
    { include_docs: true, attachments: true }
  );
});

test('preserves attachment metadata and base64 data returned by PouchDB', async () => {
  const attachment = {
    content_type: 'text/plain',
    data: 'SGVsbG8gV29ybGQ='
  };

  const harness = createHarness({
    rows: [{
      doc: {
        _id: 'document:attachment',
        _rev: '1-a',
        _attachments: { 'receipt.txt': attachment }
      }
    }]
  });

  const backup = await harness.window.financeBackup.create();

  assert.deepEqual(
    JSON.parse(JSON.stringify(
      backup.documents[0]._attachments['receipt.txt']
    )),
    attachment
  );
  assert.equal(backup.attachmentEncoding, 'base64');
});

test('invalid database response rejects and reports failure', async () => {
  const harness = createHarness({ invalidResponse: true });

  await assert.rejects(
    harness.window.financeBackup.create(),
    /invalid backup response/
  );

  const failure = harness.events.find(
    event => event.type === 'finance-backup-status' &&
      event.detail.state === 'failed'
  );

  assert.ok(failure);
  assert.match(failure.detail.detail, /invalid backup response/);
});

test('empty database produces a valid empty backup', async () => {
  const harness = createHarness();
  const backup = await harness.window.financeBackup.create();

  assert.equal(backup.documentCount, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(backup.documents)), []);
  assert.doesNotThrow(() => JSON.stringify(backup));
});

test('database read failure rejects and reports failure', async () => {
  const harness = createHarness({
    readError: new Error('isolated backup read failure')
  });

  await assert.rejects(
    harness.window.financeBackup.create(),
    /isolated backup read failure/
  );

  const failure = harness.events.find(
    event => event.type === 'finance-backup-status' &&
      event.detail.state === 'failed'
  );

  assert.ok(failure);
  assert.match(failure.detail.detail, /isolated backup read failure/);
});

test('does not open remote or finance-users databases', async () => {
  const harness = createHarness({
    rows: [{ doc: { _id: 'expense:1', amount: 25 } }]
  });

  await harness.window.financeBackup.create();

  assert.deepEqual(
    JSON.parse(JSON.stringify(harness.constructorCalls)),
    ['finance']
  );
  assert.equal(harness.constructorCalls.some(
    name => String(name).includes('finance-users')
  ), false);
  assert.equal(harness.constructorCalls.some(
    name => String(name).startsWith('https://')
  ), false);
});

test('does not start replication or remote upload', async () => {
  const harness = createHarness();

  assert.equal(typeof harness.window.financeUpload.upload, 'function');

  await harness.window.financeBackup.create();

  assert.equal(harness.constructorCalls.length, 1);
  assert.equal(harness.constructorCalls[0], 'finance');
});

test('prevents concurrent backup reads', async () => {
  let resolveRead;

  const pendingRead = new Promise(resolve => {
    resolveRead = resolve;
  });

  const harness = createHarness({ deferredRead: pendingRead });

  const first = harness.window.financeBackup.create();

  await assert.rejects(
    harness.window.financeBackup.create(),
    /already in progress/
  );

  assert.equal(harness.calls.length, 1);

  resolveRead({ rows: [{ doc: { _id: 'expense:1' } }] });

  const backup = await first;
  assert.equal(backup.documentCount, 1);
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

  process.stdout.write(
    `Tests: ${tests.length}; passed: ${tests.length - failures}; failed: ${failures}\n`
  );

  if (failures) process.exitCode = 1;
})();
