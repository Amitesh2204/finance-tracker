(function () {
  'use strict';

  const USER_KEY = 'finance-tracker:current-user';

  let currentUser = null;

  try {
    currentUser = JSON.parse(sessionStorage.getItem(USER_KEY) || 'null');
  } catch (error) {
    currentUser = null;
  }

  const validUser =
    currentUser &&
    typeof currentUser === 'object' &&
    (
      (typeof currentUser.id === 'string' && currentUser.id.trim().length > 0) ||
      (typeof currentUser.username === 'string' && currentUser.username.trim().length > 0)
    );

  if (validUser) {
    return;
  }

  try {
    sessionStorage.removeItem(USER_KEY);
  } catch (error) {
    // Continue to login if session storage is unavailable.
  }

  const path = window.location.pathname || '/';

  const appRoot = path.includes('/frontend/')
    ? path.split('/frontend/')[0] + '/'
    : '/';

  const loginUrl = appRoot + 'frontend/pages/login.html';

  if (!/\/frontend\/pages\/login\.html$/i.test(path)) {
    window.location.replace(loginUrl);
  }
})();