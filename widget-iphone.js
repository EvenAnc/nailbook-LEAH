// NailBook widget iPhone
// Planning du jour sur l'ecran d'accueil, avec l'app gratuite Scriptable.
// Ce fichier est lu par le petit script que widget.html fait copier : une version mise en ligne ici
// arrive toute seule sur l'iPhone. Il ne contient aucun lien secret ni aucune donnee.
module.exports = async ({ lien, args, config, Script }) => {
const PRET = /^https:\/\/firestore\.googleapis\.com\//.test(lien || ""); // sans lien, le widget montre un exemple
const NAILBOOK = "https://evenanc.github.io/nailbook-LEAH/", ZONE = "Europe/Paris";

// ── Couleurs : une teinte pour le mode clair, une pour le mode sombre, le reste en découle ──
const duo = (jour, nuit) => Color.dynamic(new Color(jour), new Color(nuit));
const mix = (a, b, p) => "#" + [1, 3, 5].map(i => { const x = parseInt(a.slice(i, i + 2), 16), y = parseInt(b.slice(i, i + 2), 16); return Math.round(x + (y - x) * p).toString(16).padStart(2, "0"); }).join("");
const C = { fond: duo("#FFFFFF", "#1C1C1E"), encre: duo("#1C1C1E", "#FFFFFF"), doux: duo("#55555C", "#C4C4CA"), leger: duo("#66666E", "#A6A6AE"), piste: duo("#F1F1F4", "#2A2A2E"), trait: duo("#E1E1E6", "#38383D") };
// vif : le RDV en cours. pale : les RDV à venir.
const gamme = (jour, nuit) => ({ vif: duo(jour, nuit), surVif: duo("#FFFFFF", mix(nuit, "#000000", 0.72)), pale: duo(mix("#FFFFFF", jour, 0.16), mix("#1C1C1E", nuit, 0.23)), surPale: duo(mix(jour, "#000000", 0.28), mix(nuit, "#FFFFFF", 0.5)) });
const GAMMES = {
  Rose: gamme("#B0476A", "#F2A9C0"), Fuchsia: gamme("#C2187B", "#FF9AD0"), Rouge: gamme("#C0303A", "#FF9C9C"), Corail: gamme("#B8452C", "#FFA58F"),
  Orange: gamme("#B84A00", "#FFB07A"), "Doré": gamme("#8A6100", "#F2CC60"), Nude: gamme("#7A4E33", "#CFA285"), Vert: gamme("#3A7A22", "#A2DB88"),
  Menthe: gamme("#0A7B5B", "#74DDB4"), Turquoise: gamme("#075E69", "#62C6D6"), Ciel: gamme("#1B75B5", "#9FD8FF"), Bleu: gamme("#1D5FD1", "#86B6FF"),
  Indigo: gamme("#3D3FBE", "#8D92F2"), Violet: gamme("#7A48DA", "#CDB4FF"), Prune: gamme("#83308F", "#E39BEA"), Graphite: gamme("#3F4650", "#C3C9D2"),
};
const TEXTES = ["Nom", "Insta", "Heures"];

// ── Dates : un jour est un nombre entier, une heure un nombre de minutes, toujours à l'heure de Paris ──
const JOUR = 86400000;
const jourDe = texte => Date.UTC(+texte.slice(0, 4), +texte.slice(5, 7) - 1, +texte.slice(8, 10)) / JOUR;
const minutes = texte => +texte.slice(0, 2) * 60 + +texte.slice(3, 5);
const hm = m => Math.floor(m / 60) + "h" + String(m % 60).padStart(2, "0");
const duree = m => m < 60 ? m + " min" : Math.floor(m / 60) + "h" + (m % 60 ? String(m % 60).padStart(2, "0") : "");
const horloge = quand => {
  const p = {}, format = new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23" });
  for (const { type, value } of format.formatToParts(new Date(quand))) p[type] = +value;
  return { jour: Date.UTC(p.year, p.month - 1, p.day) / JOUR, t: p.hour * 60 + p.minute };
};
const enFrancais = (jour, options) => { const nom = new Intl.DateTimeFormat("fr-FR", { ...options, timeZone: "UTC" }).format(new Date(jour * JOUR)); return nom[0].toUpperCase() + nom.slice(1); };
const nomDuJour = (jour, aujourdhui) => jour === aujourdhui + 1 ? "Demain" : enFrancais(jour, jour < aujourdhui + 7 ? { weekday: "long" } : { day: "numeric", month: "short" });
// Le nom du jour regardé avec les flèches, du plus long au plus court.
const nomsDuJour = (jour, aujourdhui) => {
  const proche = { "-1": "Hier", 0: "Aujourd'hui", 1: "Demain" }[jour - aujourdhui], date = enFrancais(jour, { weekday: "long", day: "numeric" });
  if (jour === aujourdhui) return [proche, "Auj."];
  return proche ? [proche + ", " + date.toLowerCase(), proche] : [enFrancais(jour, { weekday: "long", day: "numeric", month: "long" }), date, enFrancais(jour, { weekday: "short", day: "numeric" }), enFrancais(jour, { day: "numeric", month: "numeric" })];
};

// ── Mémoire du widget, sur ce téléphone seulement : réglages et dernier planning lu ──
const fichiers = FileManager.local(), chemin = fichiers.joinPath(fichiers.libraryDirectory(), "nailbook-planning.json");
const lireMemoire = () => {
  const vide = { lien, vu: null, rdv: [], du: null, au: null, lu: 0, coupe: false }, base = { couleur: "Rose", texte: "Nom", menu: null, ...vide };
  try {
    const memoire = { ...base, ...JSON.parse(fichiers.readString(chemin)) };
    // Un nouveau lien repart d'un planning vide, mais garde les réglages.
    return memoire.lien === lien ? memoire : { ...memoire, ...vide };
  } catch { return base; }
};

// ── Lecture du planning partagé ──
const charger = async (memoire, maintenant) => {
  if (!PRET) return;
  try {
    const demande = new Request(lien);
    demande.timeoutInterval = 10;
    const reponse = await demande.loadJSON(), code = demande.response.statusCode;
    if (code === 403 || code === 404) { Object.assign(memoire, { rdv: [], coupe: true, lu: maintenant }); return; } // partage coupé : plus rien à montrer
    if (code !== 200) return;
    const { jour } = horloge(maintenant), parJour = {}, { rdv, du } = JSON.parse(reponse.fields.data.stringValue);
    memoire.rdv = rdv
      .filter(r => jourDe(r.jour) >= jour - 7 && jourDe(r.jour) < jour + 21 && (parJour[r.jour] = (parJour[r.jour] || 0) + 1) <= 16)
      .map(r => [r.jour, r.debut, r.fin, (r.nom || "").slice(0, 40), (r.insta || "").slice(0, 40)]);
    // Les flèches ne sortent pas des jours vraiment lus.
    Object.assign(memoire, { coupe: false, lu: maintenant, du: du ? jourDe(du) : jour, au: jour + 20 });
  } catch (e) { console.warn("Planning non lu : " + e); } // hors ligne : le dernier planning reste
};

const exemple = jour => [-1, 0, 1, 3].flatMap(n => [["10:00", "11:30", "Marie D.", "@marie.exemple"], ["13:00", "14:30", "Inès B.", "@ines.exemple"], ["15:00", "17:00", "Chloé R.", "@chloe.exemple"]]
  .map(([a, b, nom, insta]) => ({ jour: jour + n, a: minutes(a), b: minutes(b), nom, insta })));

// ── Ce qu'il faut dire maintenant ──
// Avec une famille, le plan suit le jour choisi avec les flèches dans ce widget. Sans, c'est le plan d'office.
const planDe = (memoire, maintenant, famille) => {
  const { jour: aujourdhui, t } = horloge(maintenant), { coupe, vu } = memoire;
  const tous = PRET ? memoire.rdv.map(([jour, debut, fin, nom, insta]) => { const a = minutes(debut); return { jour: jourDe(jour), a, b: Math.max(minutes(fin), a + 15), nom, insta }; }) : exemple(aujourdhui);
  const rdvDe = jour => tous.filter(r => r.jour === jour), finDe = liste => Math.max(0, ...liste.map(r => r.b));
  // D'office : aujourd'hui, puis le prochain jour de travail dès que la journée est finie. Un jour choisi reste 10 minutes.
  const ici = rdvDe(aujourdhui), office = ici.length && t < finDe(ici) ? aujourdhui : tous.find(r => r.jour > aujourdhui)?.jour ?? aujourdhui;
  const jour = famille && !coupe && vu?.famille === famille && maintenant < vu.jusqua ? vu.jour : office, choisi = jour !== office, direct = jour === aujourdhui;
  const rdv = rdvDe(jour), n = rdv.length, fin = finDe(rdv), encours = direct ? rdv.find(r => t >= r.a && t < r.b) : undefined, prochain = direct ? rdv.find(r => r.a > t) : undefined;
  let mots;
  if (coupe) mots = { etat: "Partage coupé", court: "Coupé", avant: "Planning", heure: "masqué", ligne: "Planning masqué" };
  else if (PRET && !memoire.lu) mots = { etat: "Hors ligne", avant: "Planning", heure: "non lu", ligne: "Planning non lu" };
  else if (encours) mots = { etat: "En rendez-vous", court: "En RDV", avant: "Jusqu'à", heure: hm(encours.b), apres: prochain ? "Ensuite à " + hm(prochain.a) : "Dernier du jour", ligne: "En RDV jusqu'à " + hm(encours.b) };
  else if (prochain) mots = { etat: "Libre", avant: "Prochain à", heure: hm(prochain.a), apres: "Jusqu'à " + hm(prochain.b), ligne: "Libre, RDV à " + hm(prochain.a) };
  else if (!n) mots = choisi ? { etat: "", avant: "Aucun RDV", heure: "Libre", gros: "Aucun RDV" } : { etat: "Libre", avant: "Rien de", heure: "prévu", ligne: "Aucun RDV prévu" };
  else if (direct) mots = { etat: "Journée finie", court: "Terminé", avant: "Fini à", heure: hm(fin), apres: n + " rendez-vous", ligne: "RDV finis à " + hm(fin) };
  else if (choisi) mots = { etat: "", avant: n + " RDV dès", heure: hm(rdv[0].a), gros: hm(rdv[0].a) + " à " + hm(fin), apres: n + " rendez-vous" };
  else mots = { ...(ici.length ? { etat: "Journée finie", court: "Terminé" } : { etat: "Libre aujourd'hui", court: "Libre" }), avant: nomDuJour(jour, aujourdhui) + " à", heure: hm(rdv[0].a), apres: n + " RDV, fini à " + hm(fin), ligne: nomDuJour(jour, aujourdhui) + " à " + hm(rdv[0].a) };
  // Les heures montrées : celles des RDV, 8 au moins.
  let de = n ? Math.floor(rdv[0].a / 60) : 9, a = n ? Math.ceil(fin / 60) : 18;
  while (a - de < 8) { if (de > 9 || a >= 24) de--; else a++; }
  const min = PRET ? Math.max(aujourdhui - 7, memoire.du ?? aujourdhui) : aujourdhui - 7, max = PRET ? Math.min(aujourdhui + 20, memoire.au ?? aujourdhui) : aujourdhui + 20;
  return { aujourdhui, t, jour, office, choisi, min, max, rdv, encours, prochain, direct, mots, fin, de: de * 60, a: a * 60, barre: direct && !coupe, va: vers => !coupe && vers >= min && vers <= max };
};

// La prochaine mise à jour demandée à iOS : toutes les 10 minutes pendant la journée, et à l'heure de chaque RDV.
// La journée finie, le jour suivant apparaît donc à l'heure de fin du dernier RDV.
const prochaineFois = ({ t, rdv, direct, fin }, maintenant, ...retours) => {
  const enJournee = direct && rdv.length && t >= rdv[0].a - 60 && t < fin, bornes = direct ? rdv.flatMap(r => [r.a, r.b]).filter(m => m > t).map(m => m - t) : [];
  const suivante = maintenant + Math.min(enJournee ? 10 : 60, 1440 - t, ...bornes) * 60000 + 1000;
  return new Date(Math.min(suivante, ...retours.filter(Boolean).map(r => r.jusqua + 1000)));
};

// ── Taille du widget : iOS ne la donne pas, elle dépend de l'écran ──
// Hauteur d'écran, puis petit (côté), moyen (largeur), grand (hauteur). Entre deux, la plus petite : ça tient toujours.
const TAILLES = [[0, 141, 292, 311], [667, 148, 321, 324], [736, 157, 348, 357], [780, 155, 329, 345], [844, 158, 338, 354], [896, 169, 360, 379], [926, 170, 364, 382]];
const tailleDe = famille => {
  const ecran = Device.screenSize(), [, petit, large, haut] = TAILLES.filter(l => l[0] <= Math.max(ecran.width, ecran.height)).pop();
  return { W: famille === "small" ? petit : large, H: famille === "small" || famille === "medium" ? petit : haut };
};

// ── Briques : chaque ligne a sa taille, et des espaces placent ce qu'elle contient ──
const ligne = (parent, w, h) => { const s = parent.addStack(); s.size = new Size(w, h); s.centerAlignContent(); return s; };
const colonne = (parent, w, h) => { const s = parent.addStack(); s.layoutVertically(); s.size = new Size(w, h); return s; };
const peint = (pile, couleur, rayon) => { pile.backgroundColor = couleur; pile.cornerRadius = rayon; return pile; };
const pave = (parent, w, h, couleur, rayon) => { const s = peint(ligne(parent, w, h), couleur, rayon); s.addSpacer(); return s; };
const dire = (parent, mots, police, couleur, reduit = 0.8) => { const x = parent.addText(String(mots)); x.font = police; x.textColor = couleur; x.lineLimit = 1; x.minimumScaleFactor = reduit; return x; };
const icone = (parent, nom, taille, couleur) => { const dessin = SFSymbol.named(nom); dessin.applyFont(Font.semiboldSystemFont(taille)); const i = parent.addImage(dessin.image); i.imageSize = new Size(taille, taille); i.tintColor = couleur; };
const bouton = (pile, nom, id) => { if (pile.setAction) pile.setAction(nom, { id }); return pile; };
const F = { titre: t => Font.boldSystemFont(t), fort: t => Font.semiboldSystemFont(t), moyen: t => Font.mediumSystemFont(t), simple: t => Font.systemFont(t) };
// em : la largeur d'un texte, pour une taille de 1. premier : le premier texte de la liste qui tient.
const em = s => [...String(s)].reduce((n, c) => n + (/[A-ZÀ-Þ@mw]/.test(c) ? 0.76 : /[0-9]/.test(c) ? 0.6 : /[ .,:;'iljtfr|-]/.test(c) ? 0.36 : 0.6), 0);
const premier = (liste, place, taille = 13) => liste.find(s => em(s) * taille <= place) || "";
const nomDe = (r, texte) => !r || texte === "Heures" ? "" : texte === "Insta" && r.insta || r.nom || "";
// Un nom n'est jamais coupé : le pseudo ou le nom, sinon le prénom, sinon les initiales.
const nomsDe = (r, texte) => { const complet = nomDe(r, texte), nom = complet && r.nom || ""; return [...new Set([complet, complet.replace(/^@/, ""), nom.split(" ")[0], nom.split(/[ -]+/).map(s => s[0]).join("")])].filter(Boolean); };

// Découpe une longueur en morceaux qui se suivent : blocs, creux, traits d'heure, et la barre de l'heure par-dessus.
const decoupe = (total, blocs, heure, traits = []) => {
  let morceaux = [], pos = 0;
  // Un RDV placé à l'intérieur d'un autre coupe celui-ci en deux : les deux se voient.
  const parts = blocs.reduce((liste, bloc) => [...liste.flatMap(p => p.de <= bloc.de && bloc.a < p.a ? [{ ...p, a: bloc.de - 2 }, { ...p, de: bloc.a + 2 }] : [p]), { de: bloc.de, a: bloc.a, bloc }], []).sort((x, y) => x.de - y.de);
  for (const { bloc, ...part } of parts) {
    const de = Math.max(pos, Math.round(part.de)), a = Math.min(total, Math.round(part.a));
    if (a - de < 2) continue;
    if (de > pos) morceaux.push({ de: pos, a: de });
    morceaux.push({ de, a, bloc });
    pos = a;
  }
  if (pos < total) morceaux.push({ de: pos, a: total });
  if (heure !== null) {
    const de = Math.min(Math.max(Math.round(heure) - 3, 0), total - 7), a = de + 7;
    morceaux = morceaux.flatMap(m => m.a <= de || m.de >= a ? [m] : [m.de < de ? { ...m, a: de } : null, m.de <= de ? { de, a, barre: true } : null, m.a > a ? { ...m, de: a } : null].filter(Boolean));
  }
  for (const y of traits.map(Math.round)) morceaux = morceaux.flatMap(m => m.bloc || m.barre || m.trait || y < m.de || y + 1 > m.a ? [m] : [{ de: m.de, a: y }, { de: y, a: y + 1, trait: true }, { de: y + 1, a: m.a }].filter(x => x.a > x.de));
  // Coupé en deux par la barre, un bloc garde ses mots dans son plus grand morceau.
  for (const m of morceaux) m.mots = !!m.bloc && !morceaux.some(x => x !== m && x.bloc === m.bloc && (x.a - x.de > m.a - m.de || x.a - x.de === m.a - m.de && x.de < m.de));
  return morceaux;
};

// ── Les réglages, ouverts par la roue : chaque iPhone garde les siens ──
const dessinerReglages = (page, famille, memoire, larg, haut) => {
  const K = GAMMES[memoire.couleur] ?? GAMMES.Rose, noms = Object.keys(GAMMES), petit = famille === "small", moyen = famille === "medium";
  const pastilles = (parCote, h) => {
    const w = Math.floor(larg / parCote), rond = Math.min(40, h - 4, w - 4);
    for (let i = 0; i < noms.length; i += parCote) {
      const rang = ligne(page, larg, h);
      rang.addSpacer();
      for (const nom of noms.slice(i, i + parCote)) {
        const g = GAMMES[nom], choisi = nom === memoire.couleur, zone = bouton(ligne(rang, w, h), nom + (choisi ? ", choisi" : ""), "couleur:" + nom);
        zone.addSpacer();
        if (choisi) {
          const anneau = ligne(zone, rond, rond);
          anneau.cornerRadius = rond / 2; anneau.borderColor = g.vif; anneau.borderWidth = 2;
          anneau.addSpacer();
          const coeur = pave(anneau, rond - 8, rond - 8, g.vif, (rond - 8) / 2);
          icone(coeur, "checkmark", 12, g.surVif);
          coeur.addSpacer();
          anneau.addSpacer();
        } else pave(zone, rond - 4, rond - 4, g.vif, (rond - 4) / 2);
        zone.addSpacer();
      }
      rang.addSpacer();
    }
  };
  // En petit, il n'y a que les couleurs : en toucher une la choisit et referme.
  if (petit) { pastilles(4, Math.floor(haut / 4)); return; }
  const segments = (parent, w, h) => {
    const cadre = peint(ligne(parent, w, h), C.trait, 11), cote = Math.floor((w - 4) / 3);
    cadre.addSpacer(2);
    for (const nom of TEXTES) {
      const choisi = nom === memoire.texte, s = ligne(cadre, cote, h - 4);
      if (choisi) peint(s, K.vif, 9);
      s.addSpacer(); dire(s, nom, F.fort(moyen ? 13 : 15), choisi ? K.surVif : C.encre); s.addSpacer();
      bouton(s, nom + (choisi ? ", choisi" : ""), "texte:" + nom);
    }
    cadre.addSpacer();
  };
  const fermer = parent => { const s = pave(parent, 32, 32, K.vif, 16); icone(s, "checkmark", 15, K.surVif); s.addSpacer(); bouton(s, "Fermer les réglages", "menu"); };
  if (moyen) {
    const tete = ligne(page, larg, 36), h = Math.min(46, Math.floor((haut - 36 - 6) / 2));
    segments(tete, larg - 48, 36);
    tete.addSpacer();
    fermer(tete);
    page.addSpacer();
    pastilles(8, h);
    return;
  }
  const tete = ligne(page, larg, 32), titre = (texte, valeur) => { const l = ligne(page, larg, 18); dire(l, texte, F.simple(13), C.doux); l.addSpacer(); if (valeur) dire(l, valeur, F.fort(13), C.encre); page.addSpacer(4); };
  dire(tete, "Réglages", F.fort(17), C.encre);
  tete.addSpacer();
  const relire = bouton(ligne(tete, 32, 32), "Actualiser", "actualiser");
  relire.addSpacer(); icone(relire, "arrow.clockwise", 16, C.doux); relire.addSpacer();
  tete.addSpacer(8);
  fermer(tete);
  page.addSpacer();
  titre("Couleur", memoire.couleur);
  pastilles(8, 42);
  page.addSpacer();
  titre("Sur les rendez-vous");
  segments(page, larg, 38);
  // Un aperçu montre le résultat.
  const bloc = Math.min(38, Math.floor((haut - 32 - 22 - 84 - 22 - 38 - 22 - 4 - 24) / 2));
  if (bloc < 22) return;
  page.addSpacer();
  titre("Aperçu");
  exemple(0).slice(1, 3).forEach((r, i) => {
    if (i) page.addSpacer(4);
    const nom = nomDe(r, memoire.texte), horaire = hm(r.a) + " à " + hm(r.b), encre = i ? K.surPale : K.surVif, s = peint(ligne(page, larg, bloc), i ? K.pale : K.vif, 8);
    s.addSpacer(12); dire(s, nom || horaire, F.fort(13), encre); s.addSpacer(); dire(s, nom ? horaire : duree(r.b - r.a), F.simple(13), encre); s.addSpacer(12);
  });
};

// ── Le planning ──
const dessinerPlanning = (page, famille, memoire, plan, maintenant, larg, haut) => {
  const petit = famille === "small", moyen = famille === "medium", grand = !petit && !moyen, K = GAMMES[memoire.couleur] ?? GAMMES.Rose, { t, jour, aujourdhui, rdv, encours, prochain, direct, choisi, mots, de, a } = plan;
  const fini = r => jour < aujourdhui || direct && r.b <= t, fondDe = r => r === encours ? K.vif : fini(r) ? C.trait : K.pale, encreDe = r => r === encours ? K.surVif : fini(r) ? C.doux : K.surPale;
  const place = (m, long) => (Math.min(Math.max(m, de), a) - de) / (a - de) * long, noms = r => petit ? [] : nomsDe(r, memoire.texte);
  const vieux = PRET && memoire.lu && maintenant - memoire.lu > 2 * 3600000 ? "Vu à " + hm(horloge(memoire.lu).t) : "", coin = petit ? "" : PRET ? vieux : "Exemple";

  // Les flèches changent de jour. Elles s'éteignent au bout des jours lus.
  const fleche = (parent, pas, w, h) => { const vers = jour + pas, s = ligne(parent, w, h); s.addSpacer(); icone(s, pas < 0 ? "chevron.left" : "chevron.right", 15, plan.va(vers) ? C.doux : C.trait); s.addSpacer(); if (plan.va(vers)) bouton(s, pas < 0 ? "Jour précédent" : "Jour suivant", "jour:" + vers); };

  // En-tête : l'état, puis l'heure qui compte. Avec les noms : qui est là, puis qui vient.
  const tete = ligne(page, larg, 32), apres = noms(prochain), libre = larg - 16 - (petit ? 34 : 34 + 64) - (coin ? coin.length * 7.5 + 8 : 0);
  if (choisi) {
    // Un autre jour : son nom, dans un bouton qui ramène au jour d'office.
    const possibles = nomsDuJour(jour, aujourdhui), nom = possibles.find(x => em(x) * 15 <= libre + 14 - 33) ?? possibles[possibles.length - 1], l = Math.min(libre + 14, Math.ceil(em(nom) * 15) + 33);
    const zone = bouton(ligne(tete, l, 32), nom + ", revenir au jour en cours", "retour"), pastille = peint(ligne(zone, l, 26), C.trait, 13);
    pastille.addSpacer(8); icone(pastille, "arrow.uturn.backward", 12, C.doux); pastille.addSpacer(4);
    dire(pastille, nom, F.fort(15), C.encre, 0.7);
    pastille.addSpacer();
  } else {
    pave(tete, 8, 8, encours ? K.vif : C.leger, 4);
    tete.addSpacer(8);
    dire(tete, premier([...(encours ? noms(encours).flatMap(n => ["En RDV avec " + n, "Avec " + n]) : moyen ? apres.map(n => "Libre avant " + n) : []), mots.etat], libre, 15) || mots.court || mots.etat, F.moyen(15), C.doux);
  }
  tete.addSpacer();
  if (coin) dire(tete, coin, F.simple(13), C.leger, 1);
  if (!petit) { fleche(tete, -1, 32, 32); fleche(tete, 1, 32, 32); }
  const roue = ligne(tete, 34, 32);
  roue.addSpacer(); icone(roue, "gearshape", 18, C.doux);
  bouton(roue, "Réglages", "menu");
  const texte = (contenu, police, couleur, h) => { const l = ligne(page, larg, h); dire(l, contenu, police, couleur, 0.7); l.addSpacer(); };
  const gros = petit ? mots.heure : mots.gros ?? mots.avant + " " + mots.heure, corpsTitre = [34, 28].find(s => gros.length * 0.56 * s <= larg) ?? 22, titre = F.titre(corpsTitre), hautTitre = Math.ceil(corpsTitre * 1.2);

  // La journée couchée : les RDV sur une piste, avec leur prénom s'il tient, et la barre à l'heure actuelle.
  const frise = (parent, long, h) => {
    const s = peint(ligne(parent, long, h), C.piste, 7);
    for (const m of decoupe(long, rdv.map(r => ({ r, de: place(r.a, long) + 1, a: Math.max(place(r.b, long) - 1, place(r.a, long) + 6) })), plan.barre ? place(t, long) : null)) {
      const w = m.a - m.de;
      if (m.barre) { s.addSpacer(2); pave(s, 3, h, C.encre, 1.5); s.addSpacer(2); }
      else if (m.bloc) {
        const p = pave(s, w, h, fondDe(m.bloc.r), 6), mot = m.mots ? premier(noms(m.bloc.r), w - 8) : "";
        if (mot) { dire(p, mot, F.fort(13), encreDe(m.bloc.r), 1); p.addSpacer(); }
      } else s.addSpacer(w);
    }
  };
  if (petit) {
    page.addSpacer();
    texte(mots.avant, F.simple(15), C.doux, 18);
    texte(gros, titre, C.encre, hautTitre);
    page.addSpacer();
    // Les flèches de chaque côté de la piste.
    const h = Math.min(30, haut - 32 - 18 - hautTitre), bas = ligne(page, larg, h);
    fleche(bas, -1, 28, h); bas.addSpacer(); frise(bas, larg - 64, 18); bas.addSpacer(); fleche(bas, 1, 28, h);
    return;
  }
  texte(gros, titre, C.encre, hautTitre);
  if (moyen) {
    page.addSpacer();
    frise(page, larg, haut < 120 ? 24 : 28);
    page.addSpacer(2);
    // Une heure sur deux sous la piste (sur quatre si la journée est longue), chacune centrée sur sa place.
    const saut = larg / (a - de) * 120 < 44 ? 240 : 120, l = ligne(page, larg, 16), pas = larg / ((a - de) / saut), n = Math.floor((a - de) / saut), juste = (a - de) % saut === 0;
    for (let i = 0; i <= n; i++) {
      const debut = i === 0, bout = i === n && juste, c = ligne(l, Math.floor(debut || bout ? pas / 2 : pas), 16);
      if (!debut) c.addSpacer();
      dire(c, (de + i * saut) / 60 + "h", F.simple(13), C.leger);
      if (!bout) c.addSpacer();
    }
    l.addSpacer();
    return;
  }
  const dessous = premier(apres.map(n => encours ? "Ensuite " + n + " à " + hm(prochain.a) : n + ", jusqu'à " + hm(prochain.b)), larg, 15) || mots.apres;
  if (dessous) texte(dessous, F.simple(15), C.doux, 20);
  page.addSpacer();

  // La journée debout, comme un calendrier : un bloc par RDV, haut comme sa durée.
  const long = haut - 32 - hautTitre - (dessous ? 20 : 0) - 8, gouttiere = 34, lb = larg - gouttiere, utile = long - 16, y = m => 8 + place(m, utile), heures = [], parMinute = utile / (a - de), saut = parMinute * 60 >= 34 ? 60 : parMinute * 120 >= 17 ? 120 : 240;
  for (let m = de; m <= a; m += saut) heures.push(m);
  const corps = ligne(page, larg, long), marge = colonne(corps, gouttiere, long), pile = colonne(corps, lb, long);
  let pos = 0;
  for (const m of heures) {
    const debut = Math.round(y(m)) - 8;
    if (debut > pos) marge.addSpacer(debut - pos);
    const l = ligne(marge, gouttiere, 16);
    dire(l, m / 60 + "h", F.simple(13), C.leger);
    l.addSpacer();
    pos = debut + 16;
  }
  marge.addSpacer();
  // Un RDV court prend un peu du creux qui le suit, pour garder ses mots.
  const blocs = rdv.map((r, i) => { const debut = y(r.a) + 1, max = rdv[i + 1] ? y(rdv[i + 1].a) - 1 : long; return { r, de: debut, a: Math.max(y(r.b) - 1, Math.min(debut + 20, max)) }; });
  for (const m of decoupe(long, blocs, plan.barre ? y(t) : null, heures.map(y))) {
    const h = m.a - m.de;
    if (m.barre) { const l = ligne(pile, lb, 7); pave(l, 7, 7, C.encre, 3.5); pave(l, lb - 7, 3, C.encre, 1.5); }
    else if (m.trait) pave(pile, lb, 1, C.trait, 0);
    else if (!m.bloc) pile.addSpacer(h);
    else {
      const { r } = m.bloc, s = peint(colonne(pile, lb, h), fondDe(r), Math.min(8, h / 2));
      if (m.mots && h >= 17) {
        const bord = Math.min(6, Math.floor((h - 16) / 2)), qui = premier(noms(r), lb - 118), horaire = hm(r.a) + " à " + hm(r.b);
        if (bord) s.addSpacer(bord);
        const l = ligne(s, lb, 16);
        l.addSpacer(10);
        const gauche = ligne(l, lb - 20 - (qui ? 98 : 44), 16);
        dire(gauche, qui || horaire, qui ? F.fort(13) : F.moyen(13), encreDe(r), 1);
        gauche.addSpacer();
        l.addSpacer();
        dire(l, qui ? horaire : duree(r.b - r.a), F.simple(13), encreDe(r), 1);
        l.addSpacer(10);
      }
      s.addSpacer();
    }
  }
};

// ── Écran verrouillé : quelques mots, jamais de nom, iOS choisit les couleurs ──
const dessinerVerrouille = (w, famille, { mots, encours, prochain, direct, jour, aujourdhui, rdv }) => {
  if (famille === "accessoryInline") { w.addText(mots.ligne); return; }
  const mot = (texte, police, reduit = 0.7) => { const x = w.addText(texte); x.font = police; x.lineLimit = 1; x.minimumScaleFactor = reduit; return x; };
  if (famille === "accessoryCircular") {
    w.addAccessoryWidgetBackground = true;
    const ailleurs = !direct && rdv.length; // la journée finie : le prochain jour de travail
    mot(encours ? "RDV" : ailleurs ? nomsDuJour(jour, aujourdhui)[jour === aujourdhui + 1 ? 1 : 2] : mots.court || mots.etat, F.simple(12)).centerAlignText();
    mot(encours || prochain || ailleurs ? mots.heure : "–", F.titre(16), 0.6).centerAlignText();
    return;
  }
  mot(mots.etat, F.fort(15));
  mot(mots.avant + " " + mots.heure, F.simple(15));
  if (mots.apres) mot(mots.apres, F.simple(15)).textOpacity = 0.7;
};

// ── Départ ──
const maintenant = Date.now(), famille = config.widgetFamily || "large", memoire = lireMemoire(), geste = args.widgetAction?.id || "";
if (geste === "menu") memoire.menu = memoire.menu?.famille === famille ? null : { famille, jusqua: maintenant + 120000 };
else if (geste && memoire.menu) memoire.menu.jusqua = maintenant + 120000;
if (geste.startsWith("couleur:") && GAMMES[geste.slice(8)]) { memoire.couleur = geste.slice(8); if (famille === "small") memoire.menu = null; }
if (geste.startsWith("texte:") && TEXTES.includes(geste.slice(6))) memoire.texte = geste.slice(6);
// Une flèche porte le jour où elle mène : ce qu'on voit est ce qui change, même si iOS a tardé à redessiner.
if (geste.startsWith("jour:")) {
  const vers = +geste.slice(5), { office, va } = planDe(memoire, maintenant);
  memoire.vu = Number.isInteger(vers) && vers !== office && va(vers) ? { famille, jour: vers, jusqua: maintenant + 600000 } : null;
}
if (geste === "retour" || memoire.vu && maintenant >= memoire.vu.jusqua) memoire.vu = null;
// Les réglages se referment seuls après 2 minutes, et ne s'ouvrent que dans le widget touché.
if (memoire.menu && maintenant >= memoire.menu.jusqua) memoire.menu = null;
// Un toucher répond tout de suite, avec le planning déjà lu, sauf s'il est vieux.
if (geste === "actualiser" || maintenant - memoire.lu > (geste ? 1800000 : 60000)) await charger(memoire, maintenant);
fichiers.writeString(chemin, JSON.stringify(memoire));

const plan = planDe(memoire, maintenant, famille), widget = new ListWidget(), menu = memoire.menu?.famille === famille ? memoire.menu : null;
widget.url = NAILBOOK;
widget.refreshAfterDate = prochaineFois(planDe(memoire, maintenant), maintenant, menu, memoire.vu);
if (famille.startsWith("accessory")) dessinerVerrouille(widget, famille, plan);
else {
  const { W, H } = tailleDe(famille), larg = W - (menu && famille === "small" ? 16 : 32), haut = H - 24;
  widget.backgroundColor = C.fond;
  widget.setPadding(menu ? 12 : 8, 0, menu ? 12 : 16, 0);
  const cadre = widget.addStack();
  cadre.addSpacer();
  const page = colonne(cadre, larg, haut);
  cadre.addSpacer();
  if (menu) dessinerReglages(page, famille, memoire, larg, haut);
  else dessinerPlanning(page, famille, memoire, plan, maintenant, larg, haut);
}
Script.setWidget(widget);
if (!config.runsInWidget && !config.discret) await widget.presentLarge();
Script.complete();
};
