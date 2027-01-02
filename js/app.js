// ══════════════════════════════════════════════════
// NailBook — Application principale
// ══════════════════════════════════════════════════

'use strict';

// app.js is loaded dynamically after DOM is ready & CONFIG is already available
// initApp() is called at the very bottom of this file after all definitions.


// ══════════════════════════════════════════════════
// OUTILS COMMUNS
// ══════════════════════════════════════════════════

// Mémoire de l'appareil. Si le navigateur la bloque, l'application marche quand même, sans souvenir.
const Memoire = {
  lire(cle)          { try { return localStorage.getItem(cle); } catch { return null; } },
  ecrire(cle, texte) { try { localStorage.setItem(cle, texte); } catch { /* rien à garder */ } },
  effacer(cle)       { try { localStorage.removeItem(cle); } catch { /* rien à effacer */ } },
};

// Une action lancée ne repart pas tant qu'elle n'est pas finie : deux touchers, un seul envoi
const actionsEnCours = new Set();
async function uneSeuleFois(nom, boutons, action) {
  if (actionsEnCours.has(nom)) return;
  actionsEnCours.add(nom);
  boutons.forEach(b => { b.disabled = true; });
  try {
    return await action();
  } finally {
    actionsEnCours.delete(nom);
    boutons.forEach(b => { b.disabled = false; });
  }
}

// Sans réseau, Firebase garde l'écriture dans la page et n'y répond qu'au retour d'Internet.
// On n'attend donc pas sans fin : « attente » veut dire pas encore envoyé, et la suite est annoncée.
const DELAI_RESEAU    = 8000;
const MESSAGE_ATTENTE = 'Pas d\'Internet : ce sera envoyé au retour du réseau. Garde l\'application ouverte.';
let envoisEnAttente = 0;
async function envoyer(ecriture) {
  envoisEnAttente++;
  const suite = ecriture.finally(() => { envoisEnAttente--; });
  let minuterie;
  const delai = new Promise(ok => { minuterie = setTimeout(ok, navigator.onLine ? DELAI_RESEAU : 300, 'attente'); });
  const etat = await Promise.race([suite.then(() => 'ok'), delai]).finally(() => clearTimeout(minuterie));
  if (etat === 'attente') {
    suite.then(
      () => UI.toast('Changement bien envoyé', 'success'),
      () => UI.toast('Un changement fait sans Internet a été refusé : vérifie ton planning', 'error', 10000));
  }
  return etat;
}
window.addEventListener('beforeunload', e => { if (envoisEnAttente > 0) e.preventDefault(); });

// Rend un élément utilisable au doigt, au clavier et avec un lecteur d'écran
function cliquable(element, action, nom) {
  element.setAttribute('role', 'button');
  element.tabIndex = 0;
  if (nom) element.setAttribute('aria-label', nom);
  element.addEventListener('click', action);
}
document.addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('[role="button"]')) {
    e.preventDefault();
    e.target.click();
  }
});

// Date d'un jour sur cet appareil, au format des RDV : 2027-01-15
function dateTexte(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ══════════════════════════════════════════════════
// COMPTES — Les mêmes règles partout : mois, année, cliente, PDF
// ══════════════════════════════════════════════════

// Un RDV compte s'il n'est ni annulé ni personnel, et il est réalisé une fois son heure passée
const estPro     = a => !a.isPersonal && a.status !== 'cancelled';
const estPasse   = a => `${a.date} ${a.time}` <= `${dateTexte()} ${new Date().toTimeString().slice(0, 5)}`;
const estRealise = a => estPro(a) && estPasse(a);
const estPaye    = moyen => moyen === 'wero' || moyen === 'especes';

const acompteStandard = () => CONFIG.business.defaultDeposit ?? CONFIG.defaults.depositAmount;
// Montant de l'acompte d'un RDV. Les RDV d'avant la version 1.9 ne l'ont pas gardé : ils prennent
// legacyDeposit, le montant en vigueur la première fois que le réglage est changé, pour que le passé ne bouge plus.
const acompteDe = a => a.depositAmount ?? CONFIG.business.legacyDeposit ?? acompteStandard();

// Ce qui est vraiment reçu pour un RDV, hors tips
function paiementsDe(a) {
  const prix    = a.price || 0;
  const acompte = estPaye(a.depositPayment) ? Math.min(prix, acompteDe(a)) : 0;
  const reste   = prix - acompte;
  return { prix, acompte, reste, encaisse: acompte + (estPaye(a.servicePayment) ? reste : 0) };
}

// realise : prestations faites. prevu : pas encore faites. wero et especes : argent reçu.
// other : prestations faites dont le paiement n'est pas renseigné.
function bilan(appts, avecTips) {
  const res = { realise: 0, prevu: 0, nombre: 0, tips: 0, wero: 0, especes: 0, other: 0 };
  appts.filter(estPro).forEach(a => {
    const { prix, acompte, reste } = paiementsDe(a);
    const fait = estPasse(a), paye = estPaye(a.servicePayment);
    const tips = fait || paye ? a.tipsAmount || 0 : 0;
    const solde = reste + (avecTips ? tips : 0);
    if (fait) { res.realise += prix; res.nombre++; } else res.prevu += prix;
    res.tips += tips;
    if (acompte) res[a.depositPayment] += acompte;
    if (paye) res[a.servicePayment] += solde;
    else if (fait) res.other += solde;
  });
  return res;
}

// ══════════════════════════════════════════════════
// STORE — Couche données (Firebase)
// ══════════════════════════════════════════════════
const Store = (() => {
  let db = null;
  let appointments = [];
  const listeners = [];

  // 'chargement', 'pret', 'hors-ligne' (rien reçu du serveur) ou 'refus'
  let etat = 'chargement';
  let etatListener = null;

  function subscribe(fn) { listeners.push(fn); }

  function notify() { listeners.forEach(fn => fn(appointments)); }

  function changerEtat(nouveau) {
    etat = nouveau;
    if (etatListener) etatListener(etat);
  }

  // ── Fiches ──
  // Un RDV ancien ou abîmé ne doit jamais arrêter une page : textes et nombres sont garantis à la lecture
  const texte  = v => v === undefined || v === null ? '' : String(v);
  // « 1 234,50 € » se lit 1234.5 ; un texte vide ou qui n'est pas un nombre donne NaN
  const valeur = v => typeof v === 'string' ? Number(v.replace(/[\s€]/g, '').replace(',', '.') || 'vide') : v;
  const nombre = v => {
    const n = valeur(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };

  function lireFiche(id, brut) {
    return {
      ...brut, id,
      date: texte(brut.date), time: texte(brut.time), timeEnd: texte(brut.timeEnd),
      duration: nombre(brut.duration), price: nombre(brut.price), tipsAmount: nombre(brut.tipsAmount),
      clientFirstName: texte(brut.clientFirstName), clientLastName: texte(brut.clientLastName),
      clientInstagram: texte(brut.clientInstagram),
    };
  }

  // Contrôle une fiche venue d'un fichier. Rend null si elle est illisible, sinon seulement les champs connus.
  function controlerFiche(src) {
    const heure = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
    const montant = v => v === undefined || v === null || v === '' || (Number.isFinite(valeur(v)) && valeur(v) >= 0);
    const jour = new Date(`${src?.date}T00:00:00`);
    if (!src || !/^\d{4}-\d{2}-\d{2}$/.test(src.date) || Number.isNaN(jour.getTime()) || dateTexte(jour) !== src.date) return null;
    if (!heure(src.time) || src.timeEnd && !heure(src.timeEnd)) return null;
    if (![src.price, src.tipsAmount, src.duration, src.depositAmount].every(montant)) return null;
    const court = (v, max) => texte(v).trim().slice(0, max);
    // La durée vient des heures. Une fin placée avant le début ne veut rien dire : seule la durée écrite compte alors.
    const enMinutes = v => Number(v.slice(0, 2)) * 60 + Number(v.slice(3));
    const ecart     = src.timeEnd ? enMinutes(src.timeEnd) - enMinutes(src.time) : 0;
    const commun = {
      isPersonal: src.isPersonal === true,
      date: src.date, time: src.time, timeEnd: ecart > 0 ? src.timeEnd : null,
      duration: ecart > 0 ? ecart : nombre(src.duration) || 90,
      status: ['pending', 'confirmed', 'cancelled'].includes(src.status) ? src.status : 'pending',
      createdAt: court(src.createdAt, 40) || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (commun.isPersonal) {
      return { ...commun, personalTitle: court(src.personalTitle, 200) || 'Perso', personalDesc: court(src.personalDesc, 2000) };
    }
    return {
      ...commun,
      clientFirstName: court(src.clientFirstName, 100), clientLastName: court(src.clientLastName, 100),
      clientInstagram: court(src.clientInstagram, 100), serviceType: court(src.serviceType, 60),
      price: nombre(src.price),
      depositPayment: ['wero', 'especes', 'non_verse'].includes(src.depositPayment) ? src.depositPayment : null,
      depositAmount: src.depositAmount === undefined || src.depositAmount === null ? null : nombre(src.depositAmount),
      servicePayment: ['wero', 'especes', 'non_regle'].includes(src.servicePayment) ? src.servicePayment : null,
      hasTips: src.hasTips === true, tipsAmount: nombre(src.tipsAmount),
      hiddenFromPdf: src.hiddenFromPdf === true,
    };
  }

  // ── Informations de l'entreprise ──
  // Source : Firestore (settings/business), lisible seulement une fois connectée.
  // L'appareil n'en garde qu'une copie, effacée à la déconnexion.
  const LS_BIZ_KEY = 'nailbook_biz_settings';
  const BIZ_FIELDS = ['name', 'ownerName', 'siren', 'address', 'defaultDuration', 'defaultDeposit', 'legacyDeposit'];
  const BIZ_DEPART = Object.fromEntries(BIZ_FIELDS.map(k => [k, CONFIG.business[k]]));
  let businessLu = false; // vrai une fois les réglages lus dans la base : pas d'enregistrement avant

  // Une information absente reprend sa valeur de départ : rien ne reste d'une lecture précédente
  function applyBusiness(biz) {
    if (!biz) return;
    BIZ_FIELDS.forEach(k => { CONFIG.business[k] = biz[k] ?? BIZ_DEPART[k]; });
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    set('set-val-name', CONFIG.business.name || '—');
    set('set-val-owner', CONFIG.business.ownerName || '—');
    set('set-val-siren', CONFIG.business.siren || '—');
    set('set-val-address', CONFIG.business.address || '—');
    const dur = CONFIG.business.defaultDuration || CONFIG.defaults.durationMin;
    set('set-val-duration', dur >= 60 ? `${Math.floor(dur / 60)}h${String(dur % 60).padStart(2, '0')}` : dur + ' min');
    set('set-val-deposit', String(acompteStandard()).replace('.', ',') + ' €');
  }

  function lsBusiness() {
    try { return JSON.parse(Memoire.lire(LS_BIZ_KEY)); } catch { return null; }
  }

  async function loadBusiness() {
    const local = lsBusiness();
    applyBusiness(local);
    if (!db) return;
    try {
      const m = window.__fbModules;
      const ref = m.doc(db, 'settings', 'business');
      const snap = await m.getDoc(ref);
      if (snap.exists()) {
        applyBusiness(snap.data());
        Memoire.ecrire(LS_BIZ_KEY, JSON.stringify(snap.data()));
      } else if (local) {
        // Réglages saisis sur cet appareil avant la migration : on les envoie dans la base
        await m.setDoc(ref, local);
      }
      businessLu = true;
      notify(); // l'acompte réglé change la répartition affichée
    } catch (e) {
      console.warn('Chargement des informations entreprise impossible', e);
    }
  }

  // La base d'abord : tant qu'elle n'a pas accepté, rien ne change ici
  async function saveBusiness(biz) {
    if (!businessLu) await loadBusiness();
    if (!businessLu || !navigator.onLine) throw new Error('hors-ligne');
    const complet = { ...biz, legacyDeposit: CONFIG.business.legacyDeposit ?? acompteStandard() };
    return envoyer(window.__fbModules.setDoc(window.__fbModules.doc(db, 'settings', 'business'), complet).then(() => {
      applyBusiness(complet);
      Memoire.ecrire(LS_BIZ_KEY, JSON.stringify(complet));
      notify();
    }));
  }

  // À la déconnexion, rien de personnel ne reste sur l'appareil. nailbook_appointments et
  // nailbook_invoice_counter viennent des versions d'avant la 1.9.
  function effacerCopies() {
    [LS_BIZ_KEY, 'nailbook_appointments', 'nailbook_invoice_counter'].forEach(Memoire.effacer);
  }

  // ── Planning partagé (widget) ──
  // Copie allégée du planning (jour et heures) dans planning/{code}, lisible sans connexion
  // par qui possède le code. Les clientes (prénom, initiale, Instagram) n'y sont que si la
  // gérante l'a choisi. Jamais de prestation, de prix ni d'événement personnel.
  // Le code actif est dans settings/widget : l'effacer coupe l'accès aussitôt (firestore.rules).
  const SHARE_TZ   = 'Europe/Paris';
  const SHARE_DAYS = 90;
  const SHARE_PAST = 7;       // les flèches du widget remontent jusqu'à une semaine
  let shareCode      = null;  // null = partage éteint
  let shareClients   = false; // vrai = les clientes sont dans la copie
  let shareListener  = null;
  let stopShareWatch = null;
  let serverSeen     = false; // vrai une fois les RDV reçus du serveur : évite de publier un planning vide
  let lastShared     = null;
  let publishing     = false;

  function buildPlanning(avecClientes = shareClients) {
    const day  = offset => new Date(Date.now() + offset * 864e5).toLocaleDateString('sv-SE', { timeZone: SHARE_TZ });
    const from = day(-SHARE_PAST), to = day(SHARE_DAYS);
    const endOf = a => {
      if (a.timeEnd) return a.timeEnd;
      const [h, m] = a.time.split(':').map(Number);
      const end = Math.min(h * 60 + m + (a.duration || 90), 23 * 60 + 59);
      return `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
    };
    const rdv = appointments
      .filter(a => !a.isPersonal && a.status !== 'cancelled' && a.time && a.date >= from && a.date <= to)
      .map(a => {
        const slot = { jour: a.date, debut: a.time, fin: endOf(a) };
        if (avecClientes) {
          const initial = (a.clientLastName || '').trim().charAt(0).toUpperCase();
          slot.nom   = `${(a.clientFirstName || '').trim()}${initial ? ` ${initial}.` : ''}`.trim();
          slot.insta = (a.clientInstagram || '').trim();
        }
        return slot;
      })
      .sort((a, b) => (a.jour + a.debut).localeCompare(b.jour + b.debut));
    return JSON.stringify({ v: 1, fuseau: SHARE_TZ, du: from, rdv });
  }

  // Une seule écriture à la fois : si le planning change entre-temps, la boucle repart
  async function publishPlanning() {
    if (!shareCode || !serverSeen || publishing) return;
    const m = window.__fbModules;
    publishing = true;
    try {
      let data;
      while (shareCode && (data = buildPlanning()) !== lastShared) {
        const code = shareCode;
        await m.setDoc(m.doc(db, 'planning', code), { data });
        if (code === shareCode) lastShared = data;
      }
    } catch (e) {
      console.warn('Planning du widget non mis à jour', e);
    } finally {
      publishing = false;
    }
  }

  // Suit le réglage en direct : couper le partage sur un appareil le coupe sur tous
  function watchShare() {
    const m = window.__fbModules;
    if (stopShareWatch) stopShareWatch();
    stopShareWatch = m.onSnapshot(m.doc(db, 'settings', 'widget'), snap => {
      const { code = null, clientes = false } = snap.exists() ? snap.data() : {};
      if (code !== shareCode) { shareCode = code; lastShared = null; }
      shareClients = clientes;
      if (shareListener) shareListener(shareCode, shareClients);
      publishPlanning();
    }, e => console.warn('Réglage du widget illisible', e));
  }

  // Ces trois-là rendent 'ok', ou 'attente' si le réseau manque (voir envoyer)
  const startSharing = () => envoyer(ouvrirPartage());

  async function ouvrirPartage() {
    const m = window.__fbModules;
    const code = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    shareClients = false; // un nouveau lien repart toujours sans les clientes
    await m.setDoc(m.doc(db, 'settings', 'widget'), { code, clientes: false });
    try {
      await m.setDoc(m.doc(db, 'planning', code), { data: buildPlanning() });
    } catch (e) {
      await m.deleteDoc(m.doc(db, 'settings', 'widget')).catch(() => {});
      throw e;
    }
  }

  // Copie et réglage changent ensemble ou pas du tout : les noms ne restent jamais visibles à moitié
  async function setShareClients(clientes) {
    if (!shareCode) throw new Error('partage coupé');
    const m = window.__fbModules;
    const lot = m.writeBatch(db);
    lot.set(m.doc(db, 'planning', shareCode), { data: buildPlanning(clientes) });
    lot.set(m.doc(db, 'settings', 'widget'), { code: shareCode, clientes });
    return envoyer(lot.commit());
  }

  // L'accès et la copie disparaissent ensemble
  async function stopSharing() {
    const m = window.__fbModules;
    const lot = m.writeBatch(db);
    if (shareCode) lot.delete(m.doc(db, 'planning', shareCode));
    lot.delete(m.doc(db, 'settings', 'widget'));
    return envoyer(lot.commit());
  }

  function shareLink() {
    return shareCode && `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/(default)/documents/planning/${shareCode}`;
  }

  // Page d'installation du widget iPhone. Le code est après le # : il ne part pas au serveur du site.
  function installLink() {
    return shareCode && `widget.html#${shareCode}`;
  }

  // ── Firebase ──
  function connecter() {
    const m = window.__fbModules;
    if (!m || !CONFIG.firebase.apiKey) return false;
    try {
      db = m.getFirestore(m.initializeApp(CONFIG.firebase));
    } catch (e) {
      console.warn('Firebase init failed', e);
      return false;
    }
    // Suit les RDV en direct
    const q = m.query(m.collection(db, 'appointments'), m.orderBy('date', 'asc'));
    m.onSnapshot(q, snapshot => {
      appointments = snapshot.docs.map(d => lireFiche(d.id, d.data()));
      if (!snapshot.metadata.fromCache) serverSeen = true;
      changerEtat(serverSeen ? 'pret' : 'hors-ligne');
      notify();
      publishPlanning();
    }, e => {
      console.error('Lecture des RDV impossible', e);
      serverSeen = false;
      changerEtat('refus');
    });
    return true;
  }

  const refRdv = id => window.__fbModules.doc(db, 'appointments', id);

  // Écrit des RDV par paquets : chaque paquet passe en entier ou pas du tout. Les effacements viennent en dernier.
  async function ecrireEnLot(fiches, aEffacer = []) {
    const m = window.__fbModules;
    const etapes = [
      ...fiches.map(({ id, appt }) => lot => lot.set(id ? refRdv(id) : m.doc(m.collection(db, 'appointments')), appt)),
      ...aEffacer.map(id => lot => lot.delete(refRdv(id))),
    ];
    for (let i = 0; i < etapes.length; i += 400) {
      const lot = m.writeBatch(db);
      etapes.slice(i, i + 400).forEach(etape => etape(lot));
      await lot.commit();
    }
  }

  // ── Public API ──
  return {
    subscribe,
    getAll: () => appointments,
    saveBusiness,
    effacerCopies,
    needsBusinessInfo: () => !CONFIG.business.siren,
    businessCharge: () => businessLu,
    estCharge: () => serverSeen,
    onEtat(fn) { etatListener = fn; fn(etat); },
    canShare: () => !!db && serverSeen,
    onShareChange(fn) { shareListener = fn; fn(shareCode, shareClients); },
    startSharing,
    stopSharing,
    setShareClients,
    shareLink,
    installLink,

    async init() {
      if (!connecter()) { changerEtat('hors-ligne'); return; }
      watchShare();
      await loadBusiness();
    },

    // Ces trois-là rendent 'ok', ou 'attente' si le réseau manque (voir envoyer)
    add(appt) {
      const maintenant = new Date().toISOString();
      return envoyer(window.__fbModules.addDoc(window.__fbModules.collection(db, 'appointments'), { ...appt, createdAt: maintenant, updatedAt: maintenant }));
    },

    update(id, appt) {
      return envoyer(window.__fbModules.updateDoc(refRdv(id), { ...appt, updatedAt: new Date().toISOString() }));
    },

    delete(id) {
      return envoyer(window.__fbModules.deleteDoc(refRdv(id)));
    },

    export() {
      return JSON.stringify(appointments, null, 2);
    },

    // Lit une sauvegarde sans rien écrire : les fiches bonnes, et le nombre de fiches illisibles
    lireSauvegarde(json) {
      const liste = JSON.parse(json);
      if (!Array.isArray(liste)) throw new Error('Invalid format');
      const vus = new Set(), fiches = [];
      let illisibles = 0;
      for (const src of liste) {
        const appt = controlerFiche(src);
        if (!appt) { illisibles++; continue; }
        // Identifiant gardé s'il est accepté par la base, sinon elle en donne un nouveau
        const bon = typeof src.id === 'string' && /^[\w-]{1,128}$/.test(src.id) && !/^__.*__$/.test(src.id);
        const id = bon && !vus.has(src.id) ? src.id : null;
        if (id) vus.add(id);
        fiches.push({ id, appt });
      }
      return { fiches, illisibles };
    },

    // RDV de l'application qui ne sont pas dans la sauvegarde
    absentsDe(fiches) {
      const gardes = new Set(fiches.map(f => f.id));
      return appointments.filter(a => !gardes.has(a.id));
    },

    // Remplace tout le planning par la sauvegarde, dans la base
    remplacerPar(fiches) {
      return envoyer(ecrireEnLot(fiches, this.absentsDe(fiches).map(a => a.id)));
    },

    // Fiches absentes de la base : ni le même RDV (même déplacé), ni un RDV semblable (date, heure, nom)
    findMissing(fiches) {
      const norm = s => texte(s).trim().toLowerCase();
      const key  = a => JSON.stringify([a.date, a.time, ...(a.isPersonal ? [norm(a.personalTitle)] : [norm(a.clientFirstName), norm(a.clientLastName)])]);
      const ids  = new Set(appointments.map(a => a.id));
      const vus  = new Set(appointments.map(key));
      return fiches.filter(({ id, appt }) => {
        if (ids.has(id) || vus.has(key(appt))) return false;
        vus.add(key(appt));
        return true;
      });
    },

    // Ajoute des fiches, avec l'Instagram connu de la cliente s'il manque
    addMany(fiches) {
      const clients = this.getClients();
      return envoyer(ecrireEnLot(fiches.map(({ id, appt }) => {
        const c = !appt.isPersonal && !appt.clientInstagram && clients.find(c => c.firstName === appt.clientFirstName && c.lastName === appt.clientLastName && c.instagram);
        return { id, appt: c ? { ...appt, clientInstagram: c.instagram } : appt };
      })));
    },

    // Réaffiche plusieurs RDV dans le PDF, tous ou aucun
    reafficher(ids) {
      const lot = window.__fbModules.writeBatch(db);
      ids.forEach(id => lot.update(refRdv(id), { hiddenFromPdf: false, updatedAt: new Date().toISOString() }));
      return envoyer(lot.commit());
    },

    getByMonth(year, month) {
      return appointments.filter(a => {
        if (!a.date) return false;
        const [y, m] = a.date.split('-').map(Number);
        return y === year && m - 1 === month;
      });
    },

    getByDate(dateStr) {
      return appointments.filter(a => a.date === dateStr);
    },

    // Une fiche par cliente. Majuscules, espaces et Instagram oublié ne la dédoublent pas ;
    // deux Instagram différents sous le même nom restent deux personnes.
    getClients() {
      const norm = s => s.trim().toLowerCase();
      const parNom = new Map();
      appointments.filter(a => !a.isPersonal).forEach(a => {
        const key = JSON.stringify([norm(a.clientFirstName), norm(a.clientLastName)]);
        if (!parNom.has(key)) parNom.set(key, new Map());
        const parInsta = parNom.get(key), insta = norm(a.clientInstagram).replace(/^@/, '');
        if (!parInsta.has(insta)) parInsta.set(insta, []);
        parInsta.get(insta).push(a);
      });
      const groupes = [...parNom.values()].flatMap(parInsta =>
        parInsta.size === 2 && parInsta.has('') ? [[...parInsta.values()].flat()] : [...parInsta.values()]);
      return groupes.map(liste => {
        const rdvs = liste.sort((a, b) => b.date.localeCompare(a.date) || b.time.localeCompare(a.time));
        return {
          firstName: rdvs[0].clientFirstName.trim(),
          lastName:  rdvs[0].clientLastName.trim(),
          instagram: (rdvs.find(a => a.clientInstagram.trim())?.clientInstagram || '').trim(),
          appointments: rdvs, // du plus récent au plus ancien
        };
      }).sort((a, b) => a.lastName.localeCompare(b.lastName, 'fr') || a.firstName.localeCompare(b.firstName, 'fr'));
    },
  };
})();

// ══════════════════════════════════════════════════
// AUTH MODULE
// ══════════════════════════════════════════════════
const Auth = (() => {
  let fbAuthInstance = null;

  function initFbAuth() {
    const m = window.__fbModules;
    if (fbAuthInstance || !m || !CONFIG.firebase.apiKey) return;
    try {
      // Sans les fenêtres de connexion Google ou Facebook, inutiles ici : aucun script en plus à charger
      fbAuthInstance = m.initializeAuth(m.initializeApp(CONFIG.firebase), {
        persistence: [m.indexedDBLocalPersistence, m.browserLocalPersistence, m.browserSessionPersistence],
      });
    } catch (e) {
      console.warn('Firebase auth init failed:', e);
    }
  }

  function onAuthStateReady(callback) {
    initFbAuth();
    // Sans Firebase, personne n'est connecté : aucune vérification dans la page
    if (!fbAuthInstance) { callback(false); return; }
    window.__fbModules.onAuthStateChanged(fbAuthInstance, user => callback(!!user));
  }

  async function logout() {
    if (fbAuthInstance) await window.__fbModules.signOut(fbAuthInstance);
  }

  const PANNES = ['auth/network-request-failed', 'auth/internal-error', 'auth/timeout'];

  // La vérification est faite par Firebase, côté serveur (qui bloque aussi les essais répétés)
  async function verify(email, pwd) {
    initFbAuth();
    if (!fbAuthInstance) return { ok: false, unavailable: true };
    try {
      await window.__fbModules.signInWithEmailAndPassword(fbAuthInstance, email, pwd);
      return { ok: true };
    } catch (err) {
      if (err.code === 'auth/too-many-requests') return { ok: false, locked: true };
      return { ok: false, unavailable: PANNES.includes(err.code) };
    }
  }

  // Rend un texte vide si c'est fait, sinon la vraie raison
  async function changePassword(currentPwd, newPwd) {
    const m = window.__fbModules;
    const user = fbAuthInstance && fbAuthInstance.currentUser;
    if (!user) return 'Reconnecte-toi, puis recommence';
    try {
      await m.reauthenticateWithCredential(user, m.EmailAuthProvider.credential(user.email, currentPwd));
      await m.updatePassword(user, newPwd);
      return '';
    } catch (err) {
      if (['auth/wrong-password', 'auth/invalid-credential', 'auth/invalid-login-credentials', 'auth/missing-password'].includes(err.code)) return 'Mot de passe actuel incorrect';
      if (['auth/weak-password', 'auth/password-does-not-meet-requirements'].includes(err.code)) return 'Nouveau mot de passe trop simple';
      if (err.code === 'auth/too-many-requests') return 'Trop de tentatives. Réessaie dans quelques minutes';
      if (PANNES.includes(err.code)) return 'Pas de connexion Internet : mot de passe inchangé';
      return 'Changement impossible pour le moment : mot de passe inchangé';
    }
  }

  return { onAuthStateReady, logout, verify, changePassword };
})();

// ══════════════════════════════════════════════════
// UI HELPERS
// ══════════════════════════════════════════════════
const UI = (() => {
  function toast(msg, type = 'default', duration = 3000) {
    const container = document.getElementById('toast-container');
    const t = document.createElement('div');
    t.className = `toast${type !== 'default' ? ' toast-' + type : ''}`;
    const icons = { success: '✅', error: '❌', warning: '⚠️' };
    t.textContent = (icons[type] || '💅') + ' ' + msg;
    container.appendChild(t);
    setTimeout(() => {
      t.style.animation = 'none';
      t.style.opacity = '0';
      t.style.transform = 'translateY(12px)';
      t.style.transition = 'all .3s ease';
      setTimeout(() => t.remove(), 300);
    }, duration);
  }

  let refuserPrecedente = () => {};
  function confirm(icon, title, message, okLabel = 'Confirmer', okClass = 'btn-danger', cancelLabel = 'Annuler') {
    return new Promise(resolve => {
      refuserPrecedente();
      refuserPrecedente = () => resolve(false);
      const dialog = document.getElementById('confirm-dialog');
      document.getElementById('confirm-icon').textContent = icon;
      document.getElementById('confirm-title').textContent = title;
      document.getElementById('confirm-message').textContent = message;
      const okBtn = document.getElementById('confirm-ok');
      okBtn.textContent = okLabel;
      okBtn.className = `btn ${okClass}`;
      document.getElementById('confirm-cancel').textContent = cancelLabel;
      dialog.classList.remove('hidden');
      document.getElementById('confirm-cancel').focus();

      function cleanup() { dialog.classList.add('hidden'); }

      document.getElementById('confirm-cancel').onclick = () => { cleanup(); resolve(false); };
      okBtn.onclick = () => { cleanup(); resolve(true); };
    });
  }

  function formatCurrency(amount) {
    if (!amount && amount !== 0) return '—';
    return Number(amount).toLocaleString('fr-FR', {
      style: 'currency', currency: 'EUR', minimumFractionDigits: 2
    });
  }

  function formatDate(dateStr, options = {}) {
    if (!dateStr) return '—';
    const d = new Date(dateStr + 'T00:00:00');
    return d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', ...options });
  }

  function formatTime(timeStr) {
    if (!timeStr) return '';
    return timeStr.replace(':', 'h');
  }

  function formatDuration(minutes) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    if (h === 0) return `${m}min`;
    if (m === 0) return `${h}h`;
    return `${h}h${m.toString().padStart(2, '0')}`;
  }

  function getMonthName(year, month) {
    return new Date(year, month, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
  }

  // À utiliser pour tout texte saisi placé dans du HTML : il s'affiche tel quel, sans être exécuté
  function esc(text) {
    return String(text ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  }

  function capitalize(str) {
    return str ? str.charAt(0).toUpperCase() + str.slice(1) : '';
  }

  return { toast, confirm, formatCurrency, formatDate, formatTime, formatDuration, getMonthName, capitalize, esc };
})();

// ══════════════════════════════════════════════════
// CALENDAR MODULE
// ══════════════════════════════════════════════════
const Calendar = (() => {
  let currentYear  = new Date().getFullYear();
  let currentMonth = new Date().getMonth();
  let selectedDate = null;
  let currentView  = 'month'; // 'month' | 'day'
  let dayViewDate  = new Date();

  function init() {
    document.getElementById('cal-prev').addEventListener('click', () => {
      if (currentMonth === 0) { currentMonth = 11; currentYear--; }
      else currentMonth--;
      render();
    });
    document.getElementById('cal-next').addEventListener('click', () => {
      if (currentMonth === 11) { currentMonth = 0; currentYear++; }
      else currentMonth++;
      render();
    });
    document.getElementById('cal-today').addEventListener('click', () => {
      const now = new Date();
      currentYear = now.getFullYear();
      currentMonth = now.getMonth();
      render();
    });

    document.getElementById('view-month-btn').addEventListener('click', () => switchView('month'));
    document.getElementById('view-day-btn').addEventListener('click', () => {
      dayViewDate = selectedDate ? new Date(selectedDate + 'T00:00:00') : new Date();
      switchView('day');
    });

    document.getElementById('day-back').addEventListener('click', () => switchView('month'));

    document.getElementById('day-prev').addEventListener('click', () => {
      dayViewDate.setDate(dayViewDate.getDate() - 1);
      renderDayView();
    });
    document.getElementById('day-next').addEventListener('click', () => {
      dayViewDate.setDate(dayViewDate.getDate() + 1);
      renderDayView();
    });
  }

  function switchView(view) {
    currentView = view;
    document.getElementById('view-month-btn').classList.toggle('active', view === 'month');
    document.getElementById('view-day-btn').classList.toggle('active', view === 'day');
    document.getElementById('month-view').classList.toggle('hidden', view === 'day');
    document.getElementById('day-view').classList.toggle('hidden', view === 'month');
    document.getElementById('calendar-nav').classList.toggle('hidden', view === 'day');
    if (view === 'day') renderDayView();
    else render(); // le mois a pu changer pendant qu'on regardait un jour
  }

  function render() {
    document.getElementById('calendar-month-title').textContent =
      UI.capitalize(UI.getMonthName(currentYear, currentMonth));

    const grid = document.getElementById('calendar-grid');
    grid.innerHTML = '';

    // First day of month (0=Sun → convert to Mon-start)
    const firstDay = new Date(currentYear, currentMonth, 1).getDay();
    const startOffset = (firstDay === 0 ? 6 : firstDay - 1);
    const daysInMonth = new Date(currentYear, currentMonth + 1, 0).getDate();
    const prevDays = new Date(currentYear, currentMonth, 0).getDate();

    const todayStr = dateTexte();
    const allAppts = Store.getAll();

    // Previous month days
    for (let i = startOffset - 1; i >= 0; i--) {
      grid.appendChild(createDayCell(currentYear, currentMonth - 1, prevDays - i, true, allAppts, todayStr));
    }

    // Current month days
    for (let d = 1; d <= daysInMonth; d++) {
      grid.appendChild(createDayCell(currentYear, currentMonth, d, false, allAppts, todayStr));
    }

    // Next month fill
    const total = startOffset + daysInMonth;
    const remainder = total % 7 === 0 ? 0 : 7 - (total % 7);
    for (let d = 1; d <= remainder; d++) {
      grid.appendChild(createDayCell(currentYear, currentMonth + 1, d, true, allAppts, todayStr));
    }
  }

  function createDayCell(year, month, day, isOther, allAppts, todayStr) {
    const date = new Date(year, month, day);
    const dateStr = dateTexte(date);
    const dayAppts = allAppts.filter(a => a.date === dateStr && a.status !== 'cancelled');

    const cell = document.createElement('div');
    cell.className = `cal-day${isOther ? ' other-month' : ''}${dateStr === todayStr ? ' today' : ''}`;
    cell.dataset.date = dateStr;

    const numEl = document.createElement('div');
    numEl.className = 'cal-day-num';
    numEl.textContent = day;
    cell.appendChild(numEl);

    if (dayAppts.length > 0) {
      const dotsEl = document.createElement('div');
      dotsEl.className = 'cal-day-dots';
      dayAppts.slice(0, 6).forEach(a => {
        const dot = document.createElement('div');
        dot.className = 'cal-dot';
        if (a.isPersonal) {
          dot.style.backgroundColor = '#7C3AED'; // violet pour perso
        } else {
          const svc = CONFIG.serviceColors[a.serviceType];
          dot.style.backgroundColor = svc ? svc.color : '#B76E79';
        }
        dotsEl.appendChild(dot);
      });
      cell.appendChild(dotsEl);

      if (dayAppts.length > 1) {
        const cnt = document.createElement('div');
        cnt.className = 'cal-day-rdv-count';
        cnt.textContent = dayAppts.length;
        cell.appendChild(cnt);
      }
    }

    cliquable(cell, () => {
      selectedDate = dateStr;
      dayViewDate = new Date(dateStr + 'T00:00:00');
      switchView('day');
    }, `${UI.formatDate(dateStr)}, ${dayAppts.length ? dayAppts.length + ' rendez-vous' : 'aucun rendez-vous'}`);

    return cell;
  }

  function renderDayView() {
    const dateStr = dateTexte(dayViewDate);
    const appts = Store.getByDate(dateStr).sort((a, b) => a.time.localeCompare(b.time));

    document.getElementById('day-view-title').textContent =
      UI.capitalize(dayViewDate.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }));

    const timeline = document.getElementById('timeline');
    timeline.innerHTML = '';
    timeline.style.position = 'relative';

    // Début et fin de chaque RDV, en minutes
    const placed = appts.map(appt => {
      const [h, m] = (appt.time || '09:00').split(':').map(Number);
      const start = h * 60 + m;
      return { appt, start, end: Math.min(start + (appt.duration || 90), 24 * 60) };
    });

    // De 8h à 21h, ou plus large si un RDV commence plus tôt ou finit plus tard
    const firstHour = Math.min(8, ...placed.map(p => Math.floor(p.start / 60)));
    const lastHour  = Math.max(21, ...placed.map(p => Math.ceil(p.end / 60)));
    for (let h = firstHour; h < lastHour; h++) {
      const slot = document.createElement('div');
      slot.className = 'timeline-slot';
      slot.style.height = '60px'; // 1 min = 1 px
      slot.style.boxSizing = 'border-box';
      slot.style.borderBottom = '1px solid var(--border-light)';
      slot.style.display = 'flex';

      const timeEl = document.createElement('div');
      timeEl.className = 'timeline-time';
      timeEl.textContent = `${h}:00`;
      
      slot.appendChild(timeEl);
      timeline.appendChild(slot);
    }

    const eventsContainer = document.createElement('div');
    eventsContainer.className = 'timeline-events';
    eventsContainer.style.position = 'absolute';
    eventsContainer.style.top = '0';
    eventsContainer.style.left = '60px';
    eventsContainer.style.right = '16px';
    eventsContainer.style.bottom = '0';
    timeline.appendChild(eventsContainer);

    // Les RDV qui se chevauchent se partagent la largeur à parts égales
    let groupe = null;
    placed.forEach(p => {
      if (!groupe || p.start >= groupe.fin) groupe = { fin: 0, colonnes: [] };
      const libre = groupe.colonnes.findIndex(fin => fin <= p.start);
      p.col = libre < 0 ? groupe.colonnes.length : libre;
      p.groupe = groupe;
      groupe.colonnes[p.col] = p.end;
      groupe.fin = Math.max(groupe.fin, p.end);
    });

    placed.forEach(p => {
      const block = createApptBlock(p.appt);
      block.style.position = 'absolute';
      block.style.top = `${p.start - firstHour * 60}px`;
      block.style.height = `${p.end - p.start}px`;

      const width = 100 / p.groupe.colonnes.length;
      block.style.width = `calc(${width}% - 4px)`;
      block.style.left = `calc(${p.col * width}%)`;

      block.style.margin = '0';
      block.style.zIndex = '10';
      block.style.overflow = 'hidden';
      block.style.boxSizing = 'border-box';

      eventsContainer.appendChild(block);
    });

    if (appts.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = `
        <div class="empty-state-icon">📅</div>
        <div class="empty-state-text">Aucun rendez-vous ce jour</div>
        <div class="empty-state-sub">Appuyez sur + pour en ajouter un</div>
      `;
      // Put empty state above grid
      empty.style.position = 'relative';
      empty.style.zIndex = '20';
      empty.style.background = 'var(--bg-primary)';
      timeline.appendChild(empty);
    }
  }

  function createApptBlock(appt) {
    const block = document.createElement('div');

    if (appt.isPersonal) {
      // Style événement personnel
      block.className = 'appt-block appt-block-personal';
      block.style.borderColor = '#7C3AED';
      block.style.background = '#EDE9FE';
      block.innerHTML = `
        <div class="appt-block-name">&#128100; ${UI.esc(appt.personalTitle || 'Perso')}</div>
        <div class="appt-block-info">
          ${UI.esc(UI.formatTime(appt.time))} · ${UI.formatDuration(appt.duration || 60)}
          ${appt.personalDesc ? ` · <em>${UI.esc(appt.personalDesc)}</em>` : ''}
        </div>
      `;
    } else {
      const svc = CONFIG.serviceColors[appt.serviceType] || { color: '#B76E79', bg: '#F4D4D8', emoji: '\ud83d\udc85', label: appt.serviceType };
      block.className = `appt-block service-${appt.serviceType}${appt.status === 'cancelled' ? ' cancelled' : ''}`;
      block.style.borderColor = svc.color;
      block.style.background = svc.bg;

      const status = CONFIG.statusLabels[appt.status] || CONFIG.statusLabels.pending;
      block.innerHTML = `
        <div class="appt-block-name">${UI.esc(appt.clientFirstName)} ${UI.esc(appt.clientLastName)}</div>
        <div class="appt-block-info">
          ${UI.esc(UI.formatTime(appt.time))} · ${UI.formatDuration(appt.duration || 90)} · ${svc.emoji} ${UI.esc(svc.label)}
          · <span style="color:${status.color};font-weight:600">${status.label}</span>
          · ${UI.formatCurrency(appt.price)}
        </div>
      `;
    }

    cliquable(block, () => AppointmentModal.open(appt.id));
    return block;
  }

  return {
    init,
    render,
    renderDayView,
    switchView,
    refresh() {
      if (currentView === 'month') render();
      else renderDayView();
    },
    getCurrentDate: () => ({
      year: currentYear, month: currentMonth,
      dayViewDate: dateTexte(dayViewDate),
    }),
  };
})();

// ══════════════════════════════════════════════════
// APPOINTMENT MODAL
// ══════════════════════════════════════════════════
const AppointmentModal = (() => {
  let currentId = null;

  // Heure de début proposée à la création d'un RDV
  const DEFAULT_START_TIME = '10:00';

  // Segment controls state
  const segments = {
    'deposit-payment': null,
    'appt-status': 'pending',
    'service-payment': null,
  };

  let dureeCourante = 90;    // en minutes : gardée quand on décale l'heure de début
  let acompteDuRdv  = 0;     // montant de l'acompte pour le RDV ouvert
  let etatOuvert    = '';    // le formulaire tel qu'il a été ouvert
  let ouverture     = 0;     // change à chaque ouverture ou fermeture

  // Tout ce qui est rempli, pour savoir si quelque chose a été modifié
  function etatFormulaire() {
    const champs = [...document.getElementById('appointment-form').elements].map(e => e.type === 'checkbox' ? e.checked : e.value);
    return JSON.stringify([champs, segments, document.querySelector('.service-chip.active')?.dataset.value]);
  }
  const modifie = () => etatFormulaire() !== etatOuvert;

  function init() {
    // Close
    document.getElementById('modal-close').addEventListener('click', close);
    document.getElementById('modal-cancel-btn').addEventListener('click', close);
    document.getElementById('appointment-modal').addEventListener('click', e => {
      if (e.target === e.currentTarget) fermerAvecSoin();
    });

    // Service chips
    document.querySelectorAll('.service-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        choisirPrestation(btn.dataset.value);
      });
    });

    // Segment controls
    document.querySelectorAll('.segment-control').forEach(ctrl => {
      ctrl.querySelectorAll('.segment-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          setSegment(ctrl.id, btn.dataset.value);
        });
      });
    });

    // Tips toggle
    document.getElementById('appt-has-tips').addEventListener('change', e => {
      document.getElementById('tips-amount-group').classList.toggle('hidden', !e.target.checked);
    });

    document.getElementById('appt-time').addEventListener('input', decalerFin);
    document.getElementById('appt-time-end').addEventListener('input', retenirDuree);
    // Certains sélecteurs d'heure mobiles n'émettent que change
    document.getElementById('appt-time').addEventListener('change', decalerFin);
    document.getElementById('appt-time-end').addEventListener('change', retenirDuree);

    // Toggle événement personnel
    document.getElementById('appt-is-personal').addEventListener('change', e => {
      togglePersonalMode(e.target.checked);
    });

    // Autocomplete
    setupAutocomplete('appt-firstname', 'autocomplete-firstname', 'firstName');
    setupAutocomplete('appt-lastname',  'autocomplete-lastname',  'lastName');

    // Form submit
    document.getElementById('appointment-form').addEventListener('submit', e => {
      e.preventDefault();
      uneSeuleFois('rdv', [boutonEnregistrer()], save);
    });

    const boutonPdf = document.getElementById('toggle-pdf-btn');
    boutonPdf.addEventListener('click', () => uneSeuleFois('rdv', [boutonPdf], togglePdfHidden));

    // Delete
    const boutonSupprimer = document.getElementById('delete-appt-btn');
    boutonSupprimer.addEventListener('click', () => uneSeuleFois('rdv', [boutonSupprimer], async () => {
      const id = currentId, cetteFenetre = ouverture;
      const ok = await UI.confirm('🗑️', 'Supprimer ce rendez-vous ?',
        'Cette action est irréversible. Le rendez-vous sera supprimé du calendrier et du livre des recettes.', 'Supprimer', 'btn-danger');
      if (!ok) return;
      try {
        const etat = await Store.delete(id);
        if (cetteFenetre === ouverture) close();
        UI.toast(etat === 'ok' ? 'Rendez-vous supprimé' : MESSAGE_ATTENTE, etat === 'ok' ? 'success' : 'warning', etat === 'ok' ? 3000 : 8000);
      } catch (e) {
        console.error('Delete error:', e);
        UI.toast('Suppression refusée : le rendez-vous est toujours là', 'error', 6000);
      }
    }));
  }

  const boutonEnregistrer = () => document.getElementById('save-appt-btn');

  function toMinutes(timeStr) {
    if (!timeStr) return null;
    const [h, m] = timeStr.split(':').map(Number);
    return h * 60 + m;
  }

  // Un RDV se termine le jour même : 23h59 au plus tard
  function minutesToTime(mins) {
    const total = Math.min(mins, 24 * 60 - 1);
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }

  // Affiche la durée entre les deux heures, et la rend (0 si elles ne vont pas)
  function updateDurationDisplay() {
    const start = document.getElementById('appt-time').value;
    const end   = document.getElementById('appt-time-end').value;
    const el    = document.getElementById('appt-duration-text');
    if (!start || !end) { el.textContent = '—'; return 0; }
    const diff = toMinutes(end) - toMinutes(start);
    if (diff <= 0) { el.textContent = '⚠️ Heure de fin invalide'; return 0; }
    el.textContent = UI.formatDuration(diff);
    return diff;
  }

  // Heures choisies par la personne : leur durée devient celle à garder
  function retenirDuree() {
    dureeCourante = updateDurationDisplay() || dureeCourante;
  }

  // Quand la personne change l'heure de début : la fin suit, avec la même durée. Une fin arrêtée à 23h59
  // ne raccourcit pas la durée gardée. Pour un événement personnel, les deux heures sont indépendantes.
  function decalerFin() {
    const start = document.getElementById('appt-time').value;
    if (document.getElementById('appt-is-personal').checked) { retenirDuree(); return; }
    if (start) document.getElementById('appt-time-end').value = minutesToTime(toMinutes(start) + dureeCourante);
    updateDurationDisplay();
  }

  // Remplit les heures sans rien recalculer : ouvrir un RDV ne doit jamais le changer
  function montrerHeures(debut, fin, duree) {
    dureeCourante = duree;
    document.getElementById('appt-time').value = debut;
    document.getElementById('appt-time-end').value = fin || (debut ? minutesToTime(toMinutes(debut) + duree) : '');
    if (fin) retenirDuree(); else updateDurationDisplay();
  }

  function montrerAcompte(montant) {
    acompteDuRdv = montant;
    document.getElementById('deposit-title').textContent = `💵 Acompte (${String(montant).replace('.', ',')} €)`;
  }

  // Masque / réaffiche la prestation dans le PDF (le RDV reste dans l'app et dans le CA)
  async function togglePdfHidden() {
    const appt = Store.getAll().find(a => a.id === currentId);
    if (!appt) return;
    const hide = !appt.hiddenFromPdf;
    const enPlus = modifie(); // des changements pas encore enregistrés : la fenêtre reste ouverte
    const cetteFenetre = ouverture;
    try {
      const etat = await Store.update(currentId, { hiddenFromPdf: hide });
      if (cetteFenetre === ouverture) {
        if (enPlus) document.getElementById('toggle-pdf-label').textContent = hide ? 'Réafficher dans le PDF' : 'Masquer du PDF';
        else close();
      }
      const fait = hide ? 'Prestation masquée du PDF' : 'Prestation réaffichée dans le PDF';
      if (etat !== 'ok') UI.toast(MESSAGE_ATTENTE, 'warning', 8000);
      else UI.toast(enPlus ? `${fait}. Pense à enregistrer tes autres changements` : fait, 'success', enPlus ? 6000 : 3000);
    } catch (e) {
      UI.toast('Erreur lors de la sauvegarde', 'error');
    }
  }

  function setupAutocomplete(inputId, listId, field) {
    const input = document.getElementById(inputId);
    const list  = document.getElementById(listId);

    input.addEventListener('input', () => {
      const val = input.value.trim().toLowerCase();
      if (!val) { list.classList.add('hidden'); return; }

      const clients = Store.getClients();
      const matches = clients
        .filter(c => c[field].toLowerCase().startsWith(val))
        .slice(0, 5);

      if (matches.length === 0) { list.classList.add('hidden'); return; }

      list.innerHTML = '';
      matches.forEach(c => {
        const item = document.createElement('div');
        item.className = 'autocomplete-item';
        item.textContent = `${c.firstName} ${c.lastName}`;
        cliquable(item, () => {
          document.getElementById('appt-firstname').value = c.firstName;
          document.getElementById('appt-lastname').value  = c.lastName;
          // Vidé si elle n'en a pas : sinon elle garderait celui de la cliente choisie juste avant
          document.getElementById('appt-instagram').value = c.instagram.replace('@', '');
          list.classList.add('hidden');
          document.getElementById('autocomplete-firstname').classList.add('hidden');
          document.getElementById('autocomplete-lastname').classList.add('hidden');
        });
        list.appendChild(item);
      });
      list.classList.remove('hidden');
    });

    document.addEventListener('click', e => {
      if (!input.contains(e.target) && !list.contains(e.target)) {
        list.classList.add('hidden');
      }
    });
  }

  function setSegment(ctrlId, value) {
    const ctrl = document.getElementById(ctrlId);
    if (!ctrl) return;
    ctrl.querySelectorAll('.segment-btn').forEach(btn => {
      btn.classList.toggle('segment-btn-active', btn.dataset.value === value);
      btn.setAttribute('aria-pressed', btn.dataset.value === value);
    });
    segments[ctrlId] = value;
  }

  function choisirPrestation(value) {
    document.querySelectorAll('.service-chip').forEach(b => {
      b.classList.toggle('active', b.dataset.value === value);
      b.setAttribute('aria-pressed', b.dataset.value === value);
    });
  }

  function togglePersonalMode(isPersonal) {
    const proSections = ['pro-client-section', 'pro-service-section', 'pro-deposit-section', 'pro-status-section', 'pro-payment-section', 'pro-tips-section'];
    proSections.forEach(id => {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('hidden', isPersonal);
    });
    const personalFields = document.getElementById('personal-fields-section');
    if (personalFields) personalFields.classList.toggle('hidden', !isPersonal);
  }

  function open(apptId = null, prefillDate = null) {
    currentId = apptId;
    ouverture++;
    const modal = document.getElementById('appointment-modal');
    const form  = document.getElementById('appointment-form');

    form.reset();
    document.getElementById('appt-id').value = '';
    document.getElementById('tips-amount-group').classList.add('hidden');
    document.getElementById('appt-duration-text').textContent = '—';
    document.getElementById('delete-appt-btn').style.display = 'none';
    document.getElementById('toggle-pdf-btn').style.display = 'none';
    choisirPrestation(null);
    document.getElementById('appt-is-personal').checked = false;
    togglePersonalMode(false);

    // Reset segments
    setSegment('deposit-payment', null);
    setSegment('appt-status', 'pending');
    setSegment('service-payment', null);

    if (apptId) {
      const appt = Store.getAll().find(a => a.id === apptId);
      if (!appt) return;

      document.getElementById('delete-appt-btn').style.display = 'flex';
      document.getElementById('appt-date').value = appt.date  || '';
      montrerHeures(appt.time, appt.timeEnd, appt.duration || 90);
      // Un acompte déjà versé garde son montant ; sinon c'est celui des réglages
      montrerAcompte(estPaye(appt.depositPayment) ? acompteDe(appt) : acompteStandard());

      if (appt.isPersonal) {
        document.getElementById('modal-title').textContent = "Modifier l'événement";
        document.getElementById('appt-is-personal').checked = true;
        togglePersonalMode(true);
        document.getElementById('appt-personal-title').value = appt.personalTitle || '';
        document.getElementById('appt-personal-desc').value  = appt.personalDesc  || '';
      } else {
        document.getElementById('modal-title').textContent = 'Modifier le rendez-vous';
        document.getElementById('toggle-pdf-btn').style.display = 'flex';
        document.getElementById('toggle-pdf-label').textContent = appt.hiddenFromPdf ? 'Réafficher dans le PDF' : 'Masquer du PDF';
        document.getElementById('appt-firstname').value    = appt.clientFirstName || '';
        document.getElementById('appt-lastname').value     = appt.clientLastName  || '';
        document.getElementById('appt-instagram').value    = (appt.clientInstagram || '').replace('@', '');
        document.getElementById('appt-price').value        = appt.price;
        document.getElementById('appt-has-tips').checked   = !!appt.hasTips;
        document.getElementById('appt-tips-amount').value  = appt.tipsAmount || (appt.hasTips ? 0 : '');
        if (appt.hasTips) document.getElementById('tips-amount-group').classList.remove('hidden');

        choisirPrestation(appt.serviceType);

        setSegment('deposit-payment', appt.depositPayment || null);
        setSegment('appt-status',     appt.status || 'pending');
        setSegment('service-payment', appt.servicePayment || null);
      }

    } else {
      document.getElementById('modal-title').textContent = 'Nouveau rendez-vous';

      document.getElementById('appt-date').value = prefillDate || dateTexte();
      montrerHeures(DEFAULT_START_TIME, '', CONFIG.business.defaultDuration || CONFIG.defaults.durationMin);
      montrerAcompte(acompteStandard());
    }

    etatOuvert = etatFormulaire();
    modal.classList.remove('hidden');
    setTimeout(() => {
      const isPersonal = document.getElementById('appt-is-personal').checked;
      if (isPersonal) document.getElementById('appt-personal-title').focus();
      else document.getElementById('appt-firstname').focus();
    }, 300);
  }

  function close() {
    document.getElementById('appointment-modal').classList.add('hidden');
    currentId = null;
    ouverture++;
  }

  // Toucher à côté de la fenêtre ne doit pas effacer un formulaire rempli
  async function fermerAvecSoin() {
    if (modifie() && !await UI.confirm('✏️', 'Fermer sans enregistrer ?',
      'Ce que tu viens de remplir sera perdu.', 'Fermer', 'btn-danger', 'Continuer')) return;
    close();
  }

  // Montant tapé : null s'il est vide, illisible ou négatif. Accepte 12.50 et 12,50.
  function montantTape(id) {
    const champ = document.getElementById(id);
    const tape  = champ.value.replace(/\s/g, '').replace(',', '.');
    const n     = Number(tape);
    return champ.validity.badInput || tape === '' || !Number.isFinite(n) || n < 0 || n > 99999 ? null : Math.round(n * 100) / 100;
  }

  async function save() {
    const id = currentId, cetteFenetre = ouverture;
    const isPersonal = document.getElementById('appt-is-personal').checked;
    const date = document.getElementById('appt-date').value;
    const time = document.getElementById('appt-time').value;

    const timeEnd = document.getElementById('appt-time-end').value;

    if (!date || !time || !timeEnd) { UI.toast('Date, heure de début et heure de fin sont requises', 'error'); return; }

    // Calcul de la durée en minutes
    const [sh, sm] = time.split(':').map(Number);
    const [eh, em] = timeEnd.split(':').map(Number);
    const duration = (eh * 60 + em) - (sh * 60 + sm);
    if (duration <= 0) { UI.toast('L\'heure de fin doit être après l\'heure de début', 'error'); return; }

    let appt;

    if (isPersonal) {
      const title = document.getElementById('appt-personal-title').value.trim();
      if (!title) { UI.toast("Un titre est requis pour l'événement", 'error'); return; }
      appt = {
        isPersonal: true,
        personalTitle: title,
        personalDesc:  document.getElementById('appt-personal-desc').value.trim(),
        date, time, timeEnd, duration,
        status: 'confirmed',
      };
    } else {
      const firstName = document.getElementById('appt-firstname').value.trim();
      const lastName  = document.getElementById('appt-lastname').value.trim();
      const price     = montantTape('appt-price');

      if (!firstName || !lastName) { UI.toast('Prénom et nom requis', 'error'); return; }

      const serviceChip = document.querySelector('.service-chip.active');
      if (!serviceChip) { UI.toast('Sélectionne un type de prestation', 'error'); return; }

      if (price === null) { UI.toast('Indique le prix (0 si c\'est offert)', 'error'); document.getElementById('appt-price').focus(); return; }

      const hasTips    = document.getElementById('appt-has-tips').checked;
      const tipsAmount = hasTips ? montantTape('appt-tips-amount') : 0;
      if (tipsAmount === null) { UI.toast('Indique le montant des tips', 'error'); document.getElementById('appt-tips-amount').focus(); return; }
      const instagram  = document.getElementById('appt-instagram').value.trim();

      appt = {
        isPersonal:       false,
        clientFirstName:  firstName,
        clientLastName:   lastName,
        clientInstagram:  instagram ? '@' + instagram.replace('@', '') : '',
        serviceType:      serviceChip.dataset.value,
        price,
        date, time, timeEnd, duration,
        depositPayment:   segments['deposit-payment'],
        depositAmount:    estPaye(segments['deposit-payment']) ? acompteDuRdv : null,
        status:           segments['appt-status'] || 'pending',
        servicePayment:   segments['service-payment'],
        hasTips,
        tipsAmount,
      };
    }

    // Nouveau RDV resté sur l'heure proposée : on demande confirmation avant d'enregistrer.
    // « Modifier » ramène au formulaire, toujours rempli, sur l'heure de début.
    if (!id && !isPersonal && time === DEFAULT_START_TIME) {
      const ok = await UI.confirm('🕐', "L'horaire n'a pas été changé",
        `RDV mis à ${UI.formatTime(time)}. C'est bien la bonne heure ?`, 'Oui', 'btn-primary', 'Modifier');
      if (!ok) {
        const timeInput = document.getElementById('appt-time');
        timeInput.scrollIntoView({ block: 'center' });
        timeInput.focus({ preventScroll: true });
        return;
      }
    }

    try {
      boutonEnregistrer().textContent = '…';
      const etat = await (id ? Store.update(id, appt) : Store.add(appt));
      const fait = isPersonal ? (id ? 'Événement modifié 📌' : 'Événement ajouté 📌') : (id ? 'Rendez-vous modifié ✨' : 'Rendez-vous ajouté 💅');
      if (cetteFenetre === ouverture) close();
      UI.toast(etat === 'ok' ? fait : MESSAGE_ATTENTE, etat === 'ok' ? 'success' : 'warning', etat === 'ok' ? 3000 : 8000);
    } catch (e) {
      console.error('Save error:', e);
      UI.toast('Erreur lors de la sauvegarde', 'error');
    } finally {
      boutonEnregistrer().textContent = 'Enregistrer';
    }
  }

  return { init, open, close };
})();

// ══════════════════════════════════════════════════
// CLIENTS PAGE
// ══════════════════════════════════════════════════
const ClientsPage = (() => {
  // Ce qui compte pour une cliente : les RDV faits. Ceux à venir et les annulés restent dans l'historique.
  function resume(client) {
    const faits  = client.appointments.filter(estRealise);
    const prevus = client.appointments.filter(a => estPro(a) && !estPasse(a));
    return {
      faits, prevus,
      total:     faits.reduce((s, a) => s + a.price + a.tipsAmount, 0),
      derniere:  faits[0]?.date,       // la liste va du plus récent au plus ancien
      prochaine: prevus.at(-1)?.date,
    };
  }

  function render() {
    // La recherche écrite reste appliquée quand la page se redessine
    const filter = document.getElementById('clients-search').value.trim();
    const list = document.getElementById('clients-list');
    list.innerHTML = '';

    let clients = Store.getClients();
    if (filter) {
      const q = filter.toLowerCase();
      clients = clients.filter(c =>
        c.firstName.toLowerCase().includes(q) ||
        c.lastName.toLowerCase().includes(q)  ||
        c.instagram.toLowerCase().includes(q)
      );
    }

    document.getElementById('clients-count').textContent =
      `${clients.length} client${clients.length > 1 ? 's' : ''}`;

    if (clients.length === 0) {
      list.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">👥</div>
          <div class="empty-state-text">Aucune cliente trouvée</div>
          <div class="empty-state-sub">Les clientes apparaissent automatiquement après l'ajout d'un rendez-vous</div>
        </div>`;
      return;
    }

    clients.forEach(client => {
      const appts = client.appointments;
      const { faits, prevus, total, derniere, prochaine } = resume(client);

      // Most frequent service
      const svcCount = {};
      appts.forEach(a => { svcCount[a.serviceType] = (svcCount[a.serviceType] || 0) + 1; });
      const topSvc = Object.entries(svcCount).sort((a, b) => b[1] - a[1])[0];
      const svcInfo = topSvc ? CONFIG.serviceColors[topSvc[0]] : null;

      const card = document.createElement('div');
      card.className = 'client-card';
      card.innerHTML = `
        <div class="client-avatar">${UI.esc((client.firstName.charAt(0) + client.lastName.charAt(0)).toUpperCase())}</div>
        <div class="client-info">
          <div class="client-name">${UI.esc(client.firstName)} ${UI.esc(client.lastName)}</div>
          <div class="client-insta">${UI.esc(client.instagram || '—')}</div>
          ${svcInfo ? `<span class="service-badge" style="background:${svcInfo.bg};color:${svcInfo.color}">${svcInfo.emoji} ${svcInfo.label}</span>` : ''}
        </div>
        <div class="client-meta">
          <div class="client-total">${UI.formatCurrency(total)}</div>
          <div class="client-rdv-count">${faits.length} RDV${prevus.length ? `, ${prevus.length} à venir` : ''}</div>
          <div class="client-rdv-count">${derniere ? 'Dernière : ' + UI.formatDate(derniere, {day:'numeric',month:'short'}) : prochaine ? 'Prochaine : ' + UI.formatDate(prochaine, {day:'numeric',month:'short'}) : ''}</div>
        </div>
      `;
      cliquable(card, () => openClientModal(client));
      list.appendChild(card);
    });
  }

  function openClientModal(client) {
    const appts = client.appointments;
    const { faits, prevus, total } = resume(client);

    document.getElementById('client-modal-name').textContent =
      `${client.firstName} ${client.lastName}`;

    const body = document.getElementById('client-modal-body');
    body.innerHTML = `
      <div style="display:flex;gap:12px;margin-bottom:20px;flex-wrap:wrap">
        <div class="stat-card" style="flex:1;min-width:140px">
          <div class="stat-icon stat-icon-rose">💰</div>
          <div class="stat-info">
            <div class="stat-value">${UI.formatCurrency(total)}</div>
            <div class="stat-label">Total dépensé</div>
          </div>
        </div>
        <div class="stat-card" style="flex:1;min-width:140px">
          <div class="stat-icon stat-icon-gold">📅</div>
          <div class="stat-info">
            <div class="stat-value">${faits.length}</div>
            <div class="stat-label">Rendez-vous faits${prevus.length ? ` (${prevus.length} à venir)` : ''}</div>
          </div>
        </div>
      </div>
      ${client.instagram ? `<p style="margin-bottom:16px;color:var(--text-secondary);font-size:14px">📸 <strong>${UI.esc(client.instagram)}</strong></p>` : ''}
      <h4 style="margin-bottom:12px;font-family:'Outfit',sans-serif;font-size:16px">Historique</h4>
      <div class="appointments-list">
        ${appts.map(a => {
          const svc = CONFIG.serviceColors[a.serviceType] || { emoji: '💅', label: a.serviceType, color: '#B76E79', bg: '#F4D4D8' };
          const status = CONFIG.statusLabels[a.status] || CONFIG.statusLabels.pending;
          return `
            <div class="appt-list-item" style="border-color:${svc.color};cursor:pointer">
              <div class="appt-list-info">
                <div class="appt-list-name">${svc.emoji} ${UI.esc(svc.label)}</div>
                <div class="appt-list-service">${UI.formatDate(a.date, {day:'numeric',month:'long',year:'numeric'})} à ${UI.esc(UI.formatTime(a.time))}</div>
                <div class="appt-list-date">
                  <span style="color:${status.color};font-weight:600;font-size:11px">${status.label}</span>
                  ${CONFIG.paymentLabels[a.servicePayment] ? ' · ' + CONFIG.paymentLabels[a.servicePayment] : ''}
                  ${a.hasTips ? ` · Tips: ${UI.formatCurrency(a.tipsAmount)}` : ''}
                </div>
              </div>
              <div class="appt-list-price">${UI.formatCurrency(a.price)}</div>
            </div>`;
        }).join('')}
      </div>
    `;
    body.querySelectorAll('.appt-list-item').forEach((item, i) => cliquable(item, () => {
      document.getElementById('client-modal').classList.add('hidden');
      AppointmentModal.open(appts[i].id);
    }));

    document.getElementById('client-modal').classList.remove('hidden');
  }

  function init() {
    document.getElementById('client-modal-close').addEventListener('click', () => {
      document.getElementById('client-modal').classList.add('hidden');
    });
    document.getElementById('client-modal').addEventListener('click', e => {
      if (e.target === e.currentTarget) e.currentTarget.classList.add('hidden');
    });
    document.getElementById('clients-search').addEventListener('input', render);
  }

  return { init, render };
})();

// ══════════════════════════════════════════════════
// STATS PAGE
// ══════════════════════════════════════════════════
const StatsPage = (() => {
  let year  = new Date().getFullYear();
  let month = new Date().getMonth();
  let filter = 'all';
  let payMode = 'ca'; // 'ca' = toutes les prestations | 'pdf' = hors prestations masquées du PDF

  function init() {
    document.getElementById('stats-prev').addEventListener('click', () => {
      if (month === 0) { month = 11; year--; } else month--;
      render();
    });
    document.getElementById('stats-next').addEventListener('click', () => {
      if (month === 11) { month = 0; year++; } else month++;
      render();
    });

    // Filters
    document.getElementById('stats-filters').addEventListener('click', e => {
      const btn = e.target.closest('.chip');
      if (!btn) return;
      filter = btn.dataset.filter;
      document.querySelectorAll('#stats-filters .chip').forEach(c => c.classList.toggle('chip-active', c === btn));
      renderList();
    });

    // Carte paiements : bascule CA / PDF
    document.getElementById('stat-pay-mode').addEventListener('click', e => {
      const btn = e.target.closest('.stat-mode-btn');
      if (!btn) return;
      payMode = btn.dataset.mode;
      document.querySelectorAll('#stat-pay-mode .stat-mode-btn').forEach(b => b.classList.toggle('active', b === btn));
      render();
    });

    // Réaffiche dans le PDF toutes les prestations masquées du mois
    const reafficher = document.getElementById('unhide-all-btn');
    reafficher.addEventListener('click', () => uneSeuleFois('reafficher', [reafficher], async () => {
      const hidden = Store.getByMonth(year, month).filter(a => a.hiddenFromPdf);
      const pl = hidden.length > 1 ? 's' : '';
      try {
        const etat = await Store.reafficher(hidden.map(a => a.id));
        if (etat === 'ok') UI.toast(`${hidden.length} prestation${pl} réaffichée${pl} dans le PDF`, 'success');
        else UI.toast(MESSAGE_ATTENTE, 'warning', 8000);
      } catch (e) {
        UI.toast('Erreur lors de la sauvegarde', 'error');
      }
    }));

    document.getElementById('download-invoice-btn').addEventListener('click', () => {
      Invoice.generate(year, month);
    });

    initYearlyStats();
  }

  function render() {
    const label = UI.capitalize(UI.getMonthName(year, month));
    document.getElementById('stats-month-label').textContent = label;
    document.getElementById('invoice-month-label').textContent = label;

    // Les annulés et les événements personnels n'entrent dans aucun chiffre (voir bilan)
    const appts = Store.getByMonth(year, month).filter(estPro);
    const pay   = bilan(appts, true);

    // Vue PDF : sans les prestations masquées, et seulement l'argent reçu, comme le total du document
    const visibles   = appts.filter(a => !a.hiddenFromPdf);
    const pdfPay     = bilan(visibles, true);
    const pdfTotal   = visibles.reduce((t, a) => t + paiementsDe(a).encaisse, 0);
    const hiddenList = Store.getByMonth(year, month).filter(a => a.hiddenFromPdf && !a.isPersonal);
    const masquees   = appts.length - visibles.length;
    const aRenseigner = bilan(visibles, false).other;

    document.getElementById('stat-ca-prevu').textContent = pay.prevu > 0 ? `À venir : ${UI.formatCurrency(pay.prevu)}` : '';
    document.getElementById('stat-ca-pdf').textContent = UI.formatCurrency(pdfTotal);
    document.getElementById('stat-ca-pdf-note').textContent = [
      masquees > 0 ? `${masquees} masquée${masquees > 1 ? 's' : ''}` : '',
      aRenseigner > 0 ? `${UI.formatCurrency(aRenseigner)} non renseigné` : '',
    ].filter(Boolean).join(', ');
    const unhideBtn = document.getElementById('unhide-all-btn');
    unhideBtn.classList.toggle('hidden', hiddenList.length === 0);
    unhideBtn.textContent = `Tout réafficher (${hiddenList.length})`;

    const shown     = payMode === 'pdf' ? pdfPay : pay;
    const totalAmt  = shown.wero + shown.especes + shown.other;
    const weroPct   = totalAmt ? Math.round((shown.wero / totalAmt) * 100) : 0;
    // Le dernier prend ce qui reste : le total fait toujours 100
    const especePct = !totalAmt ? 0 : shown.other ? Math.min(100 - weroPct, Math.round((shown.especes / totalAmt) * 100)) : 100 - weroPct;
    const otherPct  = totalAmt ? 100 - weroPct - especePct : 0;

    document.getElementById('stat-ca').textContent   = UI.formatCurrency(pay.realise);
    document.getElementById('stat-rdv').textContent  = pay.nombre;
    document.getElementById('stat-tips').textContent = UI.formatCurrency(pay.tips);
    document.getElementById('stat-wero').textContent = `${especePct}% / ${weroPct}%`;
    document.getElementById('stat-pay-other').textContent = otherPct > 0 ? ` · ${otherPct}% non renseigné` : '';
    document.getElementById('stats-bar-especes').style.width = `${especePct}%`;
    document.getElementById('stats-bar-wero').style.width = `${weroPct}%`;

    // Trend (vs prev month)
    const prevM = month === 0 ? 11 : month - 1;
    const prevY = month === 0 ? year - 1 : year;
    const avant = bilan(Store.getByMonth(prevY, prevM), false);

    if (avant.realise > 0) {
      const diff = ((pay.realise - avant.realise) / avant.realise * 100).toFixed(0);
      const isUp = pay.realise >= avant.realise;
      const plus = pay.nombre >= avant.nombre;
      document.getElementById('stat-ca-trend').innerHTML =
        `<span class="trend-${isUp ? 'up' : 'down'}">${isUp ? '↑' : '↓'} ${Math.abs(diff)}% vs mois précédent</span>`;
      document.getElementById('stat-rdv-trend').innerHTML =
        `<span class="trend-${plus ? 'up' : 'down'}">${plus ? '↑' : '↓'} vs ${avant.nombre} RDV</span>`;
    } else {
      document.getElementById('stat-ca-trend').innerHTML = '';
      document.getElementById('stat-rdv-trend').innerHTML = '';
    }

    renderList();
  }

  function renderList() {
    const list  = document.getElementById('stats-appointments-list');
    let appts   = Store.getByMonth(year, month).filter(a => !a.isPersonal);

    if (filter === 'confirmed') appts = appts.filter(estRealise);
    if (filter === 'cancelled') appts = appts.filter(a => a.status === 'cancelled');
    // Filtres par moyen de paiement de la prestation (hors annulés)
    if (filter === 'especes' || filter === 'wero') {
      appts = appts.filter(a => a.status !== 'cancelled' && a.servicePayment === filter);
    }
    if (filter === 'hidden') appts = appts.filter(a => a.hiddenFromPdf);
    if (filter === 'unpaid') {
      appts = appts.filter(a => estRealise(a) && !estPaye(a.servicePayment));
    }

    appts.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));

    list.innerHTML = '';
    if (appts.length === 0) {
      const emptyText = filter === 'all' ? 'Aucune prestation ce mois' : 'Aucune prestation pour ce filtre';
      list.innerHTML = `<div class="empty-state"><div class="empty-state-icon">📊</div><div class="empty-state-text">${emptyText}</div></div>`;
      return;
    }

    appts.forEach(a => {
      const svc    = CONFIG.serviceColors[a.serviceType] || { emoji: '💅', label: a.serviceType, color: '#B76E79' };
      const status = CONFIG.statusLabels[a.status] || CONFIG.statusLabels.pending;
      const item = document.createElement('div');
      item.className = `appt-list-item${a.status === 'cancelled' ? ' cancelled' : ''}${a.hiddenFromPdf ? ' pdf-hidden' : ''}`;
      item.style.borderColor = svc.color;
      item.innerHTML = `
        <div class="appt-list-info">
          <div class="appt-list-name">${UI.esc(a.clientFirstName)} ${UI.esc(a.clientLastName)}${a.hiddenFromPdf ? '<span class="pdf-hidden-badge">Masqué du PDF</span>' : ''}</div>
          <div class="appt-list-service">${svc.emoji} ${UI.esc(svc.label)} · ${UI.esc(UI.formatTime(a.time))}</div>
          <div class="appt-list-date">
            ${UI.formatDate(a.date, {day:'numeric',month:'short'})}
            · <span style="color:${status.color};font-weight:600;font-size:11px">${status.label}</span>
            ${CONFIG.paymentLabels[a.servicePayment] ? ' · ' + CONFIG.paymentLabels[a.servicePayment] : ''}
            ${a.hasTips ? ` · Tips +${UI.formatCurrency(a.tipsAmount)}` : ''}
          </div>
        </div>
        <div class="appt-list-price">${a.hasTips ? '✨ ' : ''}${UI.formatCurrency((a.price || 0) + (a.tipsAmount || 0))}</div>
      `;
      cliquable(item, () => AppointmentModal.open(a.id));
      list.appendChild(item);
    });
  }

  return { init, render, getMonthYear: () => ({ year, month }) };
})();

// ══════════════════════════════════════════════════
// INVOICE — Génération PDF (livre de recettes)
// ══════════════════════════════════════════════════
const Invoice = (() => {
  const COLORS = {
    primary:    '#B76E79',
    dark:       '#2C1810',
    gold:       '#C9975A',
    lightGray:  '#F5F5F5',
    border:     '#E0D0C8',
    headerBg:   '#1A0F08',
    white:      '#FFFFFF',
    success:    '#2D9E5F',
    danger:     '#D94F4F',
  };

  function generate(year, month) {
    // Le document : prestations faites, et argent déjà reçu d'avance (acompte). Ni annulés, ni événements personnels.
    const real  = Store.getByMonth(year, month).filter(a => estPro(a) && (estPasse(a) || paiementsDe(a).encaisse > 0));
    const done  = real.filter(a => !a.hiddenFromPdf)
                       .sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));

    if (done.length === 0) {
      UI.toast(real.length ? 'Toutes les prestations de ce mois sont masquées du PDF : réaffiche-les d\'abord' : 'Aucune prestation faite ce mois', 'warning', 5000);
      return;
    }
    if (!window.pdfMake) {
      UI.toast('Le PDF n\'est pas encore prêt. Vérifie Internet, puis rouvre l\'application', 'error', 6000);
      return;
    }
    if (Store.needsBusinessInfo()) {
      UI.toast('Le SIREN manque : complète-le dans Réglages, Modifier, puis recommence', 'error', 6000);
      return;
    }
    // Un PDF auquel il manque des prestations est un extrait, pas le livre complet
    const hiddenCount = real.length - done.length;
    const isExtract   = hiddenCount > 0;

    const monthName   = UI.capitalize(new Date(year, month, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }));
    const issueDateFr = new Date().toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
    const moisFini    = dateTexte() > dateTexte(new Date(year, month + 1, 0));
    // Un seul numéro par mois, le même sur tous les appareils et à chaque ouverture. E : extrait.
    const invoiceNum  = `${year}-${String(month + 1).padStart(2, '0')}-001${isExtract ? '-E' : ''}`;

    // Montants des prestations, hors tips
    const pay     = bilan(done, false);
    const facture = done.reduce((t, a) => t + paiementsDe(a).prix, 0);
    const total   = done.reduce((t, a) => t + paiementsDe(a).encaisse, 0);
    const reste   = Math.round((facture - total) * 100) / 100;
    const euros   = n => n.toFixed(2).replace('.', ',') + ' €';

    // Table rows
    const tableBody = [
      // Header row
      [
        { text: 'Date',      style: 'tableHeader' },
        { text: 'Heure',     style: 'tableHeader' },
        { text: 'Prénom',    style: 'tableHeader' },
        { text: 'Nom',       style: 'tableHeader' },
        { text: 'Prestation',style: 'tableHeader' },
        { text: 'Paiement',  style: 'tableHeader' },
        { text: 'Prix',      style: 'tableHeader' },
        { text: 'Encaissé',  style: 'tableHeader' },
      ],
      ...done.map((a, i) => {
        const svc = CONFIG.serviceColors[a.serviceType];
        const { acompte, encaisse } = paiementsDe(a);
        // Acompte payé autrement que le reste : les deux moyens sont écrits
        const moyens = [
          acompte && a.depositPayment !== a.servicePayment ? `Acompte ${CONFIG.paymentLabels[a.depositPayment]}` : '',
          CONFIG.paymentLabels[a.servicePayment] || '',
        ].filter(Boolean).join(', ');
        const date = new Date(a.date + 'T00:00:00').toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' });
        const fillColor = i % 2 === 0 ? COLORS.white : COLORS.lightGray;
        return [
          { text: date,                          fillColor, fontSize: 9 },
          { text: a.time ? a.time.replace(':', 'h') : '', fillColor, fontSize: 9 },
          { text: a.clientFirstName || '',       fillColor, fontSize: 9 },
          { text: a.clientLastName  || '',       fillColor, fontSize: 9 },
          { text: svc ? svc.label : a.serviceType, fillColor, fontSize: 9 },
          { text: moyens || '—',                 fillColor, fontSize: 9 },
          { text: euros(a.price),                fillColor, fontSize: 9, alignment: 'right' },
          { text: euros(encaisse),               fillColor, fontSize: 9, alignment: 'right', bold: true },
        ];
      }),
    ];

    const docDefinition = {
      pageSize: 'A4',
      pageMargins: [36, 36, 36, 60],

      footer: (currentPage, pageCount) => ({
        columns: [
          { text: `${CONFIG.business.name} — SIREN : ${CONFIG.business.siren}`, fontSize: 8, color: '#888', margin: [36, 0, 0, 0] },
          { text: `${CONFIG.business.vatNote}`, fontSize: 8, color: '#888', alignment: 'center' },
          { text: `Page ${currentPage}/${pageCount}`, fontSize: 8, color: '#888', alignment: 'right', margin: [0, 0, 36, 0] },
        ],
        margin: [0, 12],
      }),

      content: [

        // ── EN-TÊTE ─────────────────────────────────
        {
          columns: [
            {
              stack: [
                { text: CONFIG.business.name, style: 'businessName' },
                { text: CONFIG.business.ownerName, style: 'businessSub' },
                { text: CONFIG.business.legalStatus, style: 'businessSub' },
                { text: CONFIG.business.address, style: 'businessSub' },
                { text: CONFIG.business.zipCity, style: 'businessSub' },
              ]
            },
            {
              stack: [
                { text: isExtract ? 'LIVRE DES RECETTES — EXTRAIT' : 'LIVRE DES RECETTES', style: 'invoiceTitle', fontSize: isExtract ? 14 : 18 },
                { text: `N° ${invoiceNum}`, style: 'invoiceNum' },
                { text: `Période : ${monthName}${moisFini ? '' : `, arrêté au ${issueDateFr}`}`, style: 'invoiceMeta' },
                { text: `Date d'émission : ${issueDateFr}`, style: 'invoiceMeta' },
                { text: `SIREN : ${CONFIG.business.siren}`, style: 'invoiceMeta' },
              ],
              alignment: 'right',
            },
          ],
          margin: [0, 0, 0, 24],
        },

        // ── LIGNE SÉPARATRICE ────────────────────────
        { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 523, y2: 0, lineWidth: 2, lineColor: COLORS.primary }], margin: [0, 0, 0, 20] },

        // ── TITRE TABLEAU ───────────────────────────
        { text: `Détail des prestations — ${monthName}`, style: 'sectionTitle', margin: [0, 0, 0, 12] },

        // ── TABLEAU DES PRESTATIONS ──────────────────
        {
          table: {
            headerRows: 1,
            widths: [32, 32, 60, 60, 84, 52, 44, 46],
            body: tableBody,
          },
          layout: {
            hLineWidth: (i, node) => i === 0 || i === 1 || i === node.table.body.length ? 1.5 : 0.5,
            vLineWidth: () => 0.5,
            hLineColor: (i) => i === 0 || i === 1 ? COLORS.primary : COLORS.border,
            vLineColor: () => COLORS.border,
            paddingTop:    () => 6,
            paddingBottom: () => 6,
            paddingLeft:   () => 6,
            paddingRight:  () => 6,
          },
          margin: [0, 0, 0, 24],
        },

        // ── RÉCAPITULATIF ────────────────────────────
        { text: 'Récapitulatif du mois', style: 'sectionTitle', margin: [0, 0, 0, 12] },

        {
          columns: [
            {
              // Left: Summary table
              table: {
                widths: [180, 90],
                body: [
                  [
                    { text: 'Total des prestations', style: 'summaryLabel' },
                    { text: euros(facture), style: 'summaryValue' },
                  ],
                  [
                    { text: 'Paiements Wero', style: 'summaryLabel' },
                    { text: euros(pay.wero), style: 'summaryLabel' },
                  ],
                  [
                    { text: 'Paiements Espèces', style: 'summaryLabel' },
                    { text: euros(pay.especes), style: 'summaryLabel' },
                  ],
                  ...(reste > 0 ? [[
                    { text: 'Reste à recevoir ou non renseigné', style: 'summaryLabel' },
                    { text: euros(reste), style: 'summaryLabel' },
                  ]] : []),
                  [
                    { text: 'Nombre de prestations', style: 'summaryLabel' },
                    { text: done.length.toString(), style: 'summaryLabel' },
                  ],
                  [
                    { text: 'TOTAL RECETTES ENCAISSÉES', bold: true, fontSize: 11, color: COLORS.dark, fillColor: COLORS.lightGray },
                    { text: euros(total), bold: true, fontSize: 11, color: COLORS.primary, fillColor: COLORS.lightGray, alignment: 'right' },
                  ],
                ],
              },
              layout: {
                hLineWidth: () => 0.5,
                vLineWidth: () => 0.5,
                hLineColor: () => COLORS.border,
                vLineColor: () => COLORS.border,
                paddingTop:    () => 7,
                paddingBottom: () => 7,
                paddingLeft:   () => 10,
                paddingRight:  () => 10,
              },
            },
            { width: '*', text: '' }, // Spacer
          ],
        },

        // ── MENTIONS LÉGALES ─────────────────────────
        { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 523, y2: 0, lineWidth: 1, lineColor: COLORS.border }], margin: [0, 28, 0, 16] },

        {
          stack: [
            { text: 'Mentions légales', bold: true, fontSize: 9, color: COLORS.dark, margin: [0, 0, 0, 6] },
            { text: CONFIG.business.vatNote, fontSize: 8.5, color: '#666', margin: [0, 0, 0, 3] },
            { text: `Pénalités de retard : ${CONFIG.defaults.lateRate}.`, fontSize: 8.5, color: '#666', margin: [0, 0, 0, 3] },
            { text: 'Indemnité forfaitaire de recouvrement pour les professionnels : 40 €.', fontSize: 8.5, color: '#666', margin: [0, 0, 0, 3] },
            // La mention « tient lieu de livre des recettes » ne vaut que pour le livre complet
            ...(isExtract ? [] : [
              { text: 'Ce document tient lieu de livre des recettes conformément à l\'article 50-0 du CGI.', fontSize: 8.5, color: '#666', italics: true },
            ]),
          ],
        },
      ],

      styles: {
        businessName: {
          fontSize: 18, bold: true,
          color: COLORS.dark, margin: [0, 0, 0, 4],
        },
        businessSub: {
          fontSize: 9, color: '#555', margin: [0, 1, 0, 1],
        },
        invoiceTitle: {
          fontSize: 18, bold: true, color: COLORS.primary,
          margin: [0, 0, 0, 4],
        },
        invoiceNum: {
          fontSize: 13, bold: true, color: COLORS.dark, margin: [0, 0, 0, 4],
        },
        invoiceMeta: {
          fontSize: 9, color: '#555', margin: [0, 2, 0, 2],
        },
        sectionTitle: {
          fontSize: 12, bold: true, color: COLORS.dark,
        },
        tableHeader: {
          bold: true, fontSize: 9, color: COLORS.white,
          fillColor: COLORS.dark, alignment: 'left',
        },
        summaryLabel: {
          fontSize: 10, color: COLORS.dark,
        },
        summaryValue: {
          fontSize: 10, bold: true, color: COLORS.primary, alignment: 'right',
        },
      },

      defaultStyle: {
        fontSize: 10,
        color: COLORS.dark,
        lineHeight: 1.3,
      },
    };

    try {
      const filename = `NailsByLV_Recettes_${year}-${String(month + 1).padStart(2, '0')}.pdf`;
      // Toujours utiliser open() car download() peut être bloqué par les navigateurs
      pdfMake.createPdf(docDefinition).open();
      UI.toast('Livre des recettes ouvert dans un nouvel onglet 📄', 'success');
    } catch (e) {
      console.error('PDF error:', e);
      UI.toast('Erreur lors de la génération du PDF', 'error');
    }
  }

  return { generate };
})();

// ══════════════════════════════════════════════════
// ROUTER — Navigation SPA
// ══════════════════════════════════════════════════
const Router = (() => {
  let currentPage = 'planning';

  function navigateTo(page) {
    // Hide all pages
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    // Show target
    const target = document.getElementById(`page-${page}`);
    if (target) target.classList.add('active');

    // Update nav items (desktop)
    document.querySelectorAll('.nav-item').forEach(n =>
      n.classList.toggle('active', n.dataset.page === page));

    // Update bottom nav (mobile)
    document.querySelectorAll('.bottom-nav-item').forEach(n =>
      n.classList.toggle('active', n.dataset.page === page));

    currentPage = page;
    window.scrollTo(0, 0);
    document.getElementById('main-content').scrollTop = 0;

    // Trigger page renders
    if (page === 'clients') ClientsPage.render();
    if (page === 'stats')   StatsPage.render();
  }

  function init() {
    // Desktop nav
    document.querySelectorAll('.nav-item[data-page]').forEach(btn => {
      btn.addEventListener('click', () => navigateTo(btn.dataset.page));
    });
    // Mobile nav
    document.querySelectorAll('.bottom-nav-item[data-page]').forEach(btn => {
      btn.addEventListener('click', () => navigateTo(btn.dataset.page));
    });
  }

  return { init, navigateTo, getCurrent: () => currentPage };
})();

// ══════════════════════════════════════════════════
// SETTINGS PAGE
// ══════════════════════════════════════════════════
const JOUR = 24 * 3600000;
const CLE_RAPPEL_SAUVEGARDE = 'nailbook_rappel_sauvegarde'; // date du prochain rappel

const SettingsPage = (() => {
  // Exporter ou importer avec un planning à moitié chargé perdrait des rendez-vous
  function planningComplet() {
    if (Store.estCharge()) return true;
    UI.toast('Ton planning n\'est pas encore chargé. Vérifie Internet, puis recommence', 'error', 5000);
    return false;
  }

  // Ligne de réglage qui demande un fichier de sauvegarde, le contrôle, puis lance la suite
  function boutonFichier(ligneId, champId, suite) {
    const ligne = document.getElementById(ligneId), champ = document.getElementById(champId);
    cliquable(ligne, () => champ.click());
    champ.addEventListener('change', () => uneSeuleFois('fichier', [champ], async () => {
      const file = champ.files[0];
      if (!file) return;
      let json;
      try {
        json = await file.text();
      } catch {
        UI.toast('Ce fichier ne peut pas être lu', 'error');
        return;
      } finally {
        champ.value = ''; // pour pouvoir reprendre le même fichier
      }
      if (!planningComplet()) return;
      if (!navigator.onLine) { UI.toast('Connexion Internet requise', 'error'); return; }
      let sauvegarde;
      try {
        sauvegarde = Store.lireSauvegarde(json);
      } catch {
        UI.toast('Format de fichier invalide', 'error');
        return;
      }
      try {
        await suite(sauvegarde);
      } catch (err) {
        console.error('Fichier de sauvegarde :', err);
        UI.toast('Erreur pendant l\'enregistrement. Vérifie ton planning, puis recommence', 'error', 8000);
      }
    }));
  }

  function init() {
    // Export
    cliquable(document.getElementById('export-data-btn'), () => {
      if (!planningComplet()) return;
      const data   = Store.export();
      const blob   = new Blob([data], { type: 'application/json' });
      const url    = URL.createObjectURL(blob);
      const a      = document.createElement('a');
      a.href       = url;
      a.download   = `nailbook_backup_${dateTexte()}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      Memoire.ecrire(CLE_RAPPEL_SAUVEGARDE, Date.now() + 30 * JOUR);
      UI.toast(`${Store.getAll().length} rendez-vous exportés. Garde ce fichier dans un endroit sûr`, 'success', 5000);
    });

    // Import : remplace tout le planning, dans la base
    boutonFichier('import-data-btn', 'import-file-input', async ({ fiches, illisibles }) => {
      if (illisibles) {
        UI.toast(`Fichier invalide : ${illisibles} rendez-vous illisible${illisibles > 1 ? 's' : ''}. Rien n'a été changé`, 'error', 6000);
        return;
      }
      if (fiches.length === 0) { UI.toast('Ce fichier est vide : rien n\'a été changé', 'error', 5000); return; }
      const perdus = Store.absentsDe(fiches).length;
      const ok = await UI.confirm('📥', 'Remplacer tout le planning ?',
        `Le fichier contient ${fiches.length} rendez-vous. ${perdus ? `${perdus} rendez-vous de l'application n'y sont pas et seront supprimés pour de bon.` : 'Aucun rendez-vous ne sera supprimé.'} Les autres reprendront la version du fichier : les changements faits depuis seront perdus. Exporte d'abord tes données pour pouvoir revenir en arrière.`,
        'Remplacer', 'btn-danger');
      if (!ok) return;
      const etat = await Store.remplacerPar(fiches);
      if (etat === 'ok') UI.toast(`Planning remplacé : ${fiches.length} rendez-vous`, 'success');
      else UI.toast(MESSAGE_ATTENTE, 'warning', 8000);
    });

    // Restauration : ajoute uniquement les RDV du fichier qui manquent dans la base
    boutonFichier('restore-data-btn', 'restore-file-input', async ({ fiches, illisibles }) => {
      const missing = Store.findMissing(fiches);
      const laisses = illisibles ? ` ${illisibles} illisible${illisibles > 1 ? 's' : ''} dans le fichier, laissé${illisibles > 1 ? 's' : ''} de côté.` : '';
      if (missing.length === 0) {
        UI.toast('Aucun rendez-vous manquant : rien à restaurer.' + laisses, illisibles ? 'warning' : 'success', 5000);
        return;
      }
      const preview = missing.slice(0, 12).map(({ appt: a }) =>
        `${a.date.slice(8)}/${a.date.slice(5, 7)} ${a.isPersonal ? a.personalTitle : `${a.clientFirstName} ${a.clientLastName}`}`).join(', ');
      const ok = await UI.confirm('♻️', `Restaurer ${missing.length} rendez-vous ?`,
        `${preview}${missing.length > 12 ? '…' : ''}. Les rendez-vous déjà présents ne sont pas modifiés.${laisses}`,
        'Restaurer', 'btn-primary');
      if (!ok) return;
      const etat = await Store.addMany(missing);
      if (etat === 'ok') UI.toast(`${missing.length} rendez-vous restaurés`, 'success');
      else UI.toast(MESSAGE_ATTENTE, 'warning', 8000);
    });

    // Partage du planning pour le widget
    const shareToggle   = document.getElementById('share-planning-toggle');
    const clientsToggle = document.getElementById('share-clients-toggle');
    const shareIphone   = document.getElementById('share-planning-iphone');
    const shareCopy     = document.getElementById('share-planning-copy');
    Store.onShareChange((code, clients) => {
      shareToggle.checked = !!code;
      clientsToggle.checked = clients;
      document.getElementById('share-clients-row').classList.toggle('hidden', !code);
      shareIphone.classList.toggle('hidden', !code);
      shareCopy.classList.toggle('hidden', !code);
    });

    // L'interrupteur ne bouge qu'une fois le changement accepté et enregistré
    function bindShareToggle(toggle, askOn, askOff, apply, doneOn, doneOff) {
      toggle.addEventListener('change', async () => {
        const on = toggle.checked;
        toggle.checked = !on;
        if (!Store.canShare() || !navigator.onLine) {
          UI.toast('Connexion Internet requise', 'error');
          return;
        }
        const ask = on ? askOn : askOff;
        if (ask && !await ask()) return;
        toggle.disabled = true;
        try {
          const etat = await apply(on);
          if (etat === 'ok') UI.toast(on ? doneOn : doneOff, 'success');
          else UI.toast(on ? MESSAGE_ATTENTE : 'Pas d\'Internet : ce n\'est pas encore coupé. Ce sera fait au retour du réseau, garde l\'application ouverte.', 'warning', 8000);
        } catch (err) {
          console.error('Share error:', err);
          UI.toast(err.code === 'permission-denied'
            ? 'Partage refusé : les règles Firebase ne sont pas à jour' : 'Erreur pendant le changement', 'error', 6000);
        } finally {
          toggle.disabled = false;
        }
      });
    }
    bindShareToggle(shareToggle,
      () => UI.confirm('🗓️', 'Partager ton planning ?',
        'Toute personne qui a le lien verra les heures de tes RDV. Tu peux couper le partage à tout moment.', 'Partager', 'btn-primary'),
      () => UI.confirm('🔒', 'Couper le partage ?',
        'Le widget n\'affichera plus ton planning. Pour le remettre, il faudra un nouveau lien.', 'Couper', 'btn-danger'),
      on => on ? Store.startSharing() : Store.stopSharing(), 'Planning partagé', 'Partage coupé');
    bindShareToggle(clientsToggle,
      () => UI.confirm('👤', 'Montrer aussi les clientes ?',
        'Toute personne qui a le lien verra le prénom, l\'initiale du nom et l\'Instagram de tes clientes.', 'Montrer', 'btn-primary'),
      null, on => Store.setShareClients(on), 'Clientes visibles dans le widget', 'Clientes retirées du widget');
    cliquable(shareIphone, () => { location.href = Store.installLink(); });
    cliquable(shareCopy, async () => {
      try {
        // Sur un téléphone, on envoie sans toucher au presse-papiers : collé dans Scriptable, ce lien ne marche pas
        if (navigator.share && matchMedia('(pointer: coarse)').matches) {
          await navigator.share({ title: 'Lien du widget Android', url: Store.shareLink() });
          return;
        }
        await navigator.clipboard.writeText(Store.shareLink());
        UI.toast('Lien copié', 'success');
      } catch (e) {
        if (e.name === 'AbortError') return; // envoi annulé
        UI.toast('Copie impossible sur cet appareil', 'error');
      }
    });

    // Edit settings
    const settingsModal = document.getElementById('settings-modal');
    if (settingsModal) {
      document.getElementById('edit-business-btn').addEventListener('click', () => {
        document.getElementById('set-input-name').value = CONFIG.business.name || '';
        document.getElementById('set-input-owner').value = CONFIG.business.ownerName || '';
        document.getElementById('set-input-siren').value = CONFIG.business.siren || '';
        document.getElementById('set-input-address').value = CONFIG.business.address || '';
        document.getElementById('set-input-duration').value = CONFIG.business.defaultDuration || CONFIG.defaults.durationMin;
        document.getElementById('set-input-deposit').value = acompteStandard();
        settingsModal.classList.remove('hidden');
      });

      const closeSettings = () => settingsModal.classList.add('hidden');
      document.getElementById('settings-modal-close').addEventListener('click', closeSettings);
      document.getElementById('settings-modal-cancel').addEventListener('click', closeSettings);

      const settingsForm = document.getElementById('settings-form');
      const lireTexte = id => document.getElementById(id).value.trim();
      settingsForm.addEventListener('submit', e => {
        e.preventDefault();
        uneSeuleFois('reglages', [settingsForm.querySelector('[type=submit]')], async () => {
          const biz = {
            name: lireTexte('set-input-name'), ownerName: lireTexte('set-input-owner'),
            siren: lireTexte('set-input-siren'), address: lireTexte('set-input-address'),
            defaultDuration: document.getElementById('set-input-duration').valueAsNumber,
            defaultDeposit: document.getElementById('set-input-deposit').valueAsNumber,
          };
          if (!biz.name || !biz.ownerName || !biz.siren || !biz.address) { UI.toast('Remplis toutes les informations', 'error'); return; }
          let etat;
          try {
            etat = await Store.saveBusiness(biz);
          } catch (err) {
            console.error('Settings save error:', err);
            UI.toast(err.message === 'hors-ligne' ? 'Connexion Internet requise : rien n\'a été changé' : 'Enregistrement refusé : rien n\'a été changé', 'error', 5000);
            return;
          }
          closeSettings();
          if (etat === 'ok') UI.toast('Paramètres enregistrés', 'success');
          else UI.toast(MESSAGE_ATTENTE, 'warning', 8000);
        });
      });
    }

    // Change password
    const passwordForm = document.getElementById('change-password-form');
    const msg = document.getElementById('password-change-msg');
    function dire(texte, bon) {
      msg.textContent = (bon ? '✅ ' : '❌ ') + texte;
      msg.style.color = bon ? 'var(--success)' : 'var(--danger)';
      msg.classList.remove('hidden');
    }
    passwordForm.addEventListener('submit', e => {
      e.preventDefault();
      const current = document.getElementById('current-password').value;
      const newPwd  = document.getElementById('new-password').value;
      if (newPwd !== document.getElementById('confirm-password').value) { dire('Les mots de passe ne correspondent pas'); return; }
      if (newPwd.length < 6) { dire('Mot de passe trop court (min. 6 caractères)'); return; }
      uneSeuleFois('mot-de-passe', [passwordForm.querySelector('[type=submit]')], async () => {
        const raison = await Auth.changePassword(current, newPwd);
        if (raison) { dire(raison); return; }
        dire('Mot de passe modifié avec succès', true);
        passwordForm.reset();
      });
    });
  }

  return { init };
})();

// ══════════════════════════════════════════════════
// MAIN INIT
// ══════════════════════════════════════════════════
function initApp() {
  // ── Auth screen ──
  Auth.onAuthStateReady(isAuthenticated => {
    if (isAuthenticated) {
      document.getElementById('auth-screen').classList.add('hidden');
      showApp();
    } else if (appInitialized) {
      // Session fermée, ici ou dans un autre onglet : rien ne doit rester dans la page ni sur l'appareil
      Store.effacerCopies();
      location.reload();
    } else {
      document.getElementById('auth-screen').classList.remove('hidden');
      document.getElementById('app').classList.add('hidden');
    }
  });

  // L'adresse de connexion est mémorisée sur l'appareil (jamais dans le code)
  document.getElementById('email-input').value = Memoire.lire('nailbook_login_email') || '';

  // Password toggle
  document.getElementById('toggle-password').addEventListener('click', e => {
    const input = document.getElementById('password-input');
    const montrer = input.type === 'password';
    input.type = montrer ? 'text' : 'password';
    e.currentTarget.setAttribute('aria-label', montrer ? 'Masquer le mot de passe' : 'Afficher le mot de passe');
  });

  // Auth form submit
  const authForm  = document.getElementById('auth-form');
  const submitBtn = document.getElementById('auth-submit');
  const btnText   = document.getElementById('auth-submit-text');
  const err       = document.getElementById('auth-error');
  submitBtn.disabled = false;
  btnText.textContent = 'Accéder';
  authForm.addEventListener('submit', e => {
    e.preventDefault();
    uneSeuleFois('connexion', [submitBtn], async () => {
      const email = document.getElementById('email-input').value.trim();
      const pwd = document.getElementById('password-input');
      err.classList.add('hidden');
      btnText.textContent = '...';
      const res = await Auth.verify(email, pwd.value);
      btnText.textContent = 'Accéder';
      pwd.value = '';
      if (res.ok) { // l'application s'ouvre toute seule : voir onAuthStateReady
        Memoire.ecrire('nailbook_login_email', email);
        return;
      }
      err.textContent = res.locked ? '🔒 Trop de tentatives. Réessaie dans quelques minutes.'
        : res.unavailable ? 'Connexion impossible : vérifie ta connexion Internet.'
        : 'E-mail ou mot de passe incorrect';
      err.classList.remove('hidden');
      pwd.focus();
    });
  });

  // Logout buttons
  async function doLogout() {
    if (envoisEnAttente > 0 && !await UI.confirm('📡', 'Se déconnecter maintenant ?',
      'Des changements attendent encore Internet : ils seront perdus.', 'Me déconnecter', 'btn-danger')) return;
    envoisEnAttente = 0;
    Store.effacerCopies();
    await Auth.logout(); // la page se vide toute seule : voir onAuthStateReady
  }
  document.getElementById('logout-btn-desk').addEventListener('click', doLogout);
  document.getElementById('logout-btn-settings').addEventListener('click', doLogout);

  // FAB
  document.getElementById('fab-btn').addEventListener('click', () => {
    const cal = Calendar.getCurrentDate();
    AppointmentModal.open(null, cal.dayViewDate);
  });
}

let appInitialized = false;

// Les boutons marchent tout de suite ; les rendez-vous arrivent ensuite
function showApp() {
  if (appInitialized) return; // prevent double-init
  appInitialized = true;

  document.getElementById('app').classList.remove('hidden');

  // Init modules
  Router.init();
  Calendar.init();
  AppointmentModal.init();
  ClientsPage.init();
  StatsPage.init();
  SettingsPage.init();
  suivreConnexion();

  // Subscribe to data changes → refresh all views
  Store.subscribe(() => {
    Calendar.refresh();
    const currentPage = Router.getCurrent();
    if (currentPage === 'clients') ClientsPage.render();
    if (currentPage === 'stats')   StatsPage.render();
  });

  // Initial renders
  Calendar.render();
  Router.navigateTo('planning');

  // Raccourci « Nouveau RDV » de l'icône sur l'écran d'accueil
  const raccourci = () => {
    if (location.hash !== '#nouveau') return;
    history.replaceState(null, '', location.pathname);
    // Un formulaire déjà ouvert, peut-être à moitié rempli, n'est pas remplacé
    if (document.getElementById('appointment-modal').classList.contains('hidden')) AppointmentModal.open(null, dateTexte());
  };
  raccourci();
  window.addEventListener('hashchange', raccourci);

  // Register Service Worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(e => console.warn('Mode hors connexion indisponible', e));
  }

  // End-of-month invoice reminder
  checkMonthEndReminder();

  Store.init().then(() => {
    if (Store.businessCharge() && Store.needsBusinessInfo()) {
      UI.toast('Complète les informations de l\'entreprise dans Réglages, Modifier', 'warning', 8000);
    }
    rappelSauvegarde();
  }).catch(e => console.error('Chargement impossible', e));
}

// Bandeau en haut de la page : dit quand ce qui est affiché n'est pas complet
function suivreConnexion() {
  const bandeau = document.getElementById('etat-donnees');
  let etat = 'chargement';
  const montrer = () => {
    const texte = etat === 'refus' ? 'Tes rendez-vous ne peuvent pas être lus : l\'accès est refusé. Déconnecte-toi, puis reconnecte-toi.'
      : etat === 'hors-ligne' ? 'Pas d\'Internet : tes rendez-vous ne sont pas chargés. Ils reviendront avec le réseau.'
      : etat === 'chargement' ? 'Chargement de tes rendez-vous…'
      : !navigator.onLine ? 'Pas d\'Internet : tes changements partiront au retour du réseau. Garde l\'application ouverte.' : '';
    bandeau.textContent = texte;
    bandeau.classList.toggle('hidden', !texte);
  };
  Store.onEtat(nouveau => { etat = nouveau; montrer(); });
  window.addEventListener('online', montrer);
  window.addEventListener('offline', montrer);
}

// La base n'a pas de copie automatique : le fichier exporté est la seule sauvegarde
function rappelSauvegarde() {
  if (!Store.estCharge() || Store.getAll().length === 0) return;
  if (Date.now() < Number(Memoire.lire(CLE_RAPPEL_SAUVEGARDE) || 0)) return;
  Memoire.ecrire(CLE_RAPPEL_SAUVEGARDE, Date.now() + 7 * JOUR);
  UI.toast('Pense à faire une sauvegarde : Réglages, Exporter les données', 'warning', 8000);
}

function checkMonthEndReminder() {
  const now   = new Date();
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  if (now.getDate() === lastDay || now.getDate() === lastDay - 1) {
    const key = `nailbook_reminded_${now.getFullYear()}_${now.getMonth()}`;
    if (!Memoire.lire(key)) {
      setTimeout(() => {
        UI.toast('Fin du mois : n\'oublie pas ton livre des recettes', 'warning', 6000);
        Memoire.ecrire(key, '1');
      }, 2000);
    }
  }
}

// ─── YEARLY STATS ──────────────────────────────────────────
let currentYearlyYear = new Date().getFullYear();

function initYearlyStats() {
  document.getElementById('btn-yearly-stats').addEventListener('click', () => {
    // On open, reset to current year
    currentYearlyYear = new Date().getFullYear();
    renderYearlyStats();
    document.getElementById('yearly-stats-modal').classList.remove('hidden');
  });
  
  document.getElementById('close-yearly-stats-btn').addEventListener('click', () => {
    document.getElementById('yearly-stats-modal').classList.add('hidden');
  });

  document.getElementById('yearly-prev').addEventListener('click', () => {
    currentYearlyYear--;
    renderYearlyStats();
  });

  document.getElementById('yearly-next').addEventListener('click', () => {
    currentYearlyYear++;
    renderYearlyStats();
  });
}

function renderYearlyStats() {
  document.getElementById('yearly-label').textContent = currentYearlyYear;
  
  const mois       = Array.from({ length: 12 }, (_, m) => bilan(Store.getByMonth(currentYearlyYear, m), false));
  const monthlyCA  = mois.map(b => b.realise);
  const monthlyRDV = mois.map(b => b.nombre);
  const somme      = liste => liste.reduce((t, n) => t + n, 0);

  document.getElementById('yearly-total-ca').textContent = UI.formatCurrency(somme(monthlyCA));
  document.getElementById('yearly-total-rdv').textContent = somme(monthlyRDV);

  const chart = document.getElementById('yearly-chart');
  const labels = document.getElementById('yearly-chart-labels');
  chart.innerHTML = '';
  labels.innerHTML = '';

  const maxCA = Math.max(...monthlyCA, 1);
  const monthNames = ['Jan', 'Fév', 'Mar', 'Avr', 'Mai', 'Juin', 'Juil', 'Aoû', 'Sep', 'Oct', 'Nov', 'Déc'];

  for (let i = 0; i < 12; i++) {
    const heightPercent = (monthlyCA[i] / maxCA) * 100;
    
    const barWrapper = document.createElement('div');
    barWrapper.style.flex = '1';
    barWrapper.style.display = 'flex';
    barWrapper.style.flexDirection = 'column';
    barWrapper.style.justifyContent = 'flex-end';
    barWrapper.style.alignItems = 'center';
    barWrapper.style.height = '100%';
    
    const bar = document.createElement('div');
    bar.style.width = '70%';
    bar.style.height = `${Math.max(heightPercent, 2)}%`; // 2% minimum height for empty months
    bar.style.background = monthlyCA[i] > 0 ? 'var(--accent)' : 'var(--border-light)';
    bar.style.borderRadius = '4px 4px 0 0';
    bar.style.transition = 'height 0.3s ease';
    
    if (monthlyCA[i] > 0) {
      bar.title = `${monthNames[i]}: ${UI.formatCurrency(monthlyCA[i])} (${monthlyRDV[i]} RDV)`;
    }

    barWrapper.appendChild(bar);
    chart.appendChild(barWrapper);

    const label = document.createElement('div');
    label.style.flex = '1';
    label.style.textAlign = 'center';
    label.textContent = monthNames[i];
    labels.appendChild(label);
  }
}

// ─── LAUNCH ───────────────────────────────────────────────
// All definitions are ready — safe to call initApp now
initApp();
