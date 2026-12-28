// ══════════════════════════════════════════════════
// NailBook — Installation du widget iPhone
// Le code de partage est après le # de l'adresse : il n'est jamais envoyé au serveur du site.
// ══════════════════════════════════════════════════
(() => {
  const $ = id => document.getElementById(id);
  const code = location.hash.slice(1);
  const valide = /^[0-9a-f]{32}$/.test(code);
  const lien = `https://firestore.googleapis.com/v1/projects/${CONFIG.firebase.projectId}/databases/(default)/documents/planning/${code}`;
  const source = new URL('widget-iphone.js', location.href.split('#')[0]).href;

  // Le petit script collé dans Scriptable. Il ne change plus : c'est lui qui va chercher
  // la dernière version du widget (widget-iphone.js) sur NailBook, et garde l'ancienne si la nouvelle échoue.
  const script = () => `// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: pink; icon-glyph: calendar-alt;

// Widget NailBook. Il se met à jour tout seul, il n'y a rien à modifier ici.
// Le lien ci-dessous donne accès au planning : ne pas l'envoyer.
const lien = ${JSON.stringify(lien)};
const source = ${JSON.stringify(source)};

const fichiers = FileManager.local();
const dossier = fichiers.joinPath(fichiers.documentsDirectory(), "NailBook");
const actuel = fichiers.joinPath(dossier, "widget.js"), nouveau = fichiers.joinPath(dossier, "nouveau.js");
if (!fichiers.fileExists(dossier)) fichiers.createDirectory(dossier, true);
const lancer = chemin => importModule(chemin)({ lien, args, config, Script });

const installe = fichiers.fileExists(actuel);
let essai = false;
if (!installe || !args.widgetAction && (!config.runsInWidget || Date.now() - fichiers.modificationDate(actuel) > 6 * 3600000)) {
  try {
    const demande = new Request(source);
    demande.timeoutInterval = 10;
    const code = await demande.loadString();
    if (demande.response.statusCode === 200 && code.startsWith("// NailBook widget iPhone")) {
      fichiers.writeString(nouveau, code);
      essai = true;
    }
  } catch (e) { console.warn("Pas de nouvelle version : " + e); }
}

let affiche = false;
if (essai) {
  try {
    await lancer(nouveau);
    fichiers.writeString(actuel, fichiers.readString(nouveau));
    affiche = true;
  } catch (e) { console.error("Nouvelle version refusée : " + e); }
}
if (!affiche && installe) { await lancer(actuel); affiche = true; }
if (!affiche) {
  const widget = new ListWidget();
  widget.addText("Planning en attente d'Internet").font = Font.systemFont(15);
  widget.refreshAfterDate = new Date(Date.now() + 5 * 60000);
  Script.setWidget(widget);
  Script.complete();
}
`;

  const dire = (texte, bon, ou = 'etat') => {
    $(ou).textContent = texte;
    $(ou).classList.toggle('non', !bon);
    $(ou).hidden = false;
  };
  const refuser = texte => { dire(texte, false); $('copier').disabled = true; $('envoyer').disabled = true; };

  // Hors iPhone, la page propose surtout de s'envoyer
  const iphone = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  $('autre').hidden = iphone;

  if (!valide) refuser('Ce lien est incomplet. Dans NailBook, ouvre Réglages, puis « Installer le widget iPhone ».');
  else fetch(lien).then(r => {
    if (r.ok) dire('Le planning est bien partagé, tout est prêt.', true);
    else if (r.status === 403 || r.status === 404) refuser('Ce lien ne marche plus : le partage a été coupé dans NailBook. Il faut un nouveau lien.');
  }).catch(() => {}); // hors ligne : le widget vérifiera lui-même

  // Un autre lien ouvert dans le même onglet : on repart avec lui
  addEventListener('hashchange', () => location.reload());

  const reussite = (bouton, texte) => {
    const avant = bouton.dataset.texte ||= bouton.textContent;
    bouton.textContent = texte;
    setTimeout(() => { bouton.textContent = avant; }, 4000);
  };
  // Un seul bouton copie puis ouvre : impossible d'arriver dans Scriptable avec autre chose à coller
  $('copier').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(script());
    } catch {
      dire('La copie a été refusée. Appuie encore une fois sur le bouton.', false, 'copie');
      return;
    }
    dire('Copié. Si Scriptable ne s\'ouvre pas tout seul, ouvre l\'app et appuie sur le +.', true, 'copie');
    if (iphone) location.href = 'scriptable:///add';
  });
  $('envoyer').addEventListener('click', async () => {
    try {
      if (navigator.share) await navigator.share({ title: 'Widget NailBook', url: location.href });
      else { await navigator.clipboard.writeText(location.href); reussite($('envoyer'), 'Lien copié'); }
    } catch (e) { if (e.name !== 'AbortError') dire('L\'envoi a échoué. Copie l\'adresse de cette page.', false); }
  });
})();
