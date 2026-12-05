/* Lecteur de documents (licences, qualifications, certificats médicaux, FCL.055, passeport…).
   Sans IA générative : il range les mots lus (texte du PDF, Cloud Vision ou Tesseract) en lignes,
   reconnaît le type de document, les numéros, les dates (délivrance / fin de validité / naissance),
   le titulaire et les mentions utiles, puis propose de quoi remplir la fiche. */
var DOCREAD = (function () {
  'use strict';
  function strip(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, ''); }
  function U(s) { return strip(s).toUpperCase(); }
  function pad(n) { return String(n).padStart(2, '0'); }

  /* ---------- mots → lignes de texte ---------- */
  /* sens de lecture : Cloud Vision donne chaque mot avec ses coins dans le sens du texte ; une page tournée de 90° est remise à plat */
  function upright(words) {
    var ang = (words || []).filter(function (w) { return String(w.t || '').length >= 3 && w.v && w.v.length >= 2; })
      .map(function (w) { return Math.atan2(w.v[1][1] - w.v[0][1], w.v[1][0] - w.v[0][0]); });
    if (ang.length < 5) return words;
    var q = [0, 0, 0, 0]; ang.forEach(function (a) { q[((Math.round(a / (Math.PI / 2)) % 4) + 4) % 4]++; });
    var k = q.indexOf(Math.max.apply(null, q)); if (!k) return words;
    var c = Math.cos(-k * Math.PI / 2), sn = Math.sin(-k * Math.PI / 2);
    return words.map(function (w) { var o = Object.assign({}, w); o.v = w.v.map(function (p) { return [p[0] * c - p[1] * sn, p[0] * sn + p[1] * c]; }); return o; });
  }
  function segs(words) {
    var out = [];
    lines(words, out);
    return out;
  }
  function lines(words, segOut) {
    var ws = upright(words || []).map(function (w) {
      var xs = w.v.map(function (q) { return q[0]; }), ys = w.v.map(function (q) { return q[1]; });
      var y0 = Math.min.apply(null, ys), y1 = Math.max.apply(null, ys);
      return { t: String(w.t || ''), x: Math.min.apply(null, xs), y: (y0 + y1) / 2, h: Math.max(1, y1 - y0), pg: w.pg || 0 };
    }).filter(function (w) { return w.t.trim(); }).sort(function (a, b) { return a.pg - b.pg || a.y - b.y; });
    var out = [];
    ws.forEach(function (w) {
      var L = null;
      for (var i = out.length - 1; i >= 0 && i >= out.length - 4; i--) { var c = out[i]; if (c.pg === w.pg && Math.abs(c.y - w.y) < Math.min(c.h, w.h) * 0.55) { L = c; break; } }
      if (L) { L.ws.push(w); L.y = (L.y * (L.ws.length - 1) + w.y) / L.ws.length; L.h = Math.max(L.h, w.h); }
      else out.push({ pg: w.pg, y: w.y, h: w.h, ws: [w] });
    });
    return out.map(function (L) {
      L.ws.sort(function (a, b) { return a.x - b.x; });
      /* un grand blanc horizontal sépare deux blocs (ex. deux colonnes du document) : on garde un séparateur lisible */
      var s = '', prev = null, seg = null;
      L.ws.forEach(function (w) {
        var xe = w.x + w.t.length * L.h * 0.5, far = prev && w.x - prev.xe > L.h * 3;
        if (prev) s += (far ? '   ' : ' '); s += w.t;
        if (segOut) { if (!seg || far) { seg = { t: w.t, x0: w.x, x1: xe, y: L.y, h: L.h, pg: L.pg }; segOut.push(seg); } else { seg.t += ' ' + w.t; seg.x1 = xe; } }
        prev = { xe: xe };
      });
      return s;
    });
  }

  /* ---------- dates ---------- */
  var MONTHS = { JAN: 1, JANV: 1, JANVIER: 1, JANUARY: 1, FEB: 2, FEV: 2, FEVR: 2, FEVRIER: 2, FEBRUARY: 2, MAR: 3, MARS: 3, MARCH: 3, APR: 4, AVR: 4, AVRIL: 4, APRIL: 4,
    MAY: 5, MAI: 5, JUN: 6, JUIN: 6, JUNE: 6, JUL: 7, JUIL: 7, JUILLET: 7, JULY: 7, AUG: 8, AOU: 8, AOUT: 8, AUGUST: 8, SEP: 9, SEPT: 9, SEPTEMBRE: 9, SEPTEMBER: 9,
    OCT: 10, OCTOBRE: 10, OCTOBER: 10, NOV: 11, NOVEMBRE: 11, NOVEMBER: 11, DEC: 12, DECEMBRE: 12, DECEMBER: 12 };
  function y4(y, nowY) { y = Number(y); if (y >= 100) return y; return y <= (nowY % 100) + 15 ? 2000 + y : 1900 + y; }
  function valid(y, m, d) { if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1930 || y > 2100) return ''; var dt = new Date(Date.UTC(y, m - 1, d)); return dt.getUTCMonth() === m - 1 ? y + '-' + pad(m) + '-' + pad(d) : ''; }
  function findDates(line, nowY) {
    var s = U(line).replace(/[Oo](?=\d)|(?<=\d)[Oo]/g, '0'), out = [], m, re;
    re = /(?<!\d)(\d{1,2})\s?[.\/\-]\s?(\d{1,2})\s?[.\/\-]\s?(\d{4}\d?|\d{2})(?!\d)/g;   /* « 15/03/20224 » : un chiffre parasite (tampon) après l'année */
    while ((m = re.exec(s))) { var iso = valid(y4(m[3].slice(0, 4), nowY), Number(m[2]), Number(m[1])); if (iso) out.push({ iso: iso, at: m.index, len: m[0].length }); }
    re = /(?<!\d)(\d{4})[.\/\-](\d{1,2})[.\/\-](\d{1,2})(?!\d)/g;
    while ((m = re.exec(s))) { iso = valid(Number(m[1]), Number(m[2]), Number(m[3])); if (iso) out.push({ iso: iso, at: m.index, len: m[0].length }); }
    re = /(?<!\d)(\d{1,2})\s?(?:ER)?\s?([A-Z]{3,9})\.?\s?(\d{4}|\d{2})(?!\d)/g;
    while ((m = re.exec(s))) { var mo = MONTHS[m[2]] || MONTHS[m[2].slice(0, 4)] || MONTHS[m[2].slice(0, 3)]; if (!mo) continue; iso = valid(y4(m[3], nowY), mo, Number(m[1])); if (iso) out.push({ iso: iso, at: m.index, len: m[0].length }); }
    return out;
  }
  var RX_EXP = /(VALID(E|ITY)?\s*(UNTIL|TILL|THRU|THROUGH|TO)|VALABLE\s*(JUSQU|AU)|JUSQU.?\s*AU|JUSQU|EXPIR|ECHEANCE|FIN\s*DE\s*VALIDITE|DATE\s*LIMITE|DATE\s*D.?EXPIRATION|NEXT\s*(CHECK|EXAM)|PROCHAIN|\bVALIDITE\b|GULTIG|\bVALID\b)/;
  var RX_ISS = /(DATE\s*OF\s*(INITIAL\s*)?ISSUE|ISSUED|DATE\s*DE\s*(1RE\s*|PREMIERE\s*)?DELIVRANCE|DELIVRE|DELIVRANCE|DATE\s*D.?EMISSION|EMIS\s*LE|ETABLI|DATE\s*DE\s*L.?EXAMEN|DATE\s*OF\s*(\w+\s*)?(EXAMINATION|ASSESSMENT|TEST|CHECK)|PROFICIENCY\s*CHECK|CONTROLE\s*DE\s*COMPETENCES?|DATE\s*DU\s*TEST|TEST\s*DATE|EXAMEN\s*DU|FAIT\s*(A|LE)|OBTENU|SKILL\s*TEST|DATE\s*OF\s*RATING)/;
  var RX_DOB = /(BIRTH|NAISSANCE|NE\(?E?\)?\s*LE|DOB|GEBURT)/;
  var RX_INIT = /(DELIVRANCE\s*INITIALE|INITIAL\s*ISSUE|PREMIERE\s*DELIVRANCE)/;
  var RX_ALL = new RegExp([RX_EXP, RX_ISS, RX_DOB, RX_INIT].map(function (r) { return r.source; }).join('|'));

  /* ---------- zone MRZ (passeport, carte d'identité) ---------- */
  function mrz(ls, nowY) {
    var cand = ls.map(function (l) { return U(l).replace(/\s+/g, '').replace(/«/g, '<'); }).filter(function (l) { return /<</.test(l) && l.length >= 28; });
    if (!cand.length) return null;
    var dt = function (s, future) { if (!/^\d{6}$/.test(s)) return ''; var yy = Number(s.slice(0, 2)), y = future ? 2000 + yy : (yy > nowY % 100 ? 1900 + yy : 2000 + yy); return valid(y, Number(s.slice(2, 4)), Number(s.slice(4, 6))); };
    var names = function (s) { var p = s.replace(/<+$/, '').split('<<'); return { sur: (p[0] || '').replace(/</g, ' ').trim(), giv: (p[1] || '').replace(/</g, ' ').trim() }; };
    for (var i = 0; i < cand.length; i++) {
      var a = cand[i], b = cand[i + 1] || '', c = cand[i + 2] || '';
      if (/^P[A-Z<][A-Z<]{3}/.test(a) && b.length >= 40) {          /* passeport (2 lignes de 44) */
        var n = names(a.slice(5));
        return { kind: 'passport', number: b.slice(0, 9).replace(/</g, ''), nat: b.slice(10, 13), dob: dt(b.slice(13, 19)), expiry: dt(b.slice(21, 27), true), holder: (n.giv + ' ' + n.sur).trim() };
      }
      if (/^I[A-Z<][A-Z]{3}/.test(a) && b.length >= 28 && /^\d{6}/.test(b)) {   /* carte d'identité (3 lignes de 30) */
        var n2 = names(c || '');
        return { kind: 'id', number: a.slice(5, 14).replace(/</g, ''), dob: dt(b.slice(0, 6)), expiry: dt(b.slice(8, 14), true), holder: (n2.giv + ' ' + n2.sur).trim() };
      }
      if (/^IDFRA/.test(a) && b.length >= 30) {                     /* ancienne CNI française (2 lignes de 36) */
        return { kind: 'id', number: b.slice(0, 12).replace(/</g, ''), dob: dt(b.slice(27, 33)), expiry: '', holder: (b.slice(13, 27).replace(/<+/g, ' ').trim() + ' ' + a.slice(5, 30).replace(/<+/g, ' ').trim()).trim() };
      }
    }
    return null;
  }

  /* ---------- type de document ---------- */
  function detect(T) {
    var H = /\(H\)|HELICOPT|HÉLICO/.test(T) ? '(H)' : '(A)';
    var lic = /LICEN[CS]E|LICENCE|BREVET|PART.?FCL|FLIGHT CREW/.test(T);
    var r = function (cat, title) { return { cat: cat, title: title }; };
    /* une licence (format EASA Form 141) mentionne aussi la langue, le médical, la radio : elle passe en premier */
    var strongLic = /FLIGHT CREW LICEN|LICENCE DE MEMBRE|EASA FORM 141|INTITULE DE LA LICENCE|TITLE OF LICEN/.test(T);
    if (strongLic) {
      if (/\bATPL\b/.test(T)) return r('licence', 'Licence ATPL' + H);
      if (/\bMPL\b/.test(T)) return r('licence', 'Licence MPL');
      if (/\bCPL\b/.test(T)) return r('licence', 'Licence CPL' + H);
      if (/\bLAPL\b/.test(T) && !/PRIVILEGES DE LA LAPL|LAPL AND BIR|LAPL ET DU BIR/.test(T.replace(/PRIVILEGES? DE LA LAPL.*|EXCEPT FOR THE LAPL.*/g, ''))) return r('licence', 'Licence LAPL' + H);
      if (/\bPPL\b/.test(T)) return r('licence', 'Licence PPL' + H);
      if (/\bSPL\b/.test(T)) return r('licence', 'Licence SPL (planeur)');
    }
    if (/P<[A-Z]{3}|PASSPORT|PASSEPORT/.test(T)) return r('autre', 'Passeport');
    if (/CARTE NATIONALE D.?IDENTITE|IDENTITY CARD|IDFRA|^I[D<]FRA/.test(T)) return r('autre', 'Carte d\'identité');
    if (/CEMPN|APTITUDE (MEDICALE )?(AU|AUX) (SERVICES?|FONCTIONS?) (AERIENS?|DE PERSONNEL NAVIGANT)|SERVICE DE SANTE DES ARMEES/.test(T)) return r('medical', 'Aptitude médicale militaire');
    if (/MEDICAL|MEDICALE|AEROMEDICAL|AME\b|APTITUDE PHYSIQUE/.test(T) && !/LANGUAGE|LINGUISTIQUE/.test(T)) {
      if (/LAPL/.test(T) && !/CLASS(E)?\s*[12]/.test(T)) return r('medical', 'Certificat médical LAPL');
      return r('medical', /CLASS(E)?\s*(1|I)\b|CLASS(E)?\s*ONE|1(ERE|RE)?\s*CLASSE/.test(T) ? 'Certificat médical classe 1' : /CLASS(E)?\s*(2|II)\b|2(EME|E)?\s*CLASSE/.test(T) ? 'Certificat médical classe 2' : 'Certificat médical classe 1');
    }
    if (/TOEIC|TOEFL|IELTS/.test(T)) return r('fcl055', 'TOEIC / test d\'anglais');
    if (/LANGUAGE PROFICIENCY|COMPETENCE LINGUISTIQUE|FCL\.?\s?055|NIVEAU LINGUISTIQUE|LANGUE/.test(T)) {
      var lv = (T.match(/(?:LEVEL|NIVEAU)\s*:?\s*([456])/) || [])[1] || (T.match(/\b(EXPERT|EXTENDED|OPERATIONAL)\b/) || [])[1];
      lv = lv === 'EXPERT' ? '6' : lv === 'EXTENDED' ? '5' : lv === 'OPERATIONAL' ? '4' : lv;
      var fr = /FRENCH|FRANCAIS/.test(T) && !/ENGLISH|ANGLAIS/.test(T);
      return r('fcl055', fr ? 'FCL.055 français' : lv ? 'FCL.055 anglais niveau ' + lv : 'FCL.055 anglais niveau 4');
    }
    if (/RADIOTELEPHON|FCL\.?\s?058|RADIO ?TELEPHONY|CERTIFICAT RESTREINT/.test(T)) return r('autre', 'Certificat de radiotéléphonie (FCL.058)');
    if (/UPRT|UPSET PREVENTION/.test(T)) return r('autre', 'Attestation UPRT');
    if (/APS\s*MCC|AIRLINE PILOT STANDARD|JOC/.test(T)) return r('autre', 'Attestation APS MCC / JOC');
    if (/\bMCC\b|MULTI.?CREW CO.?OPERATION/.test(T) && !lic) return r('autre', 'Attestation MCC');
    if (/\bCRM\b|CREW RESOURCE/.test(T) && !lic) return r('autre', 'Attestation CRM');
    if (/DANGEROUS GOODS|MARCHANDISES DANGEREUSES|\bDGR\b/.test(T)) return r('autre', 'Formation marchandises dangereuses (DGR)');
    if (/SURETE|SECURITY AWARENESS|AVSEC/.test(T)) return r('autre', 'Sûreté aéroportuaire');
    if (/THEORETICAL KNOWLEDGE|CONNAISSANCES THEORIQUES|EXAMENS? THEORIQUES?|ATPL THEORY/.test(T)) return r('autre', /\bIR\b/.test(T) && !/ATPL/.test(T) ? 'Examens théoriques IR' : /CPL/.test(T) && !/ATPL/.test(T) ? 'Examens théoriques CPL' : 'Examens théoriques ATPL');
    if (/RELEVE D.?HEURES|FLIGHT HOURS? (RECORD|STATEMENT)|SIGAA/.test(T)) return r('autre', 'Relevé d\'heures (HDV)');
    if (/TELEPILOTE|DRONE|UAS\b|REMOTE PILOT/.test(T)) return r('licence', 'Licence de pilote de drone');
    if (/\bULM\b|ULTRA.?LEGER/.test(T)) return r('licence', 'Brevet et licence ULM');
    if (/BREVET (DE )?PILOTE (DE )?CHASSE/.test(T)) return r('licence', 'Brevet de pilote de chasse');
    if (/BREVET (DE )?PILOTE MILITAIRE|ARMEE DE L.?AIR|MINISTERE DES ARMEES/.test(T) && /BREVET/.test(T)) return r('licence', 'Brevet de pilote militaire');
    if (/\bATPL\b|AIRLINE TRANSPORT PILOT|PILOTE DE LIGNE/.test(T)) return r('licence', 'Licence ATPL' + H);
    if (/\bMPL\b|MULTI.?CREW PILOT LICEN/.test(T)) return r('licence', 'Licence MPL');
    if (/\bCPL\b|COMMERCIAL PILOT|PILOTE PROFESSIONNEL/.test(T)) return r('licence', 'Licence CPL' + H);
    if (/\bLAPL\b|LIGHT AIRCRAFT PILOT/.test(T)) return r('licence', 'Licence LAPL' + H);
    if (/\bPPL\b|PRIVATE PILOT|PILOTE PRIVE/.test(T)) return r('licence', 'Licence PPL' + H);
    if (/\bSPL\b|SAILPLANE|PLANEUR/.test(T)) return r('licence', 'Licence SPL (planeur)');
    if (/\bBPL\b|BALLOON|BALLON/.test(T)) return r('licence', 'Licence BPL (ballon)');
    /* qualification seule (attestation, certificat de prorogation…) */
    var ty = (T.match(/\b(A3[1-5]0|A32[01]|A330|A340|A350|A380|B7[3-8]7|B737|B747|B757|B767|B777|B787|ATR\s?(42|72)?|E1[79]0|CRJ|DHC.?8|Q400|FALCON|CL.?415|CL.?65)\b/) || [])[0];
    if (ty && /TYPE RATING|QUALIFICATION DE TYPE|\bTR\b|SKILL TEST|PROFICIENCY CHECK|LPC|OPC/.test(T)) {
      var map = { A320: 'A320', A321: 'A320', A319: 'A320', A318: 'A320', A350: 'A350', B737: 'B737', B777: 'B777', ATR: 'ATR' };
      var k = ty.replace(/\s/g, ''); k = map[k] || map[k.slice(0, 3)] || '';
      return r('qualif', k ? 'Qualification de type ' + k : 'Qualification de type (autre)');
    }
    if (/INSTRUMENT RATING|QUALIFICATION (DE VOL )?(AUX )?INSTRUMENTS?|\bIR\s*\(A\)|\bIR\b.*(SE|ME|SP|MP)/.test(T)) return r('qualif', /\bME\b|MULTI/.test(T) ? 'Qualification IR(A) ME' : 'Qualification IR(A) SE');
    if (/\bCB.?IR\b|\bEIR\b/.test(T)) return r('qualif', 'Qualification CB-IR / EIR');
    if (/\bFI\s*\(A\)|FLIGHT INSTRUCTOR|INSTRUCTEUR DE VOL/.test(T)) return r('qualif', 'Qualification FI(A) instructeur');
    if (/\bTRI\b/.test(T)) return r('qualif', 'Qualification TRI');
    if (/\bSFI\b/.test(T)) return r('qualif', 'Qualification SFI');
    if (/\bCRI\b/.test(T)) return r('qualif', 'Qualification CRI');
    if (/\bIRI\b/.test(T)) return r('qualif', 'Qualification IRI');
    /* verso de licence (tableau des qualifications) seul : on ne devine pas plus que ce qui est écrit */
    if (/QUALIFICATIONS?[\s\S]{0,250}RATINGS?/.test(T) && /VALID UNTIL|VALIDE JUSQU/.test(T)) {
      if (/\bMEP\b/.test(T)) return r('qualif', 'Qualification MEP (multimoteur à pistons)');
      if (/\bSEP\b/.test(T)) return r('qualif', 'Qualification SEP (monomoteur à pistons)');
      return null;
    }
    if (/EXAMINER|EXAMINATEUR|\b(FE|TRE|CRE|IRE)\s*\(A\)/.test(T)) return r('qualif', 'Autorisation d\'examinateur (FE, TRE, CRE, IRE)');
    if (/\bMEP\b|MULTI.?ENGINE PISTON/.test(T)) return r('qualif', 'Qualification MEP (multimoteur à pistons)');
    if (/\bSEP\b|SINGLE.?ENGINE PISTON/.test(T)) return r('qualif', 'Qualification SEP (monomoteur à pistons)');
    if (/\bSET\b|SINGLE.?ENGINE TURBINE/.test(T)) return r('qualif', 'Qualification SET (monoturbine)');
    if (/\bTMG\b|TOURING MOTOR GLIDER/.test(T)) return r('qualif', 'Qualification TMG');
    if (/NIGHT RATING|VOL DE NUIT/.test(T)) return r('qualif', 'Qualification de vol de nuit');
    if (/MONTAGNE|MOUNTAIN/.test(T)) return r('qualif', 'Qualification montagne');
    if (/VOLTIGE|AEROBATIC/.test(T)) return r('qualif', 'Qualification voltige');
    if (/BADGE|TITRE DE CIRCULATION/.test(T)) return r('autre', 'Badge aéroport');
    if (lic) return r('licence', 'Licence PPL' + H);
    return null;
  }

  /* ---------- lecture complète ---------- */
  function parse(words, ctx) {
    ctx = ctx || {};
    var now = ctx.today ? new Date(ctx.today) : new Date(), nowY = now.getFullYear(), today = now.toISOString().slice(0, 10);
    /* la « liste des abréviations » imprimée au dos des licences cite tous les types (LAPL, PPL, CPL, ATPL, IR, Hélicoptère…) : on l'efface */
    var DEF = /(\(?[A-Z«»]{0,5}\)?\s+)?(LICENCE DE PILOTE|INSTRUCTEUR|QUALIFICATION DE|AVION|HELICOPTERE|PLANEUR|BALLON|DIRIGEABLE|MONOMOTEUR|MULTIMOTEUR|MONOPILOTE|MULTIPILOTE|REGLES DE VOL|OPERATIONS PAR)[^()|]{0,70}\([^)]{3,60}\)?/g;
    var ls = lines(words).map(function (l) { return /\(/.test(l) ? U(l).replace(DEF, ' ').replace(/\(?LIST(E)? (DES|OF) ABBREV[A-Z]*\)?/g, ' ') : l; }), res = { fields: {}, found: [] };
    var T = U(ls.join('\n'));
    var put = function (k, v, why) { if (v && !res.fields[k]) { res.fields[k] = v; res.found.push(k + (why ? ' (' + why + ')' : '')); } };

    var z = mrz(ls, nowY);
    var d = detect(T + (z ? (z.kind === 'passport' ? '\nPASSPORT' : '\nIDFRA') : ''));
    if (d) { put('cat', d.cat); put('title', d.title); }
    if (z) { put('number', z.number, 'MRZ'); put('expiry', z.expiry, 'MRZ'); put('holder', z.holder, 'MRZ'); }

    /* dates avec leur étiquette (même ligne avant la date, sinon ligne au-dessus) */
    /* chaque date avec son étiquette : dans le même bloc juste avant, sinon dans le bloc au-dessus de la même colonne */
    var dates = [], sg = segs(words);
    sg.forEach(function (g) {
      findDates(g.t, nowY).forEach(function (dt) {
        var before = U(g.t).slice(Math.max(0, dt.at - 60), dt.at);
        var above = sg.filter(function (o) { return o !== g && o.pg === g.pg && o.y < g.y - g.h * 0.4 && o.y > g.y - g.h * 4.5 && o.x0 < g.x1 && o.x1 > g.x0; })
          .sort(function (a, b) { return b.y - a.y; }).slice(0, 2).map(function (o) { return U(o.t); }).join(' | ');
        var lab = function (rx) { return rx.test(before) || (!RX_ALL.test(before) && rx.test(above)); };
        var l = lab(RX_DOB) ? 'dob' : lab(RX_INIT) ? 'init' : lab(RX_EXP) ? 'exp' : lab(RX_ISS) ? 'iss' : '';
        dates.push({ iso: dt.iso, lab: l, txt: g.t });
      });
    });
    var nd = dates.filter(function (x) { return x.lab !== 'dob' && !(z && x.iso === z.dob); });
    var dobs = dates.filter(function (x) { return x.lab === 'dob'; }).map(function (x) { return x.iso; });
    nd = nd.filter(function (x) { return dobs.indexOf(x.iso) < 0; });
    var cat = res.fields.cat || '', title = res.fields.title || '';
    var exp = nd.filter(function (x) { return x.lab === 'exp'; }), iss = nd.filter(function (x) { return x.lab === 'iss'; });
    if (cat === 'medical' && exp.length > 1) {
      /* plusieurs classes sur le certificat : on garde la date de la classe du titre */
      var cl = /classe 2/.test(title) ? '2' : /LAPL/.test(title) ? 'LAPL' : '1';
      var byCl = exp.filter(function (x) { return new RegExp(cl === 'LAPL' ? 'LAPL' : 'CLASS(E)?\\s*' + cl + '\\b').test(U(x.txt)); });
      exp = byCl.length ? byCl : exp;
    }
    if (cat === 'licence' && !/drone|ULM/i.test(title)) {
      /* une licence n'expire pas : les dates « valid until » sont celles des qualifications portées */
      var rat = [], ratEnd = {};
      ls.forEach(function (l, i) {
        var u = U(l), m = u.match(/\b(SEP|MEP|SET|TMG|IR\s*\(?A?\)?\s*(SE|ME|SP|MP)?|FI\s*\(A\)|CRI|IRI|TRI|SFI|A3[1-5]0|A32[01]|B7[3-8]7|ATR\s?\d*|E1[79]0|NIGHT|MCCI)(?![A-Z0-9])/);
        if (!m || /CLASS\s*\/?\s*TYPE|REMARKS|REMARQUES/.test(u)) return;
        var ds = findDates(l, nowY).map(function (x) { return x.iso; }).filter(function (x) { return x > '2000'; });
        var rk = m[0].replace(/\s+/g, ' ').replace(/\(.*$/, '').trim();
        if (ds.length) { var last = ds.sort().pop(); if (!ratEnd[rk] || last > ratEnd[rk]) ratEnd[rk] = last; }
        rat.push(m[0].replace(/\s+/g, ' ') + (ds.length ? ' jusqu\'au ' + ds[ds.length - 1].split('-').reverse().join('/') : ''));
      });
      /* la licence n'expire pas, mais ses qualifications oui : la plus proche échéance sert d'alerte */
      var ends = Object.keys(ratEnd).map(function (k) { return ratEnd[k]; }).sort();
      if (ends.length) { put('expiry', ends[0], 'qualification ' + Object.keys(ratEnd).filter(function (k) { return ratEnd[k] === ends[0]; }).join(', ')); }
      if (rat.length) put('notes', 'Qualifications portées : ' + rat.filter(function (x, i) { return rat.indexOf(x) === i; }).slice(0, 8).join(' · '));
      var ini = nd.filter(function (x) { return x.lab === 'init'; });
      if (iss.length) put('issued', iss.map(function (x) { return x.iso; }).sort().pop(), 'date d\'émission');
      else if (ini.length) put('issued', ini[0].iso, 'délivrance initiale');
      else if (nd.length) put('issued', nd.map(function (x) { return x.iso; }).filter(function (x) { return x <= today; }).sort()[0], 'plus ancienne date');
      if (ini.length && res.fields.issued !== ini[0].iso) res.fields.notes = (res.fields.notes ? res.fields.notes + '\n' : '') + 'Délivrance initiale : ' + ini[0].iso.split('-').reverse().join('/');
      var lng = T.match(/(FRANCAIS|ANGLAIS|ENGLISH|FRENCH)[^\n|]{0,25}?(?:NIVEAU|LEVEL)\s*([456])/);
      if (lng) res.fields.notes = (res.fields.notes ? res.fields.notes + '\n' : '') + 'FCL.055 : ' + (/FRAN|FRENCH/.test(lng[1]) ? 'français' : 'anglais') + ' niveau ' + lng[2];
    } else {
      if (exp.length) put('expiry', exp.map(function (x) { return x.iso; }).sort()[0], 'étiquette');
      if (iss.length) put('issued', iss.map(function (x) { return x.iso; }).sort()[0], 'étiquette');
      var free = nd.filter(function (x) { return !x.lab; }).map(function (x) { return x.iso; }).sort();
      if (!res.fields.issued && free.length) { var pastD = free.filter(function (x) { return x <= today && (!res.fields.expiry || x < res.fields.expiry); }); if (pastD.length && (free.length > 1 || !/medical|fcl055|qualif/.test(cat) || res.fields.expiry)) put('issued', pastD[0], 'sans étiquette'); }
      if (!res.fields.expiry && free.length && !/Passeport|identité/.test(title) && !/niveau 6/.test(title)) {
        var later = free.filter(function (x) { return x > (res.fields.issued || '1900'); });
        if (later.length) put('expiry', later[later.length - 1], 'sans étiquette');
      }
    }

    /* numéro */
    var num = (T.match(/\b([A-Z]{2,3}\s?\.\s?FCL\s?\.\s?[A-Z0-9][A-Z0-9.\-]{2,})/) || [])[1];
    if (!num) {
      var lm = T.match(/(?:LICEN[CS]E|CERTIFICAT(?:E)?|CERTIFICATE|ATTESTATION|CARTE|BADGE|REFERENCE|REF)?\s*(?:N[O°º]|NUMBER|NUMERO|NR|NO\.)\s*[:.\-]?\s*([A-Z0-9][A-Z0-9.\-\/]{3,})/);
      if (lm && /\d/.test(lm[1]) && !findDates(lm[1], nowY).length) num = lm[1];
    }
    if (num) put('number', num.replace(/\s+/g, '').replace(/[.\-\/]+$/, ''), 'numéro');

    /* titulaire : le nom du pilote s'il apparaît, sinon l'étiquette « Nom / Name » */
    if (!res.fields.holder) {
      var nm = U(ctx.name || '').replace(/[^A-Z ]/g, ' ').split(/\s+/).filter(function (x) { return x.length > 2; });
      if (nm.length && nm.every(function (p) { return new RegExp('\\b' + p + '\\b').test(T); })) put('holder', ctx.name, 'nom du pilote');
      else {
        for (var i = 0; i < ls.length; i++) {
          var u = U(ls[i]), m2 = u.match(/(?:^|\b)(?:NOM(?:\s*ET\s*PRENOMS?)?|NAME(?:\s*OF\s*HOLDER)?|SURNAME|TITULAIRE|HOLDER|PILOTE)\s*[:.\-]?\s*([A-Z][A-Z' \-]{2,})$/);
          var v = m2 ? m2[1] : (/^(IV\.?|NOM|NAME|SURNAME|TITULAIRE|HOLDER)\s*[:.]?\s*$/.test(u) && ls[i + 1] ? U(ls[i + 1]) : '');
          v = String(v || '').replace(/\b(PRENOMS?|GIVEN NAMES?|FIRST NAME|DATE.*|NE\b.*)$/, '').trim();
          if (v && /^[A-Z][A-Z' \-]{2,40}$/.test(v) && !/LICEN|CERTIF|AVIATION|FRANCE|REPUBLIQUE|MEDICAL/.test(v)) { put('holder', v.replace(/\s+/g, ' '), 'étiquette'); break; }
        }
      }
    }

    /* mentions utiles */
    var notes = [];
    var lim = T.match(/\b(VDL|VML|VNL|VCL|TML|SSL|OML|OCL|OSL|OPL|RXO|AHL|SIC|SSL)\b/g);
    if (lim && cat === 'medical') notes.push('Limitations : ' + lim.filter(function (x, i) { return lim.indexOf(x) === i; }).join(', '));
    var auth = (/DIRECTION GENERALE DE L.?AVIATION CIVILE|\bDSAC\b/.test(T) ? 'DGAC' : '') || (T.match(/\b(DGAC|LBA|CAA|AESA|ENAC|FOCA|OFAC|DGTA|ILT|BCAA|DSAE|CEMPN|EASA)\b/) || [])[1];
    if (auth) notes.push('Autorité : ' + auth);
    if (z && z.dob) notes.push('Né(e) le ' + z.dob.split('-').reverse().join('/'));
    if (notes.length) res.fields.notes = (res.fields.notes ? res.fields.notes + '\n' : '') + notes.join(' · ');

    res.text = ls.join('\n');
    res.score = ['title', 'number', 'expiry', 'issued', 'holder'].filter(function (k) { return res.fields[k]; }).length;
    return res;
  }

  return { parse: parse, lines: lines, segs: segs, findDates: findDates, detect: detect };
})();
if (typeof module !== 'undefined') module.exports = DOCREAD;
