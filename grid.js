/* Lecteur de pages de carnet SANS IA générative : reconstruit le tableau à partir des mots lus et de leur position.
 *
 * Les mots viennent soit de l'outil lui-même (couche texte d'un PDF numérique, ou Tesseract sur une image imprimée),
 * soit du service Google Cloud Vision (écriture manuscrite) via le relais plafonné.
 * Mot = { t: texte, c: confiance 0..1, v: [[x,y]×4] (coins dans l'ordre haut-gauche, haut-droit, bas-droit, bas-gauche) }
 *
 * Étapes : redressement → repérage des en-têtes imprimés (gabarits « EASA » et « Armée de l'Air ») → position de
 * chaque colonne → découpage en lignes réglées (pas des lignes estimé) → lecture de chaque case → appariement
 * page gauche / page droite → lignes au même format que l'ancien lecteur IA (contrôlées ensuite par le moteur).
 */
var GRID = (function () {

  function norm(s) {
    return String(s || '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[’'`´]/g, "'").trim();
  }
  function key(s) { return norm(s).replace(/[^A-Z0-9]/g, ''); }

  /* ------------------------------------------------------------------ gabarits */
  /* x = position nominale de la colonne sur sa page (0 = bord gauche, 1 = bord droit) ; p = page (0 gauche, 1 droite) ;
     kw = mots d'en-tête possibles (début de mot accepté au-delà de 3 lettres) ; core = colonne toujours présente. */
  var TEMPLATES = [
    { id: 'mil', name: 'Armée de l\'Air', dayOnly: true, cols: [
      { k: 'date', p: 0, x: 0.07, kind: 'day', kw: ['DATE'], no: 1, core: 1 },
      { k: 'fn', p: 0, x: 0.14, kind: 'text', kw: ['FONCTION', 'FONC', 'BORD'], no: 2, core: 1 },
      { k: 'picName', p: 0, x: 0.29, kind: 'text', kw: ['GRADE', 'PILOTE'], no: 3, core: 1 },
      { k: 'typeReg', p: 0, x: 0.51, kind: 'typeReg', kw: ['TYPE', 'NUMERO', 'AVION'], no: 4, core: 1 },
      { k: 'dayTime', p: 0, x: 0.66, kind: 'dur', kw: ['JOUR'], no: 5, core: 1 },
      { k: 'simInst', p: 0, x: 0.77, kind: 'dur', kw: ['CAPOTE', 'SOUS'], no: 6, core: 1 },
      { k: 'actInst', p: 0, x: 0.87, kind: 'dur', kw: ['NUAGES', 'DANS'], no: 7, core: 1 },
      { k: 'night', p: 0, x: 0.96, kind: 'dur', kw: ['NUIT'], no: 8, core: 1 },
      { k: 'total', p: 1, x: 0.08, kind: 'dur', kw: ['DUREE', 'TOTALE'], no: 9, core: 1 },
      { k: 'ldg', p: 1, x: 0.19, kind: 'int', kw: ['ATTERRIS', 'ATTERRISSAGES'], no: 10, core: 1 },
      { k: 'amv', p: 1, x: 0.27, kind: 'int', kw: ['AMV', 'A.M.V'], no: 11, core: 1 },
      { k: 'nature', p: 1, x: 0.47, kind: 'text', kw: ['NATURE', 'SERVICE'], no: 12, core: 1 },
      { k: 'coef', p: 1, x: 0.68, kind: 'skip', kw: ['COEFFICIENT', 'COEF'], no: 13, core: 1 },
      { k: 'obs', p: 1, x: 0.87, kind: 'text', kw: ['OBSERVATIONS', 'OBSERV'], no: 14, core: 1 }
    ] },
    { id: 'easa', name: 'EASA', cols: [
      { k: 'date', p: 0, x: 0.05, kind: 'date', kw: ['DATE'], core: 1 },
      { k: 'depPlace', p: 0, x: 0.12, kind: 'place', kw: ['PLACE', 'LIEU'], core: 1 },
      { k: '_dep', p: 0, x: 0.145, kind: 'anchor', kw: ['DEPARTURE', 'DEPART'] },
      { k: 'depTime', p: 0, x: 0.17, kind: 'tod', kw: ['TIME', 'HEURE'], core: 1 },
      { k: 'arrPlace', p: 0, x: 0.22, kind: 'place', kw: ['PLACE', 'LIEU'], core: 1 },
      { k: '_arr', p: 0, x: 0.245, kind: 'anchor', kw: ['ARRIVAL', 'ARRIVEE'] },
      { k: 'arrTime', p: 0, x: 0.27, kind: 'tod', kw: ['TIME', 'HEURE'], core: 1 },
      { k: 'type', p: 0, x: 0.34, kind: 'text', kw: ['MAKE', 'MODEL', 'CONSTRUCTEUR', 'MODELE', 'TYPE'], core: 1 },
      { k: '_acft', p: 0, x: 0.38, kind: 'anchor', kw: ['AIRCRAFT', 'AERONEF'] },
      { k: 'reg', p: 0, x: 0.43, kind: 'reg', kw: ['REGISTRATION', 'IMMATRICULATION', 'IMMAT'], core: 1 },
      { k: 'se', p: 0, x: 0.52, kind: 'dur', kw: ['SE', 'MONOMOTEUR', 'MONO'], core: 1 },
      { k: '_sp', p: 0, x: 0.565, kind: 'anchor', kw: ['SINGLE'] },
      { k: 'me', p: 0, x: 0.61, kind: 'dur', kw: ['ME', 'MULTIMOTEUR'], core: 1 },
      { k: 'mp', p: 0, x: 0.69, kind: 'dur', kw: ['MULTI', 'MULTI-PILOT', 'MULTI-PILOTE'], core: 1 },
      { k: 'total', p: 0, x: 0.77, kind: 'dur', kw: ['TOTAL', 'DUREE'], core: 1 },
      { k: 'picName', p: 0, x: 0.86, kind: 'text', kw: ['NAME', 'NOM', 'COMMANDANT'], core: 1 },
      { k: 'ldgDay', p: 0, x: 0.925, kind: 'int', kw: ['DAY', 'JOUR'], core: 1 },
      { k: '_ldg', p: 0, x: 0.945, kind: 'anchor', kw: ['LANDINGS', 'ATTERRISSAGES', 'ATTERRIS'] },
      { k: 'ldgNight', p: 0, x: 0.965, kind: 'int', kw: ['NIGHT', 'NUIT'], core: 1 },
      { k: 'night', p: 1, x: 0.05, kind: 'dur', kw: ['NIGHT', 'NUIT'], core: 1 },
      { k: '_op', p: 1, x: 0.085, kind: 'anchor', kw: ['OPERATIONAL', 'OPERATIONNELLES'] },
      { k: 'ifr', p: 1, x: 0.12, kind: 'dur', kw: ['IFR'], core: 1 },
      { k: 'pic', p: 1, x: 0.20, kind: 'dur', kw: ['PILOT-IN-', 'PILOT-IN-COMMAND', 'COMMAND', 'PIC'], core: 1 },
      { k: 'copi', p: 1, x: 0.27, kind: 'dur', kw: ['CO-PILOT', 'COPILOT', 'COPILOTE'], core: 1 },
      { k: 'dual', p: 1, x: 0.34, kind: 'dur', kw: ['DUAL', 'DOUBLE'], core: 1 },
      { k: 'instr', p: 1, x: 0.41, kind: 'dur', kw: ['INSTRUCTOR', 'INSTRUCTEUR', 'INSTRUC-'], core: 1 },
      { k: 'fsDate', p: 1, x: 0.48, kind: 'date', kw: ['DATE'], core: 1 },
      { k: '_fstd', p: 1, x: 0.52, kind: 'anchor', kw: ['FSTD', 'SEANCES', 'SYNTHETIQUES', 'SYNTHETIC'] },
      { k: 'fsType', p: 1, x: 0.54, kind: 'text', kw: ['TYPE'], core: 1 },
      { k: 'fsTime', p: 1, x: 0.60, kind: 'dur', kw: ['SESSION', 'TOTAL'], core: 1 },
      { k: 'xc', p: 1, x: 0.65, kind: 'dur', kw: ['CROSS-', 'CROSS', 'NAVIGATION'] },
      { k: 'simInst', p: 1, x: 0.69, kind: 'dur', kw: ['SIMUL.', 'SIMUL', 'CAPOTE'] },
      { k: 'app', p: 1, x: 0.73, kind: 'text', kw: ['APPR.', 'APPR', 'APCH'] },
      { k: 'drops', p: 1, x: 0.76, kind: 'int', kw: ['DROPS', 'LARGAGES'] },
      { k: 'remarks', p: 1, x: 0.88, kind: 'text', kw: ['REMARKS', 'REMARQUES', 'ENDORSEMENTS', 'APPOSITIONS'], core: 1 }
    ] }
  ];
  var MONTHS = ['JANV', 'FEV', 'MARS', 'AVR', 'MAI', 'JUIN', 'JUIL', 'AOUT', 'SEPT', 'OCT', 'NOV', 'DEC'];
  var MONTHS_EN = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

  /* ------------------------------------------------------------------ géométrie */
  function prep(words) {
    return words.filter(function (w) { return w && String(w.t || '').trim(); }).map(function (w) {
      var v = w.v, xs = v.map(function (p) { return p[0]; }), ys = v.map(function (p) { return p[1]; });
      return { t: String(w.t).trim(), c: w.c == null ? 0.9 : w.c, v: v,
        x0: Math.min.apply(null, xs), x1: Math.max.apply(null, xs), y0: Math.min.apply(null, ys), y1: Math.max.apply(null, ys),
        ang: Math.atan2(v[1][1] - v[0][1], v[1][0] - v[0][0]) };
    });
  }
  /* Rotation autour du centre de l'image (redresse une photo prise de travers). */
  function rotate(ws, ang, W, H) {
    var c = Math.cos(-ang), s = Math.sin(-ang), cx = W / 2, cy = H / 2;
    ws.forEach(function (w) {
      var pts = w.v.map(function (p) { var dx = p[0] - cx, dy = p[1] - cy; return [cx + dx * c - dy * s, cy + dx * s + dy * c]; });
      var xs = pts.map(function (p) { return p[0]; }), ys = pts.map(function (p) { return p[1]; });
      w.X0 = Math.min.apply(null, xs); w.X1 = Math.max.apply(null, xs); w.Y0 = Math.min.apply(null, ys); w.Y1 = Math.max.apply(null, ys);
      w.X = (w.X0 + w.X1) / 2; w.Y = (w.Y0 + w.Y1) / 2; w.h = w.Y1 - w.Y0;
    });
  }
  function median(a) { if (!a.length) return 0; var b = a.slice().sort(function (x, y) { return x - y; }); var m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; }
  function skewOf(ws) {
    var a = ws.filter(function (w) { return (w.x1 - w.x0) > 2.5 * (w.y1 - w.y0) && w.t.length >= 3; }).map(function (w) { return w.ang; })
      .filter(function (x) { return Math.abs(x) < 0.25; });
    return a.length >= 5 ? median(a) : 0;
  }

  /* ------------------------------------------------------------------ en-têtes */
  function kwMatch(tok, kw) {
    var t = norm(tok).replace(/[^A-Z0-9\-.]/g, ''), k = kw;
    if (!t) return false;
    if (t === k) return true;
    var tk = t.replace(/[^A-Z0-9]/g, ''), kk = k.replace(/[^A-Z0-9]/g, '');
    if (!tk || !kk) return false;
    if (tk === kk) return true;
    return kk.length >= 4 && tk.length >= 4 && (tk.indexOf(kk) === 0 || kk.indexOf(tk) === 0) && Math.min(tk.length, kk.length) >= Math.max(4, kk.length - 3);
  }
  /* Bande d'en-tête : là où se trouvent les mots-clés longs (≥ 4 lettres) d'un gabarit. */
  function headerBand(ws, tpl, H) {
    var hits = [];
    ws.forEach(function (w) {
      tpl.cols.forEach(function (c) { c.kw.forEach(function (k) { if (k.replace(/[^A-Z]/g, '').length >= 4 && kwMatch(w.t, k)) hits.push(w); }); });
    });
    if (hits.length < 3) return null;
    /* garde le groupe vertical le plus dense (un mot « NUIT » écrit dans les remarques ne doit pas compter) */
    var ys = hits.map(function (w) { return w.Y; }).sort(function (a, b) { return a - b; });
    var best = null, span = H * 0.16;
    ys.forEach(function (y) {
      var n = ys.filter(function (z) { return z >= y && z <= y + span; }).length;
      if (!best || n > best.n) best = { n: n, y: y };
    });
    var inb = hits.filter(function (w) { return w.Y >= best.y - 1 && w.Y <= best.y + span; });
    var mh = median(ws.map(function (w) { return w.h; })) || H * 0.01;
    return { top: Math.min.apply(null, inb.map(function (w) { return w.Y0; })) - mh * 1.5,
      bot: Math.max.apply(null, inb.map(function (w) { return w.Y1; })) + mh * 2.2, n: inb.length };
  }

  /* Alignement ordonné colonnes du gabarit ↔ mots d'en-tête (programmation dynamique) */
  function align(tpl, cand, map) {
    var cols = tpl.cols, L = cols.length, T = cand.length;
    var S = [], B = [];
    for (var i = 0; i <= L; i++) { S.push(new Array(T + 1).fill(0)); B.push(new Array(T + 1).fill(0)); }
    for (i = 1; i <= L; i++) for (var j = 1; j <= T; j++) {
      var best = S[i - 1][j], b = 1;
      if (S[i][j - 1] > best) { best = S[i][j - 1]; b = 2; }
      var c = cols[i - 1], w = cand[j - 1];
      if (c.kw.some(function (k) { return w.kws.indexOf(k) >= 0; })) {
        var gain = 1;
        if (map) { var exp = map(c); if (exp != null) gain -= Math.min(0.9, Math.abs(w.X - exp) / map.scale * 3); }
        if (c.kind === 'anchor') gain *= 0.8;
        if (S[i - 1][j - 1] + gain > best) { best = S[i - 1][j - 1] + gain; b = 3; }
      }
      S[i][j] = best; B[i][j] = b;
    }
    var m = {}; i = L; j = T;
    while (i > 0 && j > 0) {
      if (B[i][j] === 3) { m[i - 1] = cand[j - 1]; i--; j--; }
      else if (B[i][j] === 1) i--; else j--;
    }
    return m;
  }
  function fitPage(tpl, m, p) {
    var pts = [];
    tpl.cols.forEach(function (c, i) { if (c.p === p && m[i]) pts.push([c.x, m[i].X]); });
    if (pts.length < 2) return null;
    var n = pts.length, sx = 0, sy = 0, sxx = 0, sxy = 0;
    pts.forEach(function (q) { sx += q[0]; sy += q[1]; sxx += q[0] * q[0]; sxy += q[0] * q[1]; });
    var d = n * sxx - sx * sx; if (Math.abs(d) < 1e-9) return null;
    var a = (n * sxy - sx * sy) / d, b = (sy - a * sx) / n;
    if (a <= 0) return null;
    return { a: a, b: b, n: n, pts: pts.sort(function (u, v) { return u[0] - v[0]; }) };
  }
  /* Position x de chaque colonne : interpolation par morceaux entre les en-têtes trouvés. */
  function colX(fit, x) {
    var P = fit.pts;
    if (x <= P[0][0]) return P[0][1] + (x - P[0][0]) * fit.a;
    if (x >= P[P.length - 1][0]) return P[P.length - 1][1] + (x - P[P.length - 1][0]) * fit.a;
    for (var i = 1; i < P.length; i++) if (x <= P[i][0]) {
      var t = (x - P[i - 1][0]) / (P[i][0] - P[i - 1][0] || 1); return P[i - 1][1] + t * (P[i][1] - P[i - 1][1]);
    }
    return fit.a * x + fit.b;
  }

  function locate(ws, tpl, W, H) {
    var band = headerBand(ws, tpl, H); if (!band) return null;
    var cand = ws.filter(function (w) { return w.Y >= band.top && w.Y <= band.bot; }).map(function (w) {
      var kws = []; tpl.cols.forEach(function (c) { c.kw.forEach(function (k) { if (kws.indexOf(k) < 0 && kwMatch(w.t, k)) kws.push(k); }); });
      return { w: w, X: w.X, Y: w.Y, kws: kws };
    }).filter(function (c) { return c.kws.length; }).sort(function (a, b) { return a.X - b.X; });
    /* numéros de colonnes imprimés (carnet militaire : 1 à 14 sous l'en-tête) */
    if (tpl.cols.some(function (c) { return c.no; })) {
      ws.forEach(function (w) {
        if (w.Y < band.top || w.Y > band.bot + band.n) return;
        if (/^\d{1,2}$/.test(w.t) && w.h < (band.bot - band.top) * 0.4) {
          var col = tpl.cols.filter(function (c) { return c.no === Number(w.t); })[0];
          if (col) { var kk = '#' + w.t; if (col.kw.indexOf(kk) < 0) col.kw.push(kk); cand.push({ w: w, X: w.X, Y: w.Y, kws: [kk] }); }
        }
      });
      cand.sort(function (a, b) { return a.X - b.X; });
    }
    var m = align(tpl, cand, null), fits;
    for (var it = 0; it < 2; it++) {
      fits = [fitPage(tpl, m, 0), fitPage(tpl, m, 1)];
      var mp = function (c) { var f = fits[c.p]; return f ? f.a * c.x + f.b : null; };
      mp.scale = Math.max(1, (fits[0] || fits[1] || { a: W }).a);
      m = align(tpl, cand, mp);
    }
    fits = [fitPage(tpl, m, 0), fitPage(tpl, m, 1)];
    var found = Object.keys(m).length;
    /* « Corrige » les numéros ajoutés dynamiquement pour le prochain appel */
    tpl.cols.forEach(function (c) { c.kw = c.kw.filter(function (k) { return k.charAt(0) !== '#'; }); });
    return { tpl: tpl, m: m, fits: fits, band: band, found: found };
  }

  /* ------------------------------------------------------------------ lignes réglées */
  /* Cherche le pas (hauteur d'une ligne) qui place le plus de mots au milieu des cases, avec une légère dérive
     (perspective : les lignes du bas d'une photo paraissent plus hautes). */
  function rowModel(ws, y0, yEnd, fixPh) {
    var ys = ws.map(function (w) { return w.Y; }).filter(function (y) { return y > y0 && y < yEnd; });
    if (ys.length < 3) return null;
    var hs = median(ws.map(function (w) { return w.h; })) || 10;
    var best = null, all = [];
    for (var p = hs * 1.05; p <= hs * 4.2; p *= 1.006) {
      for (var k = -0.25; k <= 0.25001; k += 0.05) {
        for (var ph = fixPh != null ? fixPh : -0.45; ph <= (fixPh != null ? fixPh : 0.45) + 1e-6; ph += 0.05) {
          var s = 0;
          for (var i = 0; i < ys.length; i++) {
            var u = idx(ys[i], y0, p, k, yEnd) - ph;
            s += Math.cos(2 * Math.PI * (u - 0.5));
          }
          s = s / ys.length - 0.02 * Math.abs(k) - 0.02 * Math.abs(ph);
          all.push({ s: s, p: p, k: k, ph: ph });
          if (!best || s > best.s) best = { s: s, p: p, k: k, ph: ph };
        }
      }
    }
    /* Un pas deux fois plus petit « explique » aussi les mots (harmonique) : on garde le plus GRAND pas presque aussi bon. */
    var top = best.s, pick = best;
    all.forEach(function (c) { if (c.s >= top - 0.04 && c.p > pick.p * 1.3) pick = c; });
    if (pick !== best) { var b2 = null; all.forEach(function (c) { if (Math.abs(c.p - pick.p) < pick.p * 0.08 && (!b2 || c.s > b2.s)) b2 = c; }); pick = b2 || pick; }
    best = pick;
    best.y0 = y0; best.yEnd = yEnd;
    return best;
  }
  function idx(y, y0, p, k, yEnd) {
    var L = Math.max(1, yEnd - y0), kk = k / L, d = y - y0;
    return Math.abs(kk) < 1e-9 ? d / p : Math.log(1 + kk * d) / (kk * p);
  }
  function rowOf(rm, y) { return Math.floor(idx(y, rm.y0, rm.p, rm.k, rm.yEnd) - rm.ph); }

  /* ------------------------------------------------------------------ lecture des cases */
  var SUP = { '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9' };
  function fixDigits(s) {
    return String(s).replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/g, function (c) { return SUP[c]; }).replace(/[Oo]/g, '0').replace(/[lI|!\]\[(){}]/g, '1').replace(/[Ss](?=\d)|(?<=\d)[Ss]/g, '5').replace(/[Zz](?=\d)|(?<=\d)[Zz]/g, '2');
  }
  function dur(cell, maxH) {
    maxH = maxH || 30;
    var s = fixDigits(cell).replace(/\s+/g, ' ').trim();
    if (!s || /^[-–—.]+$/.test(s)) return '';
    var m;
    if ((m = s.match(/^(\d{1,3})\s*[:hH.,' ]\s*(\d{2})$/)) && Number(m[2]) < 60) return Number(m[1]) + ':' + m[2];
    if ((m = s.match(/^(\d{1,2})(\d{2})$/)) && Number(m[2]) < 60 && Number(m[1]) <= maxH) return Number(m[1]) + ':' + m[2];
    if ((m = s.match(/^(\d{1,2})\s*[hH]$/)) || (m = s.match(/^(\d)$/))) return Number(m[1]) + ':00';
    if ((m = s.match(/^(\d{1,2})[.,](\d)$/))) return Number(m[1]) + ':' + String(Math.round(Number('0.' + m[2]) * 60)).padStart(2, '0');
    if ((m = s.match(/^:?(\d{2})$/)) && Number(m[1]) < 60) return '0:' + m[1];
    return '?' + s;
  }
  function tod(cell) {
    var s = fixDigits(cell).replace(/\s+/g, ' ').trim(), m;
    if (!s) return '';
    if ((m = s.match(/^(\d{1,2})\s*[:hH. ]?\s*(\d{2})$/)) && Number(m[1]) < 24 && Number(m[2]) < 60) return String(m[1]).padStart(2, '0') + ':' + m[2];
    return '';
  }
  function int(cell) {
    var s = fixDigits(cell).replace(/\s+/g, '');
    if (!s || /^[-–—.]+$/.test(s)) return '';
    var m = s.match(/^(\d{1,3})$/); return m ? String(Number(m[1])) : '';
  }
  function dateCell(cell, ctx) {
    if (/[A-Za-zÀ-ÿ]{3,}/.test(String(cell))) return { date: '', raw: cell, ys: 'unknown' };
    var s = fixDigits(String(cell).replace(/[iıíj]/g, '1')).replace(/\s+/g, '').replace(/[^0-9\/.\-]/g, ''), m;
    if ((m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2}|\d{4})$/))) {
      var y = m[3].length === 2 ? (Number(m[3]) > 50 ? '19' : '20') + m[3] : m[3];
      return { date: y + '-' + pad(m[2]) + '-' + pad(m[1]), raw: cell, ys: 'written' };
    }
    if ((m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})$/)) && ctx.year)
      return { date: ctx.year + '-' + pad(m[2]) + '-' + pad(m[1]), raw: cell, ys: ctx.yearSrc || 'page' };
    if ((m = s.match(/^(\d{1,2})$/)) && ctx.year && ctx.month && Number(m[1]) >= 1 && Number(m[1]) <= 31)
      return { date: ctx.year + '-' + pad(ctx.month) + '-' + pad(m[1]), raw: cell, ys: ctx.yearSrc || 'page' };
    return { date: '', raw: cell, ys: 'unknown' };
  }
  function pad(n) { return String(Number(n)).padStart(2, '0'); }
  function typeReg(cell) {
    var s = norm(cell).replace(/\s+/g, ' ');
    var m = s.match(/^(.*?)(?:\s*N\s*[°O'’"º.:]?\s*|\s+)(\d{1,4})\s*$/);
    var ty = (m ? m[1] : s).replace(/[^A-Z0-9\- ]/g, '').trim(), reg = m ? m[2] : '';
    var k2 = ty.replace(/[^A-Z0-9]/g, '');
    if (/^(AJ|A[JI]E?[TVY]|ALPHA|ALPHAJET|AJET)/.test(k2)) ty = 'ALPHAJET';
    else if (/^TB3/.test(k2)) ty = 'TB30';
    else if (/^(M|MIRAGE)?2000/.test(k2)) { var sx = k2.replace(/^(MIRAGE|M)?2000/, ''); ty = sx === '5' || sx === '5F' || sx === '5MK2' ? 'M2000-5' : 'M2000' + sx; }
    return { type: ty, reg: reg };
  }

  /* ------------------------------------------------------------------ assemblage */
  var MONTH_FULL = ['JANVIER', 'FEVRIER', 'MARS', 'AVRIL', 'MAI', 'JUIN', 'JUILLET', 'AOUT', 'SEPTEMBRE', 'OCTOBRE', 'NOVEMBRE', 'DECEMBRE'];
  function lev(a, b) {
    var d = []; for (var i = 0; i <= a.length; i++) { d[i] = [i]; } for (var j = 1; j <= b.length; j++) d[0][j] = j;
    for (i = 1; i <= a.length; i++) for (j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[a.length][b.length];
  }
  function monthOf(tok) {
    var k = key(tok).replace(/0/g, 'O').replace(/1/g, 'I').replace(/5/g, 'S').replace(/4/g, 'A');
    if (k.length < 3 || k.length > 10) return 0;
    for (var i = 0; i < 12; i++) if (k === MONTH_FULL[i] || (k.length >= 3 && MONTH_FULL[i].indexOf(k) === 0 && k.length >= Math.min(4, MONTH_FULL[i].length)) || k === MONTHS[i]) return i + 1;
    var best = 0, bd = 9, tie = false;
    for (i = 0; i < 12; i++) {
      var d = lev(k, MONTH_FULL[i]), lim = MONTH_FULL[i].length <= 4 ? 1 : 2;
      if (d <= lim) { if (d < bd) { bd = d; best = i + 1; tie = false; } else if (d === bd) tie = true; }
    }
    return tie ? 0 : best;
  }
  function pageCtx(ws, loc, W, H) {
    var top = loc.band.top + (loc.band.bot - loc.band.top) * 0.6, out = { year: '', month: '' };
    var mid = loc.fits[1] && loc.fits[0] ? (colX(loc.fits[0], 1) + colX(loc.fits[1], 0)) / 2 : W / 2;
    ws.forEach(function (w) {
      if (w.Y > top) return;
      var k = key(w.t);
      if (!out.year && /^(19[5-9]\d|20[0-4]\d)$/.test(fixDigits(w.t).replace(/\s/g, ''))) out.year = fixDigits(w.t).replace(/\s/g, '');
      if (!out.month && w.X < mid + W * 0.05) out.month = monthOf(w.t);
    });
    if (!out.month) ws.forEach(function (w) { if (w.Y > top || out.month) return; var k = key(w.t); for (var i = 0; i < 12; i++) if (k === MONTHS_EN[i] || k === MONTHS[i]) out.month = i + 1; });
    return out;
  }

  function read(words, W, H, opt) {
    opt = opt || {};
    var ws = prep(words);
    var allT = words.map(function (w) { return key(w.t); }).join(' ');
    if (/RECAPITULATION|RECAPITULATIF|BILANANNUEL/.test(allT.replace(/ /g, '')) && (words.map(function (w) { return w.t; }).join(' ').match(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g) || []).length < 3)
      return { ok: false, recap: true, why: 'page de récapitulation (totaux), ignorée', ex: { isLogbookPage: false, rows: [], comment: 'page de récapitulation / bilan : aucun vol à reprendre' } };
    if (ws.length < 8) return { ok: false, why: 'trop peu de texte', ex: { isLogbookPage: false, rows: [] } };
    var ang = opt.noSkew ? 0 : skewOf(ws);
    rotate(ws, ang, W, H);
    var best = null;
    TEMPLATES.forEach(function (tpl0) {
      var tpl = JSON.parse(JSON.stringify(tpl0));
      var loc = locate(ws, tpl, W, H);
      if (loc && (!best || loc.found > best.found)) best = loc;
    });
    if (!best || best.found < 4) return { ok: false, why: 'en-têtes de colonnes non reconnus', ex: { isLogbookPage: false, rows: [] }, words: ws.length };
    var tpl = best.tpl, ctx = pageCtx(ws, best, W, H), seen = { month: ctx.month, year: ctx.year };
    if (opt.force) { if (opt.month) ctx.month = Number(opt.month); if (opt.year) { ctx.year = String(opt.year); ctx.yearSrc = 'page'; } }
    if (!ctx.year && opt.year) { ctx.year = opt.year; ctx.yearSrc = 'inferred'; }
    var FOOT = null, pgFoot = {};
    var view = [0, 1].map(function (p) {
      var f = best.fits[p]; if (!f || f.n < 2 || opt.noSkew) return { ws: ws, best: best };
      var xa = colX(f, 0) - W * 0.02, xb = colX(f, 1) + W * 0.02;
      var pw = ws.filter(function (w) { return w.X >= xa && w.X <= xb && w.Y > best.band.top; });
      var res = skewOf(pw);
      /* skewOf sur des mots déjà redressés globalement : on recalcule l'angle d'origine moins la rotation globale */
      res = res - ang;
      if (Math.abs(res) < 0.004) return { ws: ws, best: best };
      var cx = (xa + xb) / 2, cy = H / 2, cr = Math.cos(-res), sr = Math.sin(-res);
      var wsR = ws.map(function (w) {
        var o = Object.create(w), dx = w.X - cx, dy = w.Y - cy, hw = (w.X1 - w.X0) / 2;
        o.X = cx + dx * cr - dy * sr; o.Y = cy + dx * sr + dy * cr; o.X0 = o.X - hw; o.X1 = o.X + hw; o.Y0 = o.Y - w.h / 2; o.Y1 = o.Y + w.h / 2;
        return o;
      });
      var loc = locate(wsR, tpl, W, H);
      return loc && loc.fits[p] && loc.fits[p].n >= 2 ? { ws: wsR, best: loc, res: res } : { ws: ws, best: best };
    });
    var BEST = best, WS = ws;
    function buildPage(p, forcedEnd, fixPh) {
      var best = view[p].best, ws = view[p].ws;
      var fit = best.fits[p]; if (!fit || fit.n < 2) return null;
      var cols = tpl.cols.map(function (c, i) { return { c: c, i: i, X: colX(fit, c.x), found: !!best.m[i] }; })
        .filter(function (o) { return o.c.p === p && o.c.kind !== 'anchor' && (o.c.core || o.found); })
        .sort(function (a, b) { return a.X - b.X; });
      cols.forEach(function (o, j) {
        var prev = cols[j - 1], next = cols[j + 1];
        o.L = prev ? (prev.X + o.X) / 2 : o.X - (next ? (next.X - o.X) / 2 : W * 0.03);
        o.R = next ? (o.X + next.X) / 2 : o.X + (prev ? (o.X - prev.X) / 2 : W * 0.03);
      });
      /* largeur de la première/dernière colonne : moitié de l'écart moyen (évite d'aspirer la bande de la page voisine) */
      var gap = cols.length > 1 ? (cols[cols.length - 1].X - cols[0].X) / (cols.length - 1) : W * 0.05;
      cols[0].L = Math.max(cols[0].L, cols[0].X - gap * 0.75);
      var last = cols[cols.length - 1]; if (last.c.kind !== 'text') last.R = Math.min(last.R, last.X + gap * 0.75);
      else last.R = last.X + gap * 2.5;
      var xL = cols[0].L, xR = last.R;
      var hb = best.band.bot;
      /* bas de l'en-tête sur CETTE page : les numéros de colonnes / sous-titres les plus bas */
      var anc = []; tpl.cols.forEach(function (c, i) { if (c.p === p && best.m[i]) anc.push(best.m[i].w); });
      var y0 = anc.length ? Math.max.apply(null, anc.map(function (w) { return w.Y1; })) : hb;
      /* pied de page : « TOTAL … » sous les données */
      var foot = ws.filter(function (w) { return w.Y > y0 && w.X >= xL && w.X <= xR && /^(TOTAL|TOTAUX|REPORT|CARNET|PAGE|BILAN)$/.test(key(w.t)) && w.X < cols[Math.min(cols.length - 1, 3)].R + gap * 6; })
        .sort(function (a, b) { return a.Y - b.Y; })[0];
      if (foot && (!FOOT || foot.Y0 < FOOT)) FOOT = foot.Y0;
      var yEnd = forcedEnd || (foot ? foot.Y0 - 2 : H);
      pgFoot[p] = !!foot;
      var data = ws.filter(function (w) { return w.X >= xL && w.X <= xR && w.Y > y0 + 1 && w.Y < yEnd; });
      var rm = rowModel(data, y0, yEnd, fixPh);
      var rows = {};
      if (rm) data.forEach(function (w) {
        var r = rowOf(rm, w.Y); if (r < 0) return;
        var col = null; for (var j = 0; j < cols.length; j++) if (w.X >= cols[j].L && w.X < cols[j].R) { col = cols[j]; break; }
        if (!col) return;
        (rows[r] = rows[r] || { cells: {}, ws: [] }).ws.push(w);
        (rows[r].cells[col.c.k] = rows[r].cells[col.c.k] || []).push(w);
      });
      /* totaux imprimés en bas de page (EASA : « TOTAL DE LA PAGE / TOTAL THIS PAGE ») */
      var printed = {};
      if (foot) {
        var fws = ws.filter(function (w) { return w.Y > foot.Y0 - foot.h && w.Y < foot.Y1 + foot.h * 1.2 && w.X >= xL && w.X <= xR; });
        cols.forEach(function (o) { if (o.c.k === 'total') { var t = fws.filter(function (w) { return w.X >= o.L && w.X < o.R; }).sort(function (a, b) { return a.X - b.X; }).map(function (w) { return w.t; }).join(' '); var d = dur(t, 99999); if (d && d.charAt(0) !== '?') printed.pageTotalTime = d; } });
      }
      if (opt.debug) console.log('page', p, 'y0', Math.round(y0), 'yEnd', Math.round(yEnd), 'rm', rm && {p: rm.p.toFixed(1), k: rm.k.toFixed(2), ph: rm.ph.toFixed(2), s: rm.s.toFixed(2)}, 'cols', cols.map(function (o) { return o.c.k + ':' + Math.round(o.L) + '-' + Math.round(o.R); }).join(' '));
      return { p: p, forcedEnd: forcedEnd, cols: cols, rows: rows, rm: rm, y0: y0, yEnd: yEnd, printed: printed, xL: xL, xR: xR };
    }
    var pages = [0, 1].map(function (p) { return buildPage(p, 0); });
    if (FOOT) pages = pages.map(function (pg, p) {
      if (!pg || pg.yEnd <= FOOT + H * 0.02) return pg;
      return buildPage(pg.p, FOOT - 2);
    });
    var pg0 = pages[0], pg1 = pages[1];
    if (pg0 && pg1 && pg0.rm && pg1.rm) {
      var n0 = Object.keys(pg0.rows).length, n1 = Object.keys(pg1.rows).length;
      if (n0 >= n1) pages[1] = buildPage(1, pg1.forcedEnd, pg0.rm.ph); else pages[0] = buildPage(0, pg0.forcedEnd, pg1.rm.ph);
    }
    var keys = {};
    pages.forEach(function (pg) { if (pg) Object.keys(pg.rows).forEach(function (r) { keys[r] = 1; }); });
    var rowsOut = [];
    Object.keys(keys).map(Number).sort(function (a, b) { return a - b; }).forEach(function (r) {
      var cells = {}, allw = [];
      pages.forEach(function (pg) {
        if (!pg || !pg.rows[r]) return;
        var R = pg.rows[r]; allw = allw.concat(R.ws);
        Object.keys(R.cells).forEach(function (k) {
          var cw = R.cells[k].slice().sort(function (a, b) { return a.Y - b.Y; }), lines = [];
          cw.forEach(function (w) { var L = lines[lines.length - 1]; if (L && Math.abs(w.Y - L.y) < Math.max(w.h, L.h) * 0.6) L.ws.push(w); else lines.push({ y: w.Y, h: w.h, ws: [w] }); });
          cells[k] = lines.map(function (L) { return L.ws.sort(function (a, b) { return a.X - b.X; }).map(function (w) { return w.t; }).join(' '); }).join(' ');
        });
      });
      if (!allw.length) return;
      var o = buildRow(tpl, cells, ctx, r + 1);
      if (!o) return;
      var cs = allw.map(function (w) { return w.c; });
      /* confiance de la ligne : lecture des mots (Vision donne ~0,6-0,9 sur du manuscrit) + structure ; les contrôles du moteur font le reste */
      var mc = cs.reduce(function (a, b) { return a + b; }, 0) / cs.length;
      o.confidence = Math.round(Math.max(0.05, Math.min(1, 0.45 + 0.55 * mc - (o._pen || 0))) * 100) / 100;
      delete o._pen;
      var bx = [Math.min.apply(null, allw.map(function (w) { return w.y0; })), Math.min.apply(null, allw.map(function (w) { return w.x0; })),
        Math.max.apply(null, allw.map(function (w) { return w.y1; })), Math.max.apply(null, allw.map(function (w) { return w.x1; }))];
      o.box = [Math.round(bx[0] / H * 1000), Math.round(bx[1] / W * 1000), Math.round(bx[2] / H * 1000), Math.round(bx[3] / W * 1000)];
      rowsOut.push(o);
    });
    while (rowsOut.length && !rowsOut[0].date && !rowsOut[0].totalTime) rowsOut.shift();
    rowsOut.forEach(function (r, i) { r.line = i + 1; });
    var printed = {}; pages.forEach(function (pg) { if (pg && pg.printed.pageTotalTime) printed = pg.printed; });
    if (!rowsOut.length && ws.some(function (w) { return /^(BILAN|TOTAL|TOTAUX|REPORT)$/.test(key(w.t)); }))
      return { ok: false, recap: true, why: 'page sans vol (seulement le bilan / total du mois)', tpl: tpl.id, anchors: best.found,
        ex: { isLogbookPage: false, rows: [], comment: 'page sans vol : seulement le bilan / total du mois' } };
    var dateFound = tpl.cols.some(function (c, i) { return c.k === 'date' && best.m[i]; });
    var dated = rowsOut.filter(function (r) { return r.date; }).length;
    var valid = rowsOut.length > 0 && dated >= Math.max(1, rowsOut.length * 0.5) && (dateFound || dated >= 3);
    /* Carnet militaire : le jour est dans la colonne, le mois et l'année en haut des pages. Illisibles → on demandera. */
    var days = rowsOut.filter(function (r) { return /^\s*\S{1,3}\s*$/.test(r.dateRaw || ''); }).length;
    var needDate = !valid && tpl.dayOnly && rowsOut.length > 0 && days >= rowsOut.length * 0.5 && (!ctx.month || !ctx.year);
    return {
      ok: valid, needDate: needDate, seen: seen,
      why: valid ? '' : needDate ? 'mois ou année illisible en haut de la page' : (rowsOut.length ? 'pas de dates lisibles (ce n\'est peut-être pas une page de vols)' : 'aucune ligne de vol'), tpl: tpl.id, anchors: best.found, skew: ang,
      pagesSeen: pages.filter(Boolean).length, months: ctx,
      ex: { isLogbookPage: true, pageSide: 'full', logbookFormat: tpl.name, timeNotation: 'h:mm', pageYear: ctx.year || '',
        rows: rowsOut, printedTotals: printed, comment: 'lecture par positions (' + tpl.name + ', ' + best.found + ' en-têtes)' }
    };
  }

  function buildRow(tpl, c, ctx, line) {
    var o = { line: line, uncertainFields: [], _pen: 0 }, bad = function (f, pen) { o.uncertainFields.push(f); o._pen += pen || 0.1; };
    var D = function (k, out, maxH) {
      if (!c[k]) return; var d = dur(c[k], maxH);
      if (d.charAt(0) === '?') { bad(out, 0.15); o[out] = ''; } else o[out] = d;
    };
    var d = dateCell(c.date || '', ctx);
    o.date = d.date; o.dateRaw = String(c.date || ''); o.yearSource = d.ys;
    if (!o.date) bad('date', 0.3);
    if (tpl.id === 'mil') {
      o.functionRaw = c.fn || '';
      o.picName = norm(c.picName || '');
      var tr = typeReg(c.typeReg || ''); o.aircraftType = tr.type; o.registration = tr.reg;
      if (c.dayTime && dur(c.dayTime).charAt(0) === '?') {
        var mj = norm(c.dayTime).match(/^\s*(\d{1,4}(?:[\s\-][A-Z]{1,3})?)\s+(\d.*)$/);
        if (mj && dur(mj[2]).charAt(0) !== '?') { if (!o.registration) o.registration = mj[1].replace(/\s+/g, '-'); c.dayTime = mj[2]; }
      }
      var ad = norm((c.coef || '') + ' ' + (c.obs || '')).match(/\b([A-Z]{4})\s*\/\s*([A-Z]{4})\b/);
      if (ad) { o.depPlace = ad[1]; o.arrPlace = ad[2]; c.obs = norm(c.obs || '').replace(/\b[A-Z]{4}\s*\/\s*[A-Z]{4}\b/, '').replace(/^\s*\/\s*[A-Z]{4}\b/, '').replace(/\b[A-Z]{4}\s*\/\s*$/, '').replace(/^[\s\/]+|[\s\/]+$/g, '').trim(); if (!c.obs) delete c.obs; }
      D('dayTime', 'dayTime'); D('simInst', 'simulatedInstrumentTime'); D('actInst', 'actualInstrumentTime'); D('night', 'nightTime'); D('total', 'totalTime');
      if (o.actualInstrumentTime) o.ifrTime = o.actualInstrumentTime;
      if (c.ldg) { o.landingsDay = int(c.ldg); if (!o.landingsDay) bad('landingsDay', 0.05); }
      var rem = [];
      if (c.amv && int(c.amv) && int(c.amv) !== '0') rem.push('AMV ' + int(c.amv));
      if (c.nature) rem.push(c.nature);
      if (c.obs) rem.push(c.obs);
      o.remarks = rem.join(' · ');
      if (!o.totalTime && (o.dayTime || o.nightTime)) { o.totalTime = addHm(o.dayTime, o.nightTime); o.uncertainFields.push('totalTime (jour + nuit)'); }
      if (!o.date && !o.aircraftType && !o.totalTime) return null;
    } else {
      o.depPlace = icao(c.depPlace); o.arrPlace = icao(c.arrPlace);
      o.depTime = tod(c.depTime || ''); o.arrTime = tod(c.arrTime || '');
      if (c.depTime && !o.depTime) bad('depTime', 0.05);
      if (c.arrTime && !o.arrTime) bad('arrTime', 0.05);
      o.aircraftType = norm(c.type || '').replace(/[^A-Z0-9\- ]/g, '').trim();
      o.registration = norm(c.reg || '').replace(/[^A-Z0-9\-]/g, '');
      o.picName = norm(c.picName || '');
      ['se', 'me', 'mp'].forEach(function (k) { if (c[k]) { var v = dur(c[k]); if (v.charAt(0) !== '?') { o['_' + k] = v; } else bad(k, 0.1); } });
      o.category = o._mp ? 'MP' : o._me ? 'ME' : o._se ? 'SE' : '';
      D('total', 'totalTime');
      if (!o.totalTime) { var alt = o._mp || o._me || o._se; if (alt) { o.totalTime = alt; o.uncertainFields.push('totalTime (colonne mono/multi)'); } }
      delete o._se; delete o._me; delete o._mp;
      if (c.ldgDay) o.landingsDay = int(c.ldgDay);
      if (c.ldgNight) o.landingsNight = int(c.ldgNight);
      D('night', 'nightTime'); D('ifr', 'ifrTime'); D('pic', 'picTime'); D('copi', 'copilotTime'); D('dual', 'dualTime'); D('instr', 'instructorTime');
      D('xc', 'crossCountryTime'); D('simInst', 'simulatedInstrumentTime');
      if (c.app) { var am = norm(c.app).match(/^(\d+)\s*(.*)$/); if (am) { o.approaches = am[1]; o.approachType = am[2]; } else o.approachType = norm(c.app); }
      if (c.drops) o.drops = int(c.drops);
      if (c.fsTime || c.fsType) {
        var st = dur(c.fsTime || ''); o.isSimulator = true; o.simulatorType = norm(c.fsType || ''); o.simulatorTime = st.charAt(0) === '?' ? '' : st;
        if (!o.date && c.fsDate) { var d2 = dateCell(c.fsDate, ctx); o.date = d2.date; o.dateRaw = c.fsDate; o.yearSource = d2.ys;
          if (o.date) { o.uncertainFields = o.uncertainFields.filter(function (f) { return f !== 'date'; }); o._pen = Math.max(0, o._pen - 0.3); } }
        if (!o.totalTime) o.totalTime = o.simulatorTime;
      }
      o.remarks = c.remarks || '';
      if (!o.date && !o.aircraftType && !o.totalTime && !o.isSimulator) return null;
    }
    if (!o.totalTime) bad('totalTime', 0.3);
    return o;
  }
  function icao(s) { var t = norm(s || '').replace(/[^A-Z0-9]/g, ''); return t.replace(/0/g, 'O'); }
  function addHm(a, b) {
    var m = function (s) { var x = String(s || '').match(/^(\d+):(\d{2})$/); return x ? Number(x[1]) * 60 + Number(x[2]) : 0; };
    var t = m(a) + m(b); return t ? Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0') : '';
  }

  /* ------------------------------------------------------------------ sources de mots natives */
  /* Couche texte d'un PDF numérique (exports d'applis, PDF imprimés) : exacte et gratuite. */
  function pdfWords(page, scale) {
    var vp = page.getViewport({ scale: scale });
    return page.getTextContent().then(function (tc) {
      var out = [];
      tc.items.forEach(function (it) {
        var s = String(it.str || ''); if (!s.trim()) return;
        var tr = pdfjsLib.Util.transform(vp.transform, it.transform);
        var fh = Math.hypot(tr[2], tr[3]), x = tr[4], yb = tr[5], w = it.width * scale;
        /* découpe l'item en mots (largeur proportionnelle au nombre de caractères) */
        var parts = s.split(/(\s+)/), n = s.length || 1, pos = 0;
        parts.forEach(function (p) {
          if (p.trim()) { var xa = x + w * pos / n, xb = x + w * (pos + p.length) / n; out.push({ t: p, c: 1, v: [[xa, yb - fh], [xb, yb - fh], [xb, yb], [xa, yb]] }); }
          pos += p.length;
        });
      });
      return { words: out, W: vp.width, H: vp.height };
    });
  }
  /* Tesseract (pages imprimées / scannées) : mots + positions + confiance. */
  var TW = null;
  function tessWords(canvas, onProgress) {
    var start = TW ? Promise.resolve(TW) : loadScriptOnce(TESS_URL, 'Tesseract').then(function () {
      return Tesseract.createWorker('fra', 1, {
        workerPath: TESS_BASE + 'tesseract.js@6/dist/worker.min.js',
        corePath: TESS_BASE + 'tesseract.js-core@6',
        langPath: TESS_BASE + '@tesseract.js-data/fra/4.0.0_best_int',
        logger: function (m) { if (onProgress && m.status === 'recognizing text') onProgress(m.progress); }
      });
    }).then(function (w) { TW = w; return w.setParameters({ tessedit_pageseg_mode: '11' }).then(function () { return w; }); });
    return start.then(function (w) { return w.recognize(canvas, {}, { blocks: true, text: false }); }).then(function (r) {
      var out = [];
      (r.data.blocks || []).forEach(function (b) { (b.paragraphs || []).forEach(function (p) { (p.lines || []).forEach(function (l) { (l.words || []).forEach(function (w) {
        var bb = w.bbox; if (!String(w.text || '').trim()) return;
        out.push({ t: w.text, c: (w.confidence || 0) / 100, v: [[bb.x0, bb.y0], [bb.x1, bb.y0], [bb.x1, bb.y1], [bb.x0, bb.y1]] });
      }); }); }); });
      return { words: out, W: canvas.width, H: canvas.height };
    });
  }

  return { read: read, monthOf: monthOf, pdfWords: pdfWords, tessWords: tessWords, dur: dur, tod: tod, typeReg: typeReg, TEMPLATES: TEMPLATES, _norm: norm };
})();
if (typeof module !== 'undefined') module.exports = GRID;
