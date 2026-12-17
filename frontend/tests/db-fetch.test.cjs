const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const dbSource = fs.readFileSync(path.join(__dirname, '..', 'db.js'), 'utf8');
const tests = [];

function test(name, run) {
  tests.push({ name, run });
}

function createHarness({ rows = [], readError = null } = {}) {
  const documents = new Map();
  const statusElement = {
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; }
  };
  const document = {
    body: { firstChild: null, insertBefore(element) { this.status = element; } },
    getElementById(id) { return id === 'financeDataLoadStatus' ? this.body.status || null : null; },
    createElement() {
      return {
        style: {},
        setAttribute(name, value) { this.attributes ||= {}; this.attributes[name] = value; }
      };
    }
  };
  const database = {
    async allDocs() {
      if (readError) throw readError;
      return { rows };
    },
    async post(doc) {
      const id = doc._id || `test:${documents.size + 1}`;
      const saved = { ...doc, _id: id, _rev: '1-test' };
      documents.set(id, saved);
      return { ok: true, id, rev: saved._rev };
    },
    async get(id) {
      if (!documents.has(id)) throw Object.assign(new Error('missing'), { status: 404 });
      return documents.get(id);
    },
    async put(doc) {
      documents.set(doc._id, { ...doc, _rev: '2-test' });
      return { ok: true, id: doc._id, rev: '2-test' };
    },
    async remove(doc) {
      documents.delete(doc._id);
      return { ok: true, id: doc._id };
    }
  };
  const window = {
    __CONFIG__: {
      localDbName: 'finance', usersDbName: 'finance-users',
      storageNamespace: 'finance-tracker', couchDbName: 'finance',
      allowRemoteFinanceSync: false, allowRemoteUserSync: false
    },
    dispatchEvent() {}
  };
  class PouchDB { constructor() { return database; } }
  const context = {
    window,
    document,
    PouchDB,
    sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    CustomEvent: class CustomEvent {},
    console: { warn() {}, error() {}, debug() {} },
    Date, Math
  };
  vm.runInNewContext(dbSource, context, { filename: 'frontend/db.js' });
  return { window, database, document, statusElement };
}

test('fetch succeeds with records and reports the loaded count', async () => {
  const records = [{ doc: { _id: 'expense:1', amount: 25 } }];
  const harness = createHarness({ rows: records });

  const entries = await harness.window.fetchEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0]._id, 'expense:1');
  assert.match(harness.document.body.status.textContent, /loaded \(1 record\)/);
});

test('fetch succeeds with zero records and reports a genuine empty database', async () => {
  const harness = createHarness();

  assert.equal((await harness.window.fetchEntries()).length, 0);
  assert.equal(harness.document.body.status.textContent, 'No finance records found.');
});

test('database read failure rejects and reports an error instead of returning an empty list', async () => {
  const harness = createHarness({ readError: new Error('isolated read failure') });

  await assert.rejects(harness.window.fetchEntries(), /isolated read failure/);
  assert.equal(harness.document.body.status.attributes.role, 'alert');
  assert.match(harness.document.body.status.textContent, /could not be loaded/);
});

test('add, update, and delete helpers continue to operate on the isolated mock database', async () => {
  const harness = createHarness();
  const created = await harness.window.addEntry({ _id: 'expense:crud', amount: 25 });
  assert.equal(created.id, 'expense:crud');

  const updated = await harness.window.updateEntry('expense:crud', { amount: 40 });
  assert.equal(updated.rev, '2-test');
  assert.equal((await harness.database.get('expense:crud')).amount, 40);

  await harness.window.deleteEntry('expense:crud');
  await assert.rejects(harness.database.get('expense:crud'), /missing/);
});

test('finance page callers do not convert fetch failures to empty arrays', () => {
  const files = [
    '../app.js', '../charts.js',
    '../pages/budget/budget.js', '../pages/expense/expense.js',
    '../pages/expense/monthly/monthly.js', '../pages/expense/trip/trip.js',
    '../pages/expense/loan/loan.js', '../pages/investments/investments.js',
    '../pages/investments/lic/lic.js', '../pages/investments/ppf/ppf.js',
    '../pages/investments/sukanya/sukanya.js',
    '../pages/investments/mutualfund/mutualfund.js',
    '../pages/investments/mutualfund/history.js'
  ];

  for (const file of files) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    assert.doesNotMatch(source, /fetchEntries\([^)]*\)\.catch\(\(\)\s*=>\s*\[\]\)/, file);
  }

  const appSource = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
  const failedStartup = appSource.slice(appSource.indexOf("console.warn('Initial load failed'"));
  assert.doesNotMatch(failedStartup, /loadFinancialStats\(|initSelectorsAndUI\(/);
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
