/* Carnet de vol — stockage dans le Google Drive de chaque utilisateur.
 *
 * Données (dans le Drive de l'utilisateur, dossier « Carnet de vol ») :
 *   carnet-de-vol.json            toutes les données (format documenté ci-dessous)
 *   Carnet de vol – NOM.pdf       sauvegarde lisible, régénérée à chaque modification
 *   Licences et certificats/      fichiers des documents
 *   Archives importées/           images des pages de carnet lues
 *   Sauvegardes/                  copie quotidienne du JSON (30 jours)
 *
 * Format carnet-de-vol.json : { format:'carnet-de-vol', version:1, settings:{}, flights:[], review:[],
 *   reports:[], documents:[], imports:[], deleted:{flights:[],review:[],documents:[]} }
 * L'appli n'utilise que la permission « drive.file » : elle ne voit que ce qu'elle a créé.
 */
var CONFIG = window.CARNET_CONFIG || {};
var DATA_VERSION = 1;
var DATA_FILE = 'carnet-de-vol.json';
var ROOT_NAME = CONFIG.channel === 'beta' ? 'Carnet de vol (bêta)' : 'Carnet de vol';
var SCOPE = 'https://www.googleapis.com/auth/drive.file';
var DAPI = 'https://www.googleapis.com/drive/v3/';
var UAPI = 'https://www.googleapis.com/upload/drive/v3/';
var FOLDER_MIME = 'application/vnd.google-apps.folder';

var AUTH = { client: null, token: '', exp: 0, waiting: [] };
var DRV = { root: null, data: null, dataVersion: '', docs: null, archives: null, backups: null, pdf: null, user: null };
var STORE = null;
var SAVE_CHAIN = Promise.resolve();

/* ---------------------------------------------------------------- Connexion Google */
function loadGis() {
  if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
  return new Promise(function (ok, ko) {
    var s = document.createElement('script'); s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
    s.onload = function () { ok(); }; s.onerror = function () { ko(new Error('Connexion à Google impossible (réseau ?)')); };
    document.head.appendChild(s);
  });
}
function initAuth() {
  return loadGis().then(function () {
    AUTH.client = google.accounts.oauth2.initTokenClient({
      client_id: CONFIG.clientId, scope: SCOPE,
      callback: function (r) {
        var w = AUTH.waiting; AUTH.waiting = [];
        if (r && r.access_token) {
          AUTH.token = r.access_token; AUTH.exp = Date.now() + (Number(r.expires_in || 3600) - 120) * 1000;
          try { sessionStorage.setItem('cdv_tok', JSON.stringify({ t: AUTH.token, e: AUTH.exp })); } catch (e) {}
          try { localStorage.setItem('cdv_signed', '1'); } catch (e) {}
          w.forEach(function (p) { p.ok(); });
        } else w.forEach(function (p) { p.ko(new Error((r && (r.error_description || r.error)) || 'connexion refusée')); });
      },
      error_callback: function (e) {
        var w = AUTH.waiting; AUTH.waiting = [];
        w.forEach(function (p) { p.ko(new Error(e && e.type === 'popup_closed' ? 'Fenêtre de connexion fermée' : 'Connexion impossible' + (e && e.type ? ' (' + e.type + ')' : ''))); });
      }
    });
    try { var t = JSON.parse(sessionStorage.getItem('cdv_tok') || 'null'); if (t && t.e > Date.now()) { AUTH.token = t.t; AUTH.exp = t.e; } } catch (e) {}
  });
}
/** Demande un jeton. interactive=false : tentative silencieuse (peut échouer, l'appli affiche alors un bouton). */
function signIn(interactive) {
  return new Promise(function (ok, ko) {
    AUTH.waiting.push({ ok: ok, ko: ko });
    try { AUTH.client.requestAccessToken({ prompt: interactive ? '' : 'none' }); }
    catch (e) { AUTH.waiting = []; ko(e); }
  });
}
function signedInBefore() { try { return localStorage.getItem('cdv_signed') === '1'; } catch (e) { return false; } }
function signOut() {
  try { if (AUTH.token) google.accounts.oauth2.revoke(AUTH.token, function () {}); } catch (e) {}
  AUTH.token = ''; AUTH.exp = 0;
  try { sessionStorage.removeItem('cdv_tok'); localStorage.removeItem('cdv_signed'); } catch (e) {}
  location.reload();
}
function needToken() {
  if (AUTH.token && Date.now() < AUTH.exp) return Promise.resolve();
  return signIn(false).catch(function () { return askReconnect(); });
}
/** Le jeton Google dure 1 h : si la reconnexion silencieuse échoue, on demande un clic (exigé par les navigateurs). */
function askReconnect() {
  return new Promise(function (ok, ko) {
    var box = document.getElementById('reauth');
    box.classList.remove('hidden');
    document.getElementById('reauthBtn').onclick = function () {
      signIn(true).then(function () { box.classList.add('hidden'); ok(); }).catch(function (e) { toast(e.message, 4000); });
    };
  });
}

/* ---------------------------------------------------------------- Appels Drive */
function dfetch(url, opt, retried) {
  opt = opt || {};
  return needToken().then(function () {
    var h = opt.headers || {}; h.Authorization = 'Bearer ' + AUTH.token;
    opt.headers = h;
    return fetch(url, opt);
  }).then(function (r) {
    if (r.status === 401 && !retried) { AUTH.token = ''; AUTH.exp = 0; return dfetch(url, opt, true); }
    if ((r.status === 429 || r.status >= 500) && (retried || 0) < 3) {
      return new Promise(function (w) { setTimeout(w, 1500 * ((retried || 0) + 1)); }).then(function () { return dfetch(url, opt, (retried || 0) + 1); });
    }
    if (!r.ok) return r.text().then(function (t) {
      var m = t; try { m = JSON.parse(t).error.message; } catch (e) {}
      throw new Error('Google Drive : ' + m + ' (' + r.status + ')');
    });
    return r;
  });
}
function djson(url, opt) { return dfetch(url, opt).then(function (r) { return r.status === 204 ? null : r.json(); }); }
function qEsc(s) { return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"); }
function findFiles(q, fields) {
  return djson(DAPI + 'files?spaces=drive&pageSize=100&orderBy=createdTime&q=' + encodeURIComponent(q + ' and trashed=false') +
    '&fields=' + encodeURIComponent('files(' + (fields || 'id,name,mimeType,modifiedTime,version,webViewLink,parents') + ')'))
    .then(function (r) { return r.files || []; });
}
function getMeta(id, fields) { return djson(DAPI + 'files/' + id + '?fields=' + encodeURIComponent(fields || 'id,name,trashed,version,modifiedTime,webViewLink,parents')); }
function createFolder(name, parent) {
  return djson(DAPI + 'files?fields=id,name,webViewLink', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: name, mimeType: FOLDER_MIME, parents: parent ? [parent] : undefined }) });
}
function ensureFolder(name, parent) {
  return findFiles("name='" + qEsc(name) + "' and mimeType='" + FOLDER_MIME + "'" + (parent ? " and '" + parent + "' in parents" : ''))
    .then(function (l) { return l[0] || createFolder(name, parent); });
}
function uploadNew(name, mime, blob, parent) {
  var form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({ name: name, mimeType: mime, parents: [parent] })], { type: 'application/json' }));
  form.append('file', blob);
  return djson(UAPI + 'files?uploadType=multipart&fields=id,name,mimeType,version,webViewLink', { method: 'POST', body: form });
}
function uploadReplace(id, mime, blob) {
  return djson(UAPI + 'files/' + id + '?uploadType=media&fields=id,version,webViewLink', { method: 'PATCH', headers: { 'Content-Type': mime }, body: blob });
}
function trashFile(id) {
  return djson(DAPI + 'files/' + id + '?fields=id', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) })
    .catch(function () {});
}
function readText(id) { return dfetch(DAPI + 'files/' + id + '?alt=media').then(function (r) { return r.text(); }); }
function readBlob(id) { return dfetch(DAPI + 'files/' + id + '?alt=media').then(function (r) { return r.blob(); }); }
function blobToDataUrl(b) { return new Promise(function (ok) { var fr = new FileReader(); fr.onload = function () { ok(fr.result); }; fr.readAsDataURL(b); }); }
function b64ToBlob(b64, mime) { var bin = atob(b64), a = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); return new Blob([a], { type: mime }); }
function dataUrlToBlob(u) { var m = String(u).match(/^data:([^;]+);base64,(.*)$/); return m ? b64ToBlob(m[2], m[1]) : null; }
function uuid() { return (crypto.randomUUID ? crypto.randomUUID() : 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2)); }
function nowIso() { return new Date().toISOString(); }
function todayParis() { var d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
function stampFr() { var d = new Date(); return ('0' + d.getDate()).slice(-2) + '/' + ('0' + (d.getMonth() + 1)).slice(-2) + '/' + d.getFullYear() + ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }

/* ---------------------------------------------------------------- Ouverture du carnet */
function emptyStore() {
  return { format: 'carnet-de-vol', version: DATA_VERSION, created: nowIso(), settings: JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
    flights: [], review: [], reports: [], documents: [], imports: [], deleted: { flights: [], review: [], documents: [] }, pdf: { id: '', url: '', date: '' } };
}
function normalizeStore(s) {
  var e = emptyStore();
  for (var k in e) if (s[k] === undefined) s[k] = e[k];
  for (var k2 in DEFAULT_SETTINGS) if (s.settings[k2] === undefined) s.settings[k2] = DEFAULT_SETTINGS[k2];
  ['flights', 'review', 'documents'].forEach(function (k3) { if (!s.deleted[k3]) s.deleted[k3] = []; });
  dropValidated(s);
  return s;
}
/* Une ligne « à vérifier » déjà validée (elle est passée dans le carnet avec le même id) ne doit jamais revenir :
   on la retire de la liste et on la marque comme traitée, pour qu'aucune copie plus ancienne ne la fasse réapparaître. */
function dropValidated(s) {
  var inLog = {}; (s.flights || []).forEach(function (f) { if (f && f.id) inLog[f.id] = 1; });
  var dead = {}; (s.deleted.review || []).forEach(function (id) { dead[id] = 1; });
  s.review = (s.review || []).filter(function (r) {
    if (!r || !inLog[r.id]) return true;
    if (!dead[r.id]) { s.deleted.review.push(r.id); dead[r.id] = 1; }
    return false;
  });
  return s;
}
/** Migrations du format (une fonction par version). Une copie de sécurité est faite avant. */
var MIGRATIONS = {
  // 2: function (s) { ...; return s; }
};
function openCarnet(onStep) {
  onStep = onStep || function () {};
  onStep('Recherche de ton carnet dans ton Drive…');
  return djson(DAPI + 'about?fields=user(displayName,emailAddress)').then(function (a) { DRV.user = a.user; })
    // Le carnet = le fichier de données rangé DANS le dossier de ce canal (stable ou bêta), où qu'il soit dans le Drive.
    .then(function () { return findFiles("name='" + qEsc(ROOT_NAME) + "' and mimeType='" + FOLDER_MIME + "'", 'id,name,webViewLink'); })
    .then(function (folders) {
      var found = null, seq = Promise.resolve();
      folders.forEach(function (fo) {
        seq = seq.then(function () {
          if (found) return;
          return findFiles("name='" + qEsc(DATA_FILE) + "' and '" + fo.id + "' in parents", 'id,name,version,modifiedTime,parents')
            .then(function (l) { if (l.length) found = { folder: fo, data: l[0] }; });
        });
      });
      return seq.then(function () { return { folders: folders, found: found }; });
    })
    .then(function (r) {
      if (r.found) {
        DRV.root = r.found.folder; DRV.data = r.found.data;
        onStep('Lecture du carnet…');
        return readText(DRV.data.id).then(function (txt) { STORE = normalizeStore(JSON.parse(txt)); DRV.dataVersion = String(DRV.data.version); return false; });
      }
      onStep('Création de ton carnet dans ton Drive…');
      return Promise.resolve(r.folders[0] || createFolder(ROOT_NAME))
        .then(function (f) { DRV.root = f; return CONFIG.channel === 'beta' ? copyFromStable() : null; })
        .then(function (copy) {
          STORE = copy || emptyStore();
          if (!STORE.settings.name && DRV.user) STORE.settings.name = DRV.user.displayName || '';
          return uploadNew(DATA_FILE, 'application/json', new Blob([JSON.stringify(STORE)], { type: 'application/json' }), DRV.root.id);
        })
        .then(function (f) { DRV.data = f; DRV.dataVersion = String(f.version); return true; });
    })
    .then(function (isNew) {
      if (STORE.format !== 'carnet-de-vol') throw new Error('Fichier ' + DATA_FILE + ' non reconnu.');
      if (STORE.version > DATA_VERSION) throw new Error('Ton carnet a été enregistré par une version plus récente de l\'appli. Recharge la page.');
      var mig = Promise.resolve();
      if (STORE.version < DATA_VERSION) {
        mig = snapshot('avant-mise-a-jour-v' + STORE.version).then(function () {
          for (var v = STORE.version + 1; v <= DATA_VERSION; v++) { if (MIGRATIONS[v]) STORE = MIGRATIONS[v](STORE); STORE.version = v; }
          return persistNow();
        });
      }
      return mig.then(function () { return recoverPending().then(function (r) { DRV.recovered = r; }); })
        .then(function () { return isNew ? null : dailySnapshot(); }).catch(function (e) { console.warn('sauvegarde quotidienne', e); });
    });
}
/** Bêta : au premier lancement, on part d'une COPIE des données de la version stable (jamais modifiées). */
function copyFromStable() {
  return findFiles("name='Carnet de vol' and mimeType='" + FOLDER_MIME + "'", 'id').then(function (l) {
    if (!l.length) return null;
    return findFiles("name='" + qEsc(DATA_FILE) + "' and '" + l[0].id + "' in parents", 'id').then(function (f) {
      if (!f.length) return null;
      return readText(f[0].id).then(function (t) { var s = normalizeStore(JSON.parse(t)); s.pdf = { id: '', url: '', date: '' }; return s; });
    });
  }).catch(function () { return null; });
}
function subFolder(key, name) {
  if (DRV[key]) return Promise.resolve(DRV[key]);
  return ensureFolder(name, DRV.root.id).then(function (f) { DRV[key] = f; return f; });
}
function snapshot(label) {
  return subFolder('backups', 'Sauvegardes').then(function (f) {
    return uploadNew('carnet-de-vol-' + label + '.json', 'application/json', new Blob([JSON.stringify(STORE)], { type: 'application/json' }), f.id);
  });
}
function dailySnapshot() {
  var name = 'carnet-de-vol-' + todayParis() + '.json';
  return subFolder('backups', 'Sauvegardes').then(function (f) {
    return findFiles("'" + f.id + "' in parents", 'id,name').then(function (l) {
      if (l.some(function (x) { return x.name === name; })) return;
      var daily = l.filter(function (x) { return /^carnet-de-vol-\d{4}-\d\d-\d\d\.json$/.test(x.name); }).sort(function (a, b) { return a.name < b.name ? -1 : 1; });
      var drop = daily.slice(0, Math.max(0, daily.length - 29));
      return uploadNew(name, 'application/json', new Blob([JSON.stringify(STORE)], { type: 'application/json' }), f.id)
        .then(function () { return Promise.all(drop.map(function (x) { return trashFile(x.id); })); });
    });
  });
}

/* ---------------------------------------------------------------- Enregistrement (avec fusion si un autre appareil a écrit) */
function mergeList(a, b, dead) {
  var m = {}, out = [];
  (a || []).concat(b || []).forEach(function (x) {
    var k = x.id || x.pageId; if (!k || dead[k]) return;
    if (!m[k] || String(x.updated || '') > String(m[k].updated || '')) m[k] = x;
  });
  for (var k in m) out.push(m[k]);
  return out;
}
function mergeStores(remote, local) {
  remote = normalizeStore(remote);
  var s = JSON.parse(JSON.stringify(local));
  ['flights', 'review', 'documents'].forEach(function (k) {
    var deadList = (remote.deleted[k] || []).concat(local.deleted[k] || []), dead = {};
    deadList.forEach(function (id) { dead[id] = 1; });
    s.deleted[k] = Object.keys(dead).slice(-5000);
    s[k] = mergeList(remote[k], local[k], dead);
  });
  s.imports = mergeList(remote.imports, local.imports, {});
  return dropValidated(s);
}
/* Enregistrement : chaque modification est gardée tout de suite dans le téléphone (copie locale, instantané),
   et n'est envoyée dans le Drive que sur « Sauvegarder », ou quand on quitte l'appli / la page.
   Si l'envoi n'a pas pu se faire (réseau, fermeture brutale), la copie locale est reprise à la prochaine ouverture. */
var DIRTY = 0;
function pendingKey() { return 'cdv_pending_' + (CONFIG.channel || 'stable') + '_' + ((DRV.user && DRV.user.emailAddress) || ''); }
function notifyDirty() { try { if (typeof onSaveState === 'function') onSaveState(DIRTY); } catch (e) {} }
function persist() {
  DIRTY++; STORE.pdfStale = true;
  try { localStorage.setItem(pendingKey(), JSON.stringify(STORE)); } catch (e) {}
  notifyDirty();
  return Promise.resolve();
}
function persistNow() {
  var gen = DIRTY;
  var job = SAVE_CHAIN.then(function () {
    return getMeta(DRV.data.id, 'id,version,trashed').then(function (meta) {
      if (meta.trashed) throw new Error('Le fichier ' + DATA_FILE + ' est dans la corbeille de ton Drive : restaure-le.');
      if (String(meta.version) !== DRV.dataVersion) {
        return readText(DRV.data.id).then(function (t) { STORE = mergeStores(JSON.parse(t), STORE); });
      }
    }).then(function () {
      STORE.saved = nowIso();
      return uploadReplace(DRV.data.id, 'application/json', new Blob([JSON.stringify(STORE)], { type: 'application/json' }));
    }).then(function (r) {
      DRV.dataVersion = String(r.version);
      DIRTY = Math.max(0, DIRTY - gen);   /* ce qui a été modifié pendant l'envoi reste à sauvegarder */
      try { if (!DIRTY) localStorage.removeItem(pendingKey()); else localStorage.setItem(pendingKey(), JSON.stringify(STORE)); } catch (e) {}
      notifyDirty();
    });
  });
  SAVE_CHAIN = job.catch(function () {});
  return job;
}
/* À l'ouverture : modifications restées dans le téléphone (appli fermée avant l'envoi) → fusionnées et envoyées */
function recoverPending() {
  var t = null; try { t = localStorage.getItem(pendingKey()); } catch (e) {}
  if (!t) return Promise.resolve(false);
  var loc; try { loc = normalizeStore(JSON.parse(t)); } catch (e) { return Promise.resolve(false); }
  STORE = mergeStores(STORE, loc); DIRTY = 1;
  return persistNow().then(function () { return true; }, function () { notifyDirty(); return true; });
}
function tomb(kind, id) { STORE.deleted[kind].push(id); }

/* ---------------------------------------------------------------- « Serveur » local (mêmes fonctions que la version Apps Script) */
function syncVsv() { if (typeof VSV_IFR !== 'undefined') VSV_IFR = !(STORE && STORE.settings && STORE.settings.vsvIfr === false); }
function publicData() {
  syncVsv();
  var s = JSON.parse(JSON.stringify(STORE.settings));
  s.hasKey = !!s.geminiKey; delete s.geminiKey;
  return {
    flights: STORE.flights, review: STORE.review, reports: STORE.reports, documents: STORE.documents,
    settings: s, pdf: STORE.pdf || {}, ssUrl: '',
    backup: { custom: false, name: DRV.root ? DRV.root.name : ROOT_NAME, url: DRV.root ? DRV.root.webViewLink : '', warn: '' },
    docsFolder: { name: 'Licences et certificats', url: DRV.docs ? DRV.docs.webViewLink : '' },
    user: DRV.user, channel: CONFIG.channel || 'stable'
  };
}
function readerSettings() { return { threshold: Number(STORE.settings.threshold) || 0.8, pilotName: STORE.settings.name, picSelf: STORE.settings.picSelf || 'SELF', instrAsPic: !!STORE.settings.instrAsPic }; }

var SERVER = {
  getData: function () { return publicData(); },
  saveNow: function () { return persistNow().then(function () { return { dirty: DIRTY }; }); },
  saveState: function () { return { dirty: DIRTY, pdfStale: !!STORE.pdfStale, recovered: !!DRV.recovered }; },
  saveFlight: function (f) {
    var reviewId = f.reviewId; delete f.reviewId;
    f.id = f.id || uuid(); f.updated = nowIso();
    var i = STORE.flights.findIndex(function (x) { return x.id === f.id; });
    if (i >= 0) STORE.flights[i] = f; else STORE.flights.push(f);
    if (reviewId) { STORE.review = STORE.review.filter(function (x) { return x.id !== reviewId; }); tomb('review', reviewId); }
    return persist().then(publicData);
  },
  deleteFlight: function (id) {
    STORE.flights = STORE.flights.filter(function (x) { return x.id !== id; }); tomb('flights', id);
    return persist().then(publicData);
  },
  saveSettings: function (s) {
    if (s.geminiKey !== undefined) { var k = String(s.geminiKey || '').trim(); if (k) STORE.settings.geminiKey = k; delete s.geminiKey; }
    for (var k2 in s) STORE.settings[k2] = s[k2];
    return persist().then(publicData);
  },
  saveReports: function (rows) { STORE.reports = rows; return persist().then(publicData); },
  validateReview: function (ids) {
    var now = nowIso();
    STORE.review = STORE.review.filter(function (r) {
      if (ids.indexOf(r.id) < 0) return true;
      tomb('review', r.id);   /* sinon la copie du Drive la refait apparaître à la reconnexion */
      r.updated = now; r.doubts = r.doubts ? 'validé : ' + r.doubts : ''; if (r.type) r.type = normType_(r.type); STORE.flights.push(r); return false;
    });
    return persist().then(publicData);
  },
  /* Relit les lignes « à vérifier » avec les règles actuelles : bilans retirés, doutes de rangement (« lecture incertaine »)
     ignorés, doublons du carnet écartés ; le reste (vrais doutes) reste à vérifier. */
  reanalyzeReview: function () {
    var now = nowIso(), keep = [], st = { valid: 0, bilan: 0, dup: 0, keep: 0 };
    var key = function (f) { return [f.date, normType_(f.type), String(f.reg || '').toUpperCase(), Number(f.total) || 0].join('|'); };
    var have = {}; STORE.flights.forEach(function (f) { have[key(f)] = 1; });
    STORE.review.forEach(function (r) {
      if (r.type) r.type = normType_(r.type);
      if (isSummaryRow_(r, r) || (r.kind !== 'SIM' && !r.type && !r.reg) || /TOTAL DU MOIS|BILAN/i.test(r.doubts || '')) { st.bilan++; tomb('review', r.id); return; }
      if (have[key(r)]) { st.dup++; tomb('review', r.id); return; }
      var rest = String(r.doubts || '').split(/\s*;\s*/).filter(function (t) { return t && !/^lecture incertaine/i.test(t); });
      var okDate = /^\d{4}-\d{2}-\d{2}$/.test(r.date || '') && r.date.indexOf('0000') !== 0;
      if (!rest.length && okDate && Number(r.total) > 0) {
        r.updated = now; r.doubts = ''; r.conf = Math.max(Number(r.conf) || 0, 0.9); tomb('review', r.id); STORE.flights.push(r); have[key(r)] = 1; st.valid++; return;
      }
      r.doubts = rest.join(' ; '); keep.push(r); st.keep++;
    });
    STORE.review = keep;
    return persist().then(publicData).then(function (dd) { dd.reanalyze = st; return dd; });
  },
  rejectReview: function (ids) {
    /* les pages dont on rejette des lignes pourront être relues (sinon un nouvel import les sauterait comme « déjà lues ») */
    var imgs = {};
    STORE.review.forEach(function (r) { if (ids.indexOf(r.id) >= 0) { try { var sj = JSON.parse(r.src || '{}'); if (sj.img) imgs[sj.img] = 1; } catch (e) {} } });
    STORE.imports.forEach(function (im) { if (im.img && imgs[im.img] && im.status === 'ok') { im.status = 'à relire'; im.updated = nowIso(); } });
    STORE.review = STORE.review.filter(function (r) { return ids.indexOf(r.id) < 0; });
    ids.forEach(function (id) { tomb('review', id); });
    return persist().then(publicData);
  },
  getPageImage: function (id) { return readBlob(id).then(blobToDataUrl); },
  getReaderConfig: function () {
    return { key: STORE.settings.geminiKey || '', model: STORE.settings.model || DEFAULT_SETTINGS.model, fallbacks: MODEL_FALLBACKS,
      prompt: READER_PROMPT, reviewPrompt: REVIEW_PROMPT, schema: READER_SCHEMA, docPrompt: DOC_PROMPT, docSchema: DOC_SCHEMA,
      threshold: Number(STORE.settings.threshold) || 0.8, name: STORE.settings.name };
  },
  importStatus: function (ids) {
    var out = {};
    /* une page n'est « déjà importée » que si elle a vraiment donné des vols. Une page ignorée ou vide est relue dès que
       le lecteur a changé de version (il sait peut-être la lire maintenant). */
    var ver = typeof GRID !== 'undefined' ? GRID.VERSION : '';
    STORE.imports.forEach(function (r) {
      if (ids.indexOf(r.pageId) < 0) return;
      var gave = r.status === 'ok' && ((r.added || 0) + (r.review || 0) + (r.dupes || 0) > 0 || /^fusionnée/.test(r.message || ''));
      if (gave || ((r.status === 'ignorée' || r.status === 'ok') && r.v && r.v === ver)) out[r.pageId] = r.status;
    });
    return out;
  },
  getPageWords: function (id) { return readBlob(id).then(function (b) { return b.text(); }).then(function (t) { return JSON.parse(t); }); },
  /* relecture d'une page déjà importée avec le lecteur actuel, à partir des mots gardés : ses lignes « à vérifier » sont remplacées */
  reingestPage: function (p) {
    var srcOf = function (f) { try { return typeof f.src === 'string' ? JSON.parse(f.src) : (f.src || {}); } catch (e) { return {}; } };
    var before = STORE.review.length;
    STORE.review = STORE.review.filter(function (f) { return srcOf(f).img !== p.img; });
    var o = readerSettings();
    var res = processExtraction_(p.extraction || {}, { lastDate: (p.ctx && p.ctx.lastDate) || '', defaultYear: (p.ctx && p.ctx.defaultYear) || '',
      today: todayParis(), threshold: o.threshold, pilotName: o.pilotName, picSelf: o.picSelf, instrAsPic: o.instrAsPic,
      existing: STORE.flights.concat(STORE.review), src: { img: p.img, words: p.words || '', file: p.file || '', page: p.page || '' } });
    var now = nowIso();
    res.toAdd.forEach(function (f) { f.id = uuid(); f.updated = now; STORE.flights.push(f); });
    res.toReview.forEach(function (f) { f.id = uuid(); f.updated = now; STORE.review.push(f); });
    STORE.imports.forEach(function (r) { if (r.img === p.img) { r.added = (r.added || 0) + res.toAdd.length; r.review = res.toReview.length; r.v = typeof GRID !== 'undefined' ? GRID.VERSION : ''; r.updated = now; } });
    return persist().then(function () { return { removed: before - (STORE.review.length - res.toReview.length), added: res.toAdd.length, review: res.toReview.length, dupes: res.dupes }; });
  },
  importLog: function (limit) { return STORE.imports.slice(-1 * (limit || 200)).reverse(); },
  geminiServer: function () { return { status: 0, text: 'Appel à l\'IA impossible depuis ce navigateur (réseau ou bloqueur).' }; },
  dryRun: function (p) {
    var o = readerSettings();
    return summarize_(processExtraction_(p.extraction || {}, { lastDate: p.ctx.lastDate || '', defaultYear: p.ctx.defaultYear || '', today: todayParis(),
      threshold: o.threshold, pilotName: o.pilotName, picSelf: o.picSelf, instrAsPic: o.instrAsPic, existing: [], src: {} }));
  },
  ingestPage: function (p) {
    if (SERVER.importStatus([p.pageId])[p.pageId]) return { status: 'déjà importée', added: 0, review: 0, dupes: 0, rows: [] };
    var save = p.image ? subFolder('archives', 'Archives importées').then(function (f) {
      var b = dataUrlToBlob(p.image); if (!b) return '';
      var ext = (b.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
      return uploadNew(String(p.fileName || 'page').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[\\\/:*?"<>|]+/g, '_').slice(0, 80) + (p.pageNo ? ' - p' + p.pageNo : '') + '.' + ext, b.type, b, f.id)
        .then(function (r) { return r.id; });
    }).catch(function () { return ''; }) : Promise.resolve('');
    /* les mots lus (Cloud Vision ou l'outil) sont gardés à côté de l'image : un futur lecteur pourra relire la page sans nouvel appel */
    var saveW = function () {
      if (!p.words || !p.words.words || !p.words.words.length) return Promise.resolve('');
      return subFolder('archives', 'Archives importées').then(function (f) {
        var b = new Blob([JSON.stringify(p.words)], { type: 'application/json' });
        return uploadNew(String(p.fileName || 'page').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[\\\/:*?"<>|]+/g, '_').slice(0, 80) + (p.pageNo ? ' - p' + p.pageNo : '') + ' - mots lus.json', 'application/json', b, f.id)
          .then(function (r) { return r.id; });
      }).catch(function () { return ''; });
    };
    return save.then(function (imgId) { return saveW().then(function (wId) { return [imgId, wId]; }); }).then(function (ids) {
      var imgId = ids[0], wId = ids[1];
      var o = readerSettings();
      var res = processExtraction_(p.extraction || {}, { lastDate: (p.ctx && p.ctx.lastDate) || '', defaultYear: (p.ctx && p.ctx.defaultYear) || '',
        today: todayParis(), threshold: o.threshold, pilotName: o.pilotName, picSelf: o.picSelf, instrAsPic: o.instrAsPic,
        existing: STORE.flights.concat(STORE.review), src: { img: imgId, words: wId, file: p.fileName || '', page: p.pageNo || '' } });
      var now = nowIso();
      res.toAdd.forEach(function (f) { f.id = uuid(); f.updated = now; STORE.flights.push(f); });
      res.toReview.forEach(function (f) { f.id = uuid(); f.updated = now; STORE.review.push(f); });
      (p.extraPageIds || []).forEach(function (x) { STORE.imports.push({ pageId: x, when: stampFr(), file: p.fileName || '', page: String(p.extraPageNo || ''), status: 'ok', read: 0, added: 0, review: 0, dupes: 0, img: '', message: 'fusionnée avec la page ' + (p.pageNo || ''), updated: now }); });
      STORE.imports.push({ pageId: p.pageId, when: stampFr(), file: p.fileName || '', page: String(p.pageNo || ''), status: res.status, read: res.read,
        added: res.toAdd.length, review: res.toReview.length, dupes: res.dupes, img: imgId, words: wId, message: res.message, updated: now, v: typeof GRID !== 'undefined' ? GRID.VERSION : '' });
      return persist().then(function () {
        return { status: res.status, added: res.toAdd.length, review: res.toReview.length, dupes: res.dupes, rows: res.report, lastDate: res.lastDate, message: res.message, totalCheck: res.totalCheck || '' };
      });
    });
  },
  logImportError: function (pageId, fileName, pageNo, message) {
    STORE.imports.push({ pageId: pageId, when: stampFr(), file: fileName || '', page: String(pageNo || ''), status: 'erreur', read: 0, added: 0, review: 0, dupes: 0, img: '', message: String(message || '').slice(0, 300), updated: nowIso() });
    return persist().then(function () { return true; });
  },
  setBackupFolder: function () { throw new Error('Pour ranger ton carnet ailleurs, déplace simplement le dossier « ' + ROOT_NAME + ' » dans ton Google Drive : l\'appli le retrouve toute seule.'); },
  saveDocument: function (doc, uploads, removed) {
    if (!doc || !doc.title) throw new Error('Donne un nom au document.');
    var files = []; try { files = JSON.parse(doc.files || '[]'); } catch (e) {}
    var rm = Promise.all((removed || []).map(function (id) { files = files.filter(function (f) { return f.id !== id; }); return trashFile(id); }));
    return rm.then(function () { return (uploads && uploads.length) ? subFolder('docs', 'Licences et certificats') : null; }).then(function (folder) {
      var seq = Promise.resolve();
      (uploads || []).forEach(function (u) {
        seq = seq.then(function () {
          var name = docFileName(doc, u.mime, files.length + 1);
          return uploadNew(name, u.mime, b64ToBlob(u.b64, u.mime), folder.id).then(function (r) { files.push({ id: r.id, name: name, mime: u.mime, url: r.webViewLink || '' }); });
        });
      });
      return seq;
    }).then(function () {
      doc.files = JSON.stringify(files); doc.id = doc.id || uuid(); doc.updated = nowIso();
      var i = STORE.documents.findIndex(function (d) { return d.id === doc.id; });
      if (i >= 0) STORE.documents[i] = doc; else STORE.documents.push(doc);
      return persist().then(publicData);
    });
  },
  deleteDocument: function (id) {
    var d = STORE.documents.filter(function (x) { return x.id === id; })[0];
    var files = []; try { files = JSON.parse((d && d.files) || '[]'); } catch (e) {}
    return Promise.all(files.map(function (f) { return trashFile(f.id); })).then(function () {
      STORE.documents = STORE.documents.filter(function (x) { return x.id !== id; }); tomb('documents', id);
      return persist().then(publicData);
    });
  },
  getDocThumb: function (fileId) {
    return getMeta(fileId, 'id,mimeType,size').then(function (m) {
      if (!/^image\/(jpeg|png|webp|gif)$/.test(m.mimeType) || Number(m.size) > 6e6) return '';
      return readBlob(fileId).then(blobToDataUrl);
    }).catch(function () { return ''; });
  },
  backupPdf: function () {
    return makePdf(publicData()).then(function (blob) {
      var name = 'Carnet de vol – ' + (STORE.settings.name || 'pilote') + '.pdf';
      var p = STORE.pdf && STORE.pdf.id ? getMeta(STORE.pdf.id, 'id,trashed,name').then(function (m) { return m.trashed ? null : m; }).catch(function () { return null; }) : Promise.resolve(null);
      // Nouveau PDF d'abord, puis l'ancien part à la corbeille : il y a toujours un PDF à jour dans le Drive.
      return p.then(function (old) {
        return uploadNew(name, 'application/pdf', blob, DRV.root.id).then(function (r) {
          var gone = [];
          if (old) gone.push(old.id);
          return findFiles("'" + DRV.root.id + "' in parents and mimeType='application/pdf'", 'id,name').then(function (l) {
            l.forEach(function (x) { if (x.id !== r.id && /^Carnet de vol – .*\.pdf$/.test(x.name) && gone.indexOf(x.id) < 0) gone.push(x.id); });
            return Promise.all(gone.map(trashFile));
          }).then(function () { return r; });
        });
      }).then(function (r) {
        STORE.pdf = { id: r.id, url: r.webViewLink || (STORE.pdf && STORE.pdf.url) || '', date: stampFr() }; STORE.pdfStale = false;
        return persistNow().then(function () { return { url: STORE.pdf.url, date: STORE.pdf.date, folder: DRV.root.name, warn: '' }; });
      });
    });
  },
  importOldVersion: function (rows) {
    var n = { flights: 0, review: 0, documents: 0, reports: 0, skipped: 0 };
    var has = {}; STORE.flights.concat(STORE.review).forEach(function (f) { has[f.id] = 1; });
    (rows.flights || []).forEach(function (f) { if (has[f.id]) { n.skipped++; return; } STORE.flights.push(f); n.flights++; });
    (rows.review || []).forEach(function (f) { if (has[f.id]) { n.skipped++; return; } STORE.review.push(f); n.review++; });
    var hasDoc = {}; STORE.documents.forEach(function (d) { hasDoc[d.id] = 1; });
    (rows.documents || []).forEach(function (d) { if (!hasDoc[d.id]) { STORE.documents.push(d); n.documents++; } });
    if ((rows.reports || []).length && !STORE.reports.length) { STORE.reports = rows.reports; n.reports = rows.reports.length; }
    return persist().then(function () { var d = publicData(); d.importResult = n; return d; });
  }
};

function docFileName(doc, mime, n) {
  var LABELS = { licence: 'Licence', qualif: 'Qualification', medical: 'Certificat médical', fcl055: 'Compétence linguistique FCL.055', autre: 'Autre document' };
  var ext = ({ 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/heif': 'heif', 'image/webp': 'webp' })[mime] || 'bin';
  var cat = LABELS[doc.cat] || 'Document', w = cat.split(' ')[0].toLowerCase();
  var base = [String(doc.title || '').toLowerCase().indexOf(w) >= 0 ? '' : cat, doc.title, doc.number ? 'n° ' + doc.number : '', doc.expiry ? 'exp ' + doc.expiry : '']
    .filter(Boolean).join(' - ').replace(/[\\\/:*?"<>|]+/g, '_').slice(0, 120);
  return base + (n > 1 ? ' (' + n + ')' : '') + '.' + ext;
}

/* ---------------------------------------------------------------- Import de l'ancienne version (fichier Excel de la base Google Sheet) */
var XLSX_URL = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';
function readOldWorkbook(file) {
  return loadScriptOnce(XLSX_URL, 'XLSX').then(function () { return file.arrayBuffer(); }).then(function (buf) {
    var wb = XLSX.read(buf, { type: 'array', cellDates: false, raw: true });
    var sheet = function (n) { var ws = wb.Sheets[n]; return ws ? XLSX.utils.sheet_to_json(ws, { defval: '', raw: false }) : []; };
    var NUM = ['total', 'ldgDay', 'ldgNight', 'night', 'ifr', 'pic', 'copi', 'dual', 'instr', 'xc', 'actInst', 'simInst', 'appNo', 'drops', 'conf'];
    var row = function (r) { var o = {}; for (var k in r) { if (!k || /^__/.test(k)) continue; o[k] = NUM.indexOf(k) >= 0 ? (Number(r[k]) || 0) : String(r[k]); } o.id = o.id || uuid(); o.updated = o.updated || nowIso(); return o; };
    var flights = sheet('Vols').filter(function (r) { return r.id || r.date; }).map(row);
    var review = sheet('À vérifier').filter(function (r) { return r.id || r.date; }).map(row);
    var documents = sheet('Documents').filter(function (r) { return r.id && r.title; }).map(function (r) { var o = {}; for (var k in r) o[k] = String(r[k]); o.updated = o.updated || nowIso(); return o; });
    var reports = sheet('Reports').filter(function (r) { return r.type && String(r.type).indexOf('↑') !== 0; }).map(function (r) {
      var o = { type: String(r.type).trim(), cat: String(r.cat || 'SE').trim() };
      ['total', 'night', 'ifr', 'pic', 'copi', 'dual', 'instr', 'fstd'].forEach(function (k) { o[k] = parseHM_(r[k]); });
      o.ldgDay = Number(r.ldgDay) || 0; o.ldgNight = Number(r.ldgNight) || 0; return o;
    });
    if (!flights.length && !review.length && !reports.length && !documents.length) throw new Error('Aucun onglet « Vols » reconnu dans ce fichier. Télécharge bien la feuille « Carnet de vol – base de données » au format Excel.');
    return { flights: flights, review: review, documents: documents, reports: reports };
  });
}
var SCRIPT_CACHE = {};
function loadScriptOnce(src, globalName) {
  if (globalName && window[globalName]) return Promise.resolve();
  if (!SCRIPT_CACHE[src]) SCRIPT_CACHE[src] = new Promise(function (ok, ko) {
    var s = document.createElement('script'); s.src = src; s.onload = function () { ok(); };
    s.onerror = function () { delete SCRIPT_CACHE[src]; ko(new Error('chargement impossible : ' + src)); }; document.head.appendChild(s);
  });
  return SCRIPT_CACHE[src];
}

/* ---------------------------------------------------------------- PDF de sauvegarde (format EASA, mise en page propre à l'appli, généré dans le navigateur) */
var JSPDF_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
var AUTOTABLE_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js';
function pdfText(s) { return String(s == null ? '' : s).replace(/[^\x20-\x7E -ÿ–—’€]/g, ''); }
/* ===== PDF : couverture, récapitulatif, puis doubles pages au format EASA (charte graphique propre à l'appli) ===== */
var PDFC = {
  leather: [19, 35, 61], leather2: [27, 47, 79], gold: [226, 160, 82], goldLight: [246, 216, 176],
  paper: [255, 255, 255], shade: [238, 244, 239], shade2: [226, 237, 229], line: [31, 91, 58], ink: [20, 32, 26], red: [178, 52, 40], title: [138, 109, 43]
};
function pdfFill(doc, c) { doc.setFillColor(c[0], c[1], c[2]); }
function pdfDraw(doc, c) { doc.setDrawColor(c[0], c[1], c[2]); }
function pdfInk(doc, c) { doc.setTextColor(c[0], c[1], c[2]); }
function hSplit(min) { min = Math.round(Number(min) || 0); if (!min) return ['', '']; return [String(Math.floor(min / 60)), ('0' + (min % 60)).slice(-2)]; }
function hSplit0(min) { var s = hSplit(min); return s[0] ? s : ['0', '00']; }

/* Logo de l'appli (fichier logo-amber-1400.png du site), chargé une fois puis incrusté dans le PDF. */
var LOGO_DATA = null;
function loadLogo() {
  if (LOGO_DATA !== null) return Promise.resolve(LOGO_DATA);
  return fetch('logo-amber-1400.png').then(function (r) { if (!r.ok) throw 0; return r.blob(); }).then(blobToDataUrl)
    .then(function (u) { return new Promise(function (ok) { var im = new Image(); im.onload = function () { LOGO_DATA = { url: u, ratio: im.naturalWidth / im.naturalHeight }; ok(LOGO_DATA); }; im.onerror = function () { LOGO_DATA = false; ok(false); }; im.src = u; }); })
    .catch(function () { LOGO_DATA = false; return false; });
}
function pdfEmblem(doc, cx, cy, widthMm) {
  if (!LOGO_DATA) return;
  var w = widthMm, h = w / LOGO_DATA.ratio;
  doc.addImage(LOGO_DATA.url, 'PNG', cx - w / 2, cy - h / 2, w, h, 'logo', 'FAST');
}

function pdfCover(doc, data, flights) {
  pdfFill(doc, PDFC.leather); doc.rect(0, 0, 297, 210, 'F');
  // grain du cuir
  pdfFill(doc, PDFC.leather2);
  for (var i = 0; i < 260; i++) { var x = (i * 73.13) % 297, y = (i * 41.7) % 210; doc.circle(x, y, 0.35 + (i % 3) * 0.15, 'F'); }
  pdfDraw(doc, PDFC.gold); doc.setLineWidth(1.2); doc.rect(12, 12, 273, 186);
  doc.setLineWidth(0.35); doc.rect(15, 15, 267, 180);
  // filets d'angle
  [[15, 15, 1, 1], [282, 15, -1, 1], [15, 195, 1, -1], [282, 195, -1, -1]].forEach(function (c) {
    doc.line(c[0] + c[2] * 4, c[1] + c[3] * 4, c[0] + c[2] * 14, c[1] + c[3] * 4); doc.line(c[0] + c[2] * 4, c[1] + c[3] * 4, c[0] + c[2] * 4, c[1] + c[3] * 14);
  });
  pdfEmblem(doc, 148.5, 68, 120);
  pdfInk(doc, PDFC.gold); doc.setFont('times', 'bold'); doc.setFontSize(40);
  doc.text(pdfText(String(CONFIG.brand || 'Carnet de vol').toUpperCase()), 148.5, 104, { align: 'center' });
  doc.setFontSize(14); doc.setFont('helvetica', 'normal'); doc.text('P I L O T   L O G B O O K   ·   E A S A', 148.5, 116, { align: 'center' });
  doc.setLineWidth(0.5); doc.line(108, 124, 189, 124);
  doc.setFont('times', 'bold'); doc.setFontSize(20); pdfInk(doc, PDFC.goldLight);
  doc.text(pdfText(data.settings.name || ''), 148.5, 140, { align: 'center' });
  var d0 = flights.length ? flights[0].date : '', d1 = flights.length ? flights[flights.length - 1].date : '';
  doc.setFont('times', 'normal'); doc.setFontSize(11);
  if (d0) doc.text('Vols du ' + dmy4(d0) + ' au ' + dmy4(d1), 148.5, 150, { align: 'center' });
  var st = data.settings || {}, info = [];
  if (st.address) info.push(String(st.address).replace(/\s*\n\s*/g, ', '));
  if (st.licence) info.push('Licence n° ' + st.licence);
  if (info.length) { doc.setFontSize(10); doc.text(pdfText(info.join('   ·   ')), 148.5, 158, { align: 'center', maxWidth: 230 }); }
  doc.setFontSize(9); pdfInk(doc, PDFC.gold);
  doc.text('Sauvegarde générée le ' + stampFr() + ' — données conservées dans le Google Drive du pilote', 148.5, 186, { align: 'center' });
}
function dmy4(iso) { var p = String(iso || '').split('-'); return p.length === 3 ? p[2] + '/' + p[1] + '/' + p[0] : ''; }

function pdfPaper(doc, single) {
  pdfFill(doc, [255, 255, 255]); doc.rect(0, 0, 297, 210, 'F');
  if (single !== false) return;
  // pli central (reliure)
  [[0.0, [208, 220, 232]], [1.2, [219, 229, 239]], [2.4, [229, 237, 244]]].forEach(function (g) {
    pdfFill(doc, g[1]); doc.rect(148.5 - 3.6 + g[0], 5, 7.2 - 2 * g[0], 200, 'F');
  });
  pdfDraw(doc, [170, 190, 210]); doc.setLineWidth(0.2); doc.line(148.5, 5, 148.5, 205);
}

var MISSION_PDF = { FEU: 'FEU', GUERRE: 'GUERRE/OPEX', SAR: 'SAR', EVASAN: 'EVASAN' };
var CS25_RX_ = /^(A2[0-9]{2}|A3[0-9]{2}(NEO|CEO)?|B7[0-9]7|B7[0-9]{2}(MAX)?|ATR(42|72)|DHC8|DASH8|Q400|CRJ[0-9]*|E1[4-9][05]|ERJ1[34]5|EMB1[24]0|F(OKKER)?(28|50|70|100)|BAE146|AVRORJ|SAAB(340|2000)|SF340|DO328|FALCON(50|900|2000|7X|8X|6X)|F(2000|900|7X|8X)|CL(600|601|604|605|650)|CHALLENGER|GLOBAL|GLEX|GLF[456]|G(450|500|550|600|650|700))/;
function isCS25_(data, t) { var k = String(normType_(t) || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), o = (data.settings && data.settings.cs25) || {}; return Object.prototype.hasOwnProperty.call(o, k) ? !!o[k] : CS25_RX_.test(k); }
/* Page de garde, comme la première page d'un vrai carnet : à gauche le titre, à droite la fiche du titulaire */
function pdfTitlePage(doc, data, flights, grand, fwd, nPages) {
  var S0 = data.settings || {}, G = PDFC.line, T = PDFC.title;
  pdfPaper(doc, true);
  // double filet d'encadrement, coins dorés
  pdfDraw(doc, G); doc.setLineWidth(0.9); doc.rect(9, 9, 279, 192); doc.setLineWidth(0.25); doc.rect(11.5, 11.5, 274, 187);
  pdfDraw(doc, T); doc.setLineWidth(0.6);
  [[11.5, 11.5, 1, 1], [285.5, 11.5, -1, 1], [11.5, 198.5, 1, -1], [285.5, 198.5, -1, -1]].forEach(function (c) {
    doc.line(c[0] + c[2] * 3, c[1] + c[3] * 3, c[0] + c[2] * 15, c[1] + c[3] * 3); doc.line(c[0] + c[2] * 3, c[1] + c[3] * 3, c[0] + c[2] * 3, c[1] + c[3] * 15);
  });
  // pli central, comme un carnet ouvert
  pdfDraw(doc, [210, 222, 214]); doc.setLineWidth(0.3); doc.setLineDashPattern([1, 1.4], 0); doc.line(148.5, 18, 148.5, 192); doc.setLineDashPattern([], 0);

  // ---- page de gauche : le titre
  var cx = 80;
  pdfEmblem(doc, cx, 52, 92);
  pdfInk(doc, T); doc.setFont('times', 'bold'); doc.setFontSize(30);
  doc.text('CARNET DE VOL', cx, 92, { align: 'center' });
  doc.setFont('helvetica', 'normal'); doc.setFontSize(11.5); doc.setCharSpace(1.6);
  var plw = doc.getTextWidth('PILOT LOGBOOK') + 1.6 * 12; doc.text('PILOT LOGBOOK', cx - plw / 2, 101); doc.setCharSpace(0);
  pdfDraw(doc, T); doc.setLineWidth(0.5); doc.line(cx - 22, 107, cx + 22, 107);
  doc.setFont('times', 'italic'); doc.setFontSize(10.5); pdfInk(doc, PDFC.ink);
  doc.text('Carnet de vol du pilote', cx, 116, { align: 'center' });
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(110, 120, 115);
  doc.text('Colonnes au format EASA (AMC1 FCL.050)', cx, 122, { align: 'center' });
  // carnet en chiffres
  var d0 = flights.length ? flights[0].date : '', d1 = flights.length ? flights[flights.length - 1].date : '';
  var stats = [['PREMIÈRE ENTRÉE', d0 ? dmy4(d0) : '—'], ['DERNIÈRE ENTRÉE', d1 ? dmy4(d1) : '—'], ['ENTRÉES', String(flights.length)], ['PAGES', String(nPages)]];
  var bx = 27, bw = 106, by = 140, cw = bw / 4;
  pdfDraw(doc, G); doc.setLineWidth(0.3); doc.rect(bx, by, bw, 17);
  stats.forEach(function (st, i) {
    var x = bx + i * cw; if (i) doc.line(x, by, x, by + 17);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(5.8); doc.setTextColor(110, 120, 115); doc.text(st[0], x + cw / 2, by + 5.5, { align: 'center' });
    doc.setFont('helvetica', 'bold'); doc.setFontSize(10); pdfInk(doc, PDFC.ink); doc.text(st[1], x + cw / 2, by + 12.5, { align: 'center' });
  });
  pdfFill(doc, PDFC.shade); doc.rect(bx, by + 21, bw, 15, 'F'); pdfDraw(doc, G); doc.rect(bx, by + 21, bw, 15);
  doc.setFont('helvetica', 'bold'); doc.setFontSize(6.5); doc.setTextColor(90, 100, 95);
  doc.text('TEMPS DE VOL TOTAL AU ' + dmy4(todayParis()), bx + 5, by + 27);
  if (fwd && fwd.total) { doc.setFont('helvetica', 'normal'); doc.setFontSize(6); doc.text('reports du carnet précédent inclus (' + hm0_(fwd.total) + ')', bx + 5, by + 32); }
  doc.setFont('times', 'bold'); doc.setFontSize(17); pdfInk(doc, PDFC.ink); doc.text(hm0_(grand.total || 0), bx + bw - 5, by + 31.5, { align: 'right' });

  // ---- page de droite : le titulaire
  var x0 = 166, x1 = 270, y = 30;
  doc.setFont('helvetica', 'bold'); doc.setFontSize(8); pdfInk(doc, T); doc.setCharSpace(0.8);
  doc.text('TITULAIRE DU CARNET  ·  HOLDER', x0, y); doc.setCharSpace(0);
  pdfDraw(doc, T); doc.setLineWidth(0.4); doc.line(x0, y + 2, x1, y + 2);
  var field = function (lab, en, val, h) {
    y += 11;
    doc.setFont('helvetica', 'bold'); doc.setFontSize(6.3); doc.setTextColor(110, 120, 115); doc.text(lab + '  /  ' + en, x0, y);
    var lines = val ? doc.splitTextToSize(pdfText(val), x1 - x0 - 2) : [];
    doc.setFont('times', 'normal'); doc.setFontSize(13); pdfInk(doc, PDFC.ink);
    lines.slice(0, h || 1).forEach(function (l, i) { doc.text(l, x0 + 1, y + 6.5 + i * 6); });
    pdfDraw(doc, G); doc.setLineWidth(0.2);
    for (var i = 0; i < (h || 1); i++) doc.line(x0, y + 8 + i * 6, x1, y + 8 + i * 6);
    y += (h || 1) * 6 - 2;
  };
  field('NOM ET PRÉNOM', 'NAME', S0.name || '');
  field('ADRESSE', 'ADDRESS', String(S0.address || '').replace(/\s*\n\s*/g, ', '), 3);
  field('LICENCE N°', 'LICENCE NUMBER', S0.licence || '');
  field('CARNET N°', 'LOGBOOK NUMBER', S0.logbookNo || '');
  y += 16;
  doc.setFont('helvetica', 'bold'); doc.setFontSize(6.3); doc.setTextColor(110, 120, 115); doc.text('SIGNATURE DU TITULAIRE  /  HOLDER’S SIGNATURE', x0, y);
  pdfDraw(doc, G); doc.setLineWidth(0.3); doc.rect(x0, y + 3, x1 - x0, 22);
  doc.setFont('helvetica', 'italic'); doc.setFontSize(6.5); doc.setTextColor(120, 130, 125);
  doc.text(doc.splitTextToSize('Je certifie que les inscriptions portées dans ce carnet sont exactes. — I certify that the entries in this log are true.', x1 - x0), x0, y + 31);
  // pied
  doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5); doc.setTextColor(140, 150, 145);
  doc.text('Édition du ' + stampFr() + ' — données conservées dans le Google Drive du titulaire', 148.5, 195, { align: 'center' });
}
function pdfSummary(doc, data, flights, grand, byType) {
  var SECU = !!(data && data.settings && data.settings.secuCiv), S0 = data.settings || {};
  pdfPaper(doc, true);
  pdfInk(doc, PDFC.title); doc.setFont('helvetica', 'bold'); doc.setFontSize(17);
  doc.text('CARNET DE VOL — PILOT LOGBOOK', 12, 16);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10); pdfInk(doc, PDFC.title);
  doc.text(pdfText(S0.name || ''), 12, 22.5);
  doc.setFontSize(8.5); doc.setTextColor(140, 140, 140);
  var sub = 'Sauvegarde générée le ' + stampFr() + ' — ' + flights.length + ' entrée(s)' + ((data.reports || []).length ? ' + reports du carnet précédent' : '') +
    ((data.review || []).length ? ' — ' + data.review.length + ' ligne(s) importée(s) en attente de vérification, non comptées' : '');
  doc.text(pdfText(sub), 12, 27);
  var idl = [S0.address ? String(S0.address).replace(/\s*\n\s*/g, ', ') : '', S0.licence ? 'Licence n° ' + S0.licence : ''].filter(Boolean).join('   ·   ');
  if (idl) doc.text(pdfText(idl), 12, 31);
  var st = { theme: 'grid', styles: { fontSize: 8, cellPadding: 1.3, lineColor: PDFC.line, lineWidth: 0.15, textColor: PDFC.ink, halign: 'center', fillColor: PDFC.paper },
    headStyles: { fillColor: [255, 255, 255], textColor: PDFC.ink, fontStyle: 'bold', fontSize: 7 }, alternateRowStyles: { fillColor: [255, 255, 255] }, margin: { left: 12, right: 12 } };
  var H = function (m) { return hm0_(m); };
  doc.autoTable(Object.assign({}, st, { startY: idl ? 35 : 32,
    head: [[{ content: 'TOTAL', rowSpan: 2 }, { content: 'CATÉGORIE ET CLASSE', colSpan: 3 }, { content: 'CONDITIONS', colSpan: 2 }, { content: 'FONCTION PILOTE', colSpan: 4 }, { content: 'ATTERRISSAGES', colSpan: 2 }, { content: 'SIMULATEUR', rowSpan: 2 }],
      ['Mono SE', 'Multi ME', 'Multi-pilote', 'Nuit', 'IFR', 'CdB / PIC', 'Copilote', 'Double cde', 'Instructeur', 'Jour', 'Nuit']],
    body: [[H(grand.total), H(grand.se), H(grand.me), H(grand.mp), H(grand.night), H(grand.ifr), H(grand.pic), H(grand.copi), H(grand.dual), H(grand.instr), grand.ldgDay, grand.ldgNight, H(grand.fstd)]],
    bodyStyles: { fontStyle: 'bold', fontSize: 10, fillColor: [246, 249, 252] }, columnStyles: { 0: { fillColor: PDFC.shade, fontSize: 12 } } }));
  // Expérience récente
  var lim = function (days) { var t = new Date(); t.setDate(t.getDate() - days); return t.toISOString().slice(0, 10); };
  var rec = function (days) { var o = zero_(), l = lim(days); flights.forEach(function (f) { if (f.date > l) o = add_(o, flightCols_(f)); }); return o; };
  var r90 = rec(90), r365 = rec(365);
  doc.autoTable(Object.assign({}, st, { startY: doc.lastAutoTable.finalY + 4, tableWidth: 130,
    head: [['EXPÉRIENCE RÉCENTE', 'Heures', 'Att. jour', 'Att. nuit', 'IFR']],
    body: [['90 derniers jours', H(r90.total), r90.ldgDay, r90.ldgNight, H(r90.ifr)], ['12 derniers mois', H(r365.total), r365.ldgDay, r365.ldgNight, H(r365.ifr)]],
    columnStyles: { 0: { halign: 'left', fontStyle: 'bold' } } }));
  var types = Object.keys(byType).sort(function (a, b) { return byType[b].total - byType[a].total; });
  if (types.length) doc.autoTable(Object.assign({}, st, { startY: doc.lastAutoTable.finalY + 4,
    head: [['TYPE D\'AVION', 'Total', 'CdB', 'Copilote', 'Double cde', 'Instructeur', 'Nuit', 'IFR', 'Att. J', 'Att. N'].concat(SECU ? ['Largages'] : []).concat(['CS-25'])],
    body: types.map(function (t) { var c = byType[t]; return [pdfText(t), H(c.total), hm_(c.pic), hm_(c.copi), hm_(c.dual), hm_(c.instr), hm_(c.night), hm_(c.ifr), n_(c.ldgDay), n_(c.ldgNight)].concat(SECU ? [n_(c.drops)] : []).concat([isCS25_(data, t) ? 'oui' : '']); }),
    columnStyles: { 0: { halign: 'left', fontStyle: 'bold' }, 1: { fontStyle: 'bold' } } }));
  /* heures sur avions CS-25 / JAR 25 et missions opérationnelles */
  var cs = 0; types.forEach(function (t) { if (isCS25_(data, t)) cs += byType[t].total; });
  var mis = {}; flights.forEach(function (f) { if (f.mission && f.kind !== 'SIM') { var m = mis[f.mission] = mis[f.mission] || { n: 0, t: 0, d: 0 }; m.n++; m.t += Number(f.total) || 0; m.d += Number(f.drops) || 0; } });
  var extra = [['Heures sur avions certifiés CS-25 / JAR 25', H(cs), '']];
  Object.keys(mis).forEach(function (k) { extra.push(['Missions opérationnelles ' + (MISSION_PDF[k] || k) + ' : ' + mis[k].n + ' vol(s)', H(mis[k].t), SECU && mis[k].d ? mis[k].d + ' largage(s)' : '']); });
  doc.autoTable(Object.assign({}, st, { startY: doc.lastAutoTable.finalY + 4, tableWidth: 150,
    head: [['AUTRES TOTAUX (NOT REQUIRED BY EASA)', 'Heures', '']], body: extra, columnStyles: { 0: { halign: 'left', fontStyle: 'bold' } } }));
  var docs = (data.documents || []).slice().sort(function (a, b) { return (a.cat + a.title) < (b.cat + b.title) ? -1 : 1; });
  if (docs.length) {
    var LAB = { licence: 'Licence', qualif: 'Qualification', medical: 'Certificat médical', fcl055: 'FCL.055', autre: 'Autre' }, today = todayParis();
    doc.autoTable(Object.assign({}, st, { startY: doc.lastAutoTable.finalY + 4,
      head: [['LICENCES ET CERTIFICATS', 'Document', 'Numéro', 'Délivré le', 'Valide jusqu\'au', 'État']],
      body: docs.map(function (d) { return [LAB[d.cat] || '', pdfText(d.title), pdfText(d.number), dmy4(d.issued), dmy4(d.expiry), !d.expiry ? 'sans échéance' : d.expiry < today ? 'EXPIRÉ' : 'valide']; }),
      columnStyles: { 0: { halign: 'left' }, 1: { halign: 'left', fontStyle: 'bold' } },
      didParseCell: function (h) { if (h.section === 'body' && h.column.index === 5 && h.cell.raw === 'EXPIRÉ') { h.cell.styles.textColor = PDFC.red; h.cell.styles.fontStyle = 'bold'; } } }));
  }
}

/* Colonnes d'une double page. t:'h' = durée (heures | minutes ombrées), 'n' = nombre, 's' = texte. */
var LEFT_COLS = [
  { k: 'date', w: 12, g: 'DATE (dd/mm/yy)', t: 's' },
  { k: 'depP', w: 9.5, g: 'DEPARTURE', l: 'PLACE', t: 's', sh: 1 },
  { k: 'depT', w: 7.5, g: 'DEPARTURE', l: 'TIME', t: 's', sh: 1 },
  { k: 'arrP', w: 9.5, g: 'ARRIVAL', l: 'PLACE', t: 's' },
  { k: 'arrT', w: 7.5, g: 'ARRIVAL', l: 'TIME', t: 's' },
  { k: 'type', w: 13.5, g: 'AIRCRAFT', l: 'MAKE, MODEL, VARIANT', t: 's', sh: 1 },
  { k: 'reg', w: 12.5, g: 'AIRCRAFT', l: 'REGISTRATION', t: 's', sh: 1 },
  { k: 'se', w: 9.3, g: 'SINGLE PILOT TIME', l: 'SE', t: 'h' },
  { k: 'me', w: 9.3, g: 'SINGLE PILOT TIME', l: 'ME', t: 'h' },
  { k: 'mp', w: 9.3, g: 'MULTI PILOT TIME', t: 'h', sh: 1 },
  { k: 'total', w: 10.6, g: 'TOTAL TIME OF FLIGHT', t: 'h', sh: 2 },
  { k: 'picName', w: 12.5, g: 'NAME PIC', t: 's' },
  { k: 'ldgDay', w: 6, g: 'LANDINGS', l: 'DAY', t: 'n', sh: 1 },
  { k: 'ldgNight', w: 6, g: 'LANDINGS', l: 'NIGHT', t: 'n', sh: 1 }
];
var RIGHT_COLS = [
  { k: 'night', w: 8.8, g: 'OPERATIONAL CONDITION TIME', l: 'NIGHT', t: 'h', sh: 1 },
  { k: 'ifr', w: 8.8, g: 'OPERATIONAL CONDITION TIME', l: 'IFR', t: 'h', sh: 1 },
  { k: 'pic', w: 8.8, g: 'PILOT FUNCTION TIME', l: 'PILOT-IN- COMMAND', t: 'h' },
  { k: 'copi', w: 8.8, g: 'PILOT FUNCTION TIME', l: 'CO-PILOT', t: 'h' },
  { k: 'dual', w: 8.8, g: 'PILOT FUNCTION TIME', l: 'DUAL', t: 'h' },
  { k: 'instr', w: 8.8, g: 'PILOT FUNCTION TIME', l: 'INSTRUC- TOR', t: 'h' },
  { k: 'fsDate', w: 10.5, g: 'FSTD SESSION', l: 'DATE (dd/mm/yy)', t: 's', sh: 2 },
  { k: 'fsType', w: 11, g: 'FSTD SESSION', l: 'TYPE', t: 's', sh: 2 },
  { k: 'fstd', w: 9.5, g: 'FSTD SESSION', l: 'TOTAL TIME OF SESSION', t: 'h', sh: 2 },
  { k: 'xc', w: 8.5, g: 'ADDITIONAL (NOT REQUIRED BY EASA)', l: 'CROSS- COUNTRY', t: 'h', sh: 1 },
  { k: 'simInst', w: 8.5, g: 'ADDITIONAL (NOT REQUIRED BY EASA)', l: 'SIMUL. INSTR.', t: 'h', sh: 1 },
  { k: 'app', w: 9, g: 'ADDITIONAL (NOT REQUIRED BY EASA)', l: 'APPR.', t: 's', sh: 1 },
  { k: 'remarks', w: 23, g: 'REMARKS AND ENDORSEMENTS', t: 's' }
];
/* Option Sécurité civile : colonne « DROPS » dans le bloc additionnel, prise sur la largeur des remarques. */
function rightCols(data) {
  if (!(data.settings && data.settings.secuCiv)) return RIGHT_COLS;
  var c = RIGHT_COLS.map(function (x) { return Object.assign({}, x); }), r = c.pop();
  c.push({ k: 'drops', w: 6.5, g: 'ADDITIONAL (NOT REQUIRED BY EASA)', l: 'DROPS', t: 'n', sh: 1 });
  r.w -= 6.5; c.push(r); return c;
}
var SPREAD = { rows: 18, top: 16, hg: 5.5, hl: 10.5, rh: 8.3, fh: 6.2 };
/* Feuille unique (une page = toutes les colonnes EASA numérotées 1 à 13), même présentation dans l'appli et dans le PDF.
   t : 'h' durée H:MM, 'n' nombre, 's' texte ; w : largeur en mm sur A4 paysage. */
function sheetCols(data) {
  var c = [
    { n: 1, g: 'DATE', g2: '(dd/mm/yy)', k: 'date', w: 13, t: 's' },
    { n: 2, g: 'DEPARTURE', l: 'PLACE', k: 'depP', w: 10, t: 's' }, { n: 2, g: 'DEPARTURE', l: 'TIME', k: 'depT', w: 9, t: 's' },
    { n: 3, g: 'ARRIVAL', l: 'PLACE', k: 'arrP', w: 10, t: 's' }, { n: 3, g: 'ARRIVAL', l: 'TIME', k: 'arrT', w: 9, t: 's' },
    { n: 4, g: 'AIRCRAFT', l: 'TYPE', k: 'type', w: 14.5, t: 's' }, { n: 4, g: 'AIRCRAFT', l: 'REG.', k: 'reg', w: 13, t: 's' },
    { n: 5, g: 'SINGLE PILOT', l: 'SE', k: 'se', w: 10.5, t: 'h' }, { n: 5, g: 'SINGLE PILOT', l: 'ME', k: 'me', w: 10.5, t: 'h' },
    { n: 6, g: 'MULTI PILOT', k: 'mp', w: 10.5, t: 'h' },
    { n: 7, g: 'TOTAL TIME', k: 'total', w: 11, t: 'h', b: 1 },
    { n: 8, g: 'NAME PIC', k: 'picName', w: 27, t: 's' },
    { n: 9, g: 'LANDINGS', l: 'DAY', k: 'ldgDay', w: 8, t: 'n' }, { n: 9, g: 'LANDINGS', l: 'NIGHT', k: 'ldgNight', w: 8, t: 'n' },
    { n: 10, g: 'OPS COND.', l: 'NIGHT', k: 'night', w: 10.5, t: 'h' }, { n: 10, g: 'OPS COND.', l: 'IFR', k: 'ifr', w: 10.5, t: 'h' },
    { n: 11, g: 'PILOT FUNCTION TIME', l: 'PIC', k: 'pic', w: 10.5, t: 'h' }, { n: 11, g: 'PILOT FUNCTION TIME', l: 'CO-PILOT', k: 'copi', w: 10.5, t: 'h' },
    { n: 11, g: 'PILOT FUNCTION TIME', l: 'DUAL', k: 'dual', w: 10.5, t: 'h' }, { n: 11, g: 'PILOT FUNCTION TIME', l: 'INSTR.', k: 'instr', w: 10.5, t: 'h' },
    { n: 12, g: 'FSTD SESSION', l: 'DATE', k: 'fsDate', w: 11, t: 's' }, { n: 12, g: 'FSTD SESSION', l: 'TYPE', k: 'fsType', w: 10, t: 's' }, { n: 12, g: 'FSTD SESSION', l: 'TIME', k: 'fstd', w: 9, t: 'h' }
  ];
  /* colonnes additionnelles (non exigées par l'EASA) : seulement si le carnet en contient, pour ne rien perdre */
  var fl = (data && data.flights) || [], has = function (k) { return fl.some(function (f) { return Number(f[k]) > 0; }); };
  var AD = 'ADDITIONAL (NOT REQUIRED BY EASA)';
  if (has('xc')) c.push({ n: '', g: AD, l: 'X-COUNTRY', k: 'xc', w: 10, t: 'h' });
  if (has('simInst')) c.push({ n: '', g: AD, l: 'SIM. INSTR.', k: 'simInst', w: 10, t: 'h' });
  if (data && data.settings && data.settings.secuCiv) c.push({ n: '', g: AD, l: 'DROPS', k: 'drops', w: 8, t: 'n' });
  if (c[c.length - 1].g === AD && c.filter(function (x) { return x.g === AD; }).length === 1) { var lone = c[c.length - 1]; lone.g = lone.l === 'DROPS' ? 'DROPS' : lone.l; delete lone.l; }
  var used = c.reduce(function (a, x) { return a + x.w; }, 0);
  c.push({ n: 13, g: 'REMARKS AND ENDORSEMENTS', k: 'remarks', w: Math.max(30, 277 - used), t: 's' });
  var tw = c.reduce(function (a, x) { return a + x.w; }, 0);
  if (tw > 277) c.forEach(function (x) { x.w = Math.round(x.w * 277 / tw * 100) / 100; });   /* colonnes en plus : tout se resserre pour tenir sur la page */
  return c;
}
function sheetRow(r) {
  var o = Object.assign({}, r.L, r.R);
  if (r.R.app && String(r.R.app).trim()) o.remarks = (o.remarks ? o.remarks + ' · ' : '') + 'APP ' + String(r.R.app).trim();
  return o;
}

/* Coupe un libellé uniquement entre les mots ; réduit la police jusqu'à ce que chaque mot tienne. */
function fitWords(doc, text, width, size, minSize) {
  var s = size;
  for (; s >= minSize; s -= 0.2) {
    doc.setFontSize(s);
    var words = String(text).split(' '), ok = words.every(function (w) { return doc.getTextWidth(w) <= width; });
    if (ok) break;
  }
  var lines = [], cur = '';
  String(text).split(' ').forEach(function (w) {
    var t = cur ? cur + ' ' + w : w;
    if (doc.getTextWidth(t) <= width || !cur) cur = t; else { lines.push(cur); cur = w; }
  });
  if (cur) lines.push(cur);
  return lines.map(function (l) { return l.replace(/- /g, '-').replace(/-$/, '-'); });
}
function pdfHalf(doc, x0, cols, rows, foot, isLeft, info) {
  var S = SPREAD, yH = S.top, yB = yH + S.hg + S.hl, yF = yB + S.rows * S.rh, y1 = yF + 3 * S.fh;
  var xs = [], x = x0; cols.forEach(function (c) { xs.push(x); x += c.w; }); var x1 = x;
  // fonds de colonnes ombrées en alternance + sous-colonne des minutes
  cols.forEach(function (c, i) {
    if (c.sh) { pdfFill(doc, c.sh === 2 ? PDFC.shade2 : PDFC.shade); doc.rect(xs[i], yH, c.w, y1 - yH, 'F'); }
    if (c.t === 'h') { pdfFill(doc, c.sh ? PDFC.shade2 : PDFC.shade); doc.rect(xs[i] + c.w - 4, yB, 4, y1 - yB, 'F'); }
  });
  // en-têtes : groupes puis libellés
  pdfDraw(doc, PDFC.line); pdfInk(doc, PDFC.ink); doc.setLineWidth(0.18);
  var gi = 0;
  while (gi < cols.length) {
    var gj = gi; while (gj + 1 < cols.length && cols[gj + 1].g === cols[gi].g) gj++;
    var gx0 = xs[gi], gx1 = xs[gj] + cols[gj].w, hasL = cols.slice(gi, gj + 1).some(function (c) { return c.l; });
    doc.setFont('helvetica', 'bold');
    var gtxt = cols[gi].g;
    var lines = fitWords(doc, gtxt, gx1 - gx0 - 1.2, hasL ? 5.6 : 5.4, 3.8);
    if (hasL) { doc.text(lines, (gx0 + gx1) / 2, yH + S.hg / 2 + 0.4 - (lines.length - 1) * 1.1, { align: 'center', baseline: 'middle' }); doc.line(gx0, yH + S.hg, gx1, yH + S.hg); }
    else doc.text(lines, (gx0 + gx1) / 2, yH + (S.hg + S.hl) / 2 - (lines.length - 1) * 1.1, { align: 'center', baseline: 'middle' });
    gi = gj + 1;
  }
  doc.setFont('helvetica', 'normal');
  cols.forEach(function (c, i) {
    if (!c.l) return;
    var ll = fitWords(doc, c.l, c.w - 0.9, 4.7, 3.6);
    doc.text(ll, xs[i] + c.w / 2, yH + S.hg + S.hl / 2 - (ll.length - 1) * 0.95, { align: 'center', baseline: 'middle' });
  });
  // quadrillage
  doc.setLineWidth(0.45); doc.rect(x0, yH, x1 - x0, y1 - yH);
  doc.setLineWidth(0.18);
  for (var r = 0; r <= S.rows; r++) doc.line(x0, yB + r * S.rh, x1, yB + r * S.rh);
  doc.setLineWidth(0.4); doc.line(x0, yF, x1, yF); doc.setLineWidth(0.18);
  for (var f = 1; f < 3; f++) doc.line(x0, yF + f * S.fh, x1, yF + f * S.fh);
  cols.forEach(function (c, i) {
    if (i) { var top = (cols[i - 1].g === c.g && c.l) ? yH + S.hg : yH; doc.line(xs[i], top, xs[i], y1); }
    if (c.t === 'h') { doc.setLineWidth(0.1); doc.line(xs[i] + c.w - 4, yB, xs[i] + c.w - 4, y1); doc.setLineWidth(0.18); }
  });
  // contenu des lignes
  rows.forEach(function (row, ri) {
    var yc = yB + ri * S.rh + S.rh / 2;
    cols.forEach(function (c, i) {
      var v = row[c.k]; if (v === undefined || v === null || v === '' || v === 0) return;
      if (c.t === 'h') {
        var p = hSplit(v); doc.setFont('helvetica', 'normal'); doc.setFontSize(6.6);
        doc.text(p[0], xs[i] + c.w - 4.6, yc, { align: 'right', baseline: 'middle' }); doc.text(p[1], xs[i] + c.w - 2, yc, { align: 'center', baseline: 'middle' });
      } else if (c.k === 'remarks') {
        doc.setFont('helvetica', 'normal'); doc.setFontSize(5.4);
        var rl = doc.splitTextToSize(pdfText(v), c.w - 1.6).slice(0, 3);
        doc.text(rl, xs[i] + 0.8, yc - (rl.length - 1) * 1.05, { baseline: 'middle' });
      } else {
        doc.setFont('helvetica', c.k === 'date' || c.k === 'depP' || c.k === 'arrP' ? 'bold' : 'normal'); doc.setFontSize(/^(type|reg|fsType|fsDate|depT|arrT|app)$/.test(c.k) ? 5.8 : 6.3);
        var tx = doc.splitTextToSize(pdfText(String(v)), c.w - 1).slice(0, 2);
        doc.text(tx, xs[i] + c.w / 2, yc - (tx.length - 1) * 1.2, { align: 'center', baseline: 'middle' });
      }
    });
  });
  // totaux
  var labels = ['TOTAL THIS PAGE', 'TOTAL FROM PREVIOUS PAGES', 'TOTAL TIME'];
  var firstNum = 0; while (cols[firstNum] && cols[firstNum].t === 's') firstNum++;
  foot.forEach(function (tot, fi) {
    var yc = yF + fi * S.fh + S.fh / 2;
    doc.setFont('helvetica', 'bold');
    if (isLeft) { doc.setFontSize(6.2); doc.text(labels[fi], xs[firstNum] - 2, yc, { align: 'right', baseline: 'middle' }); }
    cols.forEach(function (c, i) {
      if (c.t === 'h') {
        var p = hSplit0(tot[c.k]), fs = 6.4; doc.setFontSize(fs);
        while (doc.getTextWidth(p[0]) > c.w - 4.9 && fs > 4.2) { fs -= 0.2; doc.setFontSize(fs); }
        doc.text(p[0], xs[i] + c.w - 4.5, yc, { align: 'right', baseline: 'middle' }); doc.setFontSize(Math.min(fs, 6)); doc.text(p[1], xs[i] + c.w - 2, yc, { align: 'center', baseline: 'middle' });
      } else if (c.t === 'n') {
        var sv = String(tot[c.k] || 0), fn2 = 6.2; doc.setFontSize(fn2);
        while (doc.getTextWidth(sv) > c.w - 0.8 && fn2 > 4) { fn2 -= 0.2; doc.setFontSize(fn2); }
        doc.text(sv, xs[i] + c.w / 2, yc, { align: 'center', baseline: 'middle' });
      }
    });
  });
  if (isLeft) { // effacer les traits verticaux sous les libellés de totaux
    pdfFill(doc, PDFC.paper); doc.rect(x0 + 0.3, yF + 0.3, xs[firstNum] - x0 - 0.6, 3 * S.fh - 0.6, 'F');
    pdfDraw(doc, PDFC.line); doc.setLineWidth(0.18); for (var f2 = 1; f2 < 3; f2++) doc.line(x0, yF + f2 * S.fh, xs[firstNum], yF + f2 * S.fh);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(6.2); pdfInk(doc, PDFC.ink);
    labels.forEach(function (l, fi) { doc.text(l, xs[firstNum] - 2, yF + fi * S.fh + S.fh / 2, { align: 'right', baseline: 'middle' }); });
  } else { // zone certification + signature dans la colonne remarques
    var rx = xs[cols.length - 1], rw = cols[cols.length - 1].w;
    pdfFill(doc, PDFC.paper); doc.rect(rx + 0.3, yF + 0.3, rw - 0.6, 3 * S.fh - 0.6, 'F');
    doc.setFont('helvetica', 'italic'); doc.setFontSize(4.8); pdfInk(doc, PDFC.ink);
    doc.text(doc.splitTextToSize('I certify that the entries in this log are true.', rw - 2), rx + 1, yF + 2.6);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(5.2); doc.text('PILOT\'S SIGNATURE', rx + 1, y1 - 1.6);
    doc.setLineWidth(0.15); doc.line(rx + 19, y1 - 1.8, rx + rw - 1, y1 - 1.8);
  }
  return { y1: y1 };
}

function pdfSheet(doc, data, rows, foot, name, pageNo, pageCount) {
  var cols = sheetCols(data), S = SPREAD, G = PDFC.line;
  doc.setFont('helvetica', 'bold'); doc.setFontSize(9); pdfInk(doc, PDFC.ink);
  doc.text(name, 10, 11); doc.setFont('helvetica', 'normal'); doc.text('Page ' + pageNo + ' / ' + pageCount, 287, 11, { align: 'right' });
  var head1 = [], head2 = [], i = 0;
  while (i < cols.length) {
    var c = cols[i], j = i; while (j + 1 < cols.length && cols[j + 1].g === c.g && cols[j + 1].l) j++;
    var txt = (c.n !== '' ? c.n + '\n' : '') + c.g + (c.g2 ? '\n' + c.g2 : '');
    if (c.l) { head1.push({ content: txt, colSpan: j - i + 1 }); for (var k = i; k <= j; k++) head2.push(cols[k].l); }
    else head1.push({ content: txt, rowSpan: 2 });
    i = j + 1;
  }
  var cell = function (c, v, foot) { return c.t === 'h' ? (Number(v) ? hm0_(v) : (foot ? '0:00' : '')) : c.t === 'n' ? (Number(v) ? String(v) : (foot ? '0' : '')) : pdfText(v == null ? '' : v); };
  var body = []; for (var r = 0; r < S.rows; r++) { var row = rows[r]; body.push(cols.map(function (c) { return row ? cell(c, row[c.k], false) : ''; })); }
  var first = 0; while (cols[first].t === 's') first++;
  var labs = ['TOTAL THIS PAGE', 'TOTAL FROM PREVIOUS PAGES', 'TOTAL TIME'], fr = foot.map(function (T, fi) {
    var line = [{ content: labs[fi], colSpan: first, styles: { halign: 'right', fontStyle: 'bold' } }];
    cols.slice(first).forEach(function (c, ci) {
      if (c.k === 'remarks') line.push({ content: fi === 0 ? 'I certify that the entries in this log are true.' : fi === 2 ? 'PILOT\'S SIGNATURE :' : '', styles: { halign: 'left', fontStyle: 'normal', fontSize: 5.5 } });
      else line.push({ content: c.t === 's' ? '' : cell(c, T[c.k], true), styles: { fontStyle: 'bold' } });
    });
    return line;
  });
  var cs = {}; cols.forEach(function (c, ci) { cs[ci] = { cellWidth: c.w, halign: c.k === 'picName' || c.k === 'remarks' ? 'left' : 'center', fontStyle: c.b ? 'bold' : 'normal' }; });
  doc.autoTable({ startY: 14, margin: { left: 10, right: 10 }, theme: 'grid', tableWidth: 277,
    head: [head1, head2], body: body.concat(fr), columnStyles: cs,
    styles: { font: 'helvetica', fontSize: 6.3, cellPadding: { top: 1.25, bottom: 1.25, left: 0.8, right: 0.8 }, lineColor: G, lineWidth: 0.2, textColor: PDFC.ink, minCellHeight: 6.2, valign: 'middle', overflow: 'ellipsize', fillColor: [255, 255, 255] },
    headStyles: { fillColor: [255, 255, 255], textColor: PDFC.ink, fontStyle: 'bold', fontSize: 5.6, halign: 'center', valign: 'middle', overflow: 'linebreak', minCellHeight: 5 },
    didParseCell: function (h) { if (h.section === 'body' && h.row.index >= S.rows) { h.cell.styles.fillColor = PDFC.shade; } if (h.section === 'head' && h.row.index === 1) h.cell.styles.fontSize = 5; }
  });
}
function spreadRows(lines) {
  return lines.map(function (f) {
    var c = flightCols_(f), sim = f.kind === 'SIM';
    var rem = (f.mission && MISSION_PDF[f.mission] ? '[' + MISSION_PDF[f.mission] + '] ' : '') + (f.remarks || '');
    // Séance FSTD : selon AMC1 FCL.050, elle se note dans le bloc « FSTD SESSION » (date, type, durée), pas dans les colonnes de vol.
    var L = sim ? { date: '', type: '', reg: '', picName: '' } : { date: dmy_(f.date), type: f.type, reg: f.reg,
      depP: f.depPlace, depT: f.depTime, arrP: f.arrPlace, arrT: f.arrTime,
      picName: f.picName, se: c.se, me: c.me, mp: c.mp, total: sim ? 0 : c.total, ldgDay: c.ldgDay, ldgNight: c.ldgNight };
    var R = { drops: c.drops, night: c.night, ifr: c.ifr, simInst: c.simInst, app: (c.appNo ? c.appNo + ' ' : '') + (f.appType || ''), fstd: c.fstd,
      fsDate: sim ? dmy_(f.date) : '', fsType: sim ? (f.simType || f.type || 'FSTD') : '', xc: c.xc,
      pic: c.pic, copi: c.copi, dual: c.dual, instr: c.instr, remarks: rem };
    return { L: L, R: R };
  });
}

function makePdf(data) {
  return loadScriptOnce(JSPDF_URL, 'jspdf').then(function () { return loadScriptOnce(AUTOTABLE_URL); }).then(loadLogo).then(function () {
    var doc = new window.jspdf.jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4', compress: true });
    doc.setProperties({ title: 'Carnet de vol – ' + (data.settings.name || ''), subject: 'Pilot logbook', creator: 'Carnet de vol' });
    var flights = sortFlights_(data.flights || []);
    var fwd = zero_(); (data.reports || []).forEach(function (r) { fwd = add_(fwd, reportCols_(r)); });
    var grand = fwd; flights.forEach(function (f) { grand = add_(grand, flightCols_(f)); });
    var byType = {};
    (data.reports || []).forEach(function (r) { byType[r.type] = add_(byType[r.type] || zero_(), reportCols_(r)); });
    flights.forEach(function (f) { if (f.kind !== 'SIM') byType[f.type] = add_(byType[f.type] || zero_(), flightCols_(f)); });

    var S = SPREAD, pages = [];
    for (var i = 0; i < Math.max(flights.length, 1); i += S.rows) pages.push(flights.slice(i, i + S.rows));
    pdfTitlePage(doc, data, flights, grand, fwd, pages.length);
    doc.addPage();
    pdfSummary(doc, data, flights, grand, byType);

    /* sommaire : pages réservées maintenant, remplies à la fin avec des liens vers chaque page */
    var PER_IDX = 2 * 30, idxN = Math.ceil(pages.length / PER_IDX), idxFirst = doc.getNumberOfPages() + 1, spreadAt = [], idxRows = [];
    for (var ix = 0; ix < idxN; ix++) { doc.addPage(); pdfPaper(doc, true); }
    var prev = fwd, name = pdfText(data.settings.name || '');
    pages.forEach(function (lines, pi) {
      doc.addPage(); pdfPaper(doc); spreadAt.push(doc.getNumberOfPages());
      var pageTot = zero_(); lines.forEach(function (f) { pageTot = add_(pageTot, flightCols_(f)); });
      var tot = add_(prev, pageTot), rows = spreadRows(lines);
      var years = {}; lines.forEach(function (f) { if (f.date) years[f.date.slice(0, 4)] = 1; });
      var yk = Object.keys(years), info = { year: yk.length === 1 ? yk[0] : '' };
      pdfSheet(doc, data, rows.map(sheetRow), [pageTot, prev, tot], name, pi + 1, pages.length);
      doc.setFont('helvetica', 'normal'); doc.setFontSize(6); doc.setTextColor(120, 120, 120);
      doc.text('Heures en H:MM. Dates jj/mm/aa. Heures de bloc en UTC.', 10, 201);
      doc.setTextColor(30, 80, 150); doc.textWithLink('< Sommaire', 200, 201, { pageNumber: idxFirst + Math.floor(pi / PER_IDX) });
      var ds = lines.map(function (f) { return f.date; }).filter(Boolean);
      idxRows.push([pi + 1, ds.length ? dmy4(ds[0]) : '', ds.length ? dmy4(ds[ds.length - 1]) : '', lines.length, hm0_(pageTot.total), hm0_(tot.total)]);
      prev = tot;
    });
    /* remplissage du sommaire : chaque ligne renvoie à sa page */
    for (ix = 0; ix < idxN; ix++) {
      doc.setPage(idxFirst + ix);
      pdfInk(doc, PDFC.ink); doc.setFont('times', 'bold'); doc.setFontSize(16);
      doc.text('SOMMAIRE — INDEX OF PAGES' + (idxN > 1 ? ' (' + (ix + 1) + '/' + idxN + ')' : ''), 148.5, 16, { align: 'center' });
      doc.setFont('helvetica', 'normal'); doc.setFontSize(7.5);
      doc.text('Touche une ligne pour ouvrir la page. ' + name, 148.5, 22, { align: 'center' });
      var part = idxRows.slice(ix * PER_IDX, (ix + 1) * PER_IDX);
      [part.slice(0, 30), part.slice(30)].forEach(function (col, ci) {
        if (!col.length) return;
        var x0 = ci ? 152 : 12, y = 30;
        doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5); pdfFill(doc, PDFC.shade); doc.rect(x0, y - 4, 133, 5.5, 'F');
        ['PAGE', 'DU / FROM', 'AU / TO', 'VOLS', 'HEURES', 'CUMUL'].forEach(function (t, k) { doc.text(t, x0 + [2, 18, 48, 78, 94, 116][k], y); });
        doc.setFont('helvetica', 'normal');
        col.forEach(function (r, k) {
          var yy = y + 5.6 * (k + 1);
          if (k % 2) { pdfFill(doc, PDFC.shade); doc.rect(x0, yy - 4, 133, 5.6, 'F'); }
          pdfInk(doc, PDFC.ink); doc.setFont('helvetica', 'bold'); doc.setTextColor(30, 80, 150);
          doc.textWithLink('Page ' + r[0], x0 + 2, yy, { pageNumber: spreadAt[r[0] - 1] });
          doc.setFont('helvetica', 'normal'); pdfInk(doc, PDFC.ink);
          doc.text(String(r[1]), x0 + 18, yy); doc.text(String(r[2]), x0 + 48, yy); doc.text(String(r[3]), x0 + 78, yy); doc.text(String(r[4]), x0 + 94, yy); doc.text(String(r[5]), x0 + 116, yy);
          doc.link(x0, yy - 4, 133, 5.6, { pageNumber: spreadAt[r[0] - 1] });
        });
      });
    }
    // numéros de page discrets
    var n = doc.getNumberOfPages();
    for (var p = 2; p <= n; p++) { doc.setPage(p); doc.setFont('helvetica', 'normal'); doc.setFontSize(6); pdfInk(doc, [120, 135, 155]); doc.text(p + ' / ' + n, 287, 201, { align: 'right' }); }
    return doc.output('blob');
  });
}

