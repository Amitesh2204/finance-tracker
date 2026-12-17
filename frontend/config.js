(function () {
  'use strict';

  const hostname = window.location.hostname || '';
  const isLocalDev = ['localhost', '127.0.0.1', '::1'].includes(hostname);

  window.__APP_BASE_PATH__ = window.__APP_BASE_PATH__ ||
    (hostname.toLowerCase() === 'amitesh2204.github.io' ? '/finance-tracker/' : '/');

  window.__API_BASE__ = window.__API_BASE__ ||
    (isLocalDev ? 'http://127.0.0.1:8001' : '');

  // Production CouchDB configuration.
  // IMPORTANT: No CouchDB credentials belong in this file.
  window.__CONFIG__ = {
    couchHost: 'desktop-precsos.tail3a0fb4.ts.net',
    approvedCouchHosts: ['desktop-precsos.tail3a0fb4.ts.net'],
    localDbName: 'finance',
    usersDbName: 'finance-users',
    storageNamespace: 'finance-tracker',
    couchDbName: 'finance',
    couchIdentityPath: '',
    couchIdentity: {
      environment: 'finance-tracker',
      databases: ['finance', 'finance-users']
    },
    apiBase: window.__API_BASE__,
    requireLogin: true,
    allowRemoteUserSync: false,
    allowRemoteFinanceSync: false
  };

  // CouchDB credentials are supplied only for an explicit upload operation.
  // The upload workflow keeps them in memory and does not persist them.
})();
