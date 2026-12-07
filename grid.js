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
    ] },
    /* Ancien carnet civil français (modèle DGAC) : une année par double page, heures rangées par fonction
       (double / commandant de bord / copilote), mono ou multimoteur, jour ou nuit. */
    { id: 'civ', name: 'Carnet civil (DGAC)', strict: 12, multi: 1, cols: [
      { k: 'date', p: 0, x: 0.06, kind: 'date', kw: ['DATE'], core: 1 },
      { k: 'type', p: 0, x: 0.13, kind: 'text', kw: ['TYPE'], core: 1 },
      { k: '_acft', p: 0, x: 0.165, kind: 'anchor', kw: ['AERONEF'] },
      { k: 'reg', p: 0, x: 0.20, kind: 'reg', kw: ['IMMATRI', 'IMMATRI-', 'IMMATRICULATION', 'IMMAT'], core: 1 },
      { k: 'fn', p: 0, x: 0.28, kind: 'text', kw: ['FONTION', 'FONCTION'], core: 1 },
      { k: 'nature', p: 0, x: 0.445, kind: 'text', kw: ['NATURE'], core: 1 },
      { k: 'ceJ', p: 0, x: 0.607, kind: 'dur', kw: ['JOUR'], core: 1 },
      { k: '_crew', p: 0, x: 0.64, kind: 'anchor', kw: ['MEMBRE', "D'EQUIPAGE", 'EQUIPAGE'] },
      { k: 'ceN', p: 0, x: 0.677, kind: 'dur', kw: ['NUIT'], core: 1 },
      { k: 'sDblJ', p: 0, x: 0.74, kind: 'dur', kw: ['DOUBLE'], core: 1 },
      { k: 'sCdtJ', p: 0, x: 0.797, kind: 'dur', kw: ['CDT DE BORD', 'CDT'], core: 1 },
      { k: '_mono', p: 0, x: 0.866, kind: 'anchor', kw: ['MONOMOTEURS', 'MONOMOTEUR'] },
      { k: 'sDblN', p: 0, x: 0.867, kind: 'dur', kw: ['DOUBLE'], core: 1 },
      { k: 'sCdtN', p: 0, x: 0.928, kind: 'dur', kw: ['CDT DE BORD', 'CDT'], core: 1 },
      { k: 'mDblJ', p: 1, x: 0.042, kind: 'dur', kw: ['DOUBLE'], core: 1 },
      { k: 'mCdtJ', p: 1, x: 0.103, kind: 'dur', kw: ['CDT DE BORD', 'CDT'], core: 1 },
      { k: 'mCopJ', p: 1, x: 0.175, kind: 'dur', kw: ['CO-PILOTE', 'COPILOTE', 'CO - PILOTE'], core: 1 },
      { k: '_multi', p: 1, x: 0.23, kind: 'anchor', kw: ['MULTIMOTEURS', 'MULTIMOTEUR'] },
      { k: 'mDblN', p: 1, x: 0.237, kind: 'dur', kw: ['DOUBLE'], core: 1 },
      { k: 'mCdtN', p: 1, x: 0.297, kind: 'dur', kw: ['CDT DE BORD', 'CDT'], core: 1 },
      { k: 'mCopN', p: 1, x: 0.365, kind: 'dur', kw: ['CO-PILOTE', 'COPILOTE', 'CO - PILOTE'], core: 1 },
      { k: 'ifrDbl', p: 1, x: 0.429, kind: 'dur', kw: ['DOUBLE'], core: 1 },
      { k: '_ifr', p: 1, x: 0.46, kind: 'anchor', kw: ['INSTRUMENTS'] },
      { k: 'ifrPil', p: 1, x: 0.497, kind: 'dur', kw: ['PILOTE'], core: 1 },
      { k: 'sim', p: 1, x: 0.56, kind: 'dur', kw: ['SIMULATION', 'SIMU-', 'SIMU', 'LATION'], core: 1 },
      { k: 'arr', p: 1, x: 0.613, kind: 'int', kw: ['ARRIVEES', 'ARRIVEE'], core: 1 },
      { k: 'obs', p: 1, x: 0.77, kind: 'text', kw: ['OBSERVATIONS'], core: 1 }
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
        if (map) { var exp = map(c); if (exp != null) gain -= tpl.strict ? Math.abs(w.X - exp) / map.scale * tpl.strict : Math.min(0.9, Math.abs(w.X - exp) / map.scale * 3); }
        if (c.kind === 'anchor') gain *= 0.8;
        if (w.grp) gain += 0.15;
        if (gain > 0 && S[i - 1][j - 1] + gain > best) { best = S[i - 1][j - 1] + gain; b = 3; }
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
    if (tpl.strict && n >= 4) {
      /* droite robuste (médiane des pentes) : un mot-clé rangé dans la mauvaise colonne (« Double » répété six fois…)
         ne doit pas tordre toute la page ; il est écarté */
      var sl = [];
      for (var i = 0; i < n; i++) for (var j = i + 1; j < n; j++) if (Math.abs(pts[j][0] - pts[i][0]) > 0.05) sl.push((pts[j][1] - pts[i][1]) / (pts[j][0] - pts[i][0]));
      if (sl.length) {
        var a2 = median(sl), b2 = median(pts.map(function (q) { return q[1] - a2 * q[0]; }));
        if (a2 > 0) {
          var keep = pts.filter(function (q) { return Math.abs(q[1] - (a2 * q[0] + b2)) <= a2 * 0.035; });
          if (keep.length >= Math.max(3, n * 0.5)) {
            pts = keep; n = keep.length; sx = 0; sy = 0; sxx = 0; sxy = 0;
            pts.forEach(function (q) { sx += q[0]; sy += q[1]; sxx += q[0] * q[0]; sxy += q[0] * q[1]; });
            d = n * sxx - sx * sx; if (Math.abs(d) > 1e-9) { a = (n * sxy - sx * sy) / d; b = (sy - a * sx) / n; } else { a = a2; b = b2; }
          }
        }
      }
    }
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
    }).filter(function (c) { return c.kws.length; });
    /* en-têtes de plusieurs mots (« Cdt de bord », « Co - pilote ») : on essaie aussi les groupes de 2-3 mots voisins
       sur la même ligne ; leur centre est celui de la colonne, et ils sont plus sûrs qu'un mot seul */
    if (tpl.multi) {
      var hb = ws.filter(function (w) { return w.Y >= band.top && w.Y <= band.bot; }).sort(function (a, b) { return a.X - b.X; });
      hb.forEach(function (w, i) {
        var grp = [w];
        for (var j = i + 1; j < hb.length && grp.length < 3; j++) {
          var u = hb[j], last = grp[grp.length - 1];
          if (Math.abs(u.Y - w.Y) > Math.max(u.h, w.h) * 0.6) continue;
          if (u.X0 - last.X1 > Math.max(u.h, w.h) * 1.2) break;
          grp.push(u);
          var t = grp.map(function (g) { return g.t; }).join(''), kws = [];
          tpl.cols.forEach(function (c) { c.kw.forEach(function (k) { if (k.indexOf(' ') > 0 || k.indexOf('-') > 0) { if (kws.indexOf(k) < 0 && kwMatch(t, k)) kws.push(k); } }); });
          if (kws.length) { var X0 = grp[0].X0, X1 = u.X1; cand.push({ w: { t: t, X: (X0 + X1) / 2, Y: w.Y, X0: X0, X1: X1, Y0: Math.min(w.Y0, u.Y0), Y1: Math.max(w.Y1, u.Y1), h: w.h, c: 1 }, X: (X0 + X1) / 2, Y: w.Y, kws: kws, grp: 1 }); }
        }
      });
    }
    cand.sort(function (a, b) { return a.X - b.X; });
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
  /* Lignes réglées d'une photo : y(ligne r, x) ≈ y0 + t0·dx + r·p·(1 + f·dx/W) (perspective : lignes en éventail),
     avec un pas qui grandit légèrement vers le bas (k). On cherche p, k, f et la phase qui placent le plus de mots
     au milieu des cases. */
  function rowModel(ws, y0, yEnd, fixPh, geo, pRange) {
    geo = geo || { t0: 0, xc: 0, W: 1 };
    var pts = ws.map(function (w) { return [w.X - geo.xc, w.Y]; }).filter(function (q) { return q[1] > y0 && q[1] < yEnd + 400; });
    if (pts.length < 3) return null;
    var hs = median(ws.map(function (w) { return w.h; })) || 10;
    var U = function (q, p, k, f, ph) { return idx(q[1] - geo.t0 * q[0], y0, p * (1 + f * q[0] / geo.W), k, yEnd) - ph; };
    var score = function (p, k, f, ph) { var s = 0; for (var i = 0; i < pts.length; i++) s += Math.cos(2 * Math.PI * (U(pts[i], p, k, f, ph) - 0.5)); return s / pts.length - 0.02 * Math.abs(k) - 0.02 * Math.abs(ph) - 0.02 * Math.abs(f); };
    var best = null, all = [];
    for (var p = pRange ? pRange[0] : hs * 1.05; p <= (pRange ? pRange[1] : hs * 4.2); p *= 1.006) {
      for (var k = -0.25; k <= 0.25001; k += 0.05) {
        for (var ph = fixPh != null ? fixPh : -0.45; ph <= (fixPh != null ? fixPh : 0.45) + 1e-6; ph += 0.05) {
          var sc = score(p, k, 0, ph);
          all.push({ s: sc, p: p, k: k, ph: ph, f: 0 });
          if (!best || sc > best.s) best = { s: sc, p: p, k: k, ph: ph, f: 0 };
        }
      }
    }
    /* Un pas deux fois plus petit « explique » aussi les mots (harmonique) : on garde le plus GRAND pas presque aussi bon. */
    var top = best.s, pick = best;
    all.forEach(function (c) { if (c.s >= top - 0.04 && c.p > pick.p * 1.3) pick = c; });
    if (pick !== best) { var b2 = null; all.forEach(function (c) { if (Math.abs(c.p - pick.p) < pick.p * 0.08 && (!b2 || c.s > b2.s)) b2 = c; }); pick = b2 || pick; }
    best = pick;
    /* affinage : éventail (perspective) */
    if (geo.W > 1) {
      var b0 = best;
      for (var f = -0.4; f <= 0.4001; f += 0.05) for (var pp = Math.max(b0.p * 0.95, pRange ? pRange[0] : 0); pp <= Math.min(b0.p * 1.05, pRange ? pRange[1] : 1e9); pp *= 1.005)
        for (var kk = b0.k - 0.1; kk <= b0.k + 0.1001; kk += 0.05) for (var ph2 = fixPh != null ? fixPh : b0.ph - 0.15; ph2 <= (fixPh != null ? fixPh : b0.ph + 0.15) + 1e-6; ph2 += 0.05) {
          var sc2 = score(pp, kk, f, ph2); if (sc2 > best.s + 1e-9) best = { s: sc2, p: pp, k: kk, ph: ph2, f: f };
        }
    }
    best.y0 = y0; best.yEnd = yEnd; best.geo = geo;
    return best;
  }
  function idx(y, y0, p, k, yEnd) {
    var L = Math.max(1, yEnd - y0), kk = k / L, d = y - y0;
    return Math.abs(kk) < 1e-9 ? d / p : Math.log(Math.max(1e-6, 1 + kk * d)) / (kk * p);
  }
  function rowOf(rm, w) { var g = rm.geo, dx = w.X - g.xc; return Math.floor(idx(w.Y - g.t0 * dx, rm.y0, rm.p * (1 + rm.f * dx / g.W), rm.k, rm.yEnd) - rm.ph); }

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
    if ((m = s.match(/^(\d{1,3})\s*[:hH.,'"°’´` ]\s*(\d{2})$/)) && Number(m[2]) < 60) return Number(m[1]) + ':' + m[2];
    if ((m = s.match(/^(\d{1,2})(\d{2})$/)) && Number(m[2]) < 60 && Number(m[1]) <= maxH) return Number(m[1]) + ':' + m[2];
    if ((m = s.match(/^(\d{1,2})\s*[hH]$/)) || (m = s.match(/^(\d)$/))) return Number(m[1]) + ':00';
    if ((m = s.match(/^(\d{1,2})[.,](\d)$/))) return Number(m[1]) + ':' + String(Math.round(Number('0.' + m[2]) * 60)).padStart(2, '0');
    if ((m = s.match(/^[:'"°’´`]?\s*(\d{2})$/)) && Number(m[1]) < 60) return '0:' + m[1];
    return '?' + s;
  }
  /* ---- ancien carnet civil ---- */
  var CIVK = ['ceJ', 'ceN', 'sDblJ', 'sCdtJ', 'sDblN', 'sCdtN', 'mDblJ', 'mCdtJ', 'mCopJ', 'mDblN', 'mCdtN', 'mCopN', 'ifrDbl', 'ifrPil', 'sim'];
  var CIVPIL = /^[sm](Dbl|Cdt|Cop)[JN]$/;
  var CIVMAX = 300;   /* un vol d'aéro-club ou d'école dépasse rarement 5 h : au-delà, c'est une lecture à revoir */
  function civDur(t) {
    t = String(t).replace(/[xX×✓]/g, ' ').replace(/["“”″]/g, 'H').replace(/\s+/g, ' ').trim();
    if (!t) return null;
    var v = dur(t, 23), tk = t.split(' ');
    for (var n = tk.length - 1; n >= 1 && v.charAt(0) === '?'; n--) v = dur(tk.slice(-n).join(' '), 23);
    if (!v || v.charAt(0) === '?') return null;
    var m = v.match(/^(\d+):(\d{2})$/), mins = Number(m[1]) * 60 + Number(m[2]);
    if (mins <= CIVMAX) return { v: mins };
    var dg = fixDigits(t).replace(/\D/g, '');
    if (/^\d4[0-5]\d$/.test(dg)) return { v: Number(dg[0]) * 60 + Number(dg.slice(2)), re: 1 };   /* « 1400 » : le H lu comme un 4 → 1:00 */
    if (Number(m[2]) < 60) return { v: Number(m[2]), re: 1 };                                    /* « 10 35 », « 6"45 » : le 0H mal lu */
    return null;
  }
  var CONF = { 0: '689', 1: '47', 2: '7', 3: '85', 4: '19', 5: '63', 6: '05', 7: '12', 8: '30', 9: '40' };
  function civAlts(t, v0) {
    var dg = fixDigits(String(t).replace(/[xX×]/g, '')).replace(/[^0-9 :hH"'.]/g, ''), out = [];
    for (var i = 0; i < dg.length; i++) {
      var ch = dg.charAt(i); if (!CONF[ch]) continue;
      CONF[ch].split('').forEach(function (d) { var r = civDur(dg.slice(0, i) + d + dg.slice(i + 1)); if (r && r.v !== v0 && r.v >= 5 && out.indexOf(r.v) < 0) out.push(r.v); });
    }
    return out;
  }
  function civApply(o, V, c) {
    var hmC = function (v) { return Math.floor(v / 60) + ':' + String(v % 60).padStart(2, '0'); };
    var sum = function (ks) { return ks.reduce(function (a, k) { return a + (V[k] || 0); }, 0); };
    var dual = sum(['sDblJ', 'sDblN', 'mDblJ', 'mDblN']), pic = sum(['sCdtJ', 'sCdtN', 'mCdtJ', 'mCdtN']), cop = sum(['mCopJ', 'mCopN']);
    var night = sum(['sDblN', 'sCdtN', 'mDblN', 'mCdtN', 'mCopN', 'ceN']), crew = sum(['ceJ', 'ceN']);
    var multi = sum(['mDblJ', 'mCdtJ', 'mCopJ', 'mDblN', 'mCdtN', 'mCopN']), mono = sum(['sDblJ', 'sCdtJ', 'sDblN', 'sCdtN']);
    var tot = dual + pic + cop;
    ['dualTime', 'picTime', 'copilotTime', 'totalTime', 'nightTime', 'dayTime', 'ifrTime', 'actualInstrumentTime', 'simulatorTime', 'landingsDay'].forEach(function (f) { delete o[f]; });
    delete o.isSimulator;
    if (dual) o.dualTime = hmC(dual);
    if (pic) o.picTime = hmC(pic);
    if (cop) o.copilotTime = hmC(cop);
    var fr0 = o._fnRead != null ? o._fnRead : (o._fnRead = o.functionRaw || '');
    o.functionRaw = fr0;
    if (tot) { o.totalTime = hmC(tot); o.category = multi > mono ? 'ME' : 'SE'; if (!o.functionRaw) o.functionRaw = dual >= pic && dual >= cop ? 'EP' : cop > pic ? 'COP' : 'P'; }
    else if (crew) { o.totalTime = hmC(crew); o.functionRaw = 'PAX'; }
    if (night) o.nightTime = hmC(night);
    if (o.totalTime && night < tot + crew) o.dayTime = hmC((tot || crew) - night);
    var ifr = sum(['ifrDbl', 'ifrPil']); if (ifr) { o.ifrTime = hmC(ifr); o.actualInstrumentTime = o.ifrTime; }
    if (c.arr && int(c.arr)) o.approaches = int(c.arr);
    if (V.sim && !tot && !crew) { o.isSimulator = true; o.simulatorType = o.aircraftType || ''; o.simulatorTime = hmC(V.sim); o.totalTime = o.simulatorTime; }
    if (o.totalTime && !o.isSimulator) o.landingsDay = '1';
    var rem = [];
    if (crew && !tot) rem.push("membre d'équipage");
    if (c.nature) rem.push(String(c.nature).replace(/\s+/g, ' ').trim());
    var ob = norm(c.obs || '').replace(/\s+/g, ' ').match(/\b(?:VOL\s+)?(SOLO|LACHER|LACHE|BREVET|TEST|CONTROLE|EXAMEN)\b[A-Z ]*/);
    if (ob) rem.push(ob[0].replace(/\s+[A-Z]{1,2}\s*$/, '').trim().toLowerCase());
    o.remarks = rem.join(' · ');
    o._c = c;
  }
  function tod(cell) {
    var s = fixDigits(cell).replace(/\s+/g, ' ').trim(), m;
    if (!s) return '';
    if ((m = s.match(/^(\d{1,2})\s*[:hH. ]?\s*(\d{2})$/)) && Number(m[1]) < 24 && Number(m[2]) < 60) return String(m[1]).padStart(2, '0') + ':' + m[2];
    return '';
  }
  function int(cell) {
    var s = fixDigits(String(cell).replace(/[.,'"`°:;]/g, ' ')).replace(/\s+/g, '');
    if (/^[hHLTtJj\/\\]$/.test(s)) s = '1';   /* un « 1 » manuscrit lu comme une lettre */
    if (!s || /^[-–—.]+$/.test(s)) return '';
    var m = s.match(/^(\d{1,3})$/); return m ? String(Number(m[1])) : '';
  }
  function dateCell(cell, ctx) {
    if (/[A-Za-zÀ-ÿ]{3,}/.test(String(cell))) return { date: '', raw: cell, ys: 'unknown' };
    var s = fixDigits(String(cell).replace(/[iıíj]/g, '1')).replace(/\s+/g, '').replace(/[^0-9\/.\-]/g, ''), m;
    if ((m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2}|\d{4})$/)) && (Number(m[2]) < 1 || Number(m[2]) > 12 || Number(m[1]) < 1 || Number(m[1]) > 31)) return { date: '', raw: cell, ys: 'unknown' };
    if (m) {
      var y = m[3].length === 2 ? (Number(m[3]) > 50 ? '19' : '20') + m[3] : m[3];
      return { date: y + '-' + pad(m[2]) + '-' + pad(m[1]), raw: cell, ys: 'written' };
    }
    if ((m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})$/)) && ctx.year)
      return { date: ctx.year + '-' + pad(m[2]) + '-' + pad(m[1]), raw: cell, ys: ctx.yearSrc || 'page' };
    var d5 = s.replace(/\D/g, '');
    if (ctx.year && /^\d{2}1\d{2}$/.test(d5) && Number(d5.slice(0, 2)) >= 1 && Number(d5.slice(0, 2)) <= 31 && Number(d5.slice(3)) >= 1 && Number(d5.slice(3)) <= 12)
      return { date: ctx.year + '-' + d5.slice(3) + '-' + d5.slice(0, 2), raw: cell, ys: ctx.yearSrc || 'page' };   /* « 21107 » : la barre de 21/07 lue comme un 1 */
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
    /* ancien carnet civil : « ANNÉE 20 » imprimé, puis « 03 » écrit à la main (ou « 2003 » d'un seul mot) */
    if (!out.year) ws.forEach(function (w) {
      if (out.year || w.Y > top || !/^ANNEE/.test(key(w.t))) return;
      var tail = key(w.t).slice(5) + ' ' + ws.filter(function (u) { return u !== w && u.X0 > w.X0 && u.X0 < w.X1 + (w.X1 - w.X0) * 2.5 && Math.abs(u.Y - w.Y) < Math.max(u.h, w.h) * 0.9; })
        .sort(function (a, b) { return a.X - b.X; }).map(function (u) { return u.t; }).join(' ');
      var dg = fixDigits(tail).replace(/[^0-9]/g, '');
      if (/^(19[5-9]\d|20[0-4]\d)/.test(dg)) out.year = dg.slice(0, 4);
      else if (/^\d{2}$/.test(dg) && dg !== '20' && dg !== '19') out.year = (Number(dg) > 50 ? '19' : '20') + dg;
    });
    if (!out.month) ws.forEach(function (w) { if (w.Y > top || out.month) return; var k = key(w.t); for (var i = 0; i < 12; i++) if (k === MONTHS_EN[i] || k === MONTHS[i]) out.month = i + 1; });
    return out;
  }

  /* Page tournée d'un quart de tour ou à l'envers (scan en portrait d'un carnet posé en travers) : le sens d'écriture des mots
     (coin 0 → coin 1) dit dans quel sens la tourner. Renvoie les mots remis droits, la nouvelle taille et la conversion inverse. */
  function upright(words, W, H) {
    var bins = [0, 0, 0, 0];
    words.forEach(function (w) {
      if (!w || !w.v || String(w.t || '').trim().length < 3) return;
      var dx = w.v[1][0] - w.v[0][0], dy = w.v[1][1] - w.v[0][1], L = Math.hypot(dx, dy); if (L < 1) return;
      var b = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 0 : 2) : (dy < 0 ? 1 : 3);   /* 0 droite, 1 vers le haut, 2 à l'envers, 3 vers le bas */
      bins[b] += Math.min(L, 400);
    });
    var tot = bins[0] + bins[1] + bins[2] + bins[3], best = bins.indexOf(Math.max.apply(null, bins));
    if (!tot || best === 0 || bins[best] < tot * 0.5) return null;
    var f = best === 1 ? function (p) { return [H - p[1], p[0]]; } : best === 3 ? function (p) { return [p[1], W - p[0]]; } : function (p) { return [W - p[0], H - p[1]]; };
    var inv = best === 1 ? function (p) { return [p[1], H - p[0]]; } : best === 3 ? function (p) { return [W - p[1], p[0]]; } : function (p) { return [W - p[0], H - p[1]]; };
    return { rot: [0, 90, 180, 270][best], W: best === 2 ? W : H, H: best === 2 ? H : W, inv: inv,
      words: words.map(function (w) { var o = {}; for (var k in w) o[k] = w[k]; o.v = w.v.map(f); return o; }) };
  }

  function read(words, W, H, opt) {
    opt = opt || {};
    var up = opt.noRotate ? null : upright(words, W, H);
    if (up) {
      var o2 = {}; for (var k0 in opt) o2[k0] = opt[k0]; o2.noRotate = true;
      var res = read(up.words, up.W, up.H, o2);
      /* cadres des lignes ramenés sur l'image d'origine (zoom de vérification) */
      ((res.ex && res.ex.rows) || []).forEach(function (r) {
        if (!r.box) return;
        var a = up.inv([r.box[1] / 1000 * up.W, r.box[0] / 1000 * up.H]), b = up.inv([r.box[3] / 1000 * up.W, r.box[2] / 1000 * up.H]);
        r.boxUp = r.box.slice();   /* cadre sur la page remise droite (l'appli enregistre l'image droite) */
        r.box = [Math.round(Math.min(a[1], b[1]) / H * 1000), Math.round(Math.min(a[0], b[0]) / W * 1000), Math.round(Math.max(a[1], b[1]) / H * 1000), Math.round(Math.max(a[0], b[0]) / W * 1000)];
      });
      res.rotated = up.rot; if (res.ex) res.ex.rotated = up.rot;
      if (res.ex && res.ex.comment) res.ex.comment += ' · page tournée de ' + up.rot + '°';
      return res;
    }
    var ws = prep(words);
    var allT = words.map(function (w) { return key(w.t); }).join(' ');
    if (/RECAPITULATION|RECAPITULATIF|BILANANNUEL/.test(allT.replace(/ /g, '')) && (words.map(function (w) { return w.t; }).join(' ').match(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g) || []).length < 3)
      return { ok: false, recap: true, why: 'page de récapitulation (totaux), ignorée', ex: { isLogbookPage: false, rows: [], comment: 'page de récapitulation / bilan : aucun vol à reprendre' } };
    /* sommaire d'un carnet exporté par l'appli : rien à reprendre */
    if (/SOMMAIRE.{0,12}INDEXOFPAGES|^SOMMAIRE|TITULAIREDUCARNET/.test(allT.replace(/ /g, '')))
      return { ok: false, recap: true, why: 'page de garde ou sommaire du carnet, ignorée', ex: { isLogbookPage: false, rows: [], comment: 'sommaire : aucun vol à reprendre' } };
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
    function buildPage(p, forcedEnd, fixPh, pRange) {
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
      cols[0].L = cols[0].c.kind === 'date' ? Math.min(cols[0].L, cols[0].X - gap * 1.2) : Math.max(cols[0].L, cols[0].X - gap * 0.75);   /* une date écrite dans la marge reste une date */
      var last = cols[cols.length - 1]; if (last.c.kind !== 'text') last.R = Math.min(last.R, last.X + gap * 0.75);
      else last.R = last.X + gap * 2.5;
      var xL = cols[0].L, xR = last.R;
      var hb = best.band.bot;
      /* bas de l'en-tête sur CETTE page : les numéros de colonnes / sous-titres les plus bas */
      var anc = [], nums = []; tpl.cols.forEach(function (c, i) { if (c.p === p && best.m[i]) { anc.push(best.m[i].w); if (best.m[i].kws.some(function (k) { return k.charAt(0) === '#'; })) nums.push(best.m[i].w); } });
      var y0 = anc.length ? Math.max.apply(null, anc.map(function (w) { return w.Y1; })) : hb;
      /* carnet militaire : la ligne des numéros de colonnes donne le bas de l'en-tête ET son inclinaison */
      var xc = (xL + xR) / 2, t0 = 0;
      if (nums.length >= 3) {
        var n = nums.length, sx = 0, sy = 0, sxx = 0, sxy = 0;
        nums.forEach(function (w) { var x = w.X - xc; sx += x; sy += w.Y1; sxx += x * x; sxy += x * w.Y1; });
        var dd = n * sxx - sx * sx; if (dd > 1e-6) { t0 = (n * sxy - sx * sy) / dd; y0 = (sy - t0 * sx) / n + 2; if (Math.abs(t0) > 0.2) { t0 = 0; y0 = Math.max.apply(null, nums.map(function (w) { return w.Y1; })); } }
      }
      /* sous-titres imprimés encore sous les mots-clés reconnus (« (dd/mm/yy) », « Dual », « Instructor »…) : ils font partie de l'en-tête */
      if (!nums.length && anc.length) {
        var hh = median(anc.map(function (w) { return w.h; })) || 10, HDRW = /^(\(|\)|\/|-|DD|MM|YY|AA|JJ|DATE|TYPE|TIME|SESSION|NIGHT|DAY|DUAL|INSTRUCTOR|INSTRUCTEUR|COMMAND|PILOT|PILOTIN|IN|CO|COPILOT|COPILOTE|IFR|NUIT|JOUR|TOTAL|OF|PLACE|LIEU|HEURE|MAKE|MODEL|VARIANT|REGISTRATION|NAME|COMMANDANT|DE|BORD|DOUBLE|COMMANDE|FLIGHT|LANDINGS|REMARKS|SE|ME|APCH|APPROACH|CDT|PILOTE|COPILOTE|CULATION|IMMATRICULATION|REPORTS|A|AU|VOL)$/;
        for (var it = 0; it < 4; it++) {
          var low = ws.filter(function (w) { return w.X >= xL && w.X <= xR && w.c >= 0.8 && w.h <= hh * 1.6 && w.Y0 < y0 + hh * 0.9 && w.Y1 > y0 && HDRW.test(key(w.t).replace(/[^A-Z]/g, '') || w.t); });
          if (!low.length) break;
          y0 = Math.max.apply(null, low.map(function (w) { return w.Y1; })) + 1;
        }
      }
      var yLine = function (w) { return y0 + t0 * (w.X - xc); };
      /* pied de page : « TOTAL … » sous les données */
      var foot = ws.filter(function (w) { return w.Y > yLine(w) && w.X >= xL && w.X <= xR && /^(TOTAL|TOTAUX|REPORT|CARNET|PAGE|BILAN)$/.test(key(w.t)) && w.X < cols[Math.min(cols.length - 1, 3)].R + gap * 6; })
        .sort(function (a, b) { return a.Y - b.Y; })[0];
      if (foot && (!FOOT || foot.Y0 < FOOT)) FOOT = foot.Y0;
      var yEnd = forcedEnd || (foot ? foot.Y0 - 2 : H);
      pgFoot[p] = !!foot;
      /* dérive des colonnes vers le bas de la page (perspective, page bombée) : x = X + (b0 + b1·(X − xc))·(y − y0) */
      /* pli central : un mot de l'autre page ne doit jamais tomber dans celle-ci (ex. DURÉE lue comme NUIT) */
      var gut = p ? -1e9 : 1e9, ofit = best.fits[1 - p];
      if (ofit && ofit.n >= 2) {
        var oX = tpl.cols.filter(function (c) { return c.p === 1 - p && c.kind !== 'anchor'; }).map(function (c) { return colX(ofit, c.x); });
        if (oX.length) { var near = p ? Math.max.apply(null, oX) : Math.min.apply(null, oX), mine = p ? cols[0].X : last.X; if (p ? near < mine : near > mine) gut = (near + mine) / 2; }
      }
      var wide = ws.filter(function (w) { return w.X >= xL - gap && w.X <= xR + gap && w.Y > yLine(w) + 1 && w.Y < yEnd && (p ? w.X > gut : w.X < gut); });
      var shiftAt = function (X, y, d) { return (d.b0 + d.b1 * (X - xc)) * (y - y0); };
      var colAt = function (w, d) {
        var Xs = cols.map(function (o) { return o.X + shiftAt(o.X, w.Y, d); });
        for (var j = 0; j < cols.length; j++) {
          var L = j ? (Xs[j - 1] + Xs[j]) / 2 : Xs[0] - (cols[0].X - cols[0].L), R = j < cols.length - 1 ? (Xs[j] + Xs[j + 1]) / 2 : Xs[j] + (cols[j].R - cols[j].X);
          if (w.X >= L && w.X < R) return { o: cols[j], c: Xs[j], hw: Math.max(8, (R - L) / 2) };
        }
        return null;
      };
      var drift = { b0: 0, b1: 0 };
      if (!opt.noSkew && wide.length >= 12) {
        var dsc = function (d) { var s = 0; wide.forEach(function (w) { var a = colAt(w, d); if (a) { var q = (w.X - a.c) / a.hw; s += Math.max(0, 1 - q * q); } }); return s / wide.length - Math.abs(d.b0) * 0.3; };
        var bestD = { d: drift, s: dsc(drift) };
        for (var b0 = -0.15; b0 <= 0.1501; b0 += 0.01) for (var b1 = -0.00025; b1 <= 0.000251; b1 += 0.00005) {
          var dd2 = { b0: b0, b1: b1 }, sc3 = dsc(dd2); if (sc3 > bestD.s + 0.005) bestD = { d: dd2, s: sc3 };
        }
        drift = bestD.d;
      }
      var hMed = median(wide.map(function (w) { return w.h; })) || 10;
      if (opt.debug) console.log('hMed', hMed);
      var data = wide.filter(function (w) { return !!colAt(w, drift) && !(w.h < hMed * 0.42 && /^\d{1,2}$/.test(w.t) && w.Y < yLine(w) + hMed * 1.5); });
      /* les lignes se calent sur les cases courtes (dates, heures, nombres) : les remarques sur plusieurs lignes brouillent l'interligne */
      var fitW = data.filter(function (w) { var a = colAt(w, drift); return a && a.o.c.kind !== 'text' && a.o.c.kind !== 'skip'; });
      var rm = rowModel(fitW.length >= 8 ? fitW : data, y0, yEnd, fixPh, { t0: t0, xc: xc, W: W }, pRange);
      var rows = {};
      if (rm) data.forEach(function (w) {
        var r = rowOf(rm, w); if (r < 0) return;
        var a = colAt(w, drift), col = a && a.o;
        if (!col) return;
        /* « 13 » à cheval sur ATTERRISSAGES et A.M.V. : deux chiffres collés par la lecture → on les sépare */
        if (col.c.kind === 'int' && /^\d{2}$/.test(w.t)) {
          var aL = colAt({ X: w.x0 + 4, Y: w.Y }, drift), aR = colAt({ X: w.x1 - 4, Y: w.Y }, drift);
          if (aL && aR && aL.o !== aR.o && aL.o.c.kind === 'int' && aR.o.c.kind === 'int') {
            var R0 = (rows[r] = rows[r] || { cells: {}, ws: [] });
            [[aL.o, w.t.charAt(0), w.x0], [aR.o, w.t.charAt(1), w.x1]].forEach(function (q) { var w2 = Object.create(w); w2.t = q[1]; w2.X = q[2]; R0.ws.push(w2); (R0.cells[q[0].c.k] = R0.cells[q[0].c.k] || []).push(w2); });
            return;
          }
        }
        (rows[r] = rows[r] || { cells: {}, ws: [] }).ws.push(w);
        (rows[r].cells[col.c.k] = rows[r].cells[col.c.k] || []).push(w);
      });
      /* totaux imprimés en bas de page (EASA : « TOTAL DE LA PAGE / TOTAL THIS PAGE ») */
      var printed = {};
      if (tpl.id === 'civ') {
        /* « Totaux à reporter » (et « Reports » en haut) : total écrit de chaque colonne d'heures de pilote */
        var totDur = function (t) {
          t = String(t).replace(/["“”″]/g, 'H').replace(/^[^0-9OoHh]+|[^0-9]+$/g, '').trim();
          var d = dur(t, 99999), x = /^(\d+):(\d{2})$/.exec(d);
          if (x) return Number(x[1]) * 60 + Number(x[2]);
          var dg = fixDigits(t).replace(/\D/g, '');
          if (/^\d{3}$/.test(dg) && Number(dg.slice(1)) >= 60) return Number(dg.slice(0, 2)) * 60 + Number(dg.charAt(2));   /* « 295 » = 29"5 */
          return -1;
        };
        var colSum = function (ref, lo, hi) {
          var tw = ws.filter(function (w) { return w.Y > ref.Y0 - ref.h * lo && w.Y < ref.Y1 + ref.h * hi && w.X >= xL && w.X <= xR; });
          /* chaque caractère est rangé dans sa colonne (« 352 » à cheval = « 35 » | « 2 ») */
          var bits = {};
          tw.forEach(function (w) {
            var sh = shiftAt(w.X, w.Y, drift), t = String(w.t), n = t.length;
            for (var i = 0; i < n; i++) {
              var X = w.X0 + (w.X1 - w.X0) * (i + 0.5) / n - sh;
              cols.forEach(function (o) { if (X >= o.L && X < o.R) (bits[o.c.k] = bits[o.c.k] || []).push([X, t.charAt(i), w]); });
            }
          });
          var out = {}, raw = {};
          /* « 7"35 2"35 » lu « 7 " 352 " 35 » : on retrouve d'abord les heures écrites avec un séparateur, chacune rangée
             dans la colonne de son séparateur ; le reste de chaque colonne est lu tel quel (« 1420 », « 600 ») */
          var all = [];
          cols.forEach(function (o) { if (CIVPIL.test(o.c.k) && bits[o.c.k]) bits[o.c.k].forEach(function (b) { all.push([b[0], b[1], b[2], o.c.k]); }); });
          all.sort(function (a, b) { return a[0] - b[0]; });
          var str = all.map(function (b) { var ch = fixDigits(b[1]); return ch.length === 1 ? ch : b[1]; }).join(''), used = {}, mm, rx = /(\d{1,2})["“”″hH:'°]([0-5]\d)/g;
          while ((mm = rx.exec(str))) {
            var sep = all[mm.index + mm[1].length], k = sep[3];
            if (out[k] != null) continue;
            out[k] = Number(mm[1]) * 60 + Number(mm[2]); raw[k] = mm[0];
            for (var q = mm.index; q < mm.index + mm[0].length; q++) used[q] = 1;
          }
          cols.forEach(function (o) {
            var k = o.c.k; if (!CIVPIL.test(k) || out[k] != null) return;
            var t = '', last = null;
            all.forEach(function (b, i) { if (b[3] !== k || used[i]) return; if (last && b[2] !== last) t += ' '; t += b[1]; last = b[2]; });
            if (!t.trim()) return;
            raw[k] = t;
            out[k] = totDur(t);
          });
          /* 2e lecture : chaque mot entier dans la colonne de son centre (« 295 » | « 2310 ») */
          var out2 = {}, raw2 = {};
          cols.forEach(function (o) {
            var k = o.c.k; if (!CIVPIL.test(k)) return;
            var t = tw.filter(function (w) { var X = w.X - shiftAt(w.X, w.Y, drift); return X >= o.L && X < o.R; }).sort(function (a, b) { return a.X - b.X; }).map(function (w) { return w.t; }).join(' ');
            if (!t.trim()) return;
            raw2[k] = t; out2[k] = totDur(t);
          });
          return [{ v: out, raw: raw }, { v: out2, raw: raw2 }];
        };
        var tx = ws.filter(function (w) { return /^TOTAUX$/.test(key(w.t)) && w.X >= xL && w.X <= xR && w.Y > y0; }).sort(function (a, b) { return a.Y - b.Y; })[0];
        var rp = ws.filter(function (w) { return /^REPORTS?$/.test(key(w.t)) && w.X >= xL && w.X <= xR && w.Y < y0 + hMed; })[0];
        if (opt.debug) console.log('civ totaux', tx && tx.t, tx && tx.Y, 'reports', rp && rp.t, 'y0', y0, 'xL', xL, xR);
        if (tx) {
          /* « Total général des heures de vol comme pilote : 52 heures 15 minutes » : contrôle des totaux lus */
          var G = null, tg = ws.filter(function (w) { return /^GENERAL$/.test(key(w.t)) && w.X >= xL && w.X <= xR; })[0];
          if (tg) {
            var gl = ws.filter(function (w) { return w.Y > tg.Y0 - tg.h * 0.5 && w.Y < tg.Y1 + tg.h * 3.5 && w.X >= xL && w.X < tx.X0 && w.Y0 >= tg.Y0 - tg.h; })
              .sort(function (a, b) { return Math.abs(a.Y - b.Y) > a.h * 0.6 ? a.Y - b.Y : a.X - b.X; }).map(function (w) { return w.t; }).join(' ');
            var gm = norm(gl).match(/(\d{1,4})\s*HEURES?\s*(\d{1,2})?\s*MIN/);
            if (gm) G = Number(gm[1]) * 60 + Number(gm[2] || 0);
          }
          var cT = colSum(tx, 1.3, 1.6), cR = rp ? colSum(rp, 0.8, 1.2) : [{ v: {}, raw: {} }], cands = [];
          cT.forEach(function (sT, it) {
            var sumT = 0, okT = true; Object.keys(sT.v).forEach(function (k) { if (sT.v[k] < 0) okT = false; else sumT += sT.v[k]; });
            var gOk = G != null && okT && sumT === G;
            cR.forEach(function (sR, ir) {
              var cc = {}, okR = true;
              Object.keys(sR.v).forEach(function (k) { if (sR.v[k] < 0) okR = false; });
              Object.keys(sT.v).forEach(function (k) {
                var a = sT.v[k], r = sR.v[k] == null ? 0 : sR.v[k];
                if (a >= 0 && r >= 0 && a - r >= 0) cc[k] = a - r;
              });
              if (Object.keys(cc).length) cands.push({ cc: cc, pri: (gOk ? 0 : 4) + (okT ? 0 : 2) + (okR ? 0 : 1) + it * 0.1 + ir * 0.05 });
            });
            if (opt.debug) console.log('civ totaux lus', JSON.stringify(sT), 'G', G, gOk);
          });
          if (opt.debug) console.log('civ reports lus', JSON.stringify(cR));
          cands.sort(function (a, b) { return a.pri - b.pri; });
          if (cands.length) { printed.civCols = cands[0].cc; printed.civCands = cands; }
        }
      }
      var fref = tpl.id === 'civ' ? null : forcedEnd ? { Y0: forcedEnd + 2, Y1: forcedEnd + 2 + hMed, h: hMed } : foot;
      if (fref) {
        var fws = ws.filter(function (w) { return w.Y > fref.Y0 - fref.h && w.Y < fref.Y1 + fref.h * 1.2 && w.X >= xL - gap && w.X <= xR; })
          .map(function (w) { var o2 = Object.create(w); o2.X = w.X - shiftAt(w.X, w.Y, drift); return o2; });
        cols.forEach(function (o) { if (o.c.k === 'total' || (o.c.k === 'dayTime' && !printed.pageTotalTime)) { var t = fws.filter(function (w) { return w.X >= o.L && w.X < o.R; }).sort(function (a, b) { return a.X - b.X; }).map(function (w) { return w.t; }).join(' '); var d = dur(t, 99999); if (d && d.charAt(0) !== '?') printed.pageTotalTime = d; } });
      }
      if (opt.debug) console.log('page', p, 'y0', Math.round(y0), 't0', t0.toFixed(3), 'drift', JSON.stringify(drift), 'yEnd', Math.round(yEnd), 'rm', rm && {p: rm.p.toFixed(1), k: rm.k.toFixed(2), f: rm.f.toFixed(2), ph: rm.ph.toFixed(2), s: rm.s.toFixed(2)}, 'cols', cols.map(function (o) { return o.c.k + ':' + Math.round(o.L) + '-' + Math.round(o.R); }).join(' '));
      return { p: p, forcedEnd: forcedEnd, cols: cols, rows: rows, rm: rm, y0: y0, yEnd: yEnd, printed: printed, xL: xL, xR: xR };
    }
    var pages = [0, 1].map(function (p) { return buildPage(p, 0); });
    if (FOOT) pages = pages.map(function (pg, p) {
      if (!pg || pg.yEnd <= FOOT + H * 0.02) return pg;
      return buildPage(pg.p, FOOT - 2);
    });
    var pg0 = pages[0], pg1 = pages[1];
    if (pg0 && pg1 && pg0.rm && pg1.rm) {
      var n0 = Object.keys(pg0.rows).length, n1 = Object.keys(pg1.rows).length, ref = n0 >= n1 ? 0 : 1, oth = 1 - ref, pgR = pages[ref];
      /* Les deux pages d'une double page ne sont presque jamais alignées sur la photo (carnet gondolé, prise de biais).
         Candidats : (A) même phase que la page de référence ; (B) lignes propres à la page, pas d'interligne voisin.
         On garde celui dont les heures concordent le mieux d'une page à l'autre (DURÉE = JOUR + NUIT, total = fonctions…). */
      var pr = [pgR.rm.p * 0.88, pgR.rm.p * 1.12];
      var cands = [buildPage(oth, pages[oth].forcedEnd, pgR.rm.ph), buildPage(oth, pages[oth].forcedEnd, null, pr)].filter(function (c) { return c && c.rm; });
      var bestA = null;
      cands.forEach(function (c, ci) {
        var L = ref === 0 ? pgR : c, Rr = ref === 0 ? c : pgR;
        for (var sh = -2; sh <= 2; sh++) {
          var sc = alignScore(tpl, L.rows, Rr.rows, ref === 0 ? sh : -sh) - 0.3 * Math.abs(sh) - 0.2 * ci;
          if (opt.debug) console.log('  cand', ci, 'sh', sh, sc.toFixed(2));
          if (!bestA || sc > bestA.s + 1e-9) bestA = { s: sc, c: c, sh: sh };
        }
      });
      /* Si le décalage global n'explique pas tout (page bombée), alignement ligne à ligne sur le candidat (B). */
      var cB = cands[cands.length - 1];
      if (bestA && cB && cB.rm) {
        if (opt.debug) Object.keys(cB.rows).forEach(function (r) { var R0 = cB.rows[r]; console.log('  B', r, Object.keys(R0.cells).map(function (k) { return k + '=' + R0.cells[k].map(function (w) { return w.t + '@' + Math.round(w.Y); }).join(' '); }).join(' | ')); });
        var al = ref === 0 ? alignRows(tpl, pgR.rows, cB.rows) : null;
        if (al) {
          var ok = Object.keys(pgR.rows).reduce(function (a, r) { return a + pairScore(tpl, pgR.rows[r], al.rows[r]); }, 0);
          if (opt.debug) console.log('  ligne à ligne', ok.toFixed(2));
          if (ok > bestA.s + 2.5) { cB.rows = al.rows; bestA = { s: ok, c: cB, sh: 0 }; }
        }
      }
      if (bestA) {
        var cc = bestA.c;
        if (bestA.sh) { var nr = {}; Object.keys(cc.rows).forEach(function (r) { var k = Number(r) - bestA.sh; if (k >= 0) nr[k] = cc.rows[r]; }); cc.rows = nr; }
        if (opt.debug) console.log('alignement', JSON.stringify({ cand: cands.indexOf(cc), decalage: bestA.sh, score: bestA.s }));
        pages[oth] = cc;
      }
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
      if (opt.debug) console.log('row', r, JSON.stringify(cells));
      var o = buildRow(tpl, cells, ctx, r + 1);
      if (!o) return;
      var cs = allw.map(function (w) { return w.c; });
      /* confiance de la ligne : lecture des mots (Vision donne ~0,6-0,9 sur du manuscrit) + structure ; les contrôles du moteur font le reste */
      var mc = cs.reduce(function (a, b) { return a + b; }, 0) / cs.length;
      o.confidence = Math.round(Math.max(0.05, Math.min(1, 0.45 + 0.55 * mc - (o._pen || 0) + (o._boost || 0))) * 100) / 100;
      delete o._boost;
      delete o._pen;
      /* cadre de la ligne : centré sur la ligne d'écriture, sans déborder sur les voisines (les grandes lettres manuscrites dépassent) */
      var mdn = function (a) { a = a.slice().sort(function (x, y) { return x - y; }); return a[a.length >> 1]; };
      var yc = mdn(allw.map(function (w) { return w.Y; })), hh = mdn(allw.map(function (w) { return w.h; })) * 0.72;
      var bx = [Math.max(Math.min.apply(null, allw.map(function (w) { return w.y0; })), yc - hh), Math.min.apply(null, allw.map(function (w) { return w.x0; })),
        Math.min(Math.max.apply(null, allw.map(function (w) { return w.y1; })), yc + hh), Math.max.apply(null, allw.map(function (w) { return w.x1; }))];
      o.box = [Math.round(bx[0] / H * 1000), Math.round(bx[1] / W * 1000), Math.round(bx[2] / H * 1000), Math.round(bx[3] / W * 1000)];
      rowsOut.push(o);
    });
    while (rowsOut.length && !rowsOut[0].date && !rowsOut[0].totalTime) rowsOut.shift();
    if (tpl.id === 'mil' && rowsOut.length) {
      var KNOWN = /^(ALPHAJET|TB30|M2000|M2000-5|M2000[BCDN]|RAFALE|EPSILON|XINGU|TBM|CAP\d+|PC21|GROB|A400M|C160|C130|CL415|DASH 8)$/;
      var cnt = {}; rowsOut.forEach(function (r) { if (r.aircraftType) cnt[r.aircraftType] = (cnt[r.aircraftType] || 0) + 1; });
      var maj = Object.keys(cnt).sort(function (a, b) { return cnt[b] - cnt[a]; })[0];
      if (maj && (KNOWN.test(maj) || cnt[maj] >= 3) && cnt[maj] >= rowsOut.length * 0.4)
        rowsOut.forEach(function (r) { if (r.aircraftType !== maj && !(KNOWN.test(r.aircraftType) && cnt[r.aircraftType] >= 2)) { r.aircraftType = maj; } });
      /* date illisible : même jour que ses voisines si elles sont identiques, sinon celle d'avant (à vérifier) */
      rowsOut.forEach(function (r, i) {
        if (r.date) return;
        var pv = null, nx = null, j;
        for (j = i - 1; j >= 0; j--) if (rowsOut[j].date && rowsOut[j].uncertainFields.indexOf('date (déduite)') < 0) { pv = rowsOut[j].date; break; }
        for (j = i + 1; j < rowsOut.length; j++) if (rowsOut[j].date) { nx = rowsOut[j].date; break; }
        if (pv && (pv === nx || !nx)) { r.date = pv; r.yearSource = 'page'; r.uncertainFields = r.uncertainFields.filter(function (f) { return f !== 'date'; }); r.uncertainFields.push('date (déduite)'); r.confidence = Math.max(0.05, (r.confidence || 0.7) - (nx ? 0.05 : 0.25)); }
        else if (pv) { r.date = pv; r.yearSource = 'page'; r.uncertainFields.push('date (déduite)'); }
      });
    }
    if (tpl.id === 'civ' && rowsOut.length) {
      /* dates jj/mm : une date impossible (« 45/03 », « 08/14 ») est corrigée par le chiffre mal lu le plus probable (1↔4, 0↔6…)
         qui la remet dans l'ordre du carnet ; l'année passe à la suivante quand les mois repartent en arrière (« 2003-2004 ») */
      var ordOf = function (d, m) { return m * 31 + d; };
      var parsed = rowsOut.map(function (r) {
        var m = String(r.date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
        return m ? { d: Number(m[3]), m: Number(m[2]) } : null;
      });
      var okD = function (p) { return p && p.m >= 1 && p.m <= 12 && p.d >= 1 && p.d <= [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][p.m - 1]; };
      parsed.forEach(function (p, i) {
        if (!p || okD(p)) return;
        var prev = null, next = null, j;
        for (j = i - 1; j >= 0 && !prev; j--) if (okD(parsed[j])) prev = parsed[j];
        for (j = i + 1; j < parsed.length && !next; j++) if (okD(parsed[j])) next = parsed[j];
        var s4 = String(p.d).padStart(2, '0') + String(p.m).padStart(2, '0'), best = null, bs = 1e9;
        for (var q = 0; q < 4; q++) (CONF[s4.charAt(q)] || '').split('').forEach(function (dd) {
          var t = s4.slice(0, q) + dd + s4.slice(q + 1), c = { d: Number(t.slice(0, 2)), m: Number(t.slice(2)) };
          if (!okD(c)) return;
          var o = ordOf(c.d, c.m), sc = 0;
          if (prev) { var op = ordOf(prev.d, prev.m), dl = o - op; if (dl < 0) dl += 12 * 31; sc += dl; }
          if (next) { var on = ordOf(next.d, next.m), dn = on - o; if (dn < 0) dn += 12 * 31; sc += dn; }
          if (sc < bs) { bs = sc; best = c; }
        });
        if (best) { parsed[i] = best; rowsOut[i].uncertainFields.push('date (chiffre mal lu corrigé)'); }
        else { parsed[i] = null; rowsOut[i].date = ''; rowsOut[i].uncertainFields.push('date'); }
      });
      var y0 = Number(ctx.year) || 0, yy = y0, pm = 0;
      parsed.forEach(function (p, i) {
        if (!p || !y0) return;
        if (pm && p.m < pm - 2) yy++;   /* décembre → mars : on change d'année */
        pm = p.m;
        rowsOut[i].date = yy + '-' + String(p.m).padStart(2, '0') + '-' + String(p.d).padStart(2, '0');
      });
    }
    if (tpl.id === 'civ' && rowsOut.length >= 3) {
      /* même avion sur plusieurs lignes : une immatriculation ou un type à une ou deux lettres près d'une valeur
         plus fréquente de la page est corrigé (« DR GOO » → DR400, « F-GRAH » → F-GRRH) */
      var kk = function (t) { return String(t).replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^A-Z0-9]/g, ''); };
      ['registration', 'aircraftType'].forEach(function (f) {
        var cnt = {}; rowsOut.forEach(function (r) { if (r[f]) cnt[r[f]] = (cnt[r[f]] || 0) + 1; });
        /* avions déjà connus du carnet (pages déjà lues) : ils comptent comme trois lignes de plus */
        var kn = (opt.known && opt.known[f === 'registration' ? 'regs' : 'types']) || [];
        kn.forEach(function (u) { u = String(u).toUpperCase(); if (u) cnt[u] = (cnt[u] || 0) + 3; });
        rowsOut.forEach(function (r) {
          var v = r[f]; if (!v) return;
          var best = null, bl = 9;
          Object.keys(cnt).forEach(function (u) {
            if (u === v || cnt[u] < 2 || cnt[u] < (cnt[v] || 0) * 2) return;
            var full = f !== 'registration' || /^F-[A-Z]{4}$/.test(u);
            var L = lev(kk(v), kk(u));
            if (f !== 'registration' && kk(v).length >= 3 && kk(u).indexOf(kk(v)) === 0) L = Math.min(L, 1);   /* « APM » → APM20 */
            else if (!full || L > 2 || Math.abs(kk(v).length - kk(u).length) > (f === 'registration' ? 2 : 1)) return;
            if (L > 1 && cnt[u] < 3) return;
            if (L < bl || (L === bl && cnt[u] > cnt[best])) { bl = L; best = u; }
          });
          if (best) r[f] = best;
        });
      });
      /* immatriculation inconnue, à une lettre d'un avion du même type déjà dans le carnet (« F-GARH » lu pour F-GRRH) */
      var pairs = (opt.known && opt.known.pairs) || {};
      rowsOut.forEach(function (r) {
        if (!r.registration || pairs[r.registration]) return;
        var c = Object.keys(pairs).filter(function (u) { return pairs[u] === r.aircraftType && lev(kk(u), kk(r.registration)) <= 1 && Math.abs(u.length - r.registration.length) <= 1; });
        if (c.length === 1) r.registration = c[0];
      });
    }
    if (tpl.id !== 'mil') rowsOut.forEach(function (r, i) {
      if (r.date) return;
      var nums = String(r.dateRaw || '').match(/\d+/g) || [], pv = null;
      for (var j = i - 1; j >= 0 && !pv; j--) if (rowsOut[j].date) pv = rowsOut[j].date;
      for (j = i + 1; j < rowsOut.length && !pv; j++) if (rowsOut[j].date) pv = rowsOut[j].date;
      if (!pv || nums.length < 2) return;
      var dd = Number(nums[0]), mo = Number(nums[1]), yy = nums[2] ? Number(nums[2].slice(-2)) + 2000 : Number(pv.slice(0, 4));
      if (mo < 1 || mo > 12) mo = Number(pv.slice(5, 7));
      if (dd < 1 || dd > 31) return;
      r.date = yy + '-' + pad(mo) + '-' + pad(dd); r.yearSource = 'page';
      r.uncertainFields = r.uncertainFields.filter(function (f) { return f !== 'date'; }); r.uncertainFields.push('date (déduite)');
    });
    var mnT = function (t) { var x = String(t || '').match(/^(\d+):(\d{2})$/); return x ? Number(x[1]) * 60 + Number(x[2]) : 0; };
    var hmT = function (v) { return Math.floor(v / 60) + ':' + String(v % 60).padStart(2, '0'); };
    var timeFlag = function (f) { return /^(dayTime|totalTime|nightTime)/.test(f); };
    if (tpl.id === 'mil') {
      /* NUIT écrite un peu haut : rangée dans la ligne voisine. Les deux DURÉES lues remettent chaque heure à sa place. */
      rowsOut.forEach(function (r, i) {
        if (!r.nightTime || !r._rt || r.dayTime !== r._rt) return;
        [i - 1, i + 1].some(function (j) {
          var q = rowsOut[j]; if (!q || q.nightTime || !q._rt) return false;
          var dq = /repris de la DURÉE/.test(q.uncertainFields.join('|')) ? 0 : mnT(q.dayTime), nq = mnT(q._rt) - dq, nr = mnT(r.nightTime);
          if (nq <= 0 || (nq !== nr && !(nr < 60 && nq % 60 === nr))) return false;
          q.nightTime = hmT(nq); q.dayTime = dq ? q.dayTime : ''; q.totalTime = q._rt; if (!q.dayTime) delete q.dayTime;
          q.uncertainFields = q.uncertainFields.filter(function (f) { return !timeFlag(f); });
          r.nightTime = ''; delete r.nightTime; r.totalTime = r._rt; r.uncertainFields = r.uncertainFields.filter(function (f) { return !timeFlag(f); });
          return true;
        });
      });
    }
    var printed = {}; pages.forEach(function (pg) { if (pg && pg.printed.pageTotalTime) printed = pg.printed; });
    if (tpl.id === 'civ') {
      /* « Totaux à reporter » − « Reports » = heures de la page, colonne par colonne. Une seule case fausse ou illisible
         dans une colonne se corrige par le total : chiffre mal lu (1↔4, 0↔6…) ou case illisible déduite. */
      var CC = {};
      pages.forEach(function (pg) {
        if (!pg || !pg.printed.civCols) return;
        /* plusieurs lectures possibles des totaux : on garde celle qui colle le mieux aux vols de la page */
        var cs = pg.printed.civCands || [{ cc: pg.printed.civCols, pri: 0 }], bestC = null, bsc = 1e9;
        cs.forEach(function (c) {
          var sc = c.pri;
          Object.keys(c.cc).forEach(function (k) { var sum = rowsOut.reduce(function (a, r) { return a + ((r._cells || {})[k] || 0); }, 0); if (sum !== c.cc[k]) sc += 3; });
          if (sc < bsc) { bsc = sc; bestC = c.cc; }
        });
        for (var k in bestC) CC[k] = bestC[k];
      });
      var allOk = Object.keys(CC).length > 0, okCols = {};
      Object.keys(CC).forEach(function (k) {
        var sum = rowsOut.reduce(function (a, r) { return a + ((r._cells || {})[k] || 0); }, 0), diff = CC[k] - sum;
        if (diff) {
          var fx = [];
          rowsOut.forEach(function (r) {
            var cur = (r._cells || {})[k] || 0, want = cur + diff;
            if (want <= 0 || want > CIVMAX) return;
            if (cur && (r._calt[k] || []).indexOf(want) >= 0) fx.push([r, want, 'chiffre corrigé par le total de la page']);
            else if (!cur && ((r._cbad && r._cbad[k]) || !r.totalTime)) fx.push([r, want, 'case illisible : déduite du total de la page', 1]);
          });
          /* une case manquante ne se déduit que si c'est la seule de la page ; un chiffre corrigé, que s'il est seul candidat */
          var miss = fx.filter(function (f) { return f[3]; });
          if (miss.length > 1) fx = fx.filter(function (f) { return !f[3]; });
          if (miss.length === 1 && fx.length > 1) fx = miss;
          if (fx.length === 1) {
            var r = fx[0][0]; r._cells[k] = fx[0][1]; civApply(r, r._cells, r._c);
            r.uncertainFields = r.uncertainFields.filter(function (f) { return f !== k && !timeFlag(f); });
            r.uncertainFields.push(k + ' (' + fx[0][2] + ')');
            diff = 0;
          }
        }
        if (diff) {
          allOk = false;
          /* la colonne ne tombe pas juste : seules ses lignes sont à revoir, avec l'écart pour guider */
          var dd = Math.abs(diff), msg = 'total de la colonne : ' + (diff > 0 ? 'il manque ' : 'il y a ') + Math.floor(dd / 60) + ':' + String(dd % 60).padStart(2, '0') + (diff > 0 ? '' : ' de trop') + ' → une heure de cette colonne est mal lue';
          rowsOut.forEach(function (r) { if ((r._cells || {})[k] || (r._cbad || {})[k]) { r.uncertainFields.push(k + ' (' + msg + ')'); r.confidence = Math.min(r.confidence || 0.7, 0.7); } });
        } else okCols[k] = 1;
      });
      /* contrôle réussi : les doutes sur les heures de ces colonnes sont levés */
      rowsOut.forEach(function (r) {
        var n0 = r.uncertainFields.length;
        r.uncertainFields = r.uncertainFields.filter(function (f) { return !(okCols[f] || (allOk && timeFlag(f))); });
        if (n0 !== r.uncertainFields.length) r.confidence = Math.min(1, Math.round(((r.confidence || 0.7) + 0.08 * (n0 - r.uncertainFields.length)) * 100) / 100);
        if (allOk) r.totalConfirmed = true;
      });
      var pt = 0; Object.keys(CC).forEach(function (k) { pt += CC[k]; });
      if (pt) printed = { pageTotalTime: '', civCols: CC };   /* contrôlé ici colonne par colonne : pas de contrôle global en plus */
    }
    /* contrôle par le total imprimé de la page : si la somme tombe juste, chaque durée est confirmée */
    if (printed.pageTotalTime && rowsOut.length >= 2) {
      var sumT = function () { return rowsOut.reduce(function (a, r) { return a + mnT(r.totalTime); }, 0); };
      var diff = mnT(printed.pageTotalTime) - sumT();
      if (diff && Math.abs(diff) < 60) {
        /* une seule ligne a deux lectures qui se contredisent ; la valeur qui ferme le total est-elle à un chiffre près de chacune ? */
        var oneOff = function (a, b) { a = String(a).replace(':', ''); b = String(b).replace(':', ''); return a.length === b.length && a.split('').filter(function (ch, ix) { return ch !== b.charAt(ix); }).length <= 1; };
        var fixes = [];
        rowsOut.forEach(function (r) {
          if (!r._alt) return; var nv = mnT(r.totalTime) + diff; if (nv <= 0) return;
          if (r._alt.every(function (a) { return oneOff(hmT(nv), a); })) fixes.push([r, nv]);
        });
        if (fixes.length === 1) { var u = fixes[0][0], nv = fixes[0][1]; u.dayTime = hmT(nv - mnT(u.nightTime)); u.totalTime = hmT(nv); if (u.dayTime === '0:00') delete u.dayTime; diff = 0; }
      }
      if (!diff) rowsOut.forEach(function (r) {
        var n0 = r.uncertainFields.length;
        r.uncertainFields = r.uncertainFields.filter(function (f) { return !timeFlag(f); });
        r.confidence = Math.min(1, Math.round(((r.confidence || 0.7) + 0.08 * (n0 - r.uncertainFields.length) + 0.05) * 100) / 100);
        r.totalConfirmed = true;
      });
    }
    var CIVLAB = { ceJ: "membre d'équipage jour", ceN: "membre d'équipage nuit", sDblJ: 'mono double jour', sCdtJ: 'mono cdt de bord jour', sDblN: 'mono double nuit', sCdtN: 'mono cdt de bord nuit',
      mDblJ: 'multi double jour', mCdtJ: 'multi cdt de bord jour', mCopJ: 'multi copilote jour', mDblN: 'multi double nuit', mCdtN: 'multi cdt de bord nuit', mCopN: 'multi copilote nuit',
      ifrDbl: 'IFR double', ifrPil: 'IFR pilote', sim: 'simulation', arr: 'arrivées IFR' };
    if (tpl.id === 'civ') rowsOut.forEach(function (r) { r.uncertainFields = r.uncertainFields.map(function (f) { return f.replace(/^([a-zA-Z]+)/, function (m) { return CIVLAB[m] ? 'heures « ' + CIVLAB[m] + ' »' : m; }); }); });
    rowsOut.forEach(function (r, i) { r.line = i + 1; if (opt.keep) { r.cells = r._c; return; } delete r._rt; delete r._alt; delete r._cells; delete r._calt; delete r._cbad; delete r._c; delete r._fnRead; });
    if (!rowsOut.length && ws.some(function (w) { return /^(BILAN|TOTAL|TOTAUX|REPORT)$/.test(key(w.t)); }))
      return { ok: false, recap: true, why: 'page sans vol (seulement le bilan / total du mois)', tpl: tpl.id, anchors: best.found,
        ex: { isLogbookPage: false, rows: [], comment: 'page sans vol : seulement le bilan / total du mois' } };
    var dateFound = tpl.cols.some(function (c, i) { return c.k === 'date' && best.m[i]; });
    var dated = rowsOut.filter(function (r) { return r.date; }).length;
    var valid = rowsOut.length > 0 && dated >= Math.max(1, rowsOut.length * 0.5) && (dateFound || dated >= 3);
    /* Carnet militaire : le jour est dans la colonne, le mois et l'année en haut des pages. Illisibles → on demandera. */
    var days = rowsOut.filter(function (r) { return /^\s*\S{1,3}\s*$/.test(r.dateRaw || ''); }).length;
    var ddmm = rowsOut.filter(function (r) { return /^\D*\d{1,2}\s*[\/.\-1]\s*\d{1,2}\D*$/.test(r.dateRaw || ''); }).length;
    var needDate = !valid && rowsOut.length > 0 && ((tpl.dayOnly && days >= rowsOut.length * 0.5 && (!ctx.month || !ctx.year)) || (!ctx.year && ddmm >= rowsOut.length * 0.5));
    return {
      ok: valid, needDate: needDate, seen: seen,
      why: valid ? '' : needDate ? (tpl.dayOnly ? 'mois ou année illisible en haut de la page' : 'année illisible en haut de la page') : (rowsOut.length ? 'pas de dates lisibles (ce n\'est peut-être pas une page de vols)' : 'aucune ligne de vol'), tpl: tpl.id, anchors: best.found, skew: ang,
      pagesSeen: pages.filter(Boolean).length, months: ctx,
      ex: { isLogbookPage: true, pageSide: 'full', logbookFormat: tpl.name, timeNotation: 'h:mm', pageYear: ctx.year || '',
        rows: rowsOut, printedTotals: printed, comment: 'lecture par positions (' + tpl.name + ', ' + best.found + ' en-têtes)' }
    };
  }

  /* Concordance des heures entre page gauche (rows L) et page droite (rows R) pour un décalage sh (ligne r à gauche ↔ r+sh à droite). */
  function alignScore(tpl, L, R, sh) {
    var txt = function (row, k) { return row && row.cells[k] ? row.cells[k].slice().sort(function (a, b) { return a.X - b.X; }).map(function (w) { return w.t; }).join(' ') : ''; };
    var m = function (row, k) {
      var t = txt(row, k), tk = t.split(' '), d = dur(t);
      for (var n = 1; d.charAt(0) === '?' && n <= 3 && n < tk.length; n++) d = dur(tk.slice(-n).join(' '));   /* « 30 1 " 05 » : l'heure est à la fin */
      var x = /^(\d+):(\d{2})$/.exec(d); return x && (Number(x[1]) || Number(x[2])) ? Number(x[1]) * 60 + Number(x[2]) : null;
    };
    var sc = 0;
    Object.keys(L).forEach(function (r) { sc += pairScore(tpl, L[r], R[Number(r) + sh], m); });
    return sc;
  }
  function pairScore(tpl, a, b, m) {
    if (!a || !b) return 0;
    if (!m) { var txt = function (row, k) { return row && row.cells[k] ? row.cells[k].slice().sort(function (x, y) { return x.X - y.X; }).map(function (w) { return w.t; }).join(' ') : ''; };
      m = function (row, k) { var t = txt(row, k), tk = t.split(' '), d = dur(t); for (var n = 1; d.charAt(0) === '?' && n <= 3 && n < tk.length; n++) d = dur(tk.slice(-n).join(' ')); var x = /^(\d+):(\d{2})$/.exec(d); return x && (Number(x[1]) || Number(x[2])) ? Number(x[1]) * 60 + Number(x[2]) : null; }; }
    if (tpl.id === 'mil') {
      var j = m(a, 'dayTime'), n = m(a, 'night'), t = m(b, 'total');
      if (t == null || (j == null && n == null)) return 0;
      var jn = (j || 0) + (n || 0);
      return (jn === t || j === t || n === t) ? 1 : (jn % 60 === t % 60 ? 0.4 : -0.3);
    }
    var tt = m(a, 'total'); if (tt == null) return 0;
    var parts = ['pic', 'copi', 'dual', 'instr', 'night', 'ifr'].map(function (k) { return m(b, k); }).filter(function (v) { return v != null; });
    if (!parts.length) return 0;
    return parts.some(function (v) { return v === tt; }) ? 1 : (parts.some(function (v) { return v % 60 === tt % 60; }) ? 0.4 : -0.3);
  }
  /* Alignement ligne à ligne (programmation dynamique, ordre conservé) : chaque ligne de la page de droite
     va avec la ligne de gauche dont les heures concordent ; à défaut, avec celle du même rang. */
  function alignRows(tpl, L, R) {
    var li = Object.keys(L).map(Number).sort(function (a, b) { return a - b; }), rj = Object.keys(R).map(Number).sort(function (a, b) { return a - b; });
    var n = li.length, k = rj.length, D = [], B = [], GAP = -0.08;
    for (var i = 0; i <= n; i++) { D.push([]); B.push([]); for (var j = 0; j <= k; j++) { D[i].push(-1e9); B[i].push(0); } }
    D[0][0] = 0;
    for (i = 0; i <= n; i++) for (j = 0; j <= k; j++) {
      if (i && j) { var v = D[i - 1][j - 1] + pairScore(tpl, L[li[i - 1]], R[rj[j - 1]]) - 0.45 * Math.abs(li[i - 1] - rj[j - 1]) + 0.05; if (v > D[i][j]) { D[i][j] = v; B[i][j] = 1; } }
      if (i && D[i - 1][j] + GAP > D[i][j]) { D[i][j] = D[i - 1][j] + GAP; B[i][j] = 2; }
      if (j && D[i][j - 1] + GAP > D[i][j]) { D[i][j] = D[i][j - 1] + GAP; B[i][j] = 3; }
    }
    var map = {}; i = n; j = k;
    while (i > 0 || j > 0) { var bb = B[i][j]; if (bb === 1) { map[rj[j - 1]] = li[i - 1]; i--; j--; } else if (bb === 2) i--; else j--; }
    var out = {}, used = {};
    rj.forEach(function (r) { if (map[r] != null) { out[map[r]] = R[r]; used[map[r]] = 1; } });
    rj.forEach(function (r) { if (map[r] != null) return; var t = r; if (used[t]) { if (!used[t + 1] && L[t + 1] == null) t = t + 1; else return; } out[t] = R[r]; used[t] = 1; });
    return { rows: out, score: D[n][k] };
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
      /* fonction + grade souvent collés par la lecture (« PASP », « PCHE », « Pax CHE ») : on les sépare */
      var fp = norm((c.fn || '') + ' ' + (c.picName || '')).replace(/\s+/g, ' ').trim().replace(/^[A-OQ-WYZ]\s+(?=P|EP)/, '');
      var GR = '(ASP|SLT|S/LT|LTT|LT|CNE|CHE|CLE|CNF|ONE|CE|COLE|CDT|CMDT|LCL|COL|GAL|ADJ|ADC|SGT|SCH|MAJ|EO|ELO|CCH|MDL)';
      var fm = fp.match(new RegExp('^(PAX|BAX|PAK|EP|IP|P|CDB|MON|X)\\s*' + GR + '\\b\\s*(.*)$'));
      if (fm) { o.functionRaw = fm[1]; o.picName = (fm[2] + ' ' + fm[3]).trim(); }
      else {
        var f2 = fp.match(/^(PAX|BAX|PAK|EP|IP|P|CDB|MON|X)\b\s*(.*)$/);
        if (f2) { o.functionRaw = f2[1]; o.picName = f2[2]; } else { o.functionRaw = c.fn || ''; o.picName = norm(c.picName || ''); }
      }
      o.functionRaw = ({ BAX: 'PAX', PAK: 'PAX', X: 'PAX' })[o.functionRaw] || o.functionRaw;
      o.picName = o.picName.replace(/^(CHE|CLE|CNF|ONE|CE|COLE)\b/, 'CNE').replace(/^T\b/, 'LTT').replace(/^\.\s*/, '');
      var tr = typeReg(c.typeReg || ''); o.aircraftType = tr.type; o.registration = tr.reg;
      if (c.dayTime && dur(c.dayTime).charAt(0) === '?') {
        /* le numéro d'avion déborde dans JOUR (« 88 KV 1 10 », « 1210 " 20 », « 129-1 " 15 ») : la DURÉE lue départage */
        var rt0 = c.total ? dur(c.total) : '', cand = [];
        var mj = norm(c.dayTime).match(/^\s*(\d{1,4}(?:[\s\-][A-Z]{1,3})?)\s+(\d.*)$/);
        if (mj && dur(mj[2]).charAt(0) !== '?') cand.push([mj[1].replace(/\s+/g, '-'), mj[2]]);
        var mk = norm(c.dayTime).match(/^\s*(\d{2,5})[\s\-]*(.*)$/);
        var isMin = function (q) { return /^\s*[:'"°’´`]?\s*\d{2}\s*$/.test(q[1]); };
        if (mk && rt0) for (var k2 = 0; k2 <= 2; k2++) { var rg = k2 ? mk[1].slice(0, -k2) : mk[1], rs = ((k2 ? mk[1].slice(-k2) + ' ' : '') + mk[2]).trim(); if (rg && rs && dur(rs) === rt0) cand.push([rg, rs]); }
        var pick = cand.filter(function (q) { return dur(q[1]) === rt0 && !isMin(q); })[0] || cand.filter(function (q) { return dur(q[1]) === rt0; })[0] || (mj && cand[0] && cand[0][1] === mj[2] && !isMin(cand[0]) ? cand[0] : null);
        if (pick) { if (!o.registration) o.registration = pick[0]; c.dayTime = pick[1]; }
      }
      var ad = norm((c.coef || '') + ' ' + (c.obs || '')).match(/\b([A-Z]{4})\s*\/\s*([A-Z]{4})\b/);
      if (ad) { o.depPlace = ad[1]; o.arrPlace = ad[2]; c.obs = norm(c.obs || '').replace(/\b[A-Z]{4}\s*\/\s*[A-Z]{4}\b/, '').replace(/^\s*\/\s*[A-Z]{4}\b/, '').replace(/\b[A-Z]{4}\s*\/\s*$/, '').replace(/^[\s\/]+|[\s\/]+$/g, '').trim(); if (!c.obs) delete c.obs; }
      D('dayTime', 'dayTime'); D('simInst', 'simulatedInstrumentTime'); D('actInst', 'actualInstrumentTime'); D('night', 'nightTime'); D('total', 'totalTime');
      var minOnly = function (k) { return c[k] && /^\s*[:'"°’´`]?\s*\d{2}\s*$/.test(fixDigits(c[k])); };
      var mn = function (t) { var x = String(t || '').match(/^(\d+):(\d{2})$/); return x ? Number(x[1]) * 60 + Number(x[2]) : 0; };
      var hm = function (v) { return v > 0 ? Math.floor(v / 60) + ':' + String(v % 60).padStart(2, '0') : ''; };
      /* traces parasites (« 0001 » : encre de la page d'en face) */
      ['dayTime', 'nightTime', 'simulatedInstrumentTime', 'actualInstrumentTime'].forEach(function (f) { if (o[f] && mn(o[f]) < 5) { o[f] = ''; } });
      if (o.totalTime && !minOnly('total')) o._rt = o.totalTime;
      /* numéro d'avion collé aux heures (« n°121 0"20 » lu « 1210 " 20 ») : la durée de la page droite tranche */
      if (o._rt && minOnly('dayTime') && !o.nightTime) {
        var tail = (norm(c.typeReg || '').match(/(\d+)\s*$/) || [])[1] || '';
        for (var kk = 1; kk <= 2 && tail.length > kk; kk++) if (Number(tail.slice(-kk)) + ':' + o.dayTime.split(':')[1] === o._rt) { o.registration = tail.slice(0, -kk); o.dayTime = o._rt; break; }
      }
      /* chiffre des heures perdu à gauche (exposant seul lu) : minutes identiques à la DURÉE → heures de la DURÉE */
      if (o._rt && !minOnly('total')) {
        if (minOnly('night') && o.nightTime && mn(o._rt) > mn(o.dayTime) && (mn(o._rt) - mn(o.dayTime)) % 60 === mn(o.nightTime) % 60 && mn(o.dayTime) % 60 === 0 || (minOnly('night') && !o.dayTime && o.nightTime && o.nightTime.split(':')[1] === o._rt.split(':')[1])) o.nightTime = hm(mn(o._rt) - mn(o.dayTime));
        else if (minOnly('dayTime') && o.dayTime && o.dayTime.split(':')[1] === hm(mn(o._rt) - mn(o.nightTime)).split(':')[1]) o.dayTime = hm(mn(o._rt) - mn(o.nightTime));
      }
      /* JOUR illisible mais DURÉE lue et pas de NUIT : le vol est de jour */
      if (!o.dayTime && !o.nightTime && o._rt && c.dayTime) { o.dayTime = o._rt; o.uncertainFields = o.uncertainFields.filter(function (f) { return f !== 'dayTime'; }); o.uncertainFields.push('dayTime (repris de la DURÉE)'); }
      if (o.actualInstrumentTime) o.ifrTime = o.actualInstrumentTime;
      if (c.ldg) { o.landingsDay = int(c.ldg); if (!o.landingsDay) bad('landingsDay', 0.05); }
      var rem = [];
      if (c.amv && int(c.amv) && int(c.amv) !== '0' && Number(int(c.amv)) <= 9) rem.push('AMV ' + int(c.amv));
      if (c.nature) rem.push(c.nature);
      if (c.obs) rem.push(c.obs);
      o.remarks = rem.join(' · ');
      var jn = (o.dayTime || o.nightTime) ? addHm(o.dayTime, o.nightTime) : '';
      if (jn) {
        if (!o.totalTime) { o.totalTime = jn; }
        else if (o.totalTime === jn && !minOnly('total') && !minOnly('dayTime')) o._boost = 0.1;   /* deux lectures indépendantes concordent */
        else if (o.totalTime !== jn) {
          var mm = function (t) { return String(t).split(':')[1]; };
          var dDig = fixDigits(c.dayTime || '').replace(/\D/g, ''), tDig = (o.totalTime.split(':')[0] === '0' ? '0' : o.totalTime.split(':')[0]) + mm(o.totalTime);
          if (mm(o.totalTime) === mm(jn)) o.totalTime = jn;                                    /* heure perdue sur la page droite */
          else if (!o.nightTime && !minOnly('total') && dDig.length >= 2 && dDig.length < tDig.length && tDig.indexOf(dDig) === 0) { o.dayTime = o.totalTime; o._pen += 0.03; }   /* « 0⁵⁰ » lu « 05 » : début de la DURÉE */
          else if (minOnly('total') && !minOnly('dayTime')) { o._alt = [jn]; o.totalTime = jn.split(':')[0] + ':' + mm(o.totalTime); o._alt.push(o.totalTime); o.dayTime = hm(mn(o.totalTime) - mn(o.nightTime)) || o.dayTime; o.uncertainFields.push('totalTime (heures de JOUR, minutes de DURÉE)'); o._pen += 0.1; }
          else { o.uncertainFields.push('totalTime (' + o.totalTime + ' lu ≠ jour + nuit ' + jn + ')'); o._pen += 0.15; o._alt = [o.totalTime, jn]; o.totalTime = jn; }
        }
      }
      /* VSV (capote + nuages) ne peut pas dépasser la durée : « 0³⁰ » lu « 130 » */
      if (o.totalTime && mn(o.simulatedInstrumentTime) + mn(o.actualInstrumentTime) > mn(o.totalTime)) {
        ['actualInstrumentTime', 'simulatedInstrumentTime'].some(function (f) {
          var v = mn(o[f]); if (v >= 60 && mn(o.simulatedInstrumentTime) + mn(o.actualInstrumentTime) - 60 <= mn(o.totalTime) && /^1:/.test(o[f])) { o[f] = hm(v - 60).replace(/^$/, ''); if (!o[f]) o[f] = '0:' + String(v - 60).padStart(2, '0'); return true; }
        });
        if (mn(o.simulatedInstrumentTime) + mn(o.actualInstrumentTime) > mn(o.totalTime)) bad('VSV > durée', 0.1);
        o.ifrTime = o.actualInstrumentTime || '';
        if (!o.ifrTime) delete o.ifrTime;
      }
      if (o.totalTime && !o.landingsDay && !o.landingsNight && !c.ldg) { o.landingsDay = '1'; }
      if (minOnly('dayTime') && (!c.total || minOnly('total'))) { o.uncertainFields.push('totalTime (chiffre des heures illisible)'); o._pen += 0.2; }
      if (o.remarks) o.remarks = o.remarks.replace(/^AMV (\d{2,})( · )?/, '');
      if (!o.date && !o.aircraftType && !o.totalTime) return null;
    } else if (tpl.id === 'civ') {
      /* Ancien carnet civil : chaque heure est rangée dans la colonne de sa fonction (double, commandant de bord, copilote),
         mono ou multimoteur, jour ou nuit. La durée du vol est la somme de ces colonnes. */
      var ty = norm(c.type || '').replace(/[^A-Z0-9\- ]/g, ' ').replace(/\s+/g, ' ').trim();
      var rg = norm(c.reg || '').replace(/[^A-Z0-9\-]/g, '');
      /* type et immatriculation écrits d'un trait (« APM20F-GRRH ») : un seul mot, rangé dans l'une ou l'autre case */
      var cmp = (ty + rg).replace(/[^A-Z0-9]/g, ''), sp = cmp.match(/^([A-Z]{1,5}\d{1,4})F([A-Z0-9]{3,4})$/) || cmp.match(/^([A-Z]{1,5}\d{1,4})F([A-Z][A-Z0-9]{3})/);
      if (!sp) sp = (ty + ' ' + rg).replace(/\s+/g, '').match(/^([A-Z]{1,5}\d{1,4})F-([A-Z0-9]{2,4})$/);
      if (sp) { ty = sp[1]; rg = 'F' + sp[2]; }
      /* « APM20F » + « -GRRH » : le F de l'immatriculation collé au type */
      var mf = ty.match(/^(.*\d)\s*F\s*-?$/); if (mf && !/^F/.test(rg)) { ty = mf[1]; rg = 'F' + rg; }
      ty = ty.replace(/\s*-\s*$/, '');
      if (/^[A-Z]{1,4}( ?[A-Z]{0,3})? ?\d{1,4}[A-Z]?$/.test(ty)) ty = ty.replace(/ /g, '');
      o.aircraftType = ty;
      var L2 = { '0': 'O', '1': 'I', '2': 'Z', '5': 'S', '6': 'G', '8': 'B', '4': 'A', '7': 'T' };
      rg = rg.replace(/^-+/, '');
      if (rg && !/^F/.test(rg) && /^[A-Z0-9]{3,4}$/.test(rg)) rg = 'F' + rg;
      var fr = rg.match(/^F-?([A-Z0-9]{2,4})$/);   /* immatriculation française : F + 4 lettres (« F-6RRH » → F-GRRH) */
      if (fr) rg = 'F-' + fr[1].replace(/[0-9]/g, function (d) { return L2[d] || d; });
      o.registration = rg;
      var fn = norm(c.fn || '').replace(/[^A-Z]/g, '');
      o.functionRaw = /^E?P$|^EL|^EP/.test(fn) ? (fn.charAt(0) === 'E' ? 'EP' : 'P') : (fn || '');
      var V = {}, A = {}, U = {};
      CIVK.forEach(function (k) {
        if (!c[k]) return;
        var t = String(c[k]).trim();
        /* tampon, signature ou note écrite en travers (« le 10 juillet 2003 autorisé… ») : ce n'est pas une heure */
        if (/[A-GI-Za-gi-zÀ-ÿ]{3,}/.test(t) || /\d{5,}/.test(t.replace(/[\s\-]/g, '')) || /\d\s*-\s*\d/.test(t)) {
          /* le nom du terrain qui déborde de « Nature du vol » */
          if (/^ce[JN]$/.test(k) && /^[A-Za-zÀ-ÿ' -]+$/.test(t)) c.nature = ((c.nature || '') + ' ' + t).trim();
          return;
        }
        if (!/\d/.test(t) && !/^[Oo]/.test(t)) return;   /* trait, croix, lettre isolée : pas une heure */
        if (/[A-GI-Za-gi-zÀ-ÿ]{2,}/.test(t)) { U[k] = 1; bad(k, 0.15); return; }   /* « O Lo », « le 10 » : illisible */
        var r = civDur(t);
        if (!r) { U[k] = 1; bad(k, 0.15); return; }
        if (r.v < 5) return;   /* trait, point, trace d'encre */
        V[k] = r.v; A[k] = civAlts(t, r.v);
        if (r.re) bad(k, 0.08);
      });
      civApply(o, V, c);
      o._cells = V; o._calt = A; o._cbad = U;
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
      if (o.totalTime === '0:00') { o.totalTime = ''; bad('totalTime', 0.1); }
      if (!o.totalTime) { var alt = [o._mp, o._me, o._se].filter(function (v) { return v && v !== '0:00' && Number(v.split(':')[0]) <= 14; })[0]; if (alt) { o.totalTime = alt; o.uncertainFields.push('totalTime (colonne mono/multi)'); } }
      if (c.ldgDay) o.landingsDay = int(c.ldgDay);
      if (c.ldgNight) o.landingsNight = int(c.ldgNight);
      D('night', 'nightTime'); D('ifr', 'ifrTime'); D('pic', 'picTime'); D('copi', 'copilotTime'); D('dual', 'dualTime'); D('instr', 'instructorTime');
      D('xc', 'crossCountryTime'); D('simInst', 'simulatedInstrumentTime');
      /* Recoupements : la DURÉE, les heures de départ/arrivée, la colonne mono/multi et la colonne de fonction disent la même chose.
         Quand au moins deux lectures indépendantes concordent, elles corrigent la case illisible ou mal lue. */
      var mE = function (t) { var x = String(t || '').match(/^(\d+):(\d{2})$/); return x ? Number(x[1]) * 60 + Number(x[2]) : null; };
      var hE = function (v) { return Math.floor(v / 60) + ':' + String(v % 60).padStart(2, '0'); };
      var off1 = function (a, b) { a = hE(a).replace(':', ''); b = hE(b).replace(':', ''); return a.length === b.length && a.split('').filter(function (ch, i) { return ch !== b.charAt(i); }).length <= 1; };
      var FN = ['picTime', 'copilotTime', 'dualTime', 'instructorTime'], FC = { picTime: 'pic', copilotTime: 'copi', dualTime: 'dual', instructorTime: 'instr' };
      var votes = [];
      if (o.depTime && o.arrTime) { var bk = (mE(o.arrTime) - mE(o.depTime) + 1440) % 1440; if (bk > 0 && bk <= 14 * 60) votes.push(bk); }
      [o._se, o._me, o._mp].forEach(function (v) { if (mE(v)) votes.push(mE(v)); });
      FN.forEach(function (f) { if (mE(o[f])) votes.push(mE(o[f])); });
      var readT = o.uncertainFields.some(function (f) { return /^totalTime/.test(f); }) ? null : mE(o.totalTime);
      if (readT) votes.push(readT);
      var tally = {}; votes.forEach(function (v) { tally[v] = (tally[v] || 0) + 1; });
      var mmT = !readT && (fixDigits(c.total || '').match(/(\d{2})\s*$/) || [])[1];   /* DURÉE à moitié lue : ses minutes départagent */
      if (mmT) Object.keys(tally).forEach(function (v) { if (Number(v) % 60 === Number(mmT)) tally[v] += 1; });
      var bestV = Object.keys(tally).map(Number).sort(function (a, b) { return tally[b] - tally[a]; })[0];
      if (bestV && tally[bestV] >= 2 && Object.keys(tally).filter(function (v) { return tally[v] === tally[bestV]; }).length === 1) {
        if (!mE(o.totalTime) || mE(o.totalTime) === bestV || o.uncertainFields.some(function (f) { return /^totalTime/.test(f); }) || off1(mE(o.totalTime), bestV)) {
          o.totalTime = hE(bestV); o.uncertainFields = o.uncertainFields.filter(function (f) { return !/^totalTime/.test(f) && f !== 'se' && f !== 'me' && f !== 'mp'; });
        }
        var withText = FN.filter(function (f) { return c[FC[f]]; });
        FN.forEach(function (f) {
          if (!c[FC[f]]) return;
          if (!mE(o[f]) && withText.length === 1 || (mE(o[f]) && mE(o[f]) !== bestV && off1(mE(o[f]), bestV))) { o[f] = hE(bestV); }
          if (mE(o[f]) === bestV) o.uncertainFields = o.uncertainFields.filter(function (u) { return u !== f; });
        });
        if (!o.category) o.category = o._mp ? 'MP' : o._me ? 'ME' : (c.se ? 'SE' : c.me ? 'ME' : '');
        o._boost = (o._boost || 0) + 0.1;
      }
      delete o._se; delete o._me; delete o._mp;
      if (c.app) { var am = norm(c.app).match(/^(\d+)\s*(.*)$/); if (am) { o.approaches = am[1]; o.approachType = am[2]; } else o.approachType = norm(c.app); }
      if (c.drops) o.drops = int(c.drops);
      /* séance simulateur : seulement si une durée ou une date se lit vraiment (pas les mots de l'en-tête) */
      if ((c.fsTime && dur(c.fsTime).charAt(0) !== '?' && dur(c.fsTime)) || (c.fsDate && dateCell(c.fsDate, ctx).date)) {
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

  return { VERSION: '7 déc. C', read: read, monthOf: monthOf, pdfWords: pdfWords, tessWords: tessWords, dur: dur, tod: tod, typeReg: typeReg, TEMPLATES: TEMPLATES, _norm: norm };
})();
if (typeof module !== 'undefined') module.exports = GRID;
