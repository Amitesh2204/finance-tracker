(function () {
  'use strict';

  const EXPECTED_ORIGIN = 'https://amitesh2204.github.io';
  const EXPECTED_PATH = '/finance-tracker/maintenance/nav-cleanup.html';
  const EXPECTED_MANIFEST_HASH =
    'FE3720117970DB27F0CFA409221F9D796DBCF27A499830985C666760CD8CCF55';
  const MANIFEST_URL = './nav-cleanup-manifest.json';
  const EXPECTED_NAV_COUNT = 104;
  const EXPECTED_MARKET_INDEX_COUNT = 9;

  const statusEl = document.getElementById('status');
  const preflightButton = document.getElementById('preflightButton');
  const deleteButton = document.getElementById('deleteButton');
  const reportLink = document.getElementById('reportLink');

  let validatedManifest = null;
  let previewSnapshot = null;
  let busy = false;

  function setStatus(message) {
    statusEl.textContent = message;
  }

  function fail(message) {
    throw new Error(message);
  }

  function sorted(values) {
    return values.slice().sort();
  }

  function stableJson(value) {
    if (Array.isArray(value)) {
      return '[' + value.map(stableJson).join(',') + ']';
    }

    if (value && typeof value === 'object') {
      return '{' + Object.keys(value).sort().map(key =>
        JSON.stringify(key) + ':' + stableJson(value[key])
      ).join(',') + '}';
    }

    return JSON.stringify(value);
  }

  async function sha256Hex(text) {
    if (!window.crypto || !window.crypto.subtle) {
      fail('Secure SHA-256 verification is unavailable in this browser.');
    }

    const bytes = new TextEncoder().encode(text);
    const digest = await window.crypto.subtle.digest('SHA-256', bytes);

    return Array.from(new Uint8Array(digest))
      .map(value => value.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();
  }

  function checkEnvironment() {
    if (window.location.origin !== EXPECTED_ORIGIN ||
        window.location.pathname !== EXPECTED_PATH) {
      fail('Unexpected page origin or path. Operation blocked.');
    }

    if (!/Android/i.test(navigator.userAgent) ||
        !/Chrome\//i.test(navigator.userAgent)) {
      fail('This utility is restricted to Android Chrome.');
    }

    const config = window.__CONFIG__;

    if (!config ||
        config.localDbName !== 'finance' ||
        config.usersDbName !== 'finance-users' ||
        config.storageNamespace !== 'finance-tracker' ||
        config.couchDbName !== 'finance' ||
        config.allowRemoteFinanceSync !== false ||
        config.allowRemoteUserSync !== false) {
      fail('Production database or sync configuration check failed.');
    }

    let user = null;

    try {
      user = JSON.parse(
        sessionStorage.getItem('finance-tracker:current-user') || 'null'
      );
    } catch (_) {
      user = null;
    }

    const validUser = user &&
      typeof user === 'object' &&
      (
        (typeof user.id === 'string' && user.id.trim().length > 0) ||
        (typeof user.username === 'string' && user.username.trim().length > 0)
      );

    if (!validUser) {
      fail('Authenticated session is missing. Please log in again.');
    }

    const db = window.financeDB;

    if (!db || db.name !== 'finance') {
      fail('The local finance database is unavailable or has the wrong name.');
    }


    return db;
  }

  async function loadManifest() {
    const response = await fetch(MANIFEST_URL, {
      cache: 'no-store',
      credentials: 'same-origin'
    });

    if (!response.ok) {
      fail('Allowlist manifest could not be loaded. HTTP ' + response.status);
    }

    const raw = await response.text();
    const actualHash = await sha256Hex(raw);

    if (actualHash !== EXPECTED_MANIFEST_HASH) {
      fail('Allowlist SHA-256 mismatch. No deletion is permitted.');
    }

    let manifest;

    try {
      manifest = JSON.parse(raw);
    } catch (_) {
      fail('Allowlist manifest is not valid JSON.');
    }

    if (!manifest ||
        manifest.format !== 'finance-tracker-nav-cleanup-allowlist' ||
        manifest.version !== 1 ||
        manifest.database !== 'finance' ||
        manifest.expectedNavCount !== EXPECTED_NAV_COUNT ||
        !Array.isArray(manifest.documents) ||
        manifest.documents.length !== EXPECTED_NAV_COUNT) {
      fail('Allowlist structure or database identity is invalid.');
    }

    const ids = new Set();

    for (const entry of manifest.documents) {
      if (!entry ||
          typeof entry.id !== 'string' ||
          !entry.id.startsWith('mf-market-nav:') ||
          typeof entry.rev !== 'string' ||
          !entry.rev.trim() ||
          entry.docType !== 'mf-market-nav' ||
          ids.has(entry.id)) {
        fail('Invalid or duplicate entry found in the allowlist.');
      }

      ids.add(entry.id);
    }

    return {
      hash: actualHash,
      entries: manifest.documents,
      ids: ids
    };
  }

  function isNavDocument(doc) {
    return Boolean(doc) &&
      (doc.docType === 'mf-market-nav' ||
       (typeof doc._id === 'string' &&
        doc._id.startsWith('mf-market-nav:')));
  }

  function isMarketIndexDocument(doc) {
    return Boolean(doc) &&
      (doc.docType === 'market-index-quote' ||
       (typeof doc._id === 'string' &&
        doc._id.startsWith('market-index:')));
  }

  function documentSignature(doc) {
    return {
      id: doc._id,
      rev: doc._rev,
      conflicts: sorted(doc._conflicts || []),
      docType: doc.docType || null
    };
  }

  function signatureMap(documents) {
    const result = {};

    for (const doc of documents) {
      result[doc._id] = documentSignature(doc);
    }

    return result;
  }

  async function readInventory(db) {
    const result = await db.allDocs({
      include_docs: true,
      conflicts: true
    });

    const documents = result.rows
      .map(row => row.doc)
      .filter(doc => doc && !doc._deleted);

    return {
      total: documents.length,
      documents: documents,
      navDocuments: documents.filter(isNavDocument),
      marketDocuments: documents.filter(isMarketIndexDocument),
      otherDocuments: documents.filter(doc =>
        !isNavDocument(doc) && !isMarketIndexDocument(doc)
      )
    };
  }

  async function inspectTargetLeaves(db, entry) {
    const winning = await db.get(entry.id, { conflicts: true });

    if (winning._rev !== entry.rev) {
      fail('Revision mismatch for NAV document: ' + entry.id);
    }

    if (!isNavDocument(winning) || winning.docType !== 'mf-market-nav') {
      fail('Unexpected document type for NAV document: ' + entry.id);
    }

    if (winning._attachments &&
        Object.keys(winning._attachments).length > 0) {
      fail('Unexpected attachment on NAV document: ' + entry.id);
    }

    const leaves = await db.get(entry.id, { open_revs: 'all' });

    if (!Array.isArray(leaves) || leaves.length === 0) {
      fail('Could not enumerate all revision leaves: ' + entry.id);
    }

    const revisions = [];

    for (const item of leaves) {
      if (!item || !item.ok) {
        fail('A revision leaf could not be read: ' + entry.id);
      }

      const doc = item.ok;

      if (doc._id !== entry.id ||
          !doc._rev ||
          doc._deleted ||
          doc.docType !== 'mf-market-nav' ||
          !isNavDocument(doc)) {
        fail('Unexpected revision leaf found: ' + entry.id);
      }

      if (doc._attachments &&
          Object.keys(doc._attachments).length > 0) {
        fail('Unexpected attachment on a revision leaf: ' + entry.id);
      }

      revisions.push(doc._rev);
    }

    const uniqueRevisions = sorted([...new Set(revisions)]);

    if (uniqueRevisions.length !== leaves.length ||
        !uniqueRevisions.includes(entry.rev)) {
      fail('Revision leaf validation failed: ' + entry.id);
    }

    return {
      id: entry.id,
      expectedRevision: entry.rev,
      leafRevisions: uniqueRevisions
    };
  }

  async function runPreflight() {
    const db = checkEnvironment();

    setStatus('Verifying allowlist hash and structure…');
    const manifest = await loadManifest();

    setStatus('Reading local finance database inventory…');
    const inventory = await readInventory(db);

    if (inventory.navDocuments.length !== EXPECTED_NAV_COUNT) {
      fail(
        'Expected exactly 104 NAV documents; found ' +
        inventory.navDocuments.length + '. No deletion permitted.'
      );
    }

    if (inventory.marketDocuments.length !== EXPECTED_MARKET_INDEX_COUNT) {
      fail(
        'Expected exactly 9 market-index documents; found ' +
        inventory.marketDocuments.length + '. No deletion permitted.'
      );
    }

    const foundNavIds = new Set(inventory.navDocuments.map(doc => doc._id));

    if (foundNavIds.size !== EXPECTED_NAV_COUNT) {
      fail('Duplicate NAV IDs found in database inventory.');
    }

    for (const id of foundNavIds) {
      if (!manifest.ids.has(id)) {
        fail('Unlisted NAV document found. Operation blocked: ' + id);
      }
    }

    for (const id of manifest.ids) {
      if (!foundNavIds.has(id)) {
        fail('Allowlisted NAV document is missing: ' + id);
      }
    }

    const navLeaves = [];

    setStatus('Checking all 104 expected revisions and conflict leaves…');

    for (let i = 0; i < manifest.entries.length; i++) {
      navLeaves.push(
        await inspectTargetLeaves(db, manifest.entries[i])
      );
    }

    const freshInventory = await readInventory(db);

    if (stableJson(signatureMap(inventory.otherDocuments)) !==
        stableJson(signatureMap(freshInventory.otherDocuments)) ||
        stableJson(signatureMap(inventory.marketDocuments)) !==
        stableJson(signatureMap(freshInventory.marketDocuments))) {
      fail('Non-NAV or market-index data changed during preflight. Retry later.');
    }

    const snapshot = {
      database: 'finance',
      total: freshInventory.total,
      navCount: freshInventory.navDocuments.length,
      marketCount: freshInventory.marketDocuments.length,
      otherCount: freshInventory.otherDocuments.length,
      otherSignatures: signatureMap(freshInventory.otherDocuments),
      marketSignatures: signatureMap(freshInventory.marketDocuments),
      navLeaves: navLeaves,
      manifestHash: manifest.hash
    };

    return {
      manifest: manifest,
      snapshot: snapshot
    };
  }

  function compareSnapshots(first, second) {
    return stableJson(first) === stableJson(second);
  }

  async function buildCurrentSnapshot() {
    const result = await runPreflight();
    return result;
  }

  function createReport(report) {
    const blob = new Blob(
      [JSON.stringify(report, null, 2)],
      { type: 'application/json' }
    );

    const url = URL.createObjectURL(blob);
    reportLink.href = url;
    reportLink.style.display = 'inline';
  }

  async function handlePreflight() {
    if (busy) return;

    busy = true;
    preflightButton.disabled = true;
    deleteButton.disabled = true;
    validatedManifest = null;
    previewSnapshot = null;
    reportLink.style.display = 'none';

    try {
      setStatus('Starting read-only preflight…');

      const result = await runPreflight();

      validatedManifest = result.manifest;
      previewSnapshot = result.snapshot;

      const totalLeaves = result.snapshot.navLeaves.reduce(
        (sum, item) => sum + item.leafRevisions.length,
        0
      );

      const conflictLeaves = totalLeaves - EXPECTED_NAV_COUNT;

      setStatus(
        'READ-ONLY PREFLIGHT PASSED\n\n' +
        'Database: finance (local IndexedDB)\n' +
        'Live documents: ' + result.snapshot.total + '\n' +
        'NAV documents in allowlist: ' + result.snapshot.navCount + '\n' +
        'NAV revision leaves: ' + totalLeaves + '\n' +
        'Additional conflict leaves: ' + conflictLeaves + '\n' +
        'Market-index documents to preserve: ' + result.snapshot.marketCount + '\n' +
        'Other finance documents to preserve: ' + result.snapshot.otherCount + '\n' +
        'Manifest SHA-256: ' + result.manifest.hash + '\n\n' +
        'All 104 expected winning revisions matched.\n' +
        'All target revision leaves were readable.\n' +
        'No unexpected NAV documents were found.\n' +
        'No attachments were found on target documents.\n' +
        'Non-NAV and market-index revisions remained unchanged during preflight.\n\n' +
        'No data has been deleted. Review the results before proceeding.'
      );

      deleteButton.disabled = false;
    } catch (error) {
      setStatus('PREFLIGHT FAILED — NO DELETION PERMITTED\n\n' +
        (error && error.message ? error.message : String(error)));
    } finally {
      busy = false;
      preflightButton.disabled = false;
    }
  }

  async function handleDelete() {
    if (busy || !previewSnapshot || !validatedManifest) return;

    const accepted = window.confirm(
      'FINAL CONFIRMATION\n\n' +
      'You are about to delete exactly 104 allowlisted Mutual Fund NAV documents ' +
      'from the local finance database on this Android device.\n\n' +
      'The utility will also remove their enumerated conflict revision leaves.\n\n' +
      'Other finance records and all 9 market-index documents must remain unchanged.\n\n' +
      'This operation cannot be automatically rolled back.\n\n' +
      'Do you explicitly authorize this deletion now?'
    );

    if (!accepted) {
      setStatus('Deletion cancelled. No documents were deleted.');
      return;
    }

    busy = true;
    preflightButton.disabled = true;
    deleteButton.disabled = true;

    const removed = [];
    const startedAt = new Date().toISOString();

    try {
      setStatus('Repeating all preflight checks immediately before deletion…');

      const current = await buildCurrentSnapshot();

      if (!compareSnapshots(previewSnapshot, current.snapshot)) {
        fail('Database changed since preview. Deletion aborted.');
      }

      if (current.manifest.hash !== validatedManifest.hash) {
        fail('Manifest changed since preview. Deletion aborted.');
      }

      const db = checkEnvironment();

      for (const target of current.snapshot.navLeaves) {
        for (const revision of target.leafRevisions) {
          setStatus(
            'Deleting allowlisted NAV revision…\n\n' +
            'Document: ' + target.id + '\n' +
            'Revision: ' + revision + '\n' +
            'Completed document groups: ' + removed.length +
            ' of ' + EXPECTED_NAV_COUNT
          );

          const result = await db.remove({
            _id: target.id,
            _rev: revision
          });

          if (!result || !result.ok) {
            fail('PouchDB did not confirm deletion: ' + target.id);
          }

          removed.push({
            id: target.id,
            revision: revision,
            resultRevision: result.rev || null
          });
        }
      }

      setStatus('Verifying deletion and preservation of all other records…');

      const after = await readInventory(db);

      if (after.navDocuments.length !== 0) {
        fail('NAV documents remain after deletion. Manual review required.');
      }

      for (const id of validatedManifest.ids) {
        try {
          await db.get(id);
          fail('A deleted NAV document is still readable: ' + id);
        } catch (error) {
          if (!error || error.status !== 404) throw error;
        }
      }

      if (after.marketDocuments.length !== EXPECTED_MARKET_INDEX_COUNT) {
        fail('Market-index document count changed after deletion.');
      }

      if (stableJson(signatureMap(after.otherDocuments)) !==
          stableJson(previewSnapshot.otherSignatures)) {
        fail('One or more non-NAV finance documents changed during cleanup.');
      }

      if (stableJson(signatureMap(after.marketDocuments)) !==
          stableJson(previewSnapshot.marketSignatures)) {
        fail('One or more market-index documents changed during cleanup.');
      }

      const completedAt = new Date().toISOString();

      const report = {
        format: 'finance-tracker-nav-cleanup-report',
        version: 1,
        status: 'verified-success',
        database: 'finance',
        storage: 'local IndexedDB',
        startedAt: startedAt,
        completedAt: completedAt,
        manifestSha256: validatedManifest.hash,
        expectedNavDocuments: EXPECTED_NAV_COUNT,
        removedRevisionCount: removed.length,
        removedDocuments: EXPECTED_NAV_COUNT,
        remainingNavDocuments: after.navDocuments.length,
        marketIndexDocumentsBefore: previewSnapshot.marketCount,
        marketIndexDocumentsAfter: after.marketDocuments.length,
        otherFinanceDocumentsBefore: previewSnapshot.otherCount,
        otherFinanceDocumentsAfter: after.otherDocuments.length,
        totalLiveDocumentsBefore: previewSnapshot.total,
        totalLiveDocumentsAfter: after.total,
        removedRevisions: removed,
        verification: {
          allAllowlistedNavDocumentsAbsent: true,
          noUnlistedNavDocumentsFoundBeforeDeletion: true,
          nonNavDocumentsUnchanged: true,
          marketIndexDocumentsUnchanged: true,
          automaticReplicationUsed: false,
          remoteDatabaseAccessed: false
        }
      };

      createReport(report);

      setStatus(
        'CLEANUP AND VERIFICATION COMPLETED\n\n' +
        'Deleted NAV documents: ' + EXPECTED_NAV_COUNT + '\n' +
        'Deleted revision leaves: ' + removed.length + '\n' +
        'Remaining NAV documents: 0\n' +
        'Market-index documents preserved: ' + after.marketDocuments.length + '\n' +
        'Other finance documents preserved: ' + after.otherDocuments.length + '\n' +
        'Live documents before: ' + previewSnapshot.total + '\n' +
        'Live documents after: ' + after.total + '\n\n' +
        'All preservation checks passed.\n' +
        'Download the cleanup report before leaving this page.'
      );

      deleteButton.disabled = true;
    } catch (error) {
      const report = {
        format: 'finance-tracker-nav-cleanup-report',
        version: 1,
        status: 'incomplete-or-aborted',
        database: 'finance',
        startedAt: startedAt,
        completedAt: new Date().toISOString(),
        manifestSha256: validatedManifest.hash,
        expectedNavDocuments: EXPECTED_NAV_COUNT,
        removedRevisionCount: removed.length,
        removedRevisions: removed,
        error: error && error.message ? error.message : String(error),
        automaticReplicationUsed: false,
        remoteDatabaseAccessed: false,
        note: 'Do not retry blindly. Re-run read-only diagnostics and inspect the database.'
      };

      createReport(report);

      setStatus(
        'CLEANUP ABORTED OR INCOMPLETE — MANUAL REVIEW REQUIRED\n\n' +
        (error && error.message ? error.message : String(error)) +
        '\n\nRevision leaves confirmed removed before the stop: ' +
        removed.length +
        '\n\nDownload the report. Do not retry until the current database state has been inspected.'
      );
    } finally {
      busy = false;
      preflightButton.disabled = false;
    }
  }

  try {
    checkEnvironment();
    setStatus(
      'Environment checks passed.\n' +
      'Local finance database detected.\n' +
      'Authenticated Android Chrome session detected.\n' +
      'Automatic replication remains disabled.\n\n' +
      'Ready for read-only preflight.'
    );

    preflightButton.disabled = false;
    preflightButton.addEventListener('click', handlePreflight);
    deleteButton.addEventListener('click', handleDelete);
  } catch (error) {
    setStatus(
      'UTILITY BLOCKED\n\n' +
      (error && error.message ? error.message : String(error))
    );
  }
})();