/* ===== SEUL FICHIER À MODIFIER =====
 * clientId    : l'« ID client OAuth » créé dans Google Cloud.
 * channel     : 'stable' pour la version de tes utilisateurs, 'beta' pour tes essais (dossier beta/).
 * visionRelay : l'adresse du relais Cloud Vision (lecture du manuscrit, gratuite et plafonnée) — voir le guide.
 *               Laisse '' tant qu'il n'est pas installé.
 */
window.CARNET_CONFIG = {
  clientId: '815849581838-hml6fkkngtv9n6but4uus07tku3hbtms.apps.googleusercontent.com',
  channel: 'stable',
  brand: 'Carnet de vol',   // nom affiché (choisis ta marque, vérifiée sur l'INPI)
  visionRelay: 'https://script.google.com/macros/s/AKfycbwW2AGPMQGsuTdXt0gomhuOqsAzPw0siuZ3aVUtTsDahn9mR-7MJbdH8hQS94rPvZ4-6w/exec'
};
