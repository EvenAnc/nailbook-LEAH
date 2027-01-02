// ══════════════════════════════════════════════════
// NailBook — Démarrage
// Charge Firebase, puis l'application. En cas d'échec, l'écran de connexion le dit.
// ══════════════════════════════════════════════════
(() => {
  // Affichée dans le cadre d'un autre site, la page reste vide : personne ne peut piéger la connexion
  if (window.top !== window.self) { document.documentElement.hidden = true; return; }

  const formulaire = document.getElementById('auth-form');
  // Tant que l'application n'est pas chargée, le formulaire ne doit pas recharger la page
  const retenir = e => e.preventDefault();
  formulaire.addEventListener('submit', retenir);

  import('./firebase.js')
    .then(() => import('./app.js'))
    .then(() => formulaire.removeEventListener('submit', retenir))
    .catch(e => {
      console.error('Démarrage impossible', e);
      const message = document.getElementById('auth-error');
      message.textContent = 'NailBook n\'a pas pu se charger. Vérifie ta connexion Internet, puis réessaie.';
      message.classList.remove('hidden');
      document.getElementById('auth-submit-text').textContent = 'Réessayer';
      const bouton = document.getElementById('auth-submit');
      bouton.type = 'button'; // recharge la page sans exiger l'e-mail ni le mot de passe
      bouton.disabled = false;
      bouton.addEventListener('click', () => location.reload());
    });
})();
