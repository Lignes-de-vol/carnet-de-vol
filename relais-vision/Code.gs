/* Relais « lecture des pages manuscrites » — Google Cloud Vision, PLAFONNÉ pour rester gratuit.
 *
 * Rôle : le site envoie une image de page ; ce relais vérifie que la demande vient bien d'un utilisateur connecté
 * à TON appli, compte les pages du mois, refuse au-delà du plafond, puis demande la lecture à Cloud Vision
 * (serveurs européens) et renvoie les mots avec leur position. La clé Cloud Vision reste cachée ici.
 *
 * Cloud Vision : les 1000 premières pages de chaque mois sont gratuites. Plafond réglé à 950 → 0 € garanti.
 *
 * Réglages (Paramètres du projet ⚙ › Propriétés du script) :
 *   VISION_KEY  = la clé API Cloud Vision
 *   CLIENT_ID   = l'ID client OAuth du site (le même que dans config.js)
 *   LIMITE_MOIS = 950 (facultatif)
 */
var DEFAULT_LIMIT = 950;

function doGet() {
  var p = PropertiesService.getScriptProperties();
  return out_({ ok: true, mois: month_(), utilisees: Number(p.getProperty('n_' + month_()) || 0), plafond: limit_() });
}

function doPost(e) {
  var p = PropertiesService.getScriptProperties();
  var req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return out_({ ok: false, error: 'requête illisible' }); }
  var key = p.getProperty('VISION_KEY'), cid = p.getProperty('CLIENT_ID');
  if (!key || !cid) return out_({ ok: false, error: 'relais non configuré (VISION_KEY / CLIENT_ID manquants)' });

  /* 1. La demande vient-elle d'un utilisateur connecté à TON appli ? (jeton Google délivré à ton ID client) */
  var ti = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(req.token || ''), { muteHttpExceptions: true });
  var info = {}; try { info = JSON.parse(ti.getContentText()); } catch (err) {}
  if (ti.getResponseCode() !== 200 || (info.aud !== cid && info.azp !== cid)) return out_({ ok: false, error: 'accès refusé (reconnecte-toi au site)' });

  if (!req.image || String(req.image).length > 14e6) return out_({ ok: false, error: 'image absente ou trop lourde' });

  /* 2. Compteur du mois : on réserve une page AVANT l'appel (jamais de dépassement, même avec plusieurs utilisateurs) */
  var k = 'n_' + month_(), lim = limit_(), used;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    used = Number(p.getProperty(k) || 0);
    if (used >= lim) return out_({ ok: false, quota: true, error: 'quota gratuit du mois atteint (' + lim + ' pages)', utilisees: used, plafond: lim });
    p.setProperty(k, String(used + 1));
  } finally { lock.releaseLock(); }

  /* 3. Lecture par Cloud Vision (point d'accès européen) */
  var body = { requests: [{ image: { content: req.image }, features: [{ type: 'DOCUMENT_TEXT_DETECTION' }], imageContext: { languageHints: ['fr', 'en'] } }] };
  var r = UrlFetchApp.fetch('https://eu-vision.googleapis.com/v1/images:annotate?key=' + encodeURIComponent(key), {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true });
  var code = r.getResponseCode(), j = {};
  try { j = JSON.parse(r.getContentText()); } catch (err) {}
  var resp = (j.responses || [])[0] || {};
  if (code !== 200 || resp.error) {
    /* page non lue (refus avant traitement) : on rend la réservation */
    if (code >= 400 && code < 500) { lock.waitLock(20000); try { p.setProperty(k, String(Math.max(0, Number(p.getProperty(k) || 1) - 1))); } finally { lock.releaseLock(); } }
    return out_({ ok: false, error: 'Cloud Vision : ' + ((resp.error && resp.error.message) || (j.error && j.error.message) || ('HTTP ' + code)) });
  }

  /* 4. Réponse compacte : mots + 4 coins + confiance */
  var words = [], fta = resp.fullTextAnnotation || {};
  (fta.pages || []).forEach(function (pg) {
    (pg.blocks || []).forEach(function (b) { (b.paragraphs || []).forEach(function (pa) { (pa.words || []).forEach(function (w) {
      var t = (w.symbols || []).map(function (s) { return s.text; }).join('');
      var v = ((w.boundingBox || {}).vertices || []).map(function (q) { return [q.x || 0, q.y || 0]; });
      if (t && v.length === 4) words.push({ t: t, c: Math.round((w.confidence || 0) * 100) / 100, v: v });
    }); }); });
  });
  return out_({ ok: true, words: words, utilisees: used + 1, plafond: lim });
}

function month_() { return Utilities.formatDate(new Date(), 'Europe/Paris', 'yyyy-MM'); }
function limit_() { return Number(PropertiesService.getScriptProperties().getProperty('LIMITE_MOIS') || DEFAULT_LIMIT); }
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
