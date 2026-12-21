// BoligEffekt – PDF-generator (design 2.0, samme uttrykk som nettsiden)
//
// Rapporten følger nettsiden: varm bakgrunn, Fraunces i overskrifter,
// DM Sans i brødtekst, blå aksent, A–G-skalaen som signatur og planen
// steg for steg. Ingen emoji, gradienter eller glød.
//
// Sider (oppgraderingsplan):
//   1  Forside med sammendrag (merke i dag → etter planen, nøkkeltall)
//   2  Planen steg for steg (samme rekkefølge og tall som på nettsiden)
//   3  Boligen i dag (U-verdier, varmetap, EU-direktivet)
//   4+ Enova-støtte per tiltak, tiltak uten støtte, slik søker du
//   …  Finansiering og forutsetninger
// Sidetallet regnes ut til slutt, så rapporten kan bli kortere eller lengre
// avhengig av hvor mange tiltak som er valgt.
//
// Fonter: Fraunces og DM Sans (SIL Open Font License, se assets/fonts/).
// Tekst går fortsatt gjennom safePDF() for å fjerne emoji og tegn fontene
// ikke har.

const fs = require("fs");
const path = require("path");
const { PDFDocument, rgb } = require("pdf-lib");
const fontkit = require("@pdf-lib/fontkit");

// ─────────────────────────────────────────────────────────────
// DESIGNSYSTEM – samme tokens som C i frontend (src/App.jsx)
// ─────────────────────────────────────────────────────────────
function hex(h) {
  const n = parseInt(h.replace("#", ""), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

const COLORS = {
  bg:        hex("#F7F4EE"),  // varm bakgrunn (nettsidens C.bg)
  card:      hex("#FFFFFF"),
  section:   hex("#EFE9DF"),
  line:      hex("#E4DDD2"),
  ink:       hex("#1F1B16"),  // C.navyDark
  muted:     hex("#5E554A"),  // C.muted
  faint:     hex("#857B6F"),
  accent:    hex("#1B3A5C"),  // C.navy
  green:     hex("#157A3E"),  // C.green
  greenTint: hex("#E5F1E9"),
  gold:      hex("#B45309"),  // C.gold
  goldTint:  hex("#FBEFE1"),
  white:     hex("#FFFFFF"),
  // Bakoverkompatible navn (brukes ikke lenger internt)
  primary:   hex("#1B3A5C"),
  enova:     hex("#157A3E"),
};

// Offisielle energimerkefarger, samme som ENERGIMERKER i frontend
const MERKER = ["A", "B", "C", "D", "E", "F", "G"];
const GRADE_COLORS = {
  A: hex("#00a651"), B: hex("#57b946"), C: hex("#b5d334"), D: hex("#ffd200"),
  E: hex("#f7941d"), F: hex("#ed1c24"), G: hex("#9e1a20"),
};
const GRADE_TEXT = { A: COLORS.white, B: COLORS.white, C: COLORS.ink, D: COLORS.ink, E: COLORS.white, F: COLORS.white, G: COLORS.white };

const TYPO = { h1: 30, h2: 20, h3: 11.5, body: 9.5, small: 8.5, caption: 7.5, lineHeight: 1.45 };

const LAYOUT = {
  marginX: 48,
  pageWidth: 595, pageHeight: 842,
  contentWidth: 595 - 96,
  top: 842 - 78,     // første linje under topplinjen
  bottom: 64,        // laveste y før ny side
};

// ─────────────────────────────────────────────────────────────
// TEKSTHJELPERE
// ─────────────────────────────────────────────────────────────

// Fjern tegn fontene ikke har (emoji o.l.). Fontene har æøå, men vi holder
// oss til Latin-1 så tekst ser lik ut uansett kilde.
function safePDF(str) {
  return (str || "")
    .toString()
    .replace(/[✓✔✅]/g, "OK")
    .replace(/[✕-✘❌]/g, "Nei")
    .replace(/→/g, "->")
    .replace(/←/g, "<-")
    .replace(/•/g, "-")
    .replace(/≤/g, "<=")
    .replace(/≥/g, ">=")
    .replace(/–/g, "-")
    .replace(/—/g, "-")
    .replace(/ /g, " ")
    .replace(/[^\x00-\xFF]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function wrapText(text, font, size, maxWidth) {
  const words = safePDF(String(text)).split(" ");
  const lines = [];
  let current = "";
  for (const word of words) {
    const test = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(test, size) > maxWidth && current) {
      lines.push(current);
      current = word;
    } else {
      current = test;
    }
  }
  if (current) lines.push(current);
  return lines;
}

// toLocaleString("no") gir smalt mellomrom (U+202F/U+00A0) i nyere Node.
// Bruk vanlig mellomrom så tallene ser like ut overalt.
function tall(n) { return Math.round(Number(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " "); }
// Kroner er anslag, så de vises i hele hundre. Summer regnes av de avrundede tallene, slik at leseren
// kan legge dem sammen selv. Samme avrunding som avrund() og kr() i frontend.
function avrund(n) { return Math.round((Number(n) || 0) / 100) * 100; }
function avrundSpenn(n) { const trinn = n >= 100000 ? 5000 : 1000; return Math.round((Number(n) || 0) / trinn) * trinn; }
function fmtKr(n) { return n > 0 && n < 50 ? "under 100 kr" : `${tall(avrund(n))} kr`; }
function fmtKrÅr(n) { return `${fmtKr(n)}/år`; }

// ─────────────────────────────────────────────────────────────
// FORRETNINGSREGLER (samme som frontend)
// ─────────────────────────────────────────────────────────────

// Estimert Enova-støtte per tiltak. Frontend sender støtte_snitt = min(25 % av
// typisk kostnad, makssats). Maks 100 000 kr per bolig (2025–2028).
const ENOVA_MAKS_PER_BOLIG = 100000;
function estStøtte(t) { return Math.max(0, Number(t?.støtte_snitt ?? t?.støtte_max ?? 0) || 0); }
function fmtStøtte(t) { const v = estStøtte(t); return v > 0 ? `ca. ${fmtKr(v)}` : "Ingen"; }
function nettoKostnad(t) { return Math.max(0, (t.kostnad_snitt || 0) - estStøtte(t)); }
// Tilbakebetaling etter støtte, samme som "Betaler seg" på nettsiden
function betalerSeg(t) {
  const tb = Number(t.tilbakebetaling);
  if (!Number.isFinite(tb) || tb >= 99) return "-";
  return tb > 30 ? "over 30 år" : `ca. ${tb} år`;
}

// Enovas karakterskala fra 1. januar 2026: vektet levert energi, grense = fast + korreksjon/areal.
// Kopi av SKALA_2026/karakterGrenser i frontend. Leilighet bruker boligblokk, resten småhus.
const SKALA_2026 = {
  småhus:     [[85, 800], [95, 1600], [155, 2500], [210, 4100], [265, 5800], [315, 8000]],
  boligblokk: [[80, 600], [95, 700],  [140, 900],  [185, 1100], [230, 1300], [270, 1500]],
};
function karakterFor(kwhPerM2, BRA, kategori = "småhus") {
  const a = Math.max(BRA || 100, 30);
  const skala = SKALA_2026[kategori] || SKALA_2026.småhus;
  const i = skala.findIndex(([fast, korr]) => kwhPerM2 <= fast + korr / a);
  return i >= 0 ? "ABCDEF"[i] : "G";
}
function kategoriFor(res) {
  return res.kategori || (res.bolig?.id === "leilighet" ? "boligblokk" : "småhus");
}

// Merket etter hvert steg (kopi av planSteg i frontend).
// besparelse_kr og tilbakebetaling regnes om til det steget sparer etter stegene før,
// slik at kronene kan legges sammen uten å telle samme varme to ganger.
function planSteg(resultat, tiltak) {
  const fastDel = resultat.fastLevertPerM2 ?? 59;
  const oppvDel = resultat.oppvLevertPerM2 ?? Math.max((resultat.kwhPerM2 || 0) - fastDel, 10);
  const oppvKwh = resultat.oppvarmingKwh ?? resultat.totalKwh ?? 0;
  let restMerke = 1, restKr = 1, restKwh = 1;
  return tiltak.map(t => {
    // Solceller virker på strømregningen, ikke på oppvarmingen, og overlapper ikke
    const sol = t.id === "solceller";
    const besparelse_kr = Math.round((t.besparelse_kr || 0) * (sol ? 1 : restKr));
    const besparelse_kwh = Math.round(sol ? (t.produksjon_kwh || 0) : oppvKwh * restKwh * (t.kWh_pct || 0));
    restMerke *= 1 - (t.merke_pct ?? t.kWh_pct ?? 0);
    restKr    *= 1 - (t.kr_pct ?? t.kWh_pct ?? 0);
    restKwh   *= 1 - (t.kWh_pct || 0);
    const kwhEtter = Math.round(fastDel + oppvDel * restMerke);
    return { ...t, besparelse_kr, besparelse_kwh,
      tilbakebetaling: besparelse_kr > 0 ? Math.min(99, Math.round(nettoKostnad(t) / besparelse_kr)) : 99,
      kwhEtter, merkeEtter: karakterFor(kwhEtter, resultat.areal, kategoriFor(resultat)) };
  });
}

// Samlet kostnad, støtte og besparelse for planen (kopi av planSum i frontend)
function planSum(steg) {
  const legg = verdi => steg.reduce((s, t) => s + avrund(verdi(t)), 0);
  const totInv = legg(t => t.kostnad_snitt);
  const totStøtte = Math.min(legg(estStøtte), ENOVA_MAKS_PER_BOLIG);
  return { totInv, totStøtte, totBes: legg(t => t.besparelse_kr), totNetto: Math.max(0, totInv - totStøtte) };
}

// Du installerer ikke to varmepumper. Hvis flere er valgt, regner vi med den
// som sparer mest og viser de andre som alternativer.
const VARMEPUMPER = ["varmepumpe_ll", "varmepumpe_lv", "bergvarme"];
function rensTiltak(tiltak) {
  const vp = tiltak.filter(t => VARMEPUMPER.includes(t.id));
  if (vp.length <= 1) return { tiltak, alternativer: [] };
  const beste = vp.reduce((a, b) => ((b.besparelse_kr || 0) > (a.besparelse_kr || 0) ? b : a));
  return {
    tiltak: tiltak.filter(t => !VARMEPUMPER.includes(t.id) || t === beste),
    alternativer: vp.filter(t => t !== beste),
    valgtVarmepumpe: beste,
  };
}

// ─────────────────────────────────────────────────────────────
// TEGNEHJELPERE
// ─────────────────────────────────────────────────────────────

// Avrundet rektangel. pdf-lib sitt drawRectangle har ikke radius, så vi
// tegner en SVG-sti. (x, y) er nedre venstre hjørne, som ellers i pdf-lib.
function boks(side, x, y, w, h, { r = 8, color, borderColor, borderWidth = 0.75, opacity } = {}) {
  r = Math.min(r, w / 2, h / 2);
  const p = `M ${r} 0 H ${w - r} Q ${w} 0 ${w} ${r} V ${h - r} Q ${w} ${h} ${w - r} ${h} H ${r} Q 0 ${h} 0 ${h - r} V ${r} Q 0 0 ${r} 0 Z`;
  side.drawSvgPath(p, {
    x, y: y + h,
    color, opacity,
    borderColor, borderWidth: borderColor ? borderWidth : 0,
  });
}

function sirkel(side, cx, cy, rad, color) {
  side.drawCircle({ x: cx, y: cy, size: rad, color });
}

function T(side, tekst, x, y, font, size, color = COLORS.ink) {
  side.drawText(safePDF(tekst), { x, y, size, font, color });
}

function Thøyre(side, tekst, xHøyre, y, font, size, color = COLORS.ink) {
  const s = safePDF(tekst);
  side.drawText(s, { x: xHøyre - font.widthOfTextAtSize(s, size), y, size, font, color });
}

// Avsnitt; returnerer brukt høyde
function avsnitt(side, tekst, x, y, maxW, font, size, color = COLORS.muted, maksLinjer = 99) {
  const lh = size * TYPO.lineHeight;
  const linjer = wrapText(tekst, font, size, maxW).slice(0, maksLinjer);
  linjer.forEach((l, i) => side.drawText(l, { x, y: y - i * lh, size, font, color }));
  return linjer.length * lh;
}

function høydeAvsnitt(tekst, font, size, maxW) {
  return wrapText(tekst, font, size, maxW).length * size * TYPO.lineHeight;
}

// Merkebrikke med bokstav
function merkeBrikke(side, x, y, w, h, merke, f, { opacity = 1, size } = {}) {
  boks(side, x, y, w, h, { r: Math.min(6, h / 3), color: GRADE_COLORS[merke] || COLORS.faint, opacity });
  const s = size || Math.min(h * 0.5, 22);
  const tw = f.sansMed.widthOfTextAtSize(merke, s);
  side.drawText(merke, {
    x: x + (w - tw) / 2, y: y + h / 2 - s * 0.36, size: s, font: f.sansMed,
    color: GRADE_TEXT[merke] || COLORS.white, opacity,
  });
}

// A–G-skalaen: aktive merker i full farge, resten dempet
function skala(side, x, y, w, fra, til, f) {
  const gap = 5;
  const segW = (w - gap * 6) / 7;
  const h = 34;
  MERKER.forEach((m, i) => {
    const aktiv = m === fra || m === til;
    merkeBrikke(side, x + i * (segW + gap), y, segW, h, m, f, { opacity: aktiv ? 1 : 0.28, size: 14 });
  });
  const midt = m => x + MERKER.indexOf(m) * (segW + gap) + segW / 2;
  if (fra && MERKER.includes(fra)) {
    const lbl = "I dag";
    T(side, lbl, midt(fra) - f.sansMed.widthOfTextAtSize(lbl, 8.5) / 2, y - 14, f.sansMed, 8.5, COLORS.ink);
  }
  if (til && til !== fra && MERKER.includes(til)) {
    const lbl = "Etter planen";
    T(side, lbl, midt(til) - f.sansMed.widthOfTextAtSize(lbl, 8.5) / 2, y - 14, f.sansMed, 8.5, COLORS.green);
  }
  return h + 18;
}

// ─────────────────────────────────────────────────────────────
// SIDEFLYT – topplinje, sideskift og sidetall
// ─────────────────────────────────────────────────────────────
class Rapport {
  constructor(pdf, f, logo, dato) {
    this.pdf = pdf; this.f = f; this.logo = logo; this.dato = dato;
    this.side = null; this.y = 0; this.tittel = "";
  }

  bakgrunn(side) {
    side.drawRectangle({ x: 0, y: 0, width: LAYOUT.pageWidth, height: LAYOUT.pageHeight, color: COLORS.bg });
  }

  topplinje(side) {
    const { f } = this;
    const yTop = LAYOUT.pageHeight - 44;
    if (this.logo) side.drawImage(this.logo, { x: LAYOUT.marginX, y: yTop - 4, width: 16, height: 16 });
    T(side, "BoligEffekt", LAYOUT.marginX + (this.logo ? 22 : 0), yTop, f.serif, 11.5, COLORS.ink);
    Thøyre(side, this.dato, LAYOUT.pageWidth - LAYOUT.marginX, yTop + 1, f.sans, 8, COLORS.muted);
    side.drawLine({
      start: { x: LAYOUT.marginX, y: yTop - 14 }, end: { x: LAYOUT.pageWidth - LAYOUT.marginX, y: yTop - 14 },
      thickness: 0.6, color: COLORS.line,
    });
  }

  nySide(etikett, tittel, ingress) {
    const { f } = this;
    const side = this.pdf.addPage([LAYOUT.pageWidth, LAYOUT.pageHeight]);
    this.bakgrunn(side);
    this.topplinje(side);
    this.side = side;
    this.tittel = tittel;
    this.etikett = etikett;
    let y = LAYOUT.top - 10;
    if (etikett) { T(side, etikett.toUpperCase(), LAYOUT.marginX, y, f.sansMed, 8, COLORS.accent); y -= 26; }
    if (tittel) {
      const linjer = wrapText(tittel, f.serif, TYPO.h2 + 4, LAYOUT.contentWidth);
      linjer.forEach((l, i) => side.drawText(l, { x: LAYOUT.marginX, y: y - i * 28, size: TYPO.h2 + 4, font: f.serif, color: COLORS.ink }));
      y -= (linjer.length - 1) * 28 + 20;
    }
    if (ingress) {
      y -= avsnitt(side, ingress, LAYOUT.marginX, y, LAYOUT.contentWidth - 40, f.sans, 10, COLORS.muted) + 6;
    }
    this.y = y - 8;
    return side;
  }

  // Sørg for plass til h punkter; ellers ny side med samme tittel
  plass(h) {
    if (this.y - h < LAYOUT.bottom) this.nySide(this.etikett, `${this.tittel} (forts.)`);
  }

  overskrift(tekst) {
    this.plass(40);
    T(this.side, tekst, LAYOUT.marginX, this.y, this.f.serif, 14, COLORS.ink);
    this.y -= 20;
  }

  tekst(tekst, { size = TYPO.body, color = COLORS.muted, font } = {}) {
    const h = høydeAvsnitt(tekst, font || this.f.sans, size, LAYOUT.contentWidth);
    this.plass(h);
    this.y -= avsnitt(this.side, tekst, LAYOUT.marginX, this.y, LAYOUT.contentWidth, font || this.f.sans, size, color) + 4;
  }

  // Farget merknad (grønn = positiv, gull = obs, nøytral = section)
  merknad(tekst, { tone = "nøytral", tittel } = {}) {
    const { f } = this;
    const farger = {
      grønn: [COLORS.greenTint, COLORS.green],
      gull: [COLORS.goldTint, COLORS.gold],
      nøytral: [COLORS.section, COLORS.ink],
    }[tone];
    const innW = LAYOUT.contentWidth - 28;
    const h = (tittel ? 16 : 0) + høydeAvsnitt(tekst, f.sans, 9, innW) + 20;
    this.plass(h + 8);
    boks(this.side, LAYOUT.marginX, this.y - h + 10, LAYOUT.contentWidth, h, { r: 8, color: farger[0] });
    let yy = this.y - 6;
    if (tittel) { T(this.side, tittel, LAYOUT.marginX + 14, yy, f.sansMed, 9.5, farger[1]); yy -= 16; }
    avsnitt(this.side, tekst, LAYOUT.marginX + 14, yy, innW, f.sans, 9, tone === "nøytral" ? COLORS.muted : COLORS.ink);
    this.y -= h + 8;
  }

  // Bunntekst og "Side x av y" på alle sider til slutt
  bunntekst() {
    const { f } = this;
    const sider = this.pdf.getPages();
    sider.forEach((side, i) => {
      side.drawLine({
        start: { x: LAYOUT.marginX, y: 40 }, end: { x: LAYOUT.pageWidth - LAYOUT.marginX, y: 40 },
        thickness: 0.6, color: COLORS.line,
      });
      T(side, "Estimat fra BoligEffekt, ikke et offisielt energimerke. boligeffekt.no", LAYOUT.marginX, 26, f.sans, 7.5, COLORS.faint);
      Thøyre(side, `Side ${i + 1} av ${sider.length}`, LAYOUT.pageWidth - LAYOUT.marginX, 26, f.sans, 7.5, COLORS.faint);
    });
  }
}

// Rad med nøkkeltall (label over, verdi under) inne i et kort
function nøkkeltall(side, x, y, w, felter, f, { verdiSize = 10.5 } = {}) {
  const kolW = w / felter.length;
  felter.forEach(([lbl, verdi, farge], i) => {
    T(side, lbl, x + i * kolW, y, f.sans, 8, COLORS.muted);
    T(side, verdi, x + i * kolW, y - 15, f.sansMed, verdiSize, farge || COLORS.ink);
  });
}

// ─────────────────────────────────────────────────────────────
// SIDER
// ─────────────────────────────────────────────────────────────

function tegnForside(r, d) {
  const { f } = r;
  const side = r.pdf.addPage([LAYOUT.pageWidth, LAYOUT.pageHeight]);
  r.bakgrunn(side);
  r.side = side;
  const X = LAYOUT.marginX, W = LAYOUT.contentWidth;

  // Logo og navn
  let y = LAYOUT.pageHeight - 64;
  if (r.logo) side.drawImage(r.logo, { x: X, y: y - 8, width: 30, height: 30 });
  T(side, "BoligEffekt", X + (r.logo ? 38 : 0), y, f.serif, 17, COLORS.ink);
  Thøyre(side, r.dato, X + W, y + 2, f.sans, 8.5, COLORS.muted);

  // Tittel
  y -= 70;
  T(side, d.pakke === "oppgraderingsplan" ? "OPPGRADERINGSPLAN" : "ENERGIRAPPORT", X, y, f.sansMed, 8.5, COLORS.accent);
  y -= 38;
  const tittel = d.sluttMerke && d.sluttMerke !== d.merkeNå
    ? `Din plan fra ${d.merkeNå} til ${d.sluttMerke}`
    : `Boligen din har estimert merke ${d.merkeNå || "-"}`;
  wrapText(tittel, f.serif, 32, W).forEach((l, i) => side.drawText(l, { x: X, y: y - i * 38, size: 32, font: f.serif, color: COLORS.ink }));
  y -= 30;
  const ingress = d.steg.length
    ? `${d.steg.length} ${d.steg.length === 1 ? "tiltak" : "tiltak"} i en rekkefølge du kan følge ett steg om gangen. Tallene er estimert ut fra byggeår, areal, klima og oppvarming.`
    : "Tallene er estimert ut fra byggeår, areal, klima og oppvarming.";
  y -= avsnitt(side, ingress, X, y, W - 60, f.sans, 10.5, COLORS.muted) + 4;
  if (d.adresse) {
    T(side, d.adresse, X, y, f.sansMed, 10.5, COLORS.ink);
    y -= 18;
  }

  // Skala-kort
  y -= 14;
  const kortH = 132;
  boks(side, X, y - kortH, W, kortH, { r: 12, color: COLORS.card, borderColor: COLORS.line });
  T(side, "Estimert energimerke", X + 20, y - 26, f.sansMed, 10, COLORS.ink);
  skala(side, X + 20, y - 78, W - 40, d.merkeNå, d.sluttMerke, f);
  const kwhTekst = d.sluttMerke && d.sluttMerke !== d.merkeNå
    ? `I dag ca. ${tall(d.kwhNå)} kWh/m² per år. Etter planen ca. ${tall(d.kwhEtter)} kWh/m².`
    : `Ca. ${tall(d.kwhNå)} kWh/m² vektet levert energi per år.`;
  T(side, kwhTekst, X + 20, y - 116, f.sans, 9, COLORS.muted);
  y -= kortH + 16;

  // Nøkkeltall: fire kort
  const kort = [
    ["Sparer per år", `ca. ${fmtKr(d.totBes)}`, COLORS.green],
    ["Enova-støtte (estimert)", d.totStøtte > 0 ? `ca. ${fmtKr(d.totStøtte)}` : "Ingen", d.totStøtte > 0 ? COLORS.green : COLORS.ink],
    ["Kostnad etter støtte", `ca. ${fmtKr(d.totNetto)}`, COLORS.ink],
    ["Betaler seg på", d.totBes > 0 ? `ca. ${Math.max(1, Math.round(d.totNetto / d.totBes))} år` : "-", COLORS.ink],
  ];
  const gap = 10, kW = (W - gap * 3) / 4, kH = 62;
  kort.forEach(([lbl, v, farge], i) => {
    const kx = X + i * (kW + gap);
    boks(side, kx, y - kH, kW, kH, { r: 10, color: COLORS.card, borderColor: COLORS.line });
    T(side, lbl, kx + 12, y - 20, f.sans, 8, COLORS.muted);
    T(side, v, kx + 12, y - 44, f.serif, 15, farge);
  });
  y -= kH + 22;

  // Boligdata
  const boligH = 92;
  boks(side, X, y - boligH, W, boligH, { r: 12, color: COLORS.section });
  T(side, "Boligen", X + 20, y - 24, f.sansMed, 10, COLORS.ink);
  const rader = [
    ["Byggeår", d.bygLabel], ["Boligtype", d.boligLabel], ["Oppvarmet areal", d.areal ? `${d.areal} m²` : "-"],
    ["Sted", d.klimaLabel], ["Oppvarming i dag", d.oppvLabel], ["Energi per år", d.totalKwh ? `ca. ${tall(avrund(d.totalKwh))} kWh` : "-"],
  ];
  const kolW = (W - 40) / 3;
  rader.forEach(([k, v], i) => {
    const kx = X + 20 + (i % 3) * kolW;
    const ky = y - 46 - Math.floor(i / 3) * 28;
    T(side, k, kx, ky, f.sans, 7.5, COLORS.muted);
    const vv = wrapText(v || "-", f.sansMed, 9, kolW - 10)[0] || "-";
    T(side, vv, kx, ky - 12, f.sansMed, 9, COLORS.ink);
  });
  y -= boligH + 22;

  // Neste steg
  if (d.pakke === "oppgraderingsplan" && d.steg.length) {
    T(side, "Slik bruker du rapporten", X, y, f.serif, 13, COLORS.ink);
    y -= 20;
    const punkter = [
      "Se planen steg for steg på neste side. Den har samme rekkefølge som på nettsiden.",
      d.enovaAntall > 0
        ? "Søk Enova før du bestiller arbeidet. Fakturaene må være datert etter at du har fått svar."
        : "Ingen av tiltakene du valgte gir Enova-støtte, så du kan bestille når du vil.",
      "Hent skriftlige tilbud. Tallene her er estimater, ikke priser.",
    ];
    punkter.forEach((p, i) => {
      sirkel(side, X + 8, y + 3, 8, COLORS.accent);
      const n = String(i + 1);
      T(side, n, X + 8 - f.sansMed.widthOfTextAtSize(n, 8) / 2, y, f.sansMed, 8, COLORS.white);
      y -= avsnitt(side, p, X + 24, y, W - 24, f.sans, 9.5, COLORS.ink) + 6;
    });
  }
}

function tegnPlan(r, d) {
  const { f } = r;
  const X = LAYOUT.marginX, W = LAYOUT.contentWidth;
  const til = d.sluttMerke || d.merkeNå;
  r.nySide("Din plan",
    til !== d.merkeNå ? `Fra ${d.merkeNå} til ${til}, i ${d.steg.length} steg` : `Planen, i ${d.steg.length} steg`,
    "Rekkefølgen starter med det som betaler seg raskest. Du kan ta ett steg om gangen.");

  // Merket etter hvert steg
  const kolonner = [{ etikett: "I dag", m: d.merkeNå }, ...d.steg.map((t, i) => ({ etikett: `Etter steg ${i + 1}`, m: t.merkeEtter }))];
  const gap = 6;
  const kW = Math.min(90, (W - gap * (kolonner.length - 1)) / kolonner.length);
  kolonner.forEach((k, i) => {
    const kx = X + i * (kW + gap);
    T(r.side, k.etikett, kx, r.y, f.sans, 8, COLORS.muted);
    boks(r.side, kx, r.y - 16, kW, 8, { r: 4, color: GRADE_COLORS[k.m] || COLORS.faint });
    T(r.side, k.m || "-", kx, r.y - 32, f.sansMed, 11, COLORS.ink);
  });
  r.y -= 54;

  // Ett kort per steg
  d.steg.forEach((t, i) => {
    const forrige = i === 0 ? d.merkeNå : d.steg[i - 1].merkeEtter;
    const nytt = t.merkeEtter !== forrige;
    const beskrivelse = t.beskrivelse ? wrapText(t.beskrivelse, f.sans, 8.5, W - 70).slice(0, 2) : [];
    const h = 78 + beskrivelse.length * 12;
    r.plass(h + 10);
    const top = r.y;
    boks(r.side, X, top - h, W, h, { r: 12, color: COLORS.card, borderColor: COLORS.line });
    sirkel(r.side, X + 26, top - 24, 11, COLORS.accent);
    const n = String(i + 1);
    T(r.side, n, X + 26 - f.sansMed.widthOfTextAtSize(n, 9.5) / 2, top - 27.5, f.sansMed, 9.5, COLORS.white);
    T(r.side, t.navn || "-", X + 48, top - 28, f.sansMed, 11, COLORS.ink);
    Thøyre(r.side, nytt ? `Gir merke ${t.merkeEtter}` : `Fortsatt ${t.merkeEtter}`, X + W - 16, top - 28, f.sansMed, 9, nytt ? COLORS.green : COLORS.muted);
    let yy = top - 44;
    beskrivelse.forEach(l => { r.side.drawText(l, { x: X + 48, y: yy, size: 8.5, font: f.sans, color: COLORS.muted }); yy -= 12; });
    nøkkeltall(r.side, X + 48, yy - 4, W - 64, [
      ["Kostnad", `ca. ${fmtKr(t.kostnad_snitt || 0)}`],
      ["Enova", estStøtte(t) > 0 ? `ca. ${fmtKr(estStøtte(t))}` : "Ingen støtte", estStøtte(t) > 0 ? COLORS.green : COLORS.muted],
      ["Sparer", `ca. ${fmtKr(t.besparelse_kr || 0)}/år`],
      ["Betaler seg", betalerSeg(t)],
    ], f, { verdiSize: 9.5 });
    r.y -= h + 10;
  });

  // Sum
  r.plass(70);
  const sumH = 58;
  boks(r.side, X, r.y - sumH, W, sumH, { r: 12, color: COLORS.section });
  nøkkeltall(r.side, X + 20, r.y - 20, W - 40, [
    ["Samlet kostnad", `ca. ${fmtKr(d.totInv)}`],
    ["Enova-støtte", d.totStøtte > 0 ? `ca. ${fmtKr(d.totStøtte)}` : "Ingen", d.totStøtte > 0 ? COLORS.green : COLORS.ink],
    ["Etter støtte", `ca. ${fmtKr(d.totNetto)}`],
    ["Sparer per år", `ca. ${fmtKr(d.totBes)}`, COLORS.green],
  ], f, { verdiSize: 11 });
  r.y -= sumH + 14;

  // Forklaringer
  if (d.alternativer.length) {
    r.merknad(
      `Du valgte flere varmepumper. Et hus trenger bare én, så vi har regnet med ${d.valgtVarmepumpe.navn}, som sparer mest. ` +
      `${d.alternativer.map(t => t.navn).join(" og ")} er et alternativ, ikke et tillegg, og er ikke tatt med i summene.`,
      { tone: "gull", tittel: "Bare én varmepumpe er regnet med" });
  }
  const harVP = d.steg.some(t => VARMEPUMPER.includes(t.id));
  const harKlimaskjerm = d.steg.some(t => ["tetting", "isolering_loft", "isolering_vegger", "vinduer", "ytterdører"].includes(t.id));
  if (harVP && harKlimaskjerm) {
    r.merknad("Planen er sortert etter hva som betaler seg raskest. Gjør du både isolering og varmepumpe, er det lurt å isolere og tette først. Da kan installatøren velge riktig størrelse på pumpen, og du betaler ikke for en større pumpe enn du trenger.",
      { tone: "nøytral", tittel: "Tips om rekkefølgen" });
  }
  r.tekst(
    "Merket etter hvert steg er et estimat. Når flere tiltak kombineres, sparer de mindre enn summen av hvert enkelt. Det er trukket fra her, så kronene kan legges sammen." +
    (harVP ? " Energimerket regnes ut fra hvor mye energi boligen kjøper. En varmepumpe kan derfor flytte merket mye, selv om huset ikke blir tettere." : ""),
    { size: 8.5 });
}

function tegnNåtilstand(r, d, res) {
  const { f } = r;
  const X = LAYOUT.marginX, W = LAYOUT.contentWidth;
  const byg = res.bygData || {};
  r.nySide("Boligen i dag", "Slik er boligen bygget",
    `Verdiene er typiske for boliger fra ${d.bygLabel}, med vinduene du har oppgitt. De er ikke målt i din bolig.`);

  // U-verdier
  const rader = [
    ["Yttervegger", res.u_vegg ?? byg.u_vegg, "W/m²K"],
    ["Tak og loft", res.u_tak ?? byg.u_tak, "W/m²K"],
    ["Gulv mot grunn", byg.u_gulv, "W/m²K"],
    ["Vinduer", res.u_vindu ?? byg.u_vindu, "W/m²K"],
    ["Lufttetthet (n50)", res.lufttetthet ?? byg.lufttetthet, "luftvekslinger per time"],
  ];
  const radH = 24;
  const h = rader.length * radH + 40;
  r.plass(h);
  boks(r.side, X, r.y - h, W, h, { r: 12, color: COLORS.card, borderColor: COLORS.line });
  T(r.side, "Varmetap gjennom bygningsdelene (U-verdi)", X + 20, r.y - 22, f.sansMed, 10, COLORS.ink);
  Thøyre(r.side, "Lavere tall er bedre", X + W - 20, r.y - 22, f.sans, 8, COLORS.muted);
  rader.forEach(([k, v, enhet], i) => {
    const ry = r.y - 46 - i * radH;
    if (i > 0) r.side.drawLine({ start: { x: X + 20, y: ry + 15 }, end: { x: X + W - 20, y: ry + 15 }, thickness: 0.5, color: COLORS.line });
    T(r.side, k, X + 20, ry, f.sans, 9.5, COLORS.ink);
    Thøyre(r.side, v != null ? `${String(Math.round(v * 100) / 100).replace(".", ",")} ${enhet}` : "-", X + W - 20, ry, f.sansMed, 9.5, COLORS.ink);
  });
  r.y -= h + 22;

  // Varmetap
  r.overskrift("Hvor varmen forsvinner");
  // Regnet ut for boligen i frontend (W/K per del). Eldre nettsideversjoner sender det ikke.
  const v = res.varmetap;
  const deler = v
    ? [["Yttervegger", v.vegg], ["Vinduer", v.vindu], ["Tak og loft", v.tak], ["Luft og ventilasjon", v.luft], ["Gulv", v.gulv], ["Kuldebroer", v.kuldebro]]
    : [["Yttervegger", 28], ["Vinduer og dører", 22], ["Tak og loft", 20], ["Luftlekkasje", 18], ["Gulv", 12]];
  const sum = deler.reduce((s, [, del]) => s + del, 0);
  const farger = ["#1B3A5C", "#46688C", "#7D97B2", "#B9C6D3", "#D8CDBC", "#B7A78F"].map(hex);
  const seg = deler.map(([lbl, del], i) => [lbl, 100 * del / sum, farger[i]]);
  r.plass(70);
  let cx = X;
  seg.forEach(([, pct, farge], i) => {
    const w = (pct / 100) * W;
    boks(r.side, cx, r.y - 18, w - (i < seg.length - 1 ? 2 : 0), 18, { r: 4, color: farge });
    cx += w;
  });
  r.y -= 34;
  let lx = X;
  seg.forEach(([lbl, pct, farge]) => {
    const tekst = `${lbl} ${Math.round(pct)} %`;
    const w = 14 + f.sans.widthOfTextAtSize(tekst, 8) + 16;
    if (lx + w > X + W) { lx = X; r.y -= 14; }
    boks(r.side, lx, r.y - 1, 8, 8, { r: 2, color: farge });
    T(r.side, tekst, lx + 12, r.y, f.sans, 8, COLORS.muted);
    lx += w;
  });
  r.y -= 16;
  r.tekst(v ? "Regnet ut fra byggeår, areal og vinduer. Den faktiske fordelingen i ditt hus kan bare måles ved en befaring."
    : "Typisk fordeling for en enebolig. Den faktiske fordelingen i ditt hus kan bare måles ved en befaring.", { size: 8.5 });
  r.y -= 10;

  // Hva betyr karakteren
  r.overskrift("Hva betyr merket?");
  r.tekst(`Boligen din har estimert merke ${d.merkeNå} (ca. ${tall(d.kwhNå)} kWh/m² vektet levert energi per år). ` +
    (d.sluttMerke !== d.merkeNå ? `Med planen i denne rapporten kan den nå estimert merke ${d.sluttMerke}.` : "Planen flytter ikke merket, men kan likevel gi lavere strømregning."),
    { color: COLORS.ink });
  r.y -= 10;
}

const DOKS = {
  isolering_loft: "Faktura og dokumentasjon på isolasjonstykkelse",
  isolering_vegger: "Faktura og dokumentasjon på isolasjonstykkelse",
  varmepumpe_lv: "Faktura fra installatør og produktdatablad",
  bergvarme: "Faktura fra installatør, boredokumentasjon og produktdatablad",
  vinduer: "Faktura og dokumentasjon av U-verdi",
  ytterdører: "Faktura og dokumentasjon av U-verdi",
  ventilasjon: "Faktura fra installatør og produktdatablad",
  solceller: "Faktura og tekniske spesifikasjoner",
};

function tiltakKort(r, t, { visDoks }) {
  const { f } = r;
  const X = LAYOUT.marginX, W = LAYOUT.contentWidth;
  const beskr = wrapText(t.beskrivelse || "", f.sans, 8.5, W - 40).slice(0, 3);
  const doks = visDoks ? (DOKS[t.id] || "Faktura og tekniske spesifikasjoner") : null;
  const status = !visDoks ? (t.enova_status_tekst || "Ingen Enova-støtte") : (t.enova_program || null);
  const h = 108 + beskr.length * 12 + (doks ? 14 : 0);
  r.plass(h + 10);
  const top = r.y;
  boks(r.side, X, top - h, W, h, { r: 12, color: COLORS.card, borderColor: COLORS.line });
  T(r.side, t.navn || "-", X + 20, top - 26, f.serif, 13, COLORS.ink);
  if (status) Thøyre(r.side, status, X + W - 20, top - 25, f.sans, 8, visDoks ? COLORS.green : COLORS.muted);
  let yy = top - 44;
  beskr.forEach(l => { r.side.drawText(l, { x: X + 20, y: yy, size: 8.5, font: f.sans, color: COLORS.muted }); yy -= 12; });
  yy -= 8;
  nøkkeltall(r.side, X + 20, yy, W - 40, [
    ["Kostnad", `ca. ${fmtKr(t.kostnad_snitt || 0)}`],
    ["Enova (estimert)", fmtStøtte(t), estStøtte(t) > 0 ? COLORS.green : COLORS.muted],
    ["Etter støtte", `ca. ${fmtKr(nettoKostnad(t))}`],
    ["Sparer", `ca. ${fmtKr(t.besparelse_kr || 0)}/år`],
    ["Betaler seg", betalerSeg(t)],
  ], f, { verdiSize: 9.5 });
  yy -= 34;
  r.side.drawLine({ start: { x: X + 20, y: yy + 10 }, end: { x: X + W - 20, y: yy + 10 }, thickness: 0.5, color: COLORS.line });
  T(r.side, `Vanlig prisspenn: ${tall(avrundSpenn(t.kostnad_min))} - ${tall(avrundSpenn(t.kostnad_max))} kr`, X + 20, yy - 4, f.sans, 8.5, COLORS.muted);
  if (doks) T(r.side, `Enova krever: ${doks}`, X + 20, yy - 18, f.sans, 8.5, COLORS.muted);
  r.y -= h + 10;
}

function tegnEnova(r, d) {
  const enova = d.steg.filter(t => t.kategori === "enova_kvalifisert");
  const egen = d.steg.filter(t => t.kategori !== "enova_kvalifisert");

  if (enova.length) {
    r.nySide("Enova-støtte",
      `${enova.length} ${enova.length === 1 ? "tiltak gir" : "tiltak gir"} ca. ${fmtKr(d.totStøtte)} i støtte`,
      "Enova dekker inntil 25 % av kostnaden, med en makssats per tiltak og maks 100 000 kr per bolig (2025-2028). Tallene er estimater.");
    enova.forEach(t => tiltakKort(r, t, { visDoks: true }));
  }

  if (egen.length) {
    const ingress = "Disse betaler du selv, men de lønner seg likevel." +
      (egen.some(t => t.id === "varmepumpe_ll") ? " Luft/luft-varmepumpe har ikke Enova-støtte etter august 2025." : "");
    if (enova.length && r.y > 330) {
      r.y -= 10;
      r.overskrift("Tiltak uten Enova-støtte");
      r.tekst(ingress, { size: 9 });
      r.y -= 6;
    } else {
      r.nySide("Uten støtte", "Tiltak uten Enova-støtte", ingress);
    }
    egen.forEach(t => tiltakKort(r, t, { visDoks: false }));
  }
}

function tegnSøknad(r, d, res) {
  const { f } = r;
  const X = LAYOUT.marginX, W = LAYOUT.contentWidth;
  const enova = d.steg.filter(t => t.kategori === "enova_kvalifisert");
  if (!enova.length) return;

  r.nySide("Søk Enova", "Slik søker du Enova-støtte", "Søk før du bestiller arbeidet. Søker du etterpå, får du ingen støtte.");

  // Samme fire steg som på nettsiden (KunnskapsHub)
  const steg = [
    ["Sjekk at du kvalifiserer", "Tiltaket må gjelde boligen du bor i (ikke fritidsbolig). Vinduer, dører og isolering krever byggesøknad før 1. juli 1997."],
    ["Hent pristilbud", "Få et skriftlig tilbud fra installatør eller håndverker, slik at du vet hva tiltaket koster."],
    ["Søk før arbeidet starter", "Søk på enova.no. Fakturaene må være datert etter at du har fått svar, og tilsagnet gjelder i seks måneder."],
    ["Gjør tiltaket og send sluttrapport", "Last opp fakturaene i Enovas portal. Støtten regnes ut fra de faktiske kostnadene og betales ut etterpå."],
  ];
  steg.forEach(([tittel, tekst], i) => {
    const h = 20 + høydeAvsnitt(tekst, f.sans, 9, W - 40);
    r.plass(h + 8);
    sirkel(r.side, X + 10, r.y - 2, 10, COLORS.accent);
    const n = String(i + 1);
    T(r.side, n, X + 10 - f.sansMed.widthOfTextAtSize(n, 9) / 2, r.y - 5, f.sansMed, 9, COLORS.white);
    T(r.side, tittel, X + 32, r.y - 5, f.sansMed, 10.5, COLORS.ink);
    avsnitt(r.side, tekst, X + 32, r.y - 21, W - 40, f.sans, 9, COLORS.muted);
    r.y -= h + 12;
  });
  r.y -= 6;

  // Søknadstekst
  r.overskrift("Tekst du kan bruke i søknaden");
  const enovaKwh = enova.reduce((s, t) => s + t.besparelse_kwh, 0);
  const enovaBes = enova.reduce((s, t) => s + (t.besparelse_kr || 0), 0);
  const sok = `Jeg søker om støtte til energitiltak i boligen min. Boligen er bygget i perioden ${d.bygLabel} og har i dag estimert energimerke ${d.merkeNå}. ` +
    `Tiltakene jeg planlegger er: ${enova.map(t => t.navn).join(", ")}. Forventet energibesparelse er ca. ${tall(avrund(enovaKwh))} kWh per år, ` +
    `tilsvarende ca. ${fmtKr(enovaBes)} i lavere energikostnader per år.`;
  const innW = W - 40;
  const h = høydeAvsnitt(sok, f.sans, 9.5, innW) + 28;
  r.plass(h);
  boks(r.side, X, r.y - h, W, h, { r: 12, color: COLORS.card, borderColor: COLORS.line });
  avsnitt(r.side, sok, X + 20, r.y - 20, innW, f.sans, 9.5, COLORS.ink);
  r.y -= h + 8;
  r.tekst("Les over teksten og tilpass den før du sender. Tallene er estimater fra BoligEffekt.", { size: 8.5 });
}

function tegnAvslutning(r, d, res) {
  const { f } = r;
  r.nySide("Før du går videre", "Finansiering og forutsetninger");

  r.overskrift("Finansiering");
  const finans = [
    ["Grønt boliglån", "Flere banker gir lavere rente på boliglån når boligen har godt energimerke, ofte A eller B. Vilkårene varierer, så spør banken din."],
    ["Husbanken", "Husbanken har lån til oppgradering når du gjør boligen både mer energieffektiv og lettere å bo i. Det krever en energivurdering først, og du må søke før arbeidet starter. Se husbanken.no."],
    ["Kombiner tiltak", "Bestill flere tiltak hos samme håndverker. Da sparer du rigg og kan få bedre totalpris."],
  ];
  finans.forEach(([tittel, tekst]) => r.merknad(tekst, { tone: "nøytral", tittel }));
  r.y -= 6;

  if (d.sluttMerke && d.sluttMerke !== d.merkeNå) {
    r.overskrift("Verdi ved salg");
    r.tekst(`Med planen kan boligen gå fra ${d.merkeNå} til ${d.sluttMerke}. Kjøpere ser positivt på lave strømkostnader og lite behov for oppgradering, men effekten på prisen varierer med marked og område.`, { color: COLORS.ink });
    r.y -= 10;
  }

  r.overskrift("Antakelser bak tallene");
  [
    ...(Number(res.strømpris) > 0 ? [`Strømpris: ${Number(res.strømpris).toFixed(2).replace(".", ",")} kr per kWh med energiledd i nettleien og avgifter. ` +
      (res.norgespris ? "Det er Norgespris for 2027." : `Det er snittet for området siden januar 2025${res.bolig?.id === "hytte" ? ". Hytter får ikke strømstøtte" : ", etter strømstøtte"}.`)] : []),
    `Oppvarming: ${res.oppvData?.label || "ikke oppgitt"}.`,
    "Kostnader: markedsanslag etter størrelsen på boligen, ikke tilbud.",
    "Energimerket: Enovas karakterskala fra 1. januar 2026. Fjernvarme og biobrensel teller 0,45, strøm 1.",
    res.klima?.kommune
      ? `Klima: normalt klima i ${res.klima.kommune} kommune (Meteorologisk institutt, 1991-2020). Det påvirker forbruk og kostnad, ikke energimerket.`
      : `Klima: ${d.klimaLabel}.`,
    `U-verdier: typiske for byggeår ${d.bygLabel}, ikke målt.`,
    "Enova-satser: gjeldende fra august 2025. De kan endres, så sjekk enova.no før du søker.",
    "Besparelsen gjelder oppvarmingen. Strøm til lys, utstyr og varmtvann er regnet som uendret.",
  ].forEach(a => r.tekst(`- ${a}`, { size: 9, color: COLORS.ink }));
  r.y -= 10;

  r.merknad("Tallene er estimater, ikke målinger. Faktisk besparelse avhenger av utførelsen, vanene i huset og strømprisen. En energirådgiver kan måle U-verdier og lufttetthet. Offisiell energiattest lager du hos Enova, selv eller med hjelp fra en energirådgiver.",
    { tone: "gull", tittel: "Dette er ikke et offisielt energimerke" });
}

// ─────────────────────────────────────────────────────────────
// HOVEDFUNKSJON
// ─────────────────────────────────────────────────────────────
let fontCache = null;
function lesFonter() {
  if (fontCache) return fontCache;
  const dir = path.join(__dirname, "assets", "fonts");
  fontCache = {
    serif: fs.readFileSync(path.join(dir, "Fraunces-Medium.ttf")),
    sans: fs.readFileSync(path.join(dir, "DMSans-Regular.ttf")),
    sansMed: fs.readFileSync(path.join(dir, "DMSans-Medium.ttf")),
  };
  try { fontCache.logo = fs.readFileSync(path.join(__dirname, "assets", "logo-hus.png")); } catch (_) { fontCache.logo = null; }
  return fontCache;
}

async function lagPDF(data, pakke) {
  console.log("[PDF] Starter generering, pakke:", pakke);
  const res = data?.resultat || {};
  const { tiltak: rensede, alternativer, valgtVarmepumpe } = rensTiltak(res.tiltak || []);
  const steg = planSteg(res, rensede);

  const merkeNå = res.merke?.merke || karakterFor(res.kwhPerM2 || 0, res.areal, kategoriFor(res));
  const sluttMerke = steg.length ? steg[steg.length - 1].merkeEtter : (res.merkePotensial?.merke || merkeNå);
  const { totInv, totStøtte, totBes, totNetto } = planSum(steg);

  const d = {
    pakke,
    adresse: typeof data?.input?.adresse === "string" ? data.input.adresse.trim() : "",
    merkeNå, sluttMerke,
    kwhNå: res.kwhPerM2 || 0,
    kwhEtter: steg.length ? steg[steg.length - 1].kwhEtter : res.kwhPerM2 || 0,
    steg, alternativer, valgtVarmepumpe,
    totInv, totStøtte, totBes, totNetto,
    enovaAntall: rensede.filter(t => t.kategori === "enova_kvalifisert").length,
    bygLabel: res.bygData?.label || "-",
    boligLabel: res.bolig?.label || "-",
    klimaLabel: res.klima?.label?.split("(")[0]?.trim() || "-",
    oppvLabel: res.oppvData?.label || "-",
    areal: res.areal,
    totalKwh: res.totalKwh,
  };

  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  pdf.setTitle(pakke === "oppgraderingsplan" ? "BoligEffekt - Oppgraderingsplan" : "BoligEffekt - Energirapport");
  pdf.setAuthor("BoligEffekt");
  pdf.setLanguage("nb-NO");
  const filer = lesFonter();
  const f = {
    serif: await pdf.embedFont(filer.serif, { subset: true }),
    sans: await pdf.embedFont(filer.sans, { subset: true }),
    sansMed: await pdf.embedFont(filer.sansMed, { subset: true }),
  };
  const logo = filer.logo ? await pdf.embedPng(filer.logo) : null;
  const dato = new Date().toLocaleDateString("nb-NO", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Oslo" });

  const r = new Rapport(pdf, f, logo, dato);
  tegnForside(r, d);

  if (pakke === "oppgraderingsplan") {
    if (steg.length) tegnPlan(r, d);
    tegnNåtilstand(r, d, res);
    tegnEnova(r, d);
    tegnSøknad(r, d, res);
    tegnAvslutning(r, d, res);
  }

  r.bunntekst();
  const bytes = await pdf.save();
  console.log(`[PDF] Ferdig - ${pdf.getPageCount()} side(r), ${bytes.length} bytes`);
  return bytes;
}

module.exports = { lagPDF, safePDF, wrapText, COLORS, TYPO, LAYOUT, fmtKr, planSteg, planSum, karakterFor, rensTiltak };
