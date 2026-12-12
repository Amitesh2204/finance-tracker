// db.js - Shared database functions (main finance DB + users DB sync)
// Runtime CouchDB credentials are kept only in sessionStorage.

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
  const SYNC_SESSION_KEY = `${STORAGE_NAMESPACE}:couch-sync-credentials`;
  let financeSyncHandle = null;
  let usersSyncHandle = null;

  const FINANCE_DB = 'finance';
  const PRODUCTION_DATABASES = Object.freeze(['finance', 'finance-users']);

  function hasExactProductionDatabaseSet(value) {
    return Array.isArray(value) && value.length === PRODUCTION_DATABASES.length &&
      value.every((name, index) => name === PRODUCTION_DATABASES[index]);
  }

  function getConfig() {
    return window.__CONFIG__ || {};
  }

  function getStoredCredentials() {
    try {
      const raw = sessionStorage.getItem(SYNC_SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (err) {
      console.warn('Unable to read CouchDB session credentials:', err);
      return null;
    }
  }

  function saveCredentials(username, password) {
    if (!username || !password) {
      throw new Error('CouchDB username and password are required.');
    }

    sessionStorage.setItem(
      SYNC_SESSION_KEY,
      JSON.stringify({ username, password })
    );
  }

  function clearCredentials() {
    sessionStorage.removeItem(SYNC_SESSION_KEY);

    if (financeSyncHandle) {
      try { financeSyncHandle.cancel(); } catch (err) {}
      financeSyncHandle = null;
    }

    if (usersSyncHandle) {
      try { usersSyncHandle.cancel(); } catch (err) {}
      usersSyncHandle = null;
    }

    setSyncStatus('signed-out', 'CouchDB credentials cleared');
  }

  function setSyncStatus(state, detail) {
    window.__FINANCE_SYNC_STATUS__ = {
      state,
      detail: detail || '',
      at: new Date().toISOString()
    };

    window.dispatchEvent(
      new CustomEvent('finance-sync-status', {
        detail: window.__FINANCE_SYNC_STATUS__
      })
    );
  }

  function getValidatedHost() {
    const cfg = getConfig();
    const host = String(cfg.couchHost || '').trim().toLowerCase();
    const approvedHosts = Array.isArray(cfg.approvedCouchHosts)
      ? cfg.approvedCouchHosts.map(value => String(value).trim().toLowerCase())
      : [];

    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.trycloudflare\.com$/.test(host) ||
        !approvedHosts.includes(host)) {
      throw new Error('Unapproved production CouchDB host in config.js');
    }

    return host;
  }

  function getRemoteUrl(dbName) {
    const host = getValidatedHost();
    const name = String(dbName || '');
    if (!PRODUCTION_DATABASES.includes(name)) {
      throw new Error('Invalid production CouchDB database name');
    }

    return `https://${host}/${name}`;
  }

  function getValidatedIdentityUrl(remoteUrl) {
    const cfg = getConfig();
    const identityPath = String(cfg.couchIdentityPath || '').trim();
    const remoteOrigin = new URL(remoteUrl).origin;
    if (!identityPath || !identityPath.startsWith('/') || identityPath.startsWith('//') ||
        identityPath.includes('\\') || identityPath.includes('?') || identityPath.includes('#')) {
      throw new Error('Production CouchDB identity is not configured');
    }

    const identityUrl = new URL(identityPath, `${remoteOrigin}/`);
    if (identityUrl.origin !== remoteOrigin || identityUrl.protocol !== 'https:' ||
        identityUrl.username || identityUrl.password || identityUrl.search || identityUrl.hash ||
        identityUrl.pathname !== identityPath) {
      throw new Error('Production CouchDB identity URL is invalid');
    }
    return identityUrl.href;
  }

  function getValidatedSyncSnapshot(financeRequested, usersRequested) {
    const cfg = getConfig();
    let financeRemoteUrl = null;
    let usersRemoteUrl = null;
    if (financeRequested) {
      financeRemoteUrl = getRemoteUrl(FINANCE_DB);
    }
    if (usersRequested) {
      if (cfg.usersDbName !== 'finance-users') {
        throw new Error('Production users database settings are invalid.');
      }
      usersRemoteUrl = getRemoteUrl(cfg.usersDbName);
    }

    const identityRemoteUrl = financeRemoteUrl || usersRemoteUrl;
    if (!identityRemoteUrl || cfg.couchIdentity?.environment !== 'finance-tracker' ||
        !hasExactProductionDatabaseSet(cfg.couchIdentity?.databases)) {
      throw new Error('Production CouchDB identity is not configured');
    }

    return Object.freeze({
      financeRemoteUrl,
      usersRemoteUrl,
      financeDbName: FINANCE_DB,
      usersDbName: 'finance-users',
      identityUrl: getValidatedIdentityUrl(identityRemoteUrl),
      identityEnvironment: cfg.couchIdentity.environment,
      identityDatabases: PRODUCTION_DATABASES
    });
  }

  async function verifyProductionEndpoint(snapshot) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    let response;
    try {
      response = await fetch(snapshot.identityUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal
      });
    } catch (err) {
      throw new Error('Production CouchDB identity preflight failed');
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      throw new Error('Production CouchDB identity preflight failed');
    }

    let identity;
    try {
      identity = await response.json();
    } catch (err) {
      throw new Error('Production CouchDB identity response is invalid');
    }

    if (identity?.environment !== snapshot.identityEnvironment ||
        !hasExactProductionDatabaseSet(identity?.databases) ||
        identity.databases.some((name, index) => name !== snapshot.identityDatabases[index])) {
      throw new Error('Production CouchDB identity does not match configuration');
    }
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

  async function startFinanceSync(credentials, snapshot) {
    const cfg = getConfig();
    if (cfg.allowRemoteFinanceSync !== true) {
      setSyncStatus('local-only', 'Remote finance sync is disabled by configuration');
      return false;
    }

    const remoteUrl = snapshot.financeRemoteUrl;
    if (!credentials?.username || !credentials?.password) {
      setSyncStatus('auth-required', 'Enter the CouchDB credentials to enable sync');
      return false;
    }

    if (financeSyncHandle) {
      try { financeSyncHandle.cancel(); } catch (err) {}
    }

    const remoteDB = new PouchDB(
      remoteUrl,
      getRemoteOptions(credentials)
    );

    financeSyncHandle = db.sync(remoteDB, {
      live: true,
      retry: true
    })
      .on('change', info => {
        setSyncStatus(
          'synced',
          `Finance change replicated (${info.direction || 'sync'})`
        );
      })
      .on('paused', info => {
        setSyncStatus(
          'synced',
          info ? 'Finance sync waiting for changes' : 'Finance sync paused'
        );
      })
      .on('active', () => {
        setSyncStatus('syncing', 'Finance replication active');
      })
      .on('denied', () => {
        setSyncStatus(
          'error',
          'CouchDB denied the finance replication request'
        );
      })
      .on('error', () => {
        setSyncStatus(
          'error',
          'Finance replication error; check CouchDB availability and credentials'
        );
      });

    setSyncStatus('syncing', `Connected to ${snapshot.financeDbName}`);
    return true;
  }

  // Users DB
  async function initUsersDb(credentials, snapshot) {
    try {
      const usersDb = window.financeUsersDB || new PouchDB('finance-users');
      window.financeUsersDB = usersDb;

      const cfg = getConfig();

      // User credentials remain local unless remote user sync is explicitly enabled.
      if (!snapshot || cfg.allowRemoteUserSync !== true) {
        return usersDb;
      }

      const remoteUsersUrl = snapshot.usersRemoteUrl;

      if (!credentials?.username || !credentials?.password) {
        console.debug(
          'initUsersDb: CouchDB credentials not available; users remain local'
        );
        return usersDb;
      }

      if (usersSyncHandle) {
        try { usersSyncHandle.cancel(); } catch (err) {}
        usersSyncHandle = null;
      }

      const remoteUsers = new PouchDB(
        remoteUsersUrl,
        getRemoteOptions(credentials)
      );

      usersSyncHandle = usersDb.sync(remoteUsers, {
        live: true,
        retry: true
      })
        .on('change', info => {
          console.debug('Users DB sync change', info);
        })
        .on('paused', info => {
          console.debug(
            'Users DB sync paused',
            info ? 'waiting for changes' : ''
          );
        })
        .on('active', () => {
          console.debug('Users DB sync active');
        })
        .on('denied', () => {
          console.warn('Users DB sync denied');
        })
        .on('error', err => {
          console.error('Users DB sync error', err);
        });

      console.debug('initUsersDb: usersDb.sync started', {
        remoteUsersUrl,
        hasAuth: true
      });

      // Create a Mango index on email to speed up email lookups.
      (async () => {
        try {
          if (typeof usersDb.createIndex === 'function') {
            await usersDb.createIndex({
              index: { fields: ['email'] }
            }).catch(() => null);
          }
        } catch (err) {
          console.warn('usersDb.createIndex failed', err);
        }
      })();

      return usersDb;
    } catch (err) {
      console.warn('initUsersDb failed', err);
      return window.financeUsersDB || null;
    }
  }

  async function startAllSync(credentials) {
    const cfg = getConfig();
    const financeRequested = cfg.allowRemoteFinanceSync === true;
    const usersRequested = cfg.allowRemoteUserSync === true;

    if (!financeRequested && !usersRequested) {
      await initUsersDb(null, null);
      setSyncStatus('local-only', 'Remote sync is disabled by configuration');
      return false;
    }

    let snapshot;
    try {
      snapshot = getValidatedSyncSnapshot(financeRequested, usersRequested);
    } catch (err) {
      setSyncStatus('configuration-error', 'CouchDB configuration is invalid; sync was not started');
      return false;
    }

    try {
      await verifyProductionEndpoint(snapshot);
    } catch (err) {
      setSyncStatus('configuration-error', err.message);
      return false;
    }

    if (!credentials?.username || !credentials?.password) {
      setSyncStatus(
        'auth-required',
        'Enter the CouchDB username and password to enable sync'
      );
      return false;
    }

    const financeStarted = financeRequested
      ? await startFinanceSync(credentials, snapshot)
      : false;
    const usersStarted = usersRequested
      ? await initUsersDb(credentials, snapshot)
      : false;

    return (financeRequested || usersRequested) &&
      (!financeRequested || financeStarted) &&
      (!usersRequested || usersStarted);
  }

  window.financeSync = {
    configure(username, password) {
      saveCredentials(username, password);
      return startAllSync({ username, password });
    },

    start() {
      return startAllSync(getStoredCredentials());
    },

    clear() {
      clearCredentials();
    },

    status() {
      return window.__FINANCE_SYNC_STATUS__ || {
        state: 'not-started',
        detail: ''
      };
    },

    isConfigured() {
      const cfg = getConfig();
      return !!(cfg.couchHost && cfg.couchDbName);
    },

  };

  // Start automatically when a runtime session already exists.
  try {
    const credentials = getStoredCredentials();

    if (credentials?.username && credentials?.password) {
      startAllSync(credentials);
    } else {
      setSyncStatus(
        'local-only',
        'Local PouchDB mode until CouchDB credentials are supplied'
      );
    }
  } catch (err) {
    setSyncStatus('error', err.message);
  }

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
      return result.rows.map(r => r.doc);
    } catch (err) {
      console.error('Error fetching entries:', err);
      return [];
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
