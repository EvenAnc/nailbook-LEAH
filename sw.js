// ══════════════════════════════════════════════════
// NailBook — Service Worker
// L'application s'ouvre sans Internet, et prend toujours la dernière version quand il y en a.
// À chaque mise en ligne : changer le numéro de VERSION.
// ══════════════════════════════════════════════════

const VERSION       = 'nailbook-v1.9.0';
const BIBLIOTHEQUES = 'nailbook-bibliotheques-1';

const FICHIERS = [
  './',
  './index.html',
  './style.css',
  './js/config.js',
  './js/demarrage.js',
  './js/firebase.js',
  './js/app.js',
  './widget.html',
  './js/widget-install.js',
  './manifest.json',
  './assets/icon.svg',
  './assets/icon-192.png',
];

// Adresses avec numéro de version, qui ne changent jamais : gardées une fois pour toutes
const FIGEES = [
  'https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js',
  'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js',
  'https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdfmake/0.2.7/pdfmake.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdfmake/0.2.7/vfs_fonts.js',
];
const POLICES = ['https://fonts.googleapis.com/css2', 'https://fonts.gstatic.com/'];

const estFigee = url => FIGEES.includes(url) || POLICES.some(debut => url.startsWith(debut));

// Un fichier du site qui manque annule l'installation : l'ancienne version reste en place, entière
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(FICHIERS.map(f => new Request(f, { cache: 'reload' })));
    const figees = await caches.open(BIBLIOTHEQUES);
    await Promise.allSettled(FIGEES.map(async url => { if (!await figees.match(url)) await figees.add(url); }));
    await self.skipWaiting();
  })());
});

// Efface les anciennes versions de NailBook, sans toucher aux autres sites de la même adresse
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const noms = await caches.keys();
    await Promise.all(noms.filter(n => n.startsWith('nailbook-') && n !== VERSION && n !== BIBLIOTHEQUES).map(n => caches.delete(n)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin === self.location.origin) event.respondWith(duReseau(event, url));
  else if (estFigee(url.href)) event.respondWith(duCache(event));
  // Le reste (connexion, rendez-vous) passe directement, sans copie
});

// Fichier du site : Internet d'abord. La copie sert si Internet manque ou traîne plus de 4 secondes.
async function duReseau(event, url) {
  const adresse = url.origin + url.pathname;
  const cache = await caches.open(VERSION);
  const copie = await cache.match(adresse);
  const reseau = fetch(adresse, { cache: 'no-cache' }).then(async reponse => {
    if (reponse.ok) await cache.put(adresse, reponse.clone());
    return reponse;
  });
  if (!copie) return reseau;
  event.waitUntil(reseau.catch(() => {}));
  const delai = new Promise(ok => setTimeout(ok, 4000, copie));
  const reponse = await Promise.race([reseau.catch(() => copie), delai]);
  return reponse.ok ? reponse : copie;
}

async function duCache(event) {
  const cache = await caches.open(BIBLIOTHEQUES);
  const copie = await cache.match(event.request);
  if (copie) return copie;
  const reponse = await fetch(event.request);
  if (reponse.ok) event.waitUntil(cache.put(event.request, reponse.clone()));
  return reponse;
}
