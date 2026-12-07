/* Moteur du carnet de vol : contrôle des lectures, calculs. Repris tel quel de la version Apps Script (testé). */

var DEFAULT_SETTINGS = { name: '', picSelf: 'SELF', instrAsPic: false, model: 'gemini-3.8-flash', threshold: 0.8, geminiKey: '' };

var MODEL_FALLBACKS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-2.5-flash'];

var LINES_PER_PAGE = 18;

var READER_PROMPT = [
  'You are an expert at transcribing pilot logbooks (EASA, FAA / US-style two-page logbooks, French military "carnet de vol" of Armée de l\'Air / Marine / ALAT, airline and homemade formats) from photos or scans that may be HANDWRITTEN, messy, faded, skewed, rotated, photographed at an angle, partly cut or low quality.',
  'TASK: transcribe EVERY flight line and simulator session on the image into JSON following the schema: one row per logbook line.',
  'RULES:',
  '1. Read the column headers first (English or French, possibly printed only on the facing page). Column meanings: DATE; DEPARTURE place/time (départ, lieu, heure, from, off-block); ARRIVAL (arrivée, to, on-block); AIRCRAFT type/model (type, modèle, appareil, make & model) and REGISTRATION (immatriculation, n° avion, ident, tail number); SINGLE PILOT SE/ME; MULTI PILOT; TOTAL TIME (temps total, temps de vol, durée, total duration of flight); NAME PIC (nom du CDB); LANDINGS day/night (atterrissages J/N, ldg); NIGHT (nuit); IFR / instrument (IFR, PSV, VSV, IMC, IMN, actual instrument); simulated instrument (hood, capote); PILOT FUNCTION: PIC (CDB, commandant de bord, P1, solo, chef de bord), co-pilot (copilote, 2P, OPL, SIC, second in command), dual (double commande, DC, élève, dual received, instruction reçue), instructor (instructeur, moniteur, MON, IP, FI, CFI, as flight instructor); FSTD / simulator (simulateur, FNPT, FFS, FTD, ground trainer); remarks / mission / nature du vol.',
  '2. TIMES: many logbooks split hours and minutes into two narrow sub-columns (the shaded or thin one = minutes): combine them as "H:MM" (e.g. 1 | 30 -> "1:30", 0 | 45 -> "0:45"). Otherwise copy the time EXACTLY as written ("1.5", "1,3", "1h30", "1:30", "1.30", "130"). Never convert decimal hours yourself. Report the notation used on the page in timeNotation. Clock times (departure/arrival) as "HH:MM".',
  '3. DITTO MARKS (〃 " ” id. do. idem, a dash or an arrow / vertical line meaning "same as above"): replace them with the real value of the line above.',
  '4. DATES: output date as YYYY-MM-DD. The year is often written only once (page header "YEAR 20..", "ANNÉE", first line of the page or of the month): carry it forward and set yearSource to "page" or "inferred". If the year cannot be determined at all, output 0000-MM-DD with yearSource "unknown". Always copy the date exactly as written into dateRaw. Day/month order: FAA / US logbooks are month-first, EASA / French are day-first; use the chronological sequence of the page to decide. Dates in a logbook go forward in time.',
  '5. DO NOT output total or carry-forward rows as flights ("TOTAL THIS PAGE", "AMOUNT FORWARD", "TOTAL FROM PREVIOUS PAGES", "REPORT", "À REPORTER", "TOTAL TO DATE", "TOTAL GÉNÉRAL", monthly or yearly summaries, signatures, stamps, endorsements without flight time). Put the numbers you can read of the page total row in printedTotals instead.',
  '6. Crossed-out values: use the correction, not the struck value. Empty cell -> "". NEVER invent a value. If a value is hard to read, give your best reading AND list the field name in uncertainFields.',
  '7. TWO-PAGE SPREADS: if the image shows only the LEFT page of a spread (dates, places, aircraft, but no function/condition times) set pageSide "left"; only the RIGHT page (times/remarks, no dates) -> "right" (still output its rows with their line numbers); both pages visible -> "full" and join each line across the spread by its row position.',
  '8. If several logbook pages are visible, transcribe all of them in reading order and keep line numbers increasing.',
  '9. line = position of the row on the printed page (1 = first printed line). box = [ymin, xmin, ymax, xmax] bounding box of the whole row on the image, normalized 0-1000.',
  '10. Military logbooks: "nature du vol" / mission goes to remarks; time may be split into Jour and Nuit columns: put Jour in dayTime and Nuit in nightTime and leave totalTime "" if there is no total column. If there is one single function column, copy its text into functionRaw (e.g. "CDB", "DC", "MON", "2P").',
  '10b. FRENCH AIR FORCE LOGBOOK ("Carnet de vol", Armée de l\'Air, two-page spread, one month per spread): the MONTH is handwritten at the top of the LEFT page (e.g. "MAI", "JANVIER", "OCTOBRE") and the YEAR at the top of the RIGHT page (e.g. "2010") -> use them for every date (column 1 holds only the day). Left page columns: 1 DATE (day), 2 FONCTION à bord (P = pilote, EP = élève pilote, Pax = passager, also CDB, IP, MON...) -> functionRaw, 3 GRADE et nom du pilote (e.g. "CNE RAMON", "ASP GODET") -> picName, 4 TYPE ET NUMÉRO de l\'avion (e.g. "AJet n°129", "TB30 n°82") -> aircraftType = the type ("ALPHAJET" for AJet, "TB30"...) and registration = the number only ("129"), 5 JOUR (day time), 6 V.S.V. sous capote -> simulatedInstrumentTime, 7 V.S.V. dans les nuages -> actualInstrumentTime and ifrTime, 8 NUIT -> nightTime. Right page (same row positions): 9 DURÉE totale de vol (= 5 + 8) -> totalTime, 10 Nombre d\'atterrissages -> landingsDay (or landingsNight if the flight is entirely at night), 11 Nombre d\'A.M.V. -> add "AMV n" to remarks, 12 NATURE du service aérien (mission, e.g. "NAV 2", "IFR 3", "FAIP FT1") -> remarks, 13 Coefficient -> ignore, 14 OBSERVATIONS (e.g. "BackSeat", "Clead : LTT X") -> append to remarks. Times are written with minutes as SUPERSCRIPT digits after the hours ("1⁰⁰" = 1:00, "0⁵⁰" = 0:50, "1²⁵" = 1:25) or as "1H05": always output "H:MM". The rows "Total <type>" and "Total général" are totals (printedTotals), the box "CARNET ARRÊTÉ ... AU TOTAL DE ..." and signatures/stamps must be ignored. A strip of the PREVIOUS page may be visible at the left edge of the photo: ignore it.',
  '10c. EASA bilingual logbook (French / English headers, e.g. "TEMPS COMME PILOTE D\'AERONEF MONO-PILOTE / SINGLE PILOT FLIGHT TIME"): hours and minutes are in two sub-columns; "NOM DU COMMANDANT DE BORD" -> picName; "IFR APCH" -> approaches; bottom rows "TOTAL DE LA PAGE / TOTAL DES PAGES PRÉCÉDENTES / TOTAL TEMPS" are totals (pageTotalTime = "TOTAL DE LA PAGE").',
  '10d. Civil protection / firefighting logbooks (Sécurité civile, Canadair, Dash 8, Tracker, Dragon helicopters): a column "Largages" / "Nb largages" / "Drops" -> drops (integer count of water or retardant drops for the flight).',
  '11. confidence (0..1) = your honest probability that ALL fields of the row are correct. Be strict: clean print 0.95, neat handwriting 0.85, messy or faded 0.5-0.7.',
  '12. If the image is not a logbook page (cover, rules, endorsement page, blank page), set isLogbookPage false and rows [].',
  'Output only JSON.'
].join('\n');

var REVIEW_PROMPT = [
  'Below is a FIRST transcription (JSON) of this logbook page, made by another reader. Automatic checks found these problems: {{ISSUES}}',
  'Re-read the image very carefully, line by line and column by column, and return the FULL corrected JSON with the same schema.',
  'Pay special attention to confusable handwritten digits (1/7, 3/8, 5/6, 0/6, 4/9, 2/7), to the hours/minutes sub-columns, to ditto marks, to the year and to the day/month order.',
  'If the page total row is legible, the sum of the totalTime of the rows must equal it: find which row was misread. Do not change a value that was correct.',
  'FIRST TRANSCRIPTION:',
  '{{JSON}}'
].join('\n');

function S_(t, extra) { var o = { type: t }; if (extra) for (var k in extra) o[k] = extra[k]; return o; }

var READER_SCHEMA = S_('OBJECT', {
  properties: {
    isLogbookPage: S_('BOOLEAN'),
    pageSide: S_('STRING', { enum: ['full', 'left', 'right', 'unknown'] }),
    logbookFormat: S_('STRING'),
    timeNotation: S_('STRING', { enum: ['h:mm', 'h.mm', 'decimal', 'unknown'] }),
    pageYear: S_('STRING'),
    rows: S_('ARRAY', {
      items: S_('OBJECT', {
        properties: {
          line: S_('INTEGER'), dateRaw: S_('STRING'), date: S_('STRING'),
          yearSource: S_('STRING', { enum: ['written', 'page', 'inferred', 'unknown'] }),
          depPlace: S_('STRING'), depTime: S_('STRING'), arrPlace: S_('STRING'), arrTime: S_('STRING'),
          aircraftType: S_('STRING'), registration: S_('STRING'), category: S_('STRING'),
          totalTime: S_('STRING'), dayTime: S_('STRING'), picName: S_('STRING'),
          landingsDay: S_('STRING'), landingsNight: S_('STRING'),
          nightTime: S_('STRING'), ifrTime: S_('STRING'),
          picTime: S_('STRING'), copilotTime: S_('STRING'), dualTime: S_('STRING'), instructorTime: S_('STRING'),
          functionRaw: S_('STRING'),
          crossCountryTime: S_('STRING'), actualInstrumentTime: S_('STRING'), simulatedInstrumentTime: S_('STRING'),
          approaches: S_('STRING'), approachType: S_('STRING'), drops: S_('STRING'),
          isSimulator: S_('BOOLEAN'), simulatorType: S_('STRING'), simulatorTime: S_('STRING'),
          remarks: S_('STRING'),
          confidence: S_('NUMBER'),
          uncertainFields: S_('ARRAY', { items: S_('STRING') }),
          box: S_('ARRAY', { items: S_('INTEGER') })
        },
        required: ['line', 'date', 'totalTime', 'confidence']
      })
    }),
    printedTotals: S_('OBJECT', {
      properties: { pageTotalTime: S_('STRING'), broughtForwardTime: S_('STRING'), totalToDateTime: S_('STRING') }
    }),
    comment: S_('STRING')
  },
  required: ['isLogbookPage', 'rows']
});

var DOC_PROMPT = [
  'This file is a pilot\'s document: licence (PPL, CPL, ATPL, LAPL, military), rating / qualification (SEP, MEP, IR, type rating, instructor FI/CRI/TRI), medical certificate (class 1, 2, LAPL), language proficiency (FCL.055, English / French level 4-6), radiotelephony certificate, or another aviation certificate (theory exam results, attestation, ID, passport, airport badge).',
  'Extract the information below into JSON. Dates as YYYY-MM-DD. Never invent anything: leave "" when absent.',
  '- cat: "licence", "qualif", "medical", "fcl055" or "autre".',
  '- title: short French title, e.g. "Licence CPL(A)", "Qualification IR(A) ME", "Certificat médical classe 1", "FCL.055 anglais niveau 4", "Qualification de type A320".',
  '- number: licence / certificate number. holder: full name of the holder. issued: date of issue.',
  '- expiry: validity end date. Medical: the class 1 expiry if present, otherwise the earliest relevant one. Licence with lifetime validity: "". Licence page listing several ratings: earliest rating expiry, and list every rating with its own expiry in notes.',
  '- notes: other useful facts in French (limitations VDL/VML, ratings and their dates, language level, issuing authority).',
  'Output only JSON.'
].join('\n');

var DOC_SCHEMA = S_('OBJECT', {
  properties: {
    cat: S_('STRING', { enum: ['licence', 'qualif', 'medical', 'fcl055', 'autre'] }),
    title: S_('STRING'), number: S_('STRING'), holder: S_('STRING'),
    issued: S_('STRING'), expiry: S_('STRING'), notes: S_('STRING')
  },
  required: ['cat', 'title']
});

var DITTO_RE = /^(〃|"|''|”|“|„|id\.?|idem|do\.?|dito|ditto|same|\^|↓|\|)$/i;

var EMPTY_RE = /^(-|—|–|_|\.|x|\/|nil|néant|neant)?$/i;

function str_(v) { return v === null || v === undefined ? '' : String(v).trim().replace(/\s+/g, ' '); }

function parseDur_(raw, notation) {
  var s = str_(raw).toLowerCase().replace(/\s+/g, '').replace(/[’'′]/g, ':').replace(/min$/, 'm');
  if (EMPTY_RE.test(s) || s === '0' || s === '00' || s === '0:00' || s === '0.0' || s === '0,0') return 0;
  var m;
  if ((m = s.match(/^(\d{1,3})[:h](\d{1,2})?$/))) { var mm = Number(m[2] || 0); return mm > 59 ? NaN : Number(m[1]) * 60 + mm; }
  if ((m = s.match(/^(\d{1,3})m$/))) return Number(m[1]);
  if ((m = s.match(/^(\d{0,3})[.,](\d{1,2})$/))) {
    var h = Number(m[1] || 0), frac = m[2];
    if (notation === 'h.mm' && frac.length === 2 && Number(frac) <= 59) return h * 60 + Number(frac);
    return Math.round(parseFloat((m[1] || '0') + '.' + frac) * 60);
  }
  if ((m = s.match(/^(\d{1,2})(\d{2})$/))) { return Number(m[2]) > 59 ? NaN : Number(m[1]) * 60 + Number(m[2]); }
  if ((m = s.match(/^(\d{1,2})$/))) { var n = Number(m[1]); return n <= 20 ? n * 60 : NaN; }
  return NaN;
}

var TIME_FIELDS = ['totalTime', 'dayTime', 'nightTime', 'ifrTime', 'picTime', 'copilotTime', 'dualTime', 'instructorTime',
  'crossCountryTime', 'actualInstrumentTime', 'simulatedInstrumentTime', 'simulatorTime'];

function detectNotation_(rows, modelNotation) {
  var colon = 0, oneDigit = 0, twoBig = 0, twoSmall = 0, quarters = 0;
  rows.forEach(function (r) {
    TIME_FIELDS.forEach(function (k) {
      var s = str_(r[k]).replace(/\s+/g, '');
      if (!s) return;
      if (/^\d{1,3}[:h]\d{0,2}$/i.test(s)) { colon++; return; }
      var m = s.match(/^\d{0,3}[.,](\d{1,2})$/);
      if (!m) return;
      if (m[1].length === 1) oneDigit++;
      else if (Number(m[1]) > 59) twoBig++;
      else { twoSmall++; if (['00', '25', '50', '75'].indexOf(m[1]) >= 0) quarters++; }
    });
  });
  if (oneDigit || twoBig) return 'decimal';
  if (twoSmall) {
    if (modelNotation === 'decimal' && quarters === twoSmall) return 'decimal';
    return 'h.mm';
  }
  if (colon) return 'h:mm';
  return modelNotation === 'decimal' ? 'decimal' : 'h:mm';
}

function pad2_(n) { return ('0' + n).slice(-2); }

function validDate_(y, m, d) {
  if (!(y >= 1940 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return false;
  var dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function addDays_(iso, n) {
  var p = iso.split('-').map(Number);
  var dt = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
  return dt.getUTCFullYear() + '-' + pad2_(dt.getUTCMonth() + 1) + '-' + pad2_(dt.getUTCDate());
}

function yearAfter_(m, d, prevIso, fallbackYear) {
  if (prevIso) {
    var py = Number(prevIso.slice(0, 4));
    for (var y = py; y <= py + 1; y++) {
      if (validDate_(y, m, d)) { var iso = y + '-' + pad2_(m) + '-' + pad2_(d); if (iso >= addDays_(prevIso, -1)) return y; }
    }
  }
  return fallbackYear ? Number(fallbackYear) : 0;
}

function normDate_(r, ctx, prevIso) {
  var doubts = [];
  var raw = str_(r.dateRaw), model = str_(r.date);
  var y = 0, m = 0, d = 0, mm;
  if ((mm = model.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) { y = Number(mm[1]); m = Number(mm[2]); d = Number(mm[3]); }
  if (!(m && d) && raw) {
    var q = raw.match(/(\d{1,2})\s*[\/.\-\s]\s*(\d{1,2})(?:\s*[\/.\-\s]\s*(\d{2,4}))?/);
    if (q) {
      d = Number(q[1]); m = Number(q[2]);
      if (ctx.monthFirst || m > 12) { var t = d; d = m; m = t; }
      if (q[3]) { y = Number(q[3]); if (y < 100) y += (y > Number(ctx.today.slice(2, 4)) ? 1900 : 2000); }
    }
  }
  if (!(m && d)) return { date: '', doubts: [{ t: 'date illisible', w: 1 }] };
  var ys = str_(r.yearSource);
  if (!y || ys === 'unknown') {
    var guess = yearAfter_(m, d, prevIso, ctx.pageYear || ctx.defaultYear);
    if (!guess) return { date: '0000-' + pad2_(m) + '-' + pad2_(d), doubts: [{ t: 'année inconnue', w: 1 }] };
    y = guess; doubts.push({ t: 'année déduite (' + y + ')', w: 0.08 });
  } else if (ys === 'inferred') {
    doubts.push({ t: 'année déduite par la lecture', w: 0.04 });
  }
  if (!validDate_(y, m, d)) return { date: '', doubts: [{ t: 'date impossible (' + (raw || model) + ')', w: 1 }] };
  var iso = y + '-' + pad2_(m) + '-' + pad2_(d);
  if (iso > addDays_(ctx.today, 1)) doubts.push({ t: 'date dans le futur', w: 0.5 });
  return { date: iso, doubts: doubts, d: d, m: m, y: y };
}

function normClock_(v) {
  var s = str_(v).replace(/\s/g, '').replace(/[hH.,]/, ':');
  var m = s.match(/^(\d{1,2}):?(\d{2})$/);
  if (!m) return '';
  var h = Number(m[1]), mi = Number(m[2]);
  return h < 24 && mi < 60 ? pad2_(h) + ':' + pad2_(mi) : '';
}

function normInt_(v) {
  var s = str_(v);
  if (!s || EMPTY_RE.test(s)) return 0;
  var n = parseInt(s.replace(/[^\d]/g, ''), 10);
  return isNaN(n) ? NaN : n;
}

function acftKey_(s) { return str_(s).toUpperCase().replace(/[^A-Z0-9]/g, ''); }

var ME_RE = /^(S2F|TRACKER|FIRECAT|TURBOFIRECAT|BEECH ?200|KING ?AIR|ALPHA|DA42|DA62|PA34|PA44|PA23|PA30|PA31|C310|C340|C414|C421|BE55|BE58|BE76|BE95|P68|PARTENAVIA|TB30ME|AJET|ALPHAJET|ALPHA JET|RAFALE|KINGAIR|BE9L|BE20|C303|AEROSTAR|TWINSTAR|SENECA|SEMINOLE|BARON|DUCHESS|TRAVELAIR|ISLANDER|BN2|TWIN ?OTTER|DHC6)/;

var MP_RE = /^(CL4\d\d|CL2\d\d|CANADAIR|DASH ?8|BE200|BERIEV|FA900|FA2000|FA7X|FA8X|FA50|C135|KC135|A330MRTT|MRTT|AS332|SA330|NH90|CARACAL|PUMA|EC725|H225|A3\d\d|A2\d\d|A400|B7\d7|B737|E1\d\d|E[RJ]\d|ATR|CRJ|DHC8|Q400|C130|C160|TRANSALL|CASA|CN235|C295|FALCON|F900|F2000|F7X|F8X|KC135|A330|E3F|HAWKEYE|E2C|ATL2|SAAB|DORNIER|D328|CL6\d\d|CHALLENGER|GLOBAL|GULFSTREAM|G[4-7]\d\d|CITATION X|EMB)/;

function catGuess_(type, modelCat) {
  var c = str_(modelCat).toUpperCase();
  if (c === 'SE' || c === 'ME' || c === 'MP') return { cat: c, guessed: false };
  if (/MULTI.?PILOT|MP/.test(c)) return { cat: 'MP', guessed: false };
  if (/ME|MULTI/.test(c)) return { cat: 'ME', guessed: false };
  if (/SE|SINGLE|MONO/.test(c)) return { cat: 'SE', guessed: false };
  var t = str_(type).toUpperCase().replace(/[\s\-]/g, '');
  if (MP_RE.test(t)) return { cat: 'MP', guessed: true };
  if (ME_RE.test(t)) return { cat: 'ME', guessed: true };
  return { cat: 'SE', guessed: true };
}

function fnFromRaw_(raw) {
  var s = str_(raw).toUpperCase();
  if (!s) return '';
  var w = s.replace(/[^A-Z0-9]/g, '');
  if (w === 'P' || w === 'PIL' || w === 'CDB' || w === 'P1') return 'PIC';
  if (w === 'EP' || w === 'ELEVE' || w === 'EL' || w === 'DC') return 'DUAL';
  if (w === 'PAX' || w === 'PASSAGER' || w === 'PSG') return 'PAX';
  if (w === 'IP' || w === 'MON' || w === 'INS' || w === 'FI') return 'INSTR';
  if (/\bPAX\b|PASSAGER/.test(s)) return 'PAX';
  if (/(INSTR|MON|IP\b|FI\b|CFI|MONIT|EXAM|TRI|TRE)/.test(s)) return 'INSTR';
  if (/(DC|DUAL|ELEV|ÉLÈV|ELÈV|STUD|INSTRUCTION|PUPIL)/.test(s)) return 'DUAL';
  if (/(2P|COP|OPL|SIC|F\/?O|P2)/.test(s)) return 'COP';
  if (/(CDB|PIC|CMDT|COMMANDANT|P1|SOLO|CDT|CHEF)/.test(s)) return 'PIC';
  return '';
}

/* Lignes de BILAN (totaux de page, du mois, reports, cumuls) : ce ne sont pas des vols. */
var SUMMARY_RE = /(^|[^A-Z])(TOTA[LU]X?|S\/?TOTAL|SOUS.?TOTAL|REPORTS?|A REPORTER|CUMULS?|BILANS?|RECAP\w*|RECAPITULATI\w*|ARRETE|CARNET ARR\w*|THIS PAGE|PREVIOUS PAGES?|PAGES PRECEDENTES|BROUGHT FORWARD|CARRIED FORWARD|GRAND TOTAL|POUR LE MOIS|MOIS DE)([^A-Z]|$)/;
function summaryText_(o) {
  return ['aircraftType', 'registration', 'picName', 'remarks', 'functionRaw', 'depPlace', 'arrPlace', 'dateRaw', 'simulatorType', 'type', 'reg', 'fn', 'approachType', 'simType']
    .map(function (k) { return str_(o[k]); }).join(' | ').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}
/* Vrai si la ligne est un bilan : mot « total / report / cumul… », durée impossible pour un seul vol, ou trop d'atterrissages. */
/* Noms d'avions harmonisés (sinon « M20005 » et « M2000-5 » feraient deux lignes dans les totaux par type) */
function normType_(t) {
  var k = str_(t).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (/^(M|MIRAGE)?20005(F|MK2)?$/.test(k)) return 'M2000-5';
  if (/^(M|MIRAGE)?2000[BCDN]$/.test(k)) return 'M2000' + k.slice(-1);
  if (/^(AJ|AJET|ALPHA|ALPHAJET)$/.test(k)) return 'ALPHAJET';
  return str_(t).toUpperCase();
}
function isSummaryRow_(o, f) {
  if (SUMMARY_RE.test(summaryText_(o))) return 'mention « total / report / bilan »';
  if (f.kind === 'SIM' ? f.total > 8 * 60 : f.total > 20 * 60) return 'durée trop longue pour un seul vol (' + hm0_(f.total) + ')';
  if ((Number(f.ldgDay) || 0) + (Number(f.ldgNight) || 0) > 25) return 'trop d\'atterrissages pour un seul vol';
  if (f.kind !== 'SIM' && !str_(f.type) && !str_(f.reg) && f.total >= 180) return 'ni avion ni immatriculation, et ' + hm0_(f.total) + ' : ligne de total';
  return '';
}

function processExtraction_(ex, ctx) {
  var out = { toAdd: [], toReview: [], dupes: 0, report: [], read: 0, status: 'ok', message: '', lastDate: ctx.lastDate || '' };
  var rows = (ex && ex.rows) || [];
  if (ex && ex.isLogbookPage === false || !rows.length) {
    out.status = 'ignorée';
    out.message = ex && ex.isLogbookPage === false ? 'pas une page de carnet' : 'aucune ligne de vol lue';
    return out;
  }
  var fmt = str_(ex.logbookFormat).toUpperCase();
  ctx.monthFirst = /FAA|US\b|USA|AMERIC/.test(fmt) && !/EASA|JAR/.test(fmt);
  ctx.pageYear = /^\d{4}$/.test(str_(ex.pageYear)) ? str_(ex.pageYear) : '';
  var notation = detectNotation_(rows, str_(ex.timeNotation));
  rows = rows.slice().sort(function (a, b) { return (Number(a.line) || 0) - (Number(b.line) || 0); });
  out.read = rows.length;

  // 1. Normalisation ligne par ligne (avec résolution des « idem »)
  var prev = null, prevDate = ctx.lastDate || '';
  var cands = rows.map(function (r) {
    var rr = {};
    for (var k in r) rr[k] = r[k];
    if (prev) for (var k2 in rr) if (typeof rr[k2] === 'string' && DITTO_RE.test(str_(rr[k2]))) rr[k2] = prev[k2];
    prev = rr;

    var doubts = [];
    var dt = normDate_(rr, ctx, prevDate);
    doubts = doubts.concat(dt.doubts);
    var isSim = rr.isSimulator === true || (!!str_(rr.simulatorType) && !str_(rr.registration));
    var D = function (field) {
      var v = parseDur_(rr[field], notation);
      if (isNaN(v)) { doubts.push({ t: 'durée illisible « ' + str_(rr[field]) + ' » (' + field + ')', w: 0.6 }); return 0; }
      return v;
    };
    var f = {
      kind: isSim ? 'SIM' : 'FLT', date: dt.date,
      depPlace: str_(rr.depPlace).toUpperCase(), depTime: normClock_(rr.depTime),
      arrPlace: str_(rr.arrPlace).toUpperCase(), arrTime: normClock_(rr.arrTime),
      type: normType_(rr.aircraftType), reg: str_(rr.registration).toUpperCase().replace(/\s+/g, ''),
      picName: str_(rr.picName).toUpperCase(),
      total: D('totalTime'), night: D('nightTime'), ifr: D('ifrTime'),
      pic: D('picTime'), copi: D('copilotTime'), dual: D('dualTime'), instr: D('instructorTime'),
      xc: D('crossCountryTime'), actInst: D('actualInstrumentTime'), simInst: D('simulatedInstrumentTime'),
      ldgDay: normInt_(rr.landingsDay), ldgNight: normInt_(rr.landingsNight), appNo: normInt_(rr.approaches), drops: normInt_(rr.drops),
      appType: str_(rr.approachType).toUpperCase(), simType: str_(rr.simulatorType).toUpperCase(),
      remarks: str_(rr.remarks), cat: '', fn: ''
    };
    /* mission opérationnelle écrite dans la nature du vol / les remarques */
    var RM = String(f.remarks || '').toUpperCase();
    if (!isSim) f.mission = /\b(FEU|FEUX|INCENDIE|FIRE|GAAR)\b/.test(RM) ? 'FEU' : /\b(OPEX|GUERRE|COMBAT|WAR)\b/.test(RM) ? 'GUERRE' : /\bSAR\b/.test(RM) ? 'SAR' : /\bEVASAN\b/.test(RM) ? 'EVASAN' : '';
    var day = D('dayTime');
    if (isSim) {
      var st = D('simulatorTime');
      if (!f.total && st) f.total = st;
      if (!f.simType) f.simType = f.type || 'FSTD';
      f.type = f.simType;
    }
    ['ldgDay', 'ldgNight', 'appNo'].forEach(function (k) {
      if (isNaN(f[k])) { doubts.push({ t: k + ' illisible', w: 0.3 }); f[k] = 0; }
      if (f[k] > 30) { doubts.push({ t: k + ' improbable (' + f[k] + ')', w: 0.4 }); }
    });

    // Temps total manquant : jour + nuit, puis heures de bloc
    var block = null;
    if (f.depTime && f.arrTime) {
      var a = f.depTime.split(':'), b = f.arrTime.split(':');
      block = (Number(b[0]) * 60 + Number(b[1])) - (Number(a[0]) * 60 + Number(a[1]));
      if (block <= 0) block += 1440;
    }
    if (!f.total && (day || f.night)) { f.total = day + f.night; doubts.push({ t: 'total = jour + nuit', w: 0.03 }); }
    if (!f.total && block) { f.total = block; doubts.push({ t: 'total calculé avec les heures de bloc', w: 0.08 }); }
    if (!f.total) doubts.push({ t: 'temps total absent', w: 1 });
    if (f.total > (isSim ? 8 * 60 : 18 * 60)) doubts.push({ t: 'temps total improbable (' + hm0_(f.total) + ')', w: 0.6 });
    if (block !== null && f.total && Math.abs(block - f.total) > 15 && block < 20 * 60) {
      doubts.push({ t: 'heures de bloc (' + hm0_(block) + ') ≠ total (' + hm0_(f.total) + ')', w: 0.25 });
    }

    if (!isSim) {
      if (!f.type && !f.reg) doubts.push({ t: 'avion non lu', w: 1 });
      var cg = catGuess_(f.type, rr.category);
      f.cat = cg.cat;
      // Fonction pilote
      var fsum = f.pic + f.copi + f.dual + f.instr;
      if (!fsum && f.total) {
        var fr = fnFromRaw_(rr.functionRaw) || fnFromRaw_(f.remarks);
        var self = [ctx.picSelf, 'SELF', 'MOI', 'PIC', str_(ctx.pilotName).toUpperCase()].filter(Boolean);
        var isSelf = !f.picName || self.some(function (n) {
          if (f.picName === n) return true;
          var tok = n.split(' ').sort(function (x, y) { return y.length - x.length; })[0] || '';
          return tok.length >= 4 && tok !== 'MON' && f.picName.indexOf(tok) >= 0;
        });
        if (!fr) { fr = isSelf ? 'PIC' : 'DUAL'; doubts.push({ t: 'fonction non écrite → ' + (fr === 'PIC' ? 'CdB' : 'double commande') + ' par défaut', w: 0.12 }); }
        f.fn = fr;
        if (fr === 'PAX') doubts.push({ t: 'vol en passager (Pax) : aucun temps de fonction pilote compté — à garder ou rejeter', w: 0.3 });
        if (fr === 'PIC') f.pic = f.total; else if (fr === 'COP') f.copi = f.total;
        else if (fr === 'DUAL') f.dual = f.total;
        else if (fr === 'INSTR') { f.instr = f.total; if (ctx.instrAsPic) f.pic = f.total; }
      } else {
        f.fn = f.instr ? 'INSTR' : f.dual >= f.pic && f.dual >= f.copi && f.dual ? 'DUAL' : f.copi > f.pic ? 'COP' : 'PIC';
        var allowed = f.total * (f.instr && f.pic ? 2 : 1);
        if (fsum > allowed + 2) doubts.push({ t: 'fonctions (' + hm0_(fsum) + ') > total (' + hm0_(f.total) + ')', w: 0.35 });
      }
      if (!f.picName && (f.fn === 'PIC' || f.fn === 'INSTR')) f.picName = ctx.picSelf || 'SELF';
      if (!f.ldgDay && !f.ldgNight && !isSim) f.ldgDay = 0;
    } else {
      f.cat = ''; f.fn = '';
    }
    ['night', 'ifr', 'xc', 'actInst', 'simInst'].forEach(function (k) {
      if (f[k] > f.total + 2) doubts.push({ t: k + ' (' + hm0_(f[k]) + ') > total', w: 0.35 });
    });

    // Doutes signalés par l'IA
    var unc = (rr.uncertainFields || []).filter(Boolean);
    unc.forEach(function (u) { doubts.push({ t: 'lecture incertaine : ' + u, w: 0.06 }); });

    var conf = Number(rr.confidence);
    if (!(conf >= 0 && conf <= 1)) conf = 0.7;
    if (dt.date) prevDate = dt.date > prevDate ? dt.date : prevDate;
    return { f: f, doubts: doubts, conf: conf, line: Number(rr.line) || 0, box: rr.box || null, dt: dt, summary: isSummaryRow_(rr, f) };
  });
  /* Bilans : retirés avant tout contrôle. Une ligne égale à la somme des lignes au-dessus est aussi un total. */
  var run = 0, nAbove = 0;
  cands.forEach(function (c) {
    if (!c.summary && nAbove >= 2 && c.f.total > 0 && Math.abs(c.f.total - run) <= 1 && !c.f.reg) c.summary = 'égale à la somme des lignes au-dessus (total)';
    if (!c.summary) { run += c.f.total || 0; nAbove++; }
  });
  out.summaries = 0;
  cands = cands.filter(function (c) {
    if (!c.summary) return true;
    out.summaries++; out.report.push({ line: c.line, date: c.f.date, acft: c.f.reg || c.f.type, total: c.f.total, status: 'bilan ignoré', note: c.summary });
    return false;
  });
  if (!cands.length) { out.status = 'ignorée'; out.message = 'page de totaux / bilans uniquement (' + out.summaries + ' ligne(s) ignorée(s))'; return out; }

  // 2. Chronologie : on garde la plus longue suite de dates croissantes ; les autres lignes sont suspectes.
  //    Pour une date hors séquence on essaie l'inversion jour/mois (12/03 ↔ 03/12).
  var idx = [];
  cands.forEach(function (c, i) { if (c.f.date && c.f.date.indexOf('0000') !== 0) idx.push(i); });
  // (la date de fin de la page précédente ne sert qu'à deviner l'année : des archives peuvent arriver dans le désordre
  //  ou être rescannées, elles ne doivent pas provoquer d'inversion jour/mois)
  var seqBase = '';
  var L = [], P = [];
  idx.forEach(function (ii, a) {
    L[a] = cands[ii].f.date >= seqBase ? 1 : 0; P[a] = -1;
    for (var b2 = 0; b2 < a; b2++) {
      if (L[b2] && cands[idx[b2]].f.date <= cands[ii].f.date && L[b2] + 1 > L[a]) { L[a] = L[b2] + 1; P[a] = b2; }
    }
  });
  var best = -1;
  L.forEach(function (v, a) { if (best < 0 || v >= L[best]) best = v ? a : best; });
  var inSeq = {};
  for (var cur = best; cur >= 0; cur = P[cur]) inSeq[idx[cur]] = 1;
  idx.forEach(function (ii) {
    if (inSeq[ii]) return;
    var c = cands[ii];
    var before = seqBase, after = '';
    for (var j = ii - 1; j >= 0; j--) if (inSeq[j]) { before = cands[j].f.date; break; }
    for (var j2 = ii + 1; j2 < cands.length; j2++) if (inSeq[j2]) { after = cands[j2].f.date; break; }
    var okSeq = function (iso) { return (!before || iso >= before) && (!after || iso <= after); };
    var dt0 = c.dt;
    var swapped = dt0 && dt0.d <= 12 && dt0.m <= 12 && dt0.d !== dt0.m && validDate_(dt0.y, dt0.d, dt0.m)
      ? dt0.y + '-' + pad2_(dt0.d) + '-' + pad2_(dt0.m) : '';
    if (swapped && okSeq(swapped)) {
      c.doubts.push({ t: 'jour/mois inversés corrigés (' + c.f.date + ' → ' + swapped + ')', w: 0.15 });
      c.origDate = c.f.date;
      c.f.date = swapped;
    } else {
      c.doubts.push({ t: 'date hors ordre chronologique', w: 0.3 });
    }
  });

  // 3. Contrôle par le total de page imprimé
  var pt = ex.printedTotals || {};
  var printed = parseDur_(pt.pageTotalTime, notation);
  var sumRead = cands.reduce(function (s, c) { return s + (c.f.kind === 'SIM' ? 0 : c.f.total); }, 0);
  var sumAll = cands.reduce(function (s, c) { return s + c.f.total; }, 0);
  var totalCheck = '';
  if (printed && !isNaN(printed)) {
    if (Math.abs(printed - sumRead) <= 2 || Math.abs(printed - sumAll) <= 2) totalCheck = 'ok';
    else totalCheck = 'écart';
  }
  out.totalCheck = totalCheck;
  out.printed = printed || 0;
  out.sumRead = sumRead;

  // 4. Score final
  var threshold = ctx.threshold || 0.8;
  cands.forEach(function (c) {
    var s = c.conf;
    c.doubts.forEach(function (d) { s -= d.w; });
    if (totalCheck === 'ok') s = Math.min(1, s + 0.1);
    if (totalCheck === 'écart') {
      c.doubts.push({ t: 'total de page imprimé ' + hm0_(printed) + ' ≠ somme lue ' + hm0_(sumRead), w: 0 });
      s = Math.min(s, threshold - 0.01);
    }
    if (c.doubts.some(function (d) { return d.w >= 1; })) s = Math.min(s, 0.2);
    c.score = Math.max(0, Math.min(1, Math.round(s * 100) / 100));
  });

  // 5. Doublons : même date + même avion + même heure de décollage = doublon certain
  var existing = (ctx.existing || []).slice();
  var used = {};
  var same = function (a, b) {
    if (a.date !== b.date) return false;
    var ra = acftKey_(a.reg), rb = acftKey_(b.reg), ta = acftKey_(a.type), tb = acftKey_(b.type);
    if (ra && rb) return ra === rb;
    if (ta && tb) return ta === tb || ta.indexOf(tb) >= 0 || tb.indexOf(ta) >= 0;
    return true;
  };
  var strongDup = function (f, pool) {
    if (!f.depTime) return -1;
    for (var k = 0; k < pool.length; k++) if (!used[k] && pool[k].depTime === f.depTime && same(f, pool[k])) return k;
    return -1;
  };
  var weakDup = function (f, pool) {
    for (var k = 0; k < pool.length; k++) {
      var e = pool[k];
      if (used[k] || (f.depTime && e.depTime)) continue;
      if (Number(e.total) === f.total && same(f, e) &&
        (!f.depPlace || !e.depPlace || f.depPlace === e.depPlace) &&
        (!f.arrPlace || !e.arrPlace || f.arrPlace === e.arrPlace)) return k;
    }
    return -1;
  };
  var weakIdx = [];
  cands.forEach(function (c, ci) {
    c.dup = '';
    if (!c.f.date || c.f.date.indexOf('0000') === 0) return;
    var variants = [c.f];
    if (c.origDate) { var alt = {}; for (var kk in c.f) alt[kk] = c.f[kk]; alt.date = c.origDate; variants.push(alt); }
    for (var v = 0; v < variants.length; v++) {
      var k = strongDup(variants[v], existing);
      if (k >= 0) { used[k] = 1; c.dup = 'certain'; c.dupOf = existing[k]; if (v) c.f.date = c.origDate; return; }
    }
    for (var v2 = 0; v2 < variants.length; v2++) {
      var k2 = weakDup(variants[v2], existing);
      if (k2 >= 0) { used[k2] = 1; c.dup = 'possible'; c.dupOf = existing[k2]; weakIdx.push(ci); return; }
    }
  });
  var nDup = cands.filter(function (c) { return c.dup; }).length;
  var pageRescanned = cands.length >= 2 && nDup / cands.length >= 0.8;

  // 6. Répartition : carnet / à vérifier / doublon ignoré
  var lastOk = ctx.lastDate || '';
  var pageKept = [];
  cands.forEach(function (c) {
    var f = c.f;
    if (!c.dup && f.depTime && f.date) {
      for (var q = 0; q < pageKept.length; q++) if (pageKept[q].depTime === f.depTime && same(f, pageKept[q])) { c.dup = 'certain'; c.dupOf = pageKept[q]; break; }
    }
    var label = (f.kind === 'SIM' ? (f.simType || 'FSTD') : (f.reg || f.type));
    var rep = { line: c.line, date: f.date, acft: label, total: f.total, conf: c.score };
    /* relecture de la même page : un vol identique déjà tiré de cette image est forcément le même */
    var sameImg = false; try { sameImg = !!(c.dupOf && ctx.src && ctx.src.img && JSON.parse(c.dupOf.src || '{}').img === ctx.src.img); } catch (e) {}
    if (c.dup === 'certain' || (c.dup === 'possible' && (pageRescanned || sameImg))) {
      out.dupes++; rep.status = 'doublon'; rep.note = 'déjà dans le carnet (' + (c.dupOf.date || '') + ' ' + (c.dupOf.depTime || '') + ')';
      out.report.push(rep); return;
    }
    if (c.dup === 'possible') c.doubts.push({ t: 'doublon possible avec le vol du ' + c.dupOf.date + ' (' + hm0_(c.dupOf.total) + ')', w: 0 });
    f.conf = c.score;
    f.doubts = c.doubts.map(function (d) { return d.t; }).join(' ; ');
    f.src = JSON.stringify({ img: ctx.src && ctx.src.img || '', words: ctx.src && ctx.src.words || '', file: ctx.src && ctx.src.file || '', page: ctx.src && ctx.src.page || '', line: c.line, box: c.box });
    var toReview = c.score < threshold || c.dup === 'possible' || !f.date || f.date.indexOf('0000') === 0;
    if (toReview) { out.toReview.push(f); rep.status = 'à vérifier'; rep.note = f.doubts; }
    else { out.toAdd.push(f); rep.status = 'ajouté'; rep.note = f.doubts; }
    pageKept.push(f);
    if (f.date && f.date > lastOk && f.date.indexOf('0000') !== 0) lastOk = f.date;
    out.report.push(rep);
  });
  out.lastDate = lastOk;
  if (totalCheck === 'ok') out.message = 'total de page ✓ (' + hm0_(printed) + ')';
  else if (totalCheck === 'écart') out.message = 'total de page ' + hm0_(printed) + ' ≠ somme lue ' + hm0_(sumRead);
  if (pageRescanned) out.message = (out.message ? out.message + ' ; ' : '') + 'page déjà importée (scan en double)';
  if (out.summaries) out.message = (out.message ? out.message + ' ; ' : '') + out.summaries + ' ligne(s) de bilan/total ignorée(s)';
  return out;
}

function summarize_(res) {
  var issues = [];
  if (res.totalCheck === 'écart') issues.push('the printed page total ' + hm0_(res.printed) + ' does not match the sum of row totals ' + hm0_(res.sumRead));
  res.report.forEach(function (r) {
    if (r.status === 'à vérifier' && r.note) issues.push('line ' + r.line + ': ' + r.note);
  });
  return { status: res.status, read: res.read, toReview: res.toReview.length, toAdd: res.toAdd.length,
    totalCheck: res.totalCheck || '', issues: issues, avgConf: res.report.length ? res.report.reduce(function (s, r) { return s + (r.conf || 0); }, 0) / res.report.length : 0 };
}

function parseHM_(v) {
  if (v instanceof Date) return v.getHours() * 60 + v.getMinutes();
  var s = String(v || '').trim();
  if (!s) return 0;
  var m = s.match(/^(\d+):(\d{1,2})$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  var n = Number(s.replace(',', '.'));
  return isNaN(n) ? 0 : Math.round(n * 60);
}

var COLS = ['se', 'me', 'mp', 'total', 'ldgDay', 'ldgNight', 'night', 'ifr', 'pic', 'copi', 'dual', 'instr', 'fstd', 'xc', 'actInst', 'simInst', 'appNo', 'drops'];
/* Option « VSV = IFR » (cochée par défaut) : le vol sans visibilité, réel (nuages) ou simulé (capote), compte en IFR.
   Décochée : règle EASA stricte, seule la colonne IFR saisie compte. Calculé à l'affichage, jamais écrit dans les vols. */
var VSV_IFR = true;
function ifrOf_(f) { if (!VSV_IFR) return Number(f.ifr) || 0; var t = Number(f.total) || 0, v = (Number(f.actInst) || 0) + (Number(f.simInst) || 0); return Math.max(Number(f.ifr) || 0, t ? Math.min(t, v) : v); }

function zero_() { var o = {}; COLS.forEach(function (k) { o[k] = 0; }); return o; }

function flightCols_(f) {
  var o = zero_();
  if (f.kind === 'SIM') { o.fstd = f.total; return o; }
  o.se = f.cat === 'SE' ? f.total : 0;
  o.me = f.cat === 'ME' ? f.total : 0;
  o.mp = f.cat === 'MP' ? f.total : 0;
  ['total', 'ldgDay', 'ldgNight', 'night', 'ifr', 'pic', 'copi', 'dual', 'instr', 'xc', 'actInst', 'simInst', 'appNo', 'drops']
    .forEach(function (k) { o[k] = Number(f[k]) || 0; });
  o.ifr = ifrOf_(f);
  return o;
}

function reportCols_(r) {
  var o = zero_();
  o.se = r.cat === 'SE' ? r.total : 0;
  o.me = r.cat === 'ME' ? r.total : 0;
  o.mp = r.cat === 'MP' ? r.total : 0;
  ['total', 'ldgDay', 'ldgNight', 'night', 'ifr', 'pic', 'copi', 'dual', 'instr', 'fstd', 'drops']
    .forEach(function (k) { o[k] = Number(r[k]) || 0; });
  return o;
}

function add_(a, b) { var o = zero_(); COLS.forEach(function (k) { o[k] = (a[k] || 0) + (b[k] || 0); }); return o; }

function sortFlights_(list) {
  return list.slice().sort(function (a, b) {
    var x = (a.date || '') + (a.depTime || '') + (a.updated || '');
    var y = (b.date || '') + (b.depTime || '') + (b.updated || '');
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

function hm_(min) {
  min = Math.round(Number(min) || 0);
  if (!min) return '';
  return Math.floor(min / 60) + ':' + ('0' + (min % 60)).slice(-2);
}

function hm0_(min) { return hm_(min) || '0:00'; }

function n_(v) { return v ? String(v) : ''; }

function esc_(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function dmy_(iso) {
  if (!iso) return '';
  var p = iso.split('-');
  return p.length === 3 ? p[2] + '/' + p[1] + '/' + p[0].slice(2) : iso;
}
