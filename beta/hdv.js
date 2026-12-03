/* Import du relevé d'heures militaire « HDV Personnel Aéronef » (SIGAA) — lu par l'outil lui-même, sans service extérieur.
 * Le PDF ou la photo est lu dans le navigateur (moteur libre Tesseract), puis chaque ligne « TYPE  Jour  Nuit  Total »
 * est contrôlée (Jour + Nuit = Total). Le résultat devient des « reports » (heures acquises par type d'avion).
 */
var TESS_BASE = 'https://cdn.jsdelivr.net/npm/';
var TESS_URL = TESS_BASE + 'tesseract.js@6/dist/tesseract.min.js';

function ocrImage(canvasOrBlob, onProgress) {
  return loadScriptOnce(TESS_URL, 'Tesseract').then(function () {
    return Tesseract.createWorker('fra', 1, {
      workerPath: TESS_BASE + 'tesseract.js@6/dist/worker.min.js',
      corePath: TESS_BASE + 'tesseract.js-core@6',
      langPath: TESS_BASE + '@tesseract.js-data/fra/4.0.0_best_int',
      logger: function (m) { if (onProgress && m.status === 'recognizing text') onProgress(m.progress); }
    });
  }).then(function (w) {
    return w.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' })
      .then(function () { return w.recognize(canvasOrBlob); })
      .then(function (r) { return w.terminate().then(function () { return r.data.text || ''; }); });
  });
}

/* Les cases « Nuit » sont écrites en blanc sur bleu foncé : on inverse les zones majoritairement sombres
 * (densité de pixels sombres calculée sur une fenêtre glissante) pour rendre ce texte lisible. */
function invertDarkBoxes(src) {
  var c = document.createElement('canvas'); c.width = src.width; c.height = src.height;
  var x = c.getContext('2d'); x.drawImage(src, 0, 0);
  var d = x.getImageData(0, 0, c.width, c.height), p = d.data, W = c.width, H = c.height;
  var I = new Uint32Array((W + 1) * (H + 1));
  for (var y = 0; y < H; y++) {
    var row = 0;
    for (var xx = 0; xx < W; xx++) {
      var o = (y * W + xx) * 4;
      row += (p[o] * 0.299 + p[o + 1] * 0.587 + p[o + 2] * 0.114) < 100 ? 1 : 0;
      I[(y + 1) * (W + 1) + xx + 1] = I[y * (W + 1) + xx + 1] + row;
    }
  }
  var r = Math.max(6, Math.round(W / 250)), area = (2 * r + 1) * (2 * r + 1);
  for (var y2 = r; y2 < H - r; y2++) for (var x2 = r; x2 < W - r; x2++) {
    var s2 = I[(y2 + r + 1) * (W + 1) + x2 + r + 1] - I[(y2 - r) * (W + 1) + x2 + r + 1] - I[(y2 + r + 1) * (W + 1) + x2 - r] + I[(y2 - r) * (W + 1) + x2 - r];
    if (s2 > area * 0.55) { var q = (y2 * W + x2) * 4; p[q] = 255 - p[q]; p[q + 1] = 255 - p[q + 1]; p[q + 2] = 255 - p[q + 2]; }
  }
  x.putImageData(d, 0, 0);
  return c;
}

/* "1 168h56", "Oh54", "208h30" -> minutes */
function hdvMinutes(s) {
  var m = String(s).replace(/[Oo]/g, '0').replace(/[\s  ]/g, '').match(/^(\d{1,5})h(\d{2})$/);
  return m && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null;
}
function parseHdvText(text) {
  var out = { rows: [], since: '', at: '', name: '', warnings: [], recognized: /HDV|SIGAA|Personnel A[ée]ronef/i.test(text) };
  var m = text.match(/Depuis le\s+(\d{2})\/(\d{2})\/(\d{4})/i); if (m) out.since = m[3] + '-' + m[2] + '-' + m[1];
  m = text.match(/(\d{2})\/(\d{2})\/(\d{4})\s*[àa]\s*\d{1,2}:\d{2}/); if (m) out.at = m[3] + '-' + m[2] + '-' + m[1];
  var TIME = /((?:\d{1,2}[\s  ])?[\dOo]{1,4}h[\dOo]{2})/g;
  text.split(/\r?\n/).forEach(function (line) {
    var l = line.trim(); if (!l) return;
    var tm = l.match(/^([A-Z][A-Z0-9\-\/]{1,14})\s+(.+)$/);
    if (!tm || /^(TOTAL|BILAN|NICOLAS|JOUR|NUIT|CNE|LTT|CDT|COL)$/.test(tm[1])) return;
    var times = (tm[2].match(TIME) || []).map(hdvMinutes).filter(function (v) { return v !== null; });
    if (times.length < 2) return;
    var r = { type: tm[1].replace(/^M20005$/, 'M2000-5'), jour: times[0], nuitRead: times.length >= 3 ? times[1] : null, nuit: null, total: times[times.length - 1], ok: true, note: '' };
    r.nuit = (r.nuitRead !== null && r.jour + r.nuitRead === r.total) ? r.nuitRead : r.total - r.jour;
    if (r.nuit < 0) { r.ok = false; r.note = 'incohérent : jour > total'; }
    out.rows.push(r);
  });
  m = text.match(/Total\s*:\s*([^\n]+)/i);
  if (m) {
    var tot = (m[1].match(TIME) || []).map(hdvMinutes).filter(function (v) { return v !== null; });
    var sum = out.rows.reduce(function (s, r) { return s + r.total; }, 0);
    if (tot.length && tot[tot.length - 1] !== sum) out.warnings.push('Le total général imprimé (' + hm(tot[tot.length - 1]) + ') ne correspond pas à la somme lue (' + hm(sum) + ') : vérifie les lignes.');
    out.printedTotal = tot.length ? tot[tot.length - 1] : null; out.printedJour = tot.length >= 2 ? tot[0] : null; out.sum = sum;
  }
  return out;
}
function hdvFileToCanvases(file) {
  var isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  if (!isPdf) return createImageBitmap(file).then(function (b) { var c = document.createElement('canvas'); c.width = b.width; c.height = b.height; c.getContext('2d').drawImage(b, 0, 0); return [c]; });
  return file.arrayBuffer().then(function (buf) { return loadPdfLib().then(function (lib) { return lib.getDocument({ data: new Uint8Array(buf) }).promise; }); })
    .then(function (pdf) {
      var list = [], seq = Promise.resolve();
      for (var i = 1; i <= Math.min(pdf.numPages, 12); i++) (function (n) {
        seq = seq.then(function () { return pdf.getPage(n); }).then(function (page) {
          var v = page.getViewport({ scale: 3 }); var c = document.createElement('canvas'); c.width = v.width; c.height = v.height;
          var x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
          return page.render({ canvasContext: x, viewport: v }).promise.then(function () { list.push(c); });
        });
      })(i);
      return seq.then(function () { return list; });
    });
}
/* Fusion de deux lectures : la normale (types, jour, total) et l'inversée (nuit, écrite en blanc sur foncé).
 * Une ligne est « contrôlée » quand Jour + Nuit = Total ; sinon la nuit est déduite (Total − Jour) et signalée. */
function mergeHdv(norm, inv) {
  var out = norm; out.text = (norm.text || '') + '\n---\n' + (inv.text || '');
  var byType = {}; inv.rows.forEach(function (r) { byType[r.type] = r; });
  // les lignes que la lecture normale aurait manquées mais que l'inversée a bien lues
  inv.rows.forEach(function (r) {
    if (!norm.rows.some(function (n) { return n.type === r.type || (n.jour === r.jour && n.total === r.total); }) && r.nuitRead !== null && r.jour + r.nuitRead === r.total) norm.rows.push(r);
  });
  out.rows = norm.rows.map(function (n) {
    var m = byType[n.type] || inv.rows.filter(function (r) { return r.total === n.total && r.jour === n.jour; })[0];
    var cands = [n.nuitRead, m ? m.nuitRead : null].filter(function (v) { return v !== null && v !== undefined; });
    var good = cands.filter(function (v) { return n.jour + v === n.total; })[0];
    if (good !== undefined) { n.nuit = good; n.note = ''; n.checked = true; }
    else { n.nuit = n.total - n.jour; n.checked = false; n.note = n.nuit >= 0 ? 'nuit déduite (total − jour) : à vérifier' : 'incohérent : jour > total'; n.ok = n.nuit >= 0; }
    return n;
  });
  var sum = out.rows.reduce(function (s2, r) { return s2 + r.total; }, 0);
  var sumJour = out.rows.reduce(function (s2, r) { return s2 + r.jour; }, 0);
  out.sum = sum; out.sumJour = sumJour;
  out.printedTotal = norm.printedTotal != null ? norm.printedTotal : inv.printedTotal;
  out.printedJour = norm.printedJour != null ? norm.printedJour : inv.printedJour;
  // Si la somme des jours ET la somme des totaux égalent les totaux imprimés, chaque nuit (total − jour) est prouvée.
  out.totalsOk = out.printedTotal === sum && out.printedJour === sumJour;
  if (out.totalsOk) out.rows.forEach(function (r) { if (r.ok && !r.checked) { r.checked = true; r.note = ''; } });
  out.warnings = [];
  if (out.printedJour != null && out.printedJour !== sumJour) out.warnings.push('Le total « Jour » imprimé (' + hm(out.printedJour) + ') ne correspond pas à la somme lue (' + hm(sumJour) + ').');
  if (out.printedTotal != null && out.printedTotal !== sum) out.warnings.push('Le total général imprimé (' + hm(out.printedTotal) + ') ne correspond pas à la somme lue (' + hm(sum) + ') : une ligne manque ou est mal lue, compare avec ton relevé.');
  return out;
}
/* Lit toutes les pages et garde celle qui contient le tableau par type. */
function readHdv(file, onStep) {
  return hdvFileToCanvases(file).then(function (pages) {
    var best = null, seq = Promise.resolve();
    pages.forEach(function (c, i) {
      seq = seq.then(function () {
        if (best && best.rows.length >= 3) return;
        var step = function (k) { return function (p) { onStep && onStep('Lecture de la page ' + (i + 1) + ' / ' + pages.length + ' (' + k + '/2)…', p); }; };
        var a;
        return ocrImage(c, step(1)).then(function (t) { a = parseHdvText(t); a.text = t; })
          .then(function () { return a.rows.length ? ocrImage(invertDarkBoxes(c), step(2)) : ''; })
          .then(function (t2) { var b = parseHdvText(t2 || ''); b.text = t2; var r = a.rows.length ? mergeHdv(a, b) : a; r.page = i + 1; if (!best || r.rows.length > best.rows.length) best = r; });
      });
    });
    return seq.then(function () { return best || { rows: [], warnings: [] }; });
  });
}
