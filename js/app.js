// ══════════════════════════════════════════════════
// NailBook — Application principale
// ══════════════════════════════════════════════════

'use strict';

// app.js is loaded dynamically after DOM is ready & CONFIG is already available
// initApp() is called at the very bottom of this file after all definitions.


// ══════════════════════════════════════════════════
// STORE — Couche données (Firebase + localStorage fallback)
// ══════════════════════════════════════════════════
const Store = (() => {
  let db = null;
  let appointments = [];
  let listeners = [];
  let useFirebase = false;

  // Clé localStorage
  const LS_KEY = 'nailbook_appointments';
  const LS_INVOICE_KEY = 'nailbook_invoice_counter';

  function subscribe(fn) { listeners.push(fn); }

  function notify() { listeners.forEach(fn => fn(appointments)); }

  function generateId() {
    return Date.now().toString(36) + Math.random().toString(36).substr(2, 9);
  }

  function getInvoiceCounter() {
    return parseInt(localStorage.getItem(LS_INVOICE_KEY) || '0', 10);
  }

  function incrementInvoiceCounter() {
    const n = getInvoiceCounter() + 1;
    localStorage.setItem(LS_INVOICE_KEY, n.toString());
    return n;
  }

  // ── Informations de l'entreprise ──
  // Source : Firestore (settings/business), lisible seulement une fois connectée.
  // localStorage n'en garde qu'une copie sur l'appareil, effacée à la déconnexion.
  const LS_BIZ_KEY = 'nailbook_biz_settings';
  const BIZ_FIELDS = ['name', 'ownerName', 'siren', 'address', 'defaultDuration', 'defaultDeposit'];

  function applyBusiness(biz) {
    if (!biz) return;
    BIZ_FIELDS.forEach(k => { if (biz[k] !== undefined) CONFIG.business[k] = biz[k]; });
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    set('set-val-name', CONFIG.business.name || '—');
    set('set-val-owner', CONFIG.business.ownerName || '—');
    set('set-val-siren', CONFIG.business.siren || '—');
    set('set-val-address', CONFIG.business.address || '—');
    const dur = CONFIG.business.defaultDuration || 90;
    set('set-val-duration', dur >= 60 ? Math.floor(dur/60) + 'h' + (dur%60||'00') : dur + ' min');
    const dep = CONFIG.business.defaultDeposit !== undefined ? CONFIG.business.defaultDeposit : 15;
    set('set-val-deposit', dep + ' €');
  }

  function lsBusiness() {
    try { return JSON.parse(localStorage.getItem(LS_BIZ_KEY)); } catch(e) { return null; }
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
        localStorage.setItem(LS_BIZ_KEY, JSON.stringify(snap.data()));
      } else if (local) {
        // Réglages saisis sur cet appareil avant la migration : on les envoie dans la base
        await m.setDoc(ref, local);
      }
    } catch (e) {
      console.warn('Chargement des informations entreprise impossible', e);
    }
  }

  async function saveBusiness(biz) {
    applyBusiness(biz);
    localStorage.setItem(LS_BIZ_KEY, JSON.stringify(biz));
    if (db) await window.__fbModules.setDoc(window.__fbModules.doc(db, 'settings', 'business'), biz);
  }

  function clearLocalBusiness() { localStorage.removeItem(LS_BIZ_KEY); }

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

  function buildPlanning() {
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
        if (shareClients) {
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

  async function startSharing() {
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

  // La copie est refaite avant le réglage : une fois l'interrupteur éteint, les noms n'y sont plus
  async function setShareClients(clientes) {
    const m = window.__fbModules;
    const before = shareClients;
    shareClients = clientes;
    try {
      await m.setDoc(m.doc(db, 'planning', shareCode), { data: buildPlanning() });
      await m.setDoc(m.doc(db, 'settings', 'widget'), { code: shareCode, clientes });
    } catch (e) {
      shareClients = before;
      throw e;
    }
  }

  async function stopSharing() {
    const m = window.__fbModules;
    const code = shareCode;
    await m.deleteDoc(m.doc(db, 'settings', 'widget')); // l'accès est coupé dès ici
    if (code) await m.deleteDoc(m.doc(db, 'planning', code));
  }

  function shareLink() {
    return shareCode && `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/(default)/documents/planning/${shareCode}`;
  }

  // Page d'installation du widget iPhone. Le code est après le # : il ne part pas au serveur du site.
  function installLink() {
    return shareCode && `widget.html#${shareCode}`;
  }

  function lsLoad() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      appointments = raw ? JSON.parse(raw) : [];
    } catch { appointments = []; }
    notify();
  }

  function lsSave() {
    localStorage.setItem(LS_KEY, JSON.stringify(appointments));
  }

  // ── Firebase operations ──
  let dbAppInstance = null;
  async function fbInit() {
    try {
      const m = window.__fbModules;
      if (!m || !CONFIG.firebase.apiKey) {
        return false;
      }
      // Éviter le double init (peut arriver si showApp() est appelé deux fois)
      let app;
      try {
        app = m.initializeApp(CONFIG.firebase);
      } catch(e) {
        app = m.initializeApp(CONFIG.firebase, 'nailbook-store');
      }
      dbAppInstance = app;
      db = m.getFirestore(app);

      // Real-time listener
      const q = m.query(m.collection(db, 'appointments'), m.orderBy('date', 'asc'));
      m.onSnapshot(q, snapshot => {
        appointments = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
        notify();
        if (!snapshot.metadata.fromCache) serverSeen = true;
        publishPlanning();
      });

      useFirebase = true;
      return true;
    } catch (e) {
      console.warn('Firebase init failed, using localStorage', e);
      return false;
    }
  }

  async function fbAdd(appt) {
    const m = window.__fbModules;
    const ref = await m.addDoc(m.collection(db, 'appointments'), appt);
    return ref.id;
  }

  async function fbUpdate(id, appt) {
    const m = window.__fbModules;
    await m.updateDoc(m.doc(db, 'appointments', id), appt);
  }

  async function fbDelete(id) {
    const m = window.__fbModules;
    await m.deleteDoc(m.doc(db, 'appointments', id));
  }

  // ── Public API ──
  return {
    subscribe,
    getAll: () => appointments,
    getInvoiceCounter,
    incrementInvoiceCounter,
    saveBusiness,
    clearLocalBusiness,
    needsBusinessInfo: () => !CONFIG.business.siren,
    canShare: () => !!db,
    onShareChange(fn) { shareListener = fn; fn(shareCode, shareClients); },
    startSharing,
    stopSharing,
    setShareClients,
    shareLink,
    installLink,

    async init() {
      const fbOk = await fbInit();
      if (!fbOk) lsLoad();
      await loadBusiness();
      if (fbOk) watchShare();
    },

    async add(appt) {
      appt.createdAt = new Date().toISOString();
      appt.updatedAt = new Date().toISOString();
      if (useFirebase) {
        await fbAdd(appt);
      } else {
        appt.id = generateId();
        appointments.push(appt);
        lsSave(); notify();
      }
    },

    async update(id, appt) {
      appt.updatedAt = new Date().toISOString();
      if (useFirebase) {
        await fbUpdate(id, appt);
      } else {
        const i = appointments.findIndex(a => a.id === id);
        if (i >= 0) { appointments[i] = { ...appointments[i], ...appt }; }
        lsSave(); notify();
      }
    },

    async delete(id) {
      if (useFirebase) {
        await fbDelete(id);
      } else {
        appointments = appointments.filter(a => a.id !== id);
        lsSave(); notify();
      }
    },

    export() {
      return JSON.stringify(appointments, null, 2);
    },

    import(json) {
      try {
        const data = JSON.parse(json);
        if (!Array.isArray(data)) throw new Error('Invalid format');
        appointments = data;
        lsSave(); notify();
        return true;
      } catch { return false; }
    },

    // Renvoie les RDV de `list` absents de la base (même date, heure, prénom, nom)
    findMissing(list) {
      const norm = s => (s || '').toString().trim().toLowerCase();
      const key  = a => [a.date, a.time, norm(a.clientFirstName), norm(a.clientLastName)].join('|');
      const existing = new Set(appointments.filter(a => !a.isPersonal).map(key));
      return list.filter(a => a && a.date && a.time && !a.isPersonal && !existing.has(key(a)));
    },

    // Ajoute une liste de RDV (fonctionne en mode Firebase et localStorage)
    async addMany(list) {
      const clients = this.getClients();
      for (const src of list) {
        const { id, ...appt } = src;
        // Reprend l'Instagram connu de la cliente s'il manque
        if (!appt.clientInstagram) {
          const c = clients.find(c => c.firstName === appt.clientFirstName && c.lastName === appt.clientLastName && c.instagram);
          if (c) appt.clientInstagram = c.instagram;
        }
        await this.add(appt);
      }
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

    getClients() {
      const map = new Map();
      appointments.forEach(a => {
        // Les événements personnels n'ont pas de cliente
        if (a.isPersonal) return;
        const key = `${a.clientFirstName}|${a.clientLastName}|${a.clientInstagram || ''}`;
        if (!map.has(key)) {
          map.set(key, {
            firstName: a.clientFirstName,
            lastName:  a.clientLastName,
            instagram: a.clientInstagram || '',
            appointments: [],
          });
        }
        map.get(key).appointments.push(a);
      });
      return Array.from(map.values()).sort((a, b) =>
        a.lastName.localeCompare(b.lastName, 'fr'));
    },
  };
})();

// ══════════════════════════════════════════════════
// AUTH MODULE
// ══════════════════════════════════════════════════
const Auth = (() => {
  const SESSION_KEY = 'nailbook_session';

  let fbAuthInstance = null;
  let fbAppInstance = null;

  function initFbAuth() {
    if (fbAuthInstance) return; // Déjà initialisé, on ne ré-init pas
    const m = window.__fbModules;
    if (!m || !CONFIG.firebase.apiKey) return;
    try {
      // Essayer de récupérer l'app existante, sinon en créer une
      try {
        fbAppInstance = m.initializeApp(CONFIG.firebase);
      } catch(e) {
        // L'app est peut-être déjà initialisée avec ce nom
        fbAppInstance = m.initializeApp(CONFIG.firebase, 'nailbook-auth');
      }
      fbAuthInstance = m.getAuth(fbAppInstance);
    } catch(e) {
      console.warn('Firebase auth init failed:', e);
    }
  }

  function onAuthStateReady(callback) {
    initFbAuth();
    if (fbAuthInstance) {
      window.__fbModules.onAuthStateChanged(fbAuthInstance, user => {
        if (user) {
          sessionStorage.setItem(SESSION_KEY, 'authenticated');
        } else {
          sessionStorage.removeItem(SESSION_KEY);
        }
        callback(!!user);
      });
    } else {
      // Sans Firebase, personne n'est connecté : aucune vérification dans la page
      callback(false);
    }
  }

  function login() {
    sessionStorage.setItem(SESSION_KEY, 'authenticated');
  }

  async function logout() {
    if (fbAuthInstance) {
      await window.__fbModules.signOut(fbAuthInstance);
    }
    sessionStorage.removeItem(SESSION_KEY);
  }

  // La vérification est faite par Firebase, côté serveur (qui bloque aussi les essais répétés)
  async function verify(email, pwd) {
    initFbAuth();
    if (!fbAuthInstance) return { ok: false, unavailable: true };
    try {
      await window.__fbModules.signInWithEmailAndPassword(fbAuthInstance, email, pwd);
      return { ok: true };
    } catch (err) {
      if (err.code === 'auth/too-many-requests') return { ok: false, locked: true };
      if (err.code === 'auth/network-request-failed') return { ok: false, unavailable: true };
      return { ok: false };
    }
  }

  async function changePassword(currentPwd, newPwd) {
    const m = window.__fbModules;
    const user = fbAuthInstance && fbAuthInstance.currentUser;
    if (!user) return false;
    try {
      await m.reauthenticateWithCredential(user, m.EmailAuthProvider.credential(user.email, currentPwd));
      await m.updatePassword(user, newPwd);
      return true;
    } catch (err) {
      return false;
    }
  }

  return { onAuthStateReady, login, logout, verify, changePassword };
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

  function confirm(icon, title, message, okLabel = 'Confirmer', okClass = 'btn-danger', cancelLabel = 'Annuler') {
    return new Promise(resolve => {
      const dialog = document.getElementById('confirm-dialog');
      document.getElementById('confirm-icon').textContent = icon;
      document.getElementById('confirm-title').textContent = title;
      document.getElementById('confirm-message').textContent = message;
      const okBtn = document.getElementById('confirm-ok');
      okBtn.textContent = okLabel;
      okBtn.className = `btn ${okClass}`;
      document.getElementById('confirm-cancel').textContent = cancelLabel;
      dialog.classList.remove('hidden');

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

    const today = new Date();
    const todayStr = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;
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
    const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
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

    cell.addEventListener('click', () => {
      selectedDate = dateStr;
      dayViewDate = new Date(dateStr + 'T00:00:00');
      switchView('day');
    });

    return cell;
  }

  function renderDayView() {
    const dateStr = `${dayViewDate.getFullYear()}-${String(dayViewDate.getMonth() + 1).padStart(2, '0')}-${String(dayViewDate.getDate()).padStart(2, '0')}`;
    const appts = Store.getByDate(dateStr).sort((a, b) => a.time.localeCompare(b.time));

    document.getElementById('day-view-title').textContent =
      UI.capitalize(dayViewDate.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }));

    const timeline = document.getElementById('timeline');
    timeline.innerHTML = '';
    timeline.style.position = 'relative';

    // Build timeline 8h-20h (background grid)
    for (let h = 8; h <= 20; h++) {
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

    // Calculate layout for overlapping appointments
    const placed = [];
    appts.forEach(appt => {
      const [h, m] = (appt.time || '09:00').split(':').map(Number);
      if (h < 8 || h > 20) return;
      const start = (h - 8) * 60 + m;
      const duration = appt.duration || 90;
      const end = start + duration;

      const overlaps = placed.filter(p => start < p.end && end > p.start);
      let col = 0;
      while (overlaps.some(p => p.col === col)) col++;

      placed.push({ start, end, col, appt });
    });

    placed.forEach(p => {
      const overlaps = placed.filter(o => p.start < o.end && p.end > o.start);
      const maxCol = overlaps.length ? Math.max(...overlaps.map(o => o.col)) : 0;
      
      const block = createApptBlock(p.appt);
      block.style.position = 'absolute';
      block.style.top = `${p.start}px`;
      block.style.height = `${p.end - p.start}px`;
      
      const totalCols = maxCol + 1;
      const width = 100 / totalCols;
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

    block.addEventListener('click', () => AppointmentModal.open(appt.id));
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
      dayViewDate: `${dayViewDate.getFullYear()}-${String(dayViewDate.getMonth() + 1).padStart(2, '0')}-${String(dayViewDate.getDate()).padStart(2, '0')}`,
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

  function init() {
    // Close
    document.getElementById('modal-close').addEventListener('click', close);
    document.getElementById('modal-cancel-btn').addEventListener('click', close);
    document.getElementById('appointment-modal').addEventListener('click', e => {
      if (e.target === e.currentTarget) close();
    });

    // Service chips
    document.querySelectorAll('.service-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.service-chip').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
      });
    });

    // Segment controls
    document.querySelectorAll('.segment-control').forEach(ctrl => {
      ctrl.querySelectorAll('.segment-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          ctrl.querySelectorAll('.segment-btn').forEach(b => b.classList.remove('segment-btn-active'));
          btn.classList.add('segment-btn-active');
          segments[ctrl.id] = btn.dataset.value;
        });
      });
    });

    // Tips toggle
    document.getElementById('appt-has-tips').addEventListener('change', e => {
      document.getElementById('tips-amount-group').classList.toggle('hidden', !e.target.checked);
    });

    // Durée mémorisée (en minutes) pour le décalage automatique en mode pro
    let lastKnownDuration = 90; // 1h30 par défaut

    function toMinutes(timeStr) {
      if (!timeStr) return null;
      const [h, m] = timeStr.split(':').map(Number);
      return h * 60 + m;
    }

    function minutesToTime(mins) {
      const h = Math.floor(mins / 60) % 24;
      const m = mins % 60;
      return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`;
    }

    function updateDurationDisplay() {
      const start = document.getElementById('appt-time').value;
      const end   = document.getElementById('appt-time-end').value;
      const el    = document.getElementById('appt-duration-text');
      if (!start || !end) { el.textContent = '—'; return; }
      const diff = toMinutes(end) - toMinutes(start);
      if (diff <= 0) { el.textContent = '⚠️ Heure de fin invalide'; return; }
      lastKnownDuration = diff; // mémorise la durée courante
      const h = Math.floor(diff / 60);
      const m = diff % 60;
      el.textContent = h > 0 ? (m > 0 ? `${h}h${String(m).padStart(2,'0')}` : `${h}h`) : `${m} min`;
    }

    // Heure de DÉBUT modifiée
    // → Mode pro : décale la fin pour conserver la durée
    // → Mode perso : les deux heures sont indépendantes, on recalcule juste l'affichage
    document.getElementById('appt-time').addEventListener('input', () => {
      const isPersonal = document.getElementById('appt-is-personal').checked;
      if (!isPersonal) {
        const start = document.getElementById('appt-time').value;
        if (start && lastKnownDuration > 0) {
          document.getElementById('appt-time-end').value = minutesToTime(toMinutes(start) + lastKnownDuration);
        }
      }
      updateDurationDisplay();
    });

    // Heure de FIN modifiée → recalcule et mémorise la nouvelle durée (dans les deux modes)
    document.getElementById('appt-time-end').addEventListener('input', updateDurationDisplay);
    // Compatibilité change (certains pickers mobiles n'émettent que change)
    document.getElementById('appt-time').addEventListener('change', () => {
      document.getElementById('appt-time').dispatchEvent(new Event('input'));
    });
    document.getElementById('appt-time-end').addEventListener('change', updateDurationDisplay);


    // Toggle événement personnel
    document.getElementById('appt-is-personal').addEventListener('change', e => {
      togglePersonalMode(e.target.checked);
    });

    // Autocomplete
    setupAutocomplete('appt-firstname', 'autocomplete-firstname', 'firstName');
    setupAutocomplete('appt-lastname',  'autocomplete-lastname',  'lastName');

    // Form submit
    document.getElementById('appointment-form').addEventListener('submit', async e => {
      e.preventDefault();
      await save();
    });

    document.getElementById('toggle-pdf-btn').addEventListener('click', togglePdfHidden);

    // Delete
    document.getElementById('delete-appt-btn').addEventListener('click', async () => {
      const ok = await UI.confirm('🗑️', 'Supprimer ce rendez-vous ?',
        'Cette action est irréversible. Le rendez-vous sera supprimé du calendrier et de la facture.', 'Supprimer', 'btn-danger');
      if (ok) {
        await Store.delete(currentId);
        close();
        UI.toast('Rendez-vous supprimé', 'success');
      }
    });
  }

  // Masque / réaffiche la prestation dans le PDF (le RDV reste dans l'app et dans le CA)
  async function togglePdfHidden() {
    const appt = Store.getAll().find(a => a.id === currentId);
    if (!appt) return;
    const hide = !appt.hiddenFromPdf;
    try {
      await Store.update(currentId, { hiddenFromPdf: hide });
      close();
      UI.toast(hide ? 'Prestation masquée du PDF' : 'Prestation réaffichée dans le PDF', 'success');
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
        item.addEventListener('click', () => {
          document.getElementById('appt-firstname').value = c.firstName;
          document.getElementById('appt-lastname').value  = c.lastName;
          if (c.instagram) {
            document.getElementById('appt-instagram').value = c.instagram.replace('@', '');
          }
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
    });
    segments[ctrlId] = value;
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
    const modal = document.getElementById('appointment-modal');
    const form  = document.getElementById('appointment-form');

    form.reset();
    document.getElementById('appt-id').value = '';
    document.getElementById('tips-amount-group').classList.add('hidden');
    document.getElementById('appt-duration-text').textContent = '—';
    document.getElementById('delete-appt-btn').style.display = 'none';
    document.getElementById('toggle-pdf-btn').style.display = 'none';
    document.querySelectorAll('.service-chip').forEach(b => b.classList.remove('active'));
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
      document.getElementById('save-appt-btn').textContent = 'Enregistrer';
      document.getElementById('appt-date').value = appt.date  || '';
      document.getElementById('appt-time').value = appt.time  || '';

      // Calcul de l'heure de fin : si timeEnd stocké, on l'utilise ; sinon on calcule depuis duration (rétro-compat.)
      if (appt.timeEnd) {
        document.getElementById('appt-time-end').value = appt.timeEnd;
      } else if (appt.time && appt.duration) {
        const [sh, sm] = appt.time.split(':').map(Number);
        const endMin = sh * 60 + sm + (appt.duration || 90);
        const eh = Math.floor(endMin / 60) % 24;
        const em = endMin % 60;
        document.getElementById('appt-time-end').value = `${String(eh).padStart(2,'0')}:${String(em).padStart(2,'0')}`;
      }
      // Déclencher la mise à jour de l'affichage de la durée
      document.getElementById('appt-time').dispatchEvent(new Event('input'));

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
        document.getElementById('appt-price').value        = appt.price || '';
        document.getElementById('appt-has-tips').checked   = !!appt.hasTips;
        document.getElementById('appt-tips-amount').value  = appt.tipsAmount || '';
        if (appt.hasTips) document.getElementById('tips-amount-group').classList.remove('hidden');

        const chip = document.querySelector(`.service-chip[data-value="${appt.serviceType}"]`);
        if (chip) chip.classList.add('active');

        setSegment('deposit-payment', appt.depositPayment || null);
        setSegment('appt-status',     appt.status || 'pending');
        setSegment('service-payment', appt.servicePayment || null);
      }

    } else {
      document.getElementById('modal-title').textContent = 'Nouveau rendez-vous';
      document.getElementById('save-appt-btn').textContent = 'Enregistrer';

      const d = new Date();
      const dateStr = prefillDate || `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      document.getElementById('appt-date').value = dateStr;
      document.getElementById('appt-time').value = DEFAULT_START_TIME;
      document.getElementById('appt-time-end').value = '11:30'; // 1h30 par défaut
      document.getElementById('appt-time').dispatchEvent(new Event('input')); // met à jour l'affichage durée
    }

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
  }

  async function save() {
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
      const price     = parseFloat(document.getElementById('appt-price').value);

      if (!firstName || !lastName) { UI.toast('Prénom et nom requis', 'error'); return; }

      const serviceChip = document.querySelector('.service-chip.active');
      if (!serviceChip) { UI.toast('Sélectionne un type de prestation', 'error'); return; }

      const hasTips    = document.getElementById('appt-has-tips').checked;
      const tipsAmount = hasTips ? parseFloat(document.getElementById('appt-tips-amount').value) || 0 : 0;
      const instagram  = document.getElementById('appt-instagram').value.trim();

      appt = {
        isPersonal:       false,
        clientFirstName:  firstName,
        clientLastName:   lastName,
        clientInstagram:  instagram ? '@' + instagram.replace('@', '') : '',
        serviceType:      serviceChip.dataset.value,
        price:            isNaN(price) ? 0 : price,
        date, time, timeEnd, duration,
        depositPayment:   segments['deposit-payment'],
        status:           segments['appt-status'] || 'pending',
        servicePayment:   segments['service-payment'],
        hasTips,
        tipsAmount,
      };
    }

    // Nouveau RDV resté sur l'heure proposée : on demande confirmation avant d'enregistrer.
    // « Modifier » ramène au formulaire, toujours rempli, sur l'heure de début.
    if (!currentId && !isPersonal && time === DEFAULT_START_TIME) {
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
      document.getElementById('save-appt-btn').textContent = '…';
      if (currentId) {
        await Store.update(currentId, appt);
        UI.toast(isPersonal ? 'Événement modifié 📌' : 'Rendez-vous modifié ✨', 'success');
      } else {
        await Store.add(appt);
        UI.toast(isPersonal ? 'Événement ajouté 📌' : 'Rendez-vous ajouté 💅', 'success');
      }
      close();
    } catch (e) {
      UI.toast('Erreur lors de la sauvegarde', 'error');
      document.getElementById('save-appt-btn').textContent = 'Enregistrer';
    }
  }

  return { init, open, close };
})();

// ══════════════════════════════════════════════════
// CLIENTS PAGE
// ══════════════════════════════════════════════════
const ClientsPage = (() => {
  function render(filter = '') {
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
      const total = appts.reduce((s, a) => s + (a.price || 0) + (a.tipsAmount || 0), 0);
      const lastVisit = appts.map(a => a.date).sort().reverse()[0];

      // Most frequent service
      const svcCount = {};
      appts.forEach(a => { svcCount[a.serviceType] = (svcCount[a.serviceType] || 0) + 1; });
      const topSvc = Object.entries(svcCount).sort((a, b) => b[1] - a[1])[0];
      const svcInfo = topSvc ? CONFIG.serviceColors[topSvc[0]] : null;

      const card = document.createElement('div');
      card.className = 'client-card';
      card.innerHTML = `
        <div class="client-avatar">${UI.esc(client.firstName[0].toUpperCase())}${UI.esc(client.lastName[0].toUpperCase())}</div>
        <div class="client-info">
          <div class="client-name">${UI.esc(client.firstName)} ${UI.esc(client.lastName)}</div>
          <div class="client-insta">${UI.esc(client.instagram || '—')}</div>
          ${svcInfo ? `<span class="service-badge" style="background:${svcInfo.bg};color:${svcInfo.color}">${svcInfo.emoji} ${svcInfo.label}</span>` : ''}
        </div>
        <div class="client-meta">
          <div class="client-total">${UI.formatCurrency(total)}</div>
          <div class="client-rdv-count">${appts.length} RDV</div>
          <div class="client-rdv-count">${lastVisit ? 'Dernière : ' + UI.formatDate(lastVisit, {day:'numeric',month:'short'}) : ''}</div>
        </div>
      `;
      card.addEventListener('click', () => openClientModal(client));
      list.appendChild(card);
    });
  }

  function openClientModal(client) {
    const appts = client.appointments.sort((a, b) => b.date.localeCompare(a.date));
    const total = appts.reduce((s, a) => s + (a.price || 0) + (a.tipsAmount || 0), 0);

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
            <div class="stat-value">${appts.length}</div>
            <div class="stat-label">Rendez-vous</div>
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
                  ${a.servicePayment ? ' · ' + CONFIG.paymentLabels[a.servicePayment] : ''}
                  ${a.hasTips ? ` · Tips: ${UI.formatCurrency(a.tipsAmount)}` : ''}
                </div>
              </div>
              <div class="appt-list-price">${UI.formatCurrency(a.price)}</div>
            </div>`;
        }).join('')}
      </div>
    `;
    body.querySelectorAll('.appt-list-item').forEach((item, i) => item.addEventListener('click', () => {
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
    document.getElementById('clients-search').addEventListener('input', e => {
      render(e.target.value);
    });
  }

  return { init, render };
})();

// ══════════════════════════════════════════════════
// PAIEMENTS — Répartition réelle par moyen de paiement
// ══════════════════════════════════════════════════
// wero / especes = montants réellement renseignés ; other = non réglé ou non renseigné
function splitPayments(appts, withTips) {
  const res = { ca: 0, tips: 0, wero: 0, especes: 0, other: 0 };
  appts.forEach(a => {
    const price   = a.price || 0;
    const tipsAmt = a.tipsAmount || 0;
    res.ca   += price;
    res.tips += tipsAmt;

    const hasDeposit = a.depositPayment === 'wero' || a.depositPayment === 'especes';
    const depAmt  = hasDeposit ? Math.min(price, CONFIG.business.defaultDeposit || 15) : 0;
    const restAmt = price - depAmt + (withTips ? tipsAmt : 0);

    if (hasDeposit) res[a.depositPayment] += depAmt;
    if (a.servicePayment === 'wero' || a.servicePayment === 'especes') res[a.servicePayment] += restAmt;
    else res.other += restAmt;
  });
  return res;
}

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
    document.getElementById('unhide-all-btn').addEventListener('click', async () => {
      const hidden = Store.getByMonth(year, month).filter(a => a.hiddenFromPdf);
      const pl = hidden.length > 1 ? 's' : '';
      try {
        for (const a of hidden) await Store.update(a.id, { hiddenFromPdf: false });
        UI.toast(`${hidden.length} prestation${pl} réaffichée${pl} dans le PDF`, 'success');
      } catch (e) {
        UI.toast('Erreur lors de la sauvegarde', 'error');
      }
    });

    document.getElementById('download-invoice-btn').addEventListener('click', () => {
      Invoice.generate(year, month);
    });

    initYearlyStats();
  }

  function render() {
    const label = UI.capitalize(UI.getMonthName(year, month));
    document.getElementById('stats-month-label').textContent = label;
    document.getElementById('invoice-month-label').textContent = label;

    const appts  = Store.getByMonth(year, month);
    // Les événements personnels n'entrent pas dans les stats financières
    const done   = appts.filter(a => a.status !== 'cancelled' && !a.isPersonal);
    const pay  = splitPayments(done, true);
    const ca   = pay.ca;
    const tips = pay.tips;

    // Vue PDF : mêmes prestations, sans celles masquées du PDF
    const pdfDone    = done.filter(a => !a.hiddenFromPdf);
    const pdfPay     = splitPayments(pdfDone, true);
    const hiddenList = appts.filter(a => a.hiddenFromPdf && !a.isPersonal);
    const hiddenDone = done.length - pdfDone.length;

    document.getElementById('stat-ca-pdf').textContent = UI.formatCurrency(pdfPay.ca);
    document.getElementById('stat-ca-pdf-note').textContent =
      hiddenDone > 0 ? `${hiddenDone} masquée${hiddenDone > 1 ? 's' : ''}` : '';
    const unhideBtn = document.getElementById('unhide-all-btn');
    unhideBtn.classList.toggle('hidden', hiddenList.length === 0);
    unhideBtn.textContent = `Tout réafficher (${hiddenList.length})`;

    const shown     = payMode === 'pdf' ? pdfPay : pay;
    const totalAmt  = shown.ca + shown.tips;
    const weroPct   = totalAmt ? Math.round((shown.wero / totalAmt) * 100) : 0;
    const especePct = totalAmt ? Math.round((shown.especes / totalAmt) * 100) : 0;
    const otherPct  = totalAmt ? Math.max(0, 100 - weroPct - especePct) : 0;

    document.getElementById('stat-ca').textContent   = UI.formatCurrency(ca);
    document.getElementById('stat-rdv').textContent  = done.length;
    document.getElementById('stat-tips').textContent = UI.formatCurrency(tips);
    document.getElementById('stat-wero').textContent = `${especePct}% / ${weroPct}%`;
    document.getElementById('stat-pay-other').textContent = otherPct > 0 ? ` · ${otherPct}% non renseigné` : '';
    document.getElementById('stats-bar-especes').style.width = `${especePct}%`;
    document.getElementById('stats-bar-wero').style.width = `${weroPct}%`;

    // Trend (vs prev month)
    const prevM = month === 0 ? 11 : month - 1;
    const prevY = month === 0 ? year - 1 : year;
    const prevAppts = Store.getByMonth(prevY, prevM).filter(a => a.status !== 'cancelled' && !a.isPersonal);
    const prevCa    = prevAppts.reduce((s, a) => s + (a.price || 0), 0);

    if (prevCa > 0) {
      const diff = ((ca - prevCa) / prevCa * 100).toFixed(0);
      const isUp = ca >= prevCa;
      document.getElementById('stat-ca-trend').innerHTML =
        `<span class="trend-${isUp ? 'up' : 'down'}">${isUp ? '↑' : '↓'} ${Math.abs(diff)}% vs mois précédent</span>`;
      document.getElementById('stat-rdv-trend').innerHTML =
        `<span class="trend-${done.length >= prevAppts.length ? 'up' : 'down'}">${done.length >= prevAppts.length ? '↑' : '↓'} vs ${prevAppts.length} RDV</span>`;
    } else {
      document.getElementById('stat-ca-trend').innerHTML = '';
      document.getElementById('stat-rdv-trend').innerHTML = '';
    }

    renderList();
  }

  function renderList() {
    const list  = document.getElementById('stats-appointments-list');
    let appts   = Store.getByMonth(year, month).filter(a => !a.isPersonal);

    if (filter === 'confirmed') appts = appts.filter(a => a.status !== 'cancelled');
    if (filter === 'cancelled') appts = appts.filter(a => a.status === 'cancelled');
    // Filtres par moyen de paiement de la prestation (hors annulés)
    if (filter === 'especes' || filter === 'wero') {
      appts = appts.filter(a => a.status !== 'cancelled' && a.servicePayment === filter);
    }
    if (filter === 'hidden') appts = appts.filter(a => a.hiddenFromPdf);
    if (filter === 'unpaid') {
      appts = appts.filter(a => a.status !== 'cancelled' && a.servicePayment !== 'wero' && a.servicePayment !== 'especes');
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
            ${a.servicePayment ? ' · ' + CONFIG.paymentLabels[a.servicePayment] : ''}
            ${a.hasTips ? ` · Tips +${UI.formatCurrency(a.tipsAmount)}` : ''}
          </div>
        </div>
        <div class="appt-list-price">${a.hasTips ? '✨ ' : ''}${UI.formatCurrency((a.price || 0) + (a.tipsAmount || 0))}</div>
      `;
      item.addEventListener('click', () => AppointmentModal.open(a.id));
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
    const appts = Store.getByMonth(year, month);
    // Les événements personnels ne sont pas des recettes : jamais dans le PDF
    const real  = appts.filter(a => a.status !== 'cancelled' && !a.isPersonal);
    const done  = real.filter(a => !a.hiddenFromPdf)
                       .sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));

    if (done.length === 0) {
      UI.toast('Aucune prestation ce mois à facturer', 'warning');
      return;
    }
    // Un PDF auquel il manque des prestations est un extrait, pas le livre complet
    const hiddenCount = real.length - done.length;
    const isExtract   = hiddenCount > 0;

    const monthName   = UI.capitalize(new Date(year, month, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }));
    const issueDate   = new Date(year, month + 1, 0); // last day of month
    const issueDateFr = issueDate.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
    const counter     = Store.incrementInvoiceCounter();
    const invoiceNum  = `${year}-${String(month + 1).padStart(2, '0')}-${String(counter).padStart(3, '0')}`;

    // On n'inclut que le montant des prestations (hors tips) dans le PDF
    const pay   = splitPayments(done, false);
    const ca    = pay.ca;
    const wero  = pay.wero;
    const cash  = pay.especes;
    const other = pay.other;
    const total = ca;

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
        { text: 'Montant',   style: 'tableHeader' },
      ],
      ...done.map((a, i) => {
        const svc = CONFIG.serviceColors[a.serviceType];
        const date = new Date(a.date + 'T00:00:00').toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' });
        const fillColor = i % 2 === 0 ? COLORS.white : COLORS.lightGray;
        return [
          { text: date,                          fillColor, fontSize: 9 },
          { text: a.time ? a.time.replace(':', 'h') : '', fillColor, fontSize: 9 },
          { text: a.clientFirstName || '',       fillColor, fontSize: 9 },
          { text: a.clientLastName  || '',       fillColor, fontSize: 9 },
          { text: svc ? svc.label : a.serviceType, fillColor, fontSize: 9 },
          { text: CONFIG.paymentLabels[a.servicePayment] || '—', fillColor, fontSize: 9 },
          { text: Number(a.price || 0).toFixed(2) + ' €', fillColor, fontSize: 9, alignment: 'right', bold: true },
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
                { text: `Période : ${monthName}`, style: 'invoiceMeta' },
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
            widths: [40, 35, 70, 70, 95, 55, 50],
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
                    { text: 'Total des prestations HT', style: 'summaryLabel' },
                    { text: ca.toFixed(2) + ' €', style: 'summaryValue' },
                  ],
                  [
                    { text: 'Paiements Wero', style: 'summaryLabel' },
                    { text: wero.toFixed(2) + ' €', style: 'summaryLabel' },
                  ],
                  [
                    { text: 'Paiements Espèces', style: 'summaryLabel' },
                    { text: cash.toFixed(2) + ' €', style: 'summaryLabel' },
                  ],
                  ...(other > 0 ? [[
                    { text: 'Non réglé / non renseigné', style: 'summaryLabel' },
                    { text: other.toFixed(2) + ' €', style: 'summaryLabel' },
                  ]] : []),
                  [
                    { text: 'Nombre de prestations', style: 'summaryLabel' },
                    { text: done.length.toString(), style: 'summaryLabel' },
                  ],
                  [
                    { text: 'TOTAL RECETTES (TTC)', bold: true, fontSize: 11, color: COLORS.dark, fillColor: COLORS.lightGray },
                    { text: total.toFixed(2) + ' €', bold: true, fontSize: 11, color: COLORS.primary, fillColor: COLORS.lightGray, alignment: 'right' },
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
      UI.toast('Facture ouverte dans un nouvel onglet 📄', 'success');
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
const SettingsPage = (() => {
  function init() {
    // Export
    document.getElementById('export-data-btn').addEventListener('click', () => {
      const data   = Store.export();
      const blob   = new Blob([data], { type: 'application/json' });
      const url    = URL.createObjectURL(blob);
      const a      = document.createElement('a');
      const d = new Date();
      const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      a.href       = url;
      a.download   = `nailbook_backup_${date}.json`;
      a.click();
      URL.revokeObjectURL(url);
      UI.toast('Données exportées', 'success');
    });

    // Import
    document.getElementById('import-data-btn').addEventListener('click', () => {
      document.getElementById('import-file-input').click();
    });
    document.getElementById('import-file-input').addEventListener('change', async e => {
      const file = e.target.files[0];
      if (!file) return;
      const ok = await UI.confirm('📥', 'Importer des données ?',
        'Attention : cela remplacera toutes les données actuelles.', 'Importer', 'btn-primary');
      if (!ok) return;
      const text = await file.text();
      const success = Store.import(text);
      if (success) UI.toast('Données importées', 'success');
      else UI.toast('Format de fichier invalide', 'error');
      e.target.value = '';
    });

    // Restauration : ajoute uniquement les RDV du fichier qui manquent dans la base
    document.getElementById('restore-data-btn').addEventListener('click', () => {
      document.getElementById('restore-file-input').click();
    });
    document.getElementById('restore-file-input').addEventListener('change', async e => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      let list;
      try {
        list = JSON.parse(await file.text());
        if (!Array.isArray(list)) throw new Error('Invalid format');
      } catch {
        UI.toast('Format de fichier invalide', 'error');
        return;
      }
      const missing = Store.findMissing(list);
      if (missing.length === 0) {
        UI.toast('Aucun rendez-vous manquant : rien à restaurer', 'success');
        return;
      }
      const preview = missing.slice(0, 12).map(a =>
        `${a.date.slice(8)}/${a.date.slice(5, 7)} ${a.clientFirstName} ${a.clientLastName}`).join(', ');
      const ok = await UI.confirm('♻️', `Restaurer ${missing.length} rendez-vous ?`,
        `${preview}${missing.length > 12 ? '…' : ''}. Les rendez-vous déjà présents ne sont pas modifiés.`,
        'Restaurer', 'btn-primary');
      if (!ok) return;
      try {
        await Store.addMany(missing);
        UI.toast(`${missing.length} rendez-vous restaurés`, 'success');
      } catch (err) {
        console.error('Restore error:', err);
        UI.toast('Erreur pendant la restauration', 'error');
      }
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
          await apply(on);
          UI.toast(on ? doneOn : doneOff, 'success');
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
    shareIphone.addEventListener('click', () => { location.href = Store.installLink(); });
    shareCopy.addEventListener('click', async () => {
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
        document.getElementById('set-input-duration').value = CONFIG.business.defaultDuration || 90;
        document.getElementById('set-input-deposit').value = CONFIG.business.defaultDeposit || 15;
        settingsModal.classList.remove('hidden');
      });

      const closeSettings = () => settingsModal.classList.add('hidden');
      document.getElementById('settings-modal-close').addEventListener('click', closeSettings);
      document.getElementById('settings-modal-cancel').addEventListener('click', closeSettings);

      document.getElementById('settings-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = document.getElementById('set-input-name').value;
        const owner = document.getElementById('set-input-owner').value;
        const siren = document.getElementById('set-input-siren').value;
        const address = document.getElementById('set-input-address').value;
        const duration = parseInt(document.getElementById('set-input-duration').value, 10);
        const deposit = parseFloat(document.getElementById('set-input-deposit').value);

        try {
          await Store.saveBusiness({
            name, ownerName: owner, siren, address, defaultDuration: duration, defaultDeposit: deposit
          });
        } catch (err) {
          console.error('Settings save error:', err);
          UI.toast('Erreur pendant l\'enregistrement', 'error');
          return;
        }

        closeSettings();
        UI.toast('Paramètres enregistrés', 'success');
      });
    }

    // Change password
    document.getElementById('change-password-form').addEventListener('submit', async e => {
      e.preventDefault();
      const current  = document.getElementById('current-password').value;
      const newPwd   = document.getElementById('new-password').value;
      const confirm2 = document.getElementById('confirm-password').value;
      const msg      = document.getElementById('password-change-msg');

      if (newPwd !== confirm2) {
        msg.textContent = '❌ Les mots de passe ne correspondent pas';
        msg.style.color = 'var(--danger)';
        msg.classList.remove('hidden');
        return;
      }
      if (newPwd.length < 6) {
        msg.textContent = '❌ Mot de passe trop court (min. 6 caractères)';
        msg.style.color = 'var(--danger)';
        msg.classList.remove('hidden');
        return;
      }

      const ok = await Auth.changePassword(current, newPwd);
      if (ok) {
        msg.textContent = '✅ Mot de passe modifié avec succès';
        msg.style.color = 'var(--success)';
        msg.classList.remove('hidden');
        e.target.reset();
        setTimeout(() => msg.classList.add('hidden'), 3000);
      } else {
        msg.textContent = '❌ Mot de passe actuel incorrect';
        msg.style.color = 'var(--danger)';
        msg.classList.remove('hidden');
      }
    });
  }

  return { init };
})();

// ══════════════════════════════════════════════════
// MAIN INIT
// ══════════════════════════════════════════════════
async function initApp() {
  // ── Auth screen ──
  Auth.onAuthStateReady(async (isAuthenticated) => {
    if (!isAuthenticated) {
      document.getElementById('auth-screen').classList.remove('hidden');
      document.getElementById('app').classList.add('hidden');
    } else {
      document.getElementById('auth-screen').classList.add('hidden');
      await showApp();
    }
  });

  // L'adresse de connexion est mémorisée sur l'appareil (jamais dans le code)
  document.getElementById('email-input').value = localStorage.getItem('nailbook_login_email') || '';

  // Password toggle
  document.getElementById('toggle-password').addEventListener('click', () => {
    const input = document.getElementById('password-input');
    input.type = input.type === 'password' ? 'text' : 'password';
  });

  // Auth form submit
  document.getElementById('auth-form').addEventListener('submit', async e => {
    e.preventDefault();
    const submitBtn = e.target.querySelector('[type=submit]');
    
    const err = document.getElementById('auth-error');
    submitBtn.textContent = '...';
    submitBtn.disabled = true;
    const email = document.getElementById('email-input').value.trim();
    const pwd = document.getElementById('password-input').value;
    const res = await Auth.verify(email, pwd);
    submitBtn.textContent = 'Accéder';
    submitBtn.disabled = false;

    if (res.locked) {
      err.textContent = '🔒 Trop de tentatives. Réessaie dans quelques minutes.';
      err.classList.remove('hidden');
      return;
    }
    if (res.unavailable) {
      err.textContent = 'Connexion impossible : vérifie ta connexion Internet.';
      err.classList.remove('hidden');
      return;
    }

    if (res.ok) {
      Auth.login();
      localStorage.setItem('nailbook_login_email', email);
      const screen = document.getElementById('auth-screen');
      screen.style.transition = 'opacity .3s ease';
      screen.style.opacity = '0';
      setTimeout(async () => {
        screen.classList.add('hidden');
        screen.style.opacity = '';
        screen.style.transition = '';
        await showApp();
      }, 300);
    } else {
      err.textContent = 'E-mail ou mot de passe incorrect';
      err.classList.remove('hidden');
      document.getElementById('password-input').value = '';
      document.getElementById('password-input').focus();
    }
  });

  // Logout buttons
  async function doLogout() {
    await Auth.logout();
    Store.clearLocalBusiness();
    location.reload(); // vide la mémoire de la page : plus aucun RDV ni lien de partage après la déconnexion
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

async function showApp() {
  if (appInitialized) return; // prevent double-init
  appInitialized = true;

  document.getElementById('app').classList.remove('hidden');

  // Init store
  await Store.init();

  // Init modules
  Router.init();
  Calendar.init();
  AppointmentModal.init();
  ClientsPage.init();
  StatsPage.init();
  SettingsPage.init();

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

  // Register Service Worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // End-of-month invoice reminder
  checkMonthEndReminder();

  if (Store.needsBusinessInfo()) {
    UI.toast('Complète les informations de l\'entreprise dans Réglages → Modifier', 'warning', 8000);
  }
}

function checkMonthEndReminder() {
  const now   = new Date();
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  if (now.getDate() === lastDay || now.getDate() === lastDay - 1) {
    const key = `nailbook_reminded_${now.getFullYear()}_${now.getMonth()}`;
    if (!localStorage.getItem(key)) {
      setTimeout(() => {
        UI.toast('📄 Fin du mois — N\'oublie pas de télécharger ta facture !', 'warning', 6000);
        localStorage.setItem(key, '1');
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
  
  const allAppts = Store.getAll();
  let totalCA = 0;
  let totalRDV = 0;
  
  const monthlyCA = Array(12).fill(0);
  const monthlyRDV = Array(12).fill(0);
  
  allAppts.forEach(a => {
    if (!a.date || !a.date.startsWith(currentYearlyYear.toString()) || a.status === 'cancelled') return;
    const m = parseInt(a.date.split('-')[1], 10) - 1;
    if (m >= 0 && m <= 11) {
      const ca = (a.price || 0) + (a.tipsAmount || 0);
      monthlyCA[m] += ca;
      monthlyRDV[m]++;
      totalCA += ca;
      totalRDV++;
    }
  });

  document.getElementById('yearly-total-ca').textContent = UI.formatCurrency(totalCA);
  document.getElementById('yearly-total-rdv').textContent = totalRDV;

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
