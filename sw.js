const CACHE_NAME = 'finance-tracker-prod-static-v10';

const STATIC_ASSETS = [
  '',
  'index.html',
  'frontend/style.css',
  'frontend/ui-refinement.css',
  'frontend/config.js',
  'frontend/db.js',
  'frontend/app.js',
  'frontend/charts.js',
  'frontend/vendor/chart.umd.min.js',
  'frontend/vendor/chartjs-plugin-datalabels.min.js',
  'frontend/vendor/xlsx.full.min.js',
  'frontend/vendor/pouchdb-7.3.1.min.js',
  'frontend/manifest.json',
  'frontend/assets/logo.svg',
  'frontend/assets/avatar.svg',
  'frontend/pages/login.html',
  'frontend/pages/logout.html',
  'frontend/pages/settings.html',
  'frontend/pages/reports/report.html',
  'frontend/pages/budget/budget.html',
  'frontend/pages/budget/budget.css',
  'frontend/pages/budget/budget.js',
  'frontend/pages/expense/expense.html',
  'frontend/pages/expense/expense.css',
  'frontend/pages/expense/expense.js',
  'frontend/pages/expense/monthly/monthly.html',
  'frontend/pages/expense/monthly/monthly.css',
  'frontend/pages/expense/monthly/monthly.js',
  'frontend/pages/expense/trip/trip.html',
  'frontend/pages/expense/trip/trip.css',
  'frontend/pages/expense/trip/trip.js',
  'frontend/pages/expense/loan/loan.html',
  'frontend/pages/expense/loan/loan.css',
  'frontend/pages/expense/loan/loan.js',
  'frontend/pages/expense/flat-emi/flat-emi.html',
  'frontend/pages/expense/flat-emi/flat-emi.css',
  'frontend/pages/expense/flat-emi/flat-emi.js',
  'frontend/pages/investments/investments.html',
  'frontend/pages/investments/investments.css',
  'frontend/pages/investments/investments.js',
  'frontend/pages/investments/lic/lic.html',
  'frontend/pages/investments/lic/lic.css',
  'frontend/pages/investments/lic/lic.js',
  'frontend/pages/investments/ppf/ppf.html',
  'frontend/pages/investments/ppf/ppf.css',
  'frontend/pages/investments/ppf/ppf.js',
  'frontend/pages/investments/sukanya/sukanya.html',
  'frontend/pages/investments/sukanya/sukanya.css',
  'frontend/pages/investments/sukanya/sukanya.js',
  'frontend/pages/investments/mutualfund/mutualfund.html',
  'frontend/pages/investments/mutualfund/mutualfund.css',
  'frontend/pages/investments/mutualfund/mutualfund.js',
  'frontend/pages/investments/mutualfund/history.html',
  'frontend/pages/investments/mutualfund/history.css',
  'frontend/pages/investments/mutualfund/history.js',
  'frontend/auth-guard.js',
  'maintenance/nav-cleanup.html',
  'maintenance/nav-cleanup.js',
  'maintenance/nav-cleanup-manifest.json'
];

const STATIC_URLS = new Set(
  STATIC_ASSETS.map(path => new URL(path, self.registration.scope).pathname)
);


self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const urls = STATIC_ASSETS.map(path =>
      new URL(path, self.registration.scope).href
    );

    await cache.addAll(urls.map(url => new Request(url, { cache: 'reload' })));

    const verified = await Promise.all(
      urls.map(async url => {
        const response = await cache.match(url);
        return Boolean(response && response.ok);
      })
    );

    if (verified.some(ok => !ok)) {
      throw new Error('Production static precache verification failed.');
    }

    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', event => {
  const request = event.request;

  if (request.method !== 'GET') return;

  const requestUrl = new URL(request.url);

  if (requestUrl.origin !== self.location.origin) return;
  if (!STATIC_URLS.has(requestUrl.pathname)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request, { ignoreSearch: true });

    if (cached) return cached;

    const response = await fetch(request);

    if (response && response.ok && response.type === 'basic') {
      await cache.put(request, response.clone());
    }

    return response;
  })());
});
