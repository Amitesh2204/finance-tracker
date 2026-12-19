// db.js - Shared local finance database and explicit finance upload.
// Upload credentials are used only in memory for the active operation.

(function () {
  'use strict';

  const config = window.__CONFIG__;
  if (
    !config ||
    config.localDbName !== 'finance' ||
    config.usersDbName !== 'finance-users' ||
    config.storageNamespace !== 'finance-tracker' ||
    config.couchDbName !== 'finance'
  ) {
    throw new Error('Production database/storage configuration is invalid.');
  }

  const STORAGE_NAMESPACE = config.storageNamespace;
  const LEGACY_SYNC_SESSION_KEY = `${STORAGE_NAMESPACE}:couch-sync-credentials`;
  let activeReplication = null;
  let uploadInProgress = false;
  let cancelRequested = false;

  const FINANCE_DB = 'finance';
  const PRODUCTION_DATABASES = Object.freeze(['finance']);

  function getConfig() {
    return window.__CONFIG__ || {};
  }

  function setUploadStatus(state, detail, progress = {}) {
    window.__FINANCE_UPLOAD_STATUS__ = {
      state,
      detail: detail || '',
      docsRead: progress.docsRead || 0,
      docsWritten: progress.docsWritten || 0,
      at: new Date().toISOString()
    };
    window.dispatchEvent(new CustomEvent('finance-upload-status', {
      detail: window.__FINANCE_UPLOAD_STATUS__
    }));
  }

  try {
    // Remove any credentials saved by the retired implicit sync workflow.
    sessionStorage.removeItem(LEGACY_SYNC_SESSION_KEY);
  } catch (err) {
    // Upload credentials are never read from or written to sessionStorage.
  }

  function setFinanceDataLoadStatus(state, count, error) {
    if (typeof document === 'undefined' || !document.body) return;

    let status = document.getElementById('financeDataLoadStatus');
    if (!status) {
      status = document.createElement('div');
      status.id = 'financeDataLoadStatus';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      status.style.cssText = 'margin:12px 16px;padding:10px 14px;border-radius:8px;background:#172b3a;color:#ecf0f1';
      document.body.insertBefore(status, document.body.firstChild);
    }

    if (state === 'error') {
      status.setAttribute('role', 'alert');
      status.style.background = '#512b2b';
      status.textContent = 'Finance data could not be loaded. Any zero placeholders are unavailable totals, not confirmed zero balances. Reload or check local storage availability.';
    } else {
      status.setAttribute('role', 'status');
      status.style.background = '#172b3a';
      status.textContent = count === 0
        ? 'No finance records found.'
        : `Finance data loaded (${count} record${count === 1 ? '' : 's'}).`;
    }
  }

  window.setFinanceDataLoadStatus = setFinanceDataLoadStatus;

  const TAILSCALE_COUCH_HOST = 'desktop-precsos.tail3a0fb4.ts.net';
  const TAILSCALE_COUCH_PORT = 8443;

  function getValidatedHost() {
    const cfg = getConfig();
    const host = String(cfg.couchHost || '').trim().toLowerCase();
    const approvedHosts = Array.isArray(cfg.approvedCouchHosts)
      ? cfg.approvedCouchHosts.map(value => String(value).trim().toLowerCase())
      : [];

    if (host !== TAILSCALE_COUCH_HOST ||
        approvedHosts.length !== 1 ||
        approvedHosts[0] !== TAILSCALE_COUCH_HOST) {
      throw new Error('Unapproved production Tailscale CouchDB host in config.js');
    }

    return host;
  }

  function getRemoteUrl(dbName) {
    const host = getValidatedHost();
    const name = String(dbName || '');

    if (!PRODUCTION_DATABASES.includes(name)) {
      throw new Error('Invalid production CouchDB database name');
    }

    return `https://${host}:${TAILSCALE_COUCH_PORT}/${name}`;
  }

  function getRemoteOptions(credentials) {
    const remoteOpts = { skip_setup: true };

    if (credentials?.username && credentials?.password) {
      remoteOpts.auth = {
        username: credentials.username,
        password: credentials.password
      };
    }

    return remoteOpts;
  }

  // Main local finance DB. Local and remote names must match to prevent
  // accidental replication between test and production databases.
  const localDbName = String(getConfig().localDbName || '').trim();
  const remoteDbName = String(getConfig().couchDbName || '').trim();

  if (!/^[a-z][a-z0-9_-]{0,62}$/.test(localDbName)) {
    throw new Error('Missing or invalid localDbName in config.js; refusing to open a finance database.');
  }

  if (!/^[a-z][a-z0-9_-]{0,62}$/.test(remoteDbName) ||
      localDbName !== FINANCE_DB || remoteDbName !== FINANCE_DB) {
    throw new Error('Finance database configuration is invalid; refusing to open finance sync.');
  }

  const db = new PouchDB(localDbName);
  window.financeDB = db;

  function getUploadErrorStatus(err, docsWritten) {
    if (err && (err.status === 401 || err.status === 403 || err.name === 'unauthorized')) {
      return { state: 'auth-failed', detail: 'CouchDB authentication failed. Check the supplied credentials.' };
    }
    return docsWritten > 0
      ? { state: 'partial-failure', detail: 'Upload failed after some documents may have arrived. Retry manually to resume safely.' }
      : { state: 'failed', detail: 'Upload failed. Check the connection and retry manually.' };
  }

  async function uploadFinance(username, password) {
    if (uploadInProgress) {
      return window.__FINANCE_UPLOAD_STATUS__;
    }
    uploadInProgress = true;
    cancelRequested = false;
    let credentials = { username, password };
    let remoteDB = null;
    let docsWritten = 0;
    let docsRead = 0;

    try {
      if (!username || !password) {
        setUploadStatus('auth-required', 'Enter CouchDB credentials for this upload.');
        return window.__FINANCE_UPLOAD_STATUS__;
      }

      const cfg = getConfig();
      if (cfg.allowRemoteFinanceSync !== false || cfg.allowRemoteUserSync !== false) {
        throw new Error('Automatic remote sync must remain disabled.');
      }
      if (cfg.localDbName !== FINANCE_DB || cfg.couchDbName !== FINANCE_DB || cfg.usersDbName !== 'finance-users') {
        throw new Error('Production database settings are invalid.');
      }

      const remoteUrl = getRemoteUrl(FINANCE_DB);
      setUploadStatus('connecting', 'Connecting to the approved finance database.');
      const remoteOptions = getRemoteOptions(credentials);
      remoteDB = new PouchDB(remoteUrl, remoteOptions);
      credentials = null;
      const remoteInfo = await remoteDB.info();
      if (cancelRequested) {
        setUploadStatus('cancelled', 'Upload cancelled before replication started.');
        return window.__FINANCE_UPLOAD_STATUS__;
      }

      return await new Promise(resolve => {
        let finished = false;
        let conflictCount = 0;
        let deniedCount = 0;
        const progress = () => ({ docsRead, docsWritten });
        const finish = (state, detail) => {
          if (finished) return;
          finished = true;
          activeReplication = null;
          setUploadStatus(state, detail, progress());
          resolve(window.__FINANCE_UPLOAD_STATUS__);
        };
        const handleError = err => {
          const failure = getUploadErrorStatus(err, docsWritten);
          finish(failure.state, failure.detail);
        };

        const replication = PouchDB.replicate(db, remoteDB, {
          live: false,
          retry: false,
          conflicts: true,
          style: 'all_docs',
          filter: doc => !doc._deleted && doc.docType !== 'mf-market-nav' && !String(doc._id || '').startsWith('mf-market-nav:') && doc.docType !== 'market-index-quote' && !String(doc._id || '').startsWith('market-index:')
        });
        activeReplication = replication;
        setUploadStatus('uploading', 'Uploading local finance documents.', progress());

        replication
          .on('change', info => {
            docsRead += Number(info?.docs_read || info?.change?.docs_read || 0);
            docsWritten += Number(info?.docs_written || info?.change?.docs_written || 0);
            setUploadStatus('uploading', `Uploading: ${docsWritten} document(s) written.`, progress());
          })
          .on('denied', err => {
            if (err?.status === 409 || err?.name === 'conflict') conflictCount += 1;
            else deniedCount += 1;
          })
          .on('error', handleError)
          .on('cancel', () => finish('cancelled', 'Upload cancelled by the user.'))
          .on('complete', async result => {
            if (cancelRequested || result?.status === 'cancelled') {
              finish('cancelled', 'Upload cancelled by the user.');
              return;
            }
            const errors = Array.isArray(result?.errors) ? result.errors : [];
            const resultConflicts = errors.filter(err => err?.status === 409 || err?.name === 'conflict').length;
            conflictCount += resultConflicts;
            deniedCount += errors.length - resultConflicts;
            docsRead = Math.max(docsRead, Number(result?.docs_read || 0));
            docsWritten = Math.max(docsWritten, Number(result?.docs_written || 0));
            activeReplication = null;
            setUploadStatus('verifying', 'Upload finished; checking uploaded revisions for conflicts.', progress());

            try {
              const changed = await remoteDB.changes({
                since: remoteInfo.update_seq,
                include_docs: true,
                conflicts: true,
                style: 'all_docs',
              });
              const conflictedIds = new Set((changed.results || [])
                .filter(row => row.doc?._conflicts?.length)
                .map(row => row.id));
              conflictCount = Math.max(conflictCount, conflictedIds.size);
            } catch (err) {
              finish('partial-failure', 'Upload finished, but conflict verification failed. Retry manually after checking CouchDB.');
              return;
            }

            if (deniedCount > 0) {
              finish(docsWritten > 0 ? 'partial-failure' : 'failed', 'Upload completed with rejected documents; review and retry manually.');
            } else if (conflictCount > 0) {
              finish('completed-with-conflicts', `Upload completed with ${conflictCount} conflict(s). No conflict was overwritten automatically.`);
            } else {
              finish('completed', `Upload complete. ${docsWritten} document(s) written.`);
            }
          });

        // PouchDB replication is thenable; consume its rejection after the
        // event handler sets the safe, user-visible failure status.
        replication.catch(handleError);
      });
    } catch (err) {
      const failure = getUploadErrorStatus(err, docsWritten);
      setUploadStatus(failure.state, failure.detail, { docsRead, docsWritten });
      return window.__FINANCE_UPLOAD_STATUS__;
    } finally {
      credentials = null;
      activeReplication = null;
      uploadInProgress = false;
      if (remoteDB && typeof remoteDB.close === 'function') {
        try { await remoteDB.close(); } catch (err) {}
      }
      remoteDB = null;
    }
  }

  window.financeUpload = {
    upload: uploadFinance,
    cancel() {
      if (!uploadInProgress) return false;
      if (window.__FINANCE_UPLOAD_STATUS__?.state === 'connecting') {
        cancelRequested = true;
        return true;
      }
      if (activeReplication && typeof activeReplication.cancel === 'function') {
        cancelRequested = true;
        activeReplication.cancel();
        return true;
      }
      return false;
    },
    status() {
      return window.__FINANCE_UPLOAD_STATUS__ || { state: 'not-started', detail: '' };
    }
  };

  setUploadStatus('not-started', 'Finance data remains local until you start an upload.');

  // --- Local finance backup: JSON export only; no remote connection or writes ---
  let financeBackupInProgress = false;

  window.financeBackup = {
    async create() {
      if (financeBackupInProgress) {
        throw new Error('A finance backup is already in progress.');
      }

      financeBackupInProgress = true;

      try {
        window.dispatchEvent(new CustomEvent('finance-backup-status', {
          detail: { state: 'reading', detail: 'Reading local finance records...' }
        }));

        // attachments:true includes attachment bodies as base64 data.
        const result = await db.allDocs({
          include_docs: true,
          attachments: true
        });

        if (!result || !Array.isArray(result.rows)) {
          throw new Error('Local finance database returned an invalid backup response.');
        }

        const documents = result.rows
          .map(row => row.doc)
          .filter(doc => doc && !doc._deleted);

        const backup = {
          format: 'finance-tracker-live-record-backup',
          formatVersion: 1,
          database: FINANCE_DB,
          exportedAt: new Date().toISOString(),
          documentCount: documents.length,
          attachmentEncoding: 'base64',
          scope: 'Live documents only. Deleted-document tombstones and internal _local documents are not included.',
          documents
        };

        window.dispatchEvent(new CustomEvent('finance-backup-status', {
          detail: {
            state: 'ready',
            detail: `Backup prepared: ${documents.length} live document(s).`
          }
        }));

        return backup;
      } catch (err) {
        window.dispatchEvent(new CustomEvent('finance-backup-status', {
          detail: {
            state: 'failed',
            detail: err?.message || 'Unable to read local finance records.'
          }
        }));
        throw err;
      } finally {
        financeBackupInProgress = false;
      }
    }
  };
  // --- Expose helper wrappers for entries (keeps previous behavior) ---
  window.addEntry = async function (entry) {
    try {
      return await db.post(entry);
    } catch (err) {
      console.error('Error adding entry:', err);
      throw err;
    }
  };

  window.fetchEntries = async function () {
    try {
      const result = await db.allDocs({ include_docs: true });
      const entries = result.rows.map(r => r.doc);
      setFinanceDataLoadStatus('loaded', entries.length);
      return entries;
    } catch (err) {
      console.error('Error fetching entries:', err);
      setFinanceDataLoadStatus('error', 0, err);
      throw err;
    }
  };

  window.deleteEntry = async function (docOrId) {
    try {
      const id =
        typeof docOrId === 'string'
          ? docOrId
          : docOrId && docOrId._id;

      if (!id) {
        throw new Error('deleteEntry: no _id provided');
      }

      const latest = await db.get(id);
      return await db.remove(latest);
    } catch (err) {
      console.error('Error deleting entry:', err);
      throw err;
    }
  };

  window.updateEntry = async function (docOrId, patchedData) {
    try {
      const id =
        typeof docOrId === 'string'
          ? docOrId
          : docOrId && docOrId._id;

      if (!id) {
        throw new Error('updateEntry: no _id provided');
      }

      const latest = await db.get(id);

      return await db.put({
        ...latest,
        ...patchedData,
        _id: id,
        _rev: latest._rev
      });
    } catch (err) {
      console.error('Error updating entry:', err);
      throw err;
    }
  };

  window._localFinanceDB = db;
})();
