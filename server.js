// BoligEffekt – Backend
// Håndterer: Stripe-betaling, PDF-generering, e-postsending

require("dotenv").config();
const express     = require("express");
const cors        = require("cors");
const helmet      = require("helmet");
const rateLimit   = require("express-rate-limit");
const { Resend }  = require("resend");
const { PDFDocument, rgb, StandardFonts } = require("pdf-lib");
const { lagPDF, planSteg, rensTiltak } = require("./pdf-generator");
const leads = require("./leads");
const crypto = require("crypto");

// ── Startup-sjekk ─────────────────────────────────────────────
console.log("=== BoligEffekt backend starter ===");
console.log("RESEND_API_KEY:", process.env.RESEND_API_KEY ? "OK" : "MANGLER – e-post vil feile!");
console.log("STRIPE_SECRET_KEY:", process.env.STRIPE_SECRET_KEY ? "OK" : "MANGLER!");
console.log("STRIPE_WEBHOOK_SECRET:", process.env.STRIPE_WEBHOOK_SECRET ? "OK" : "MANGLER – webhook vil feile!");
console.log("NODE_ENV:", process.env.NODE_ENV || "development");
leads.init();
console.log("DATABASE_URL:", leads.aktiv() ? "OK – henvendelser lagres i databasen" : "mangler – henvendelser sendes bare på e-post");
console.log("ADMIN_TOKEN:", process.env.ADMIN_TOKEN ? "OK" : "mangler – eksport av henvendelser er av");

const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const resend = new Resend(process.env.RESEND_API_KEY);
// onboarding@resend.dev er eneste avsender som fungerer uten domene-verifisering i Resend test-modus
const FROM_EMAIL = "rapport@boligeffekt.no";
// Mottaker for leads, feedback og e-postfangst. Sett LEAD_EPOST i Railway;
// standardverdien beholder dagens oppførsel.
const LEAD_MOTTAKER = process.env.LEAD_EPOST || "andrislhelle@gmail.com";

// FREE_MODE: hopp over Stripe-verifisering og la rapporten genereres gratis.
// Brukes for feedback-runder før vi tar penger. Stripe-infrastrukturen blir værende.
const FREE_MODE = process.env.FREE_MODE === "true";
console.log("FREE_MODE:", FREE_MODE ? "PÅ (Stripe-gate bypasset)" : "av");

const ALLOWED_ORIGINS = [
  "https://boligeffekt.no",
  "https://www.boligeffekt.no",
  ...(process.env.NODE_ENV !== "production" ? ["http://localhost:3000"] : []),
];

const app = express();

// ── Proxy-tillit (Railway) ────────────────────────────────────
// Railway kjører bak en reverse proxy. Uten dette ser express-rate-limit
// proxyens IP for ALLE brukere – én felles kvote som sperrer ekte kunder,
// og req.ip blir feil. "1" = stol på første proxy-hopp.
app.set("trust proxy", 1);

// ── Sikkerhetsheadere ─────────────────────────────────────────
app.use(helmet());

// ── CORS: kun tillatte domener ────────────────────────────────
app.use(cors({
  origin: (origin, cb) => {
    // Tillat forespørsler uten origin (server-til-server, Stripe webhook)
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    cb(new Error("CORS: ikke tillatt"));
  },
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type"],
}));

// ── Body-størrelse: maks 50 kb (hindrer store payload-angrep) ─
app.use("/webhook", express.raw({ type: "application/json" }));
app.use(express.json({ limit: "50kb" }));

// ── Rate limiting ─────────────────────────────────────────────
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutter
  max: 60,                   // maks 60 kall per IP per 15 min
  standardHeaders: true,
  legacyHeaders: false,
  message: { feil: "For mange forespørsler – prøv igjen om litt." },
});
// Chat: maks 3 meldinger per minutt og 30 per dag per IP
const chatMinuttLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 3,
  message: { feil: "For mange meldinger – vent litt før du sender neste." },
});
const chatDagLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 30,
  message: { feil: "Du har nådd dagens grense for chat. Prøv igjen i morgen." },
});

// Nyheter: maks 2 oppdateringer per time per IP (resten serveres fra cache)
const nyheterLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 2,
  message: { feil: "For mange nyheterforespørsler – prøv igjen om litt." },
});

// Endepunkter som sender e-post til en adresse brukeren oppgir: strengere grense,
// så de ikke kan brukes til å sende masse e-post fra vårt domene.
const epostLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { feil: "For mange forespørsler – prøv igjen om en time." },
});

app.use("/api/", apiLimiter);
app.use("/api/send-rapport",  epostLimiter);
app.use("/api/capture-lead", epostLimiter);
app.use("/api/chat",    chatMinuttLimiter, chatDagLimiter);
app.use("/api/nyheter", nyheterLimiter);

// ── Validering og sanitering ──────────────────────────────────

const GYLDIGE_PAKKER = ["energirapport", "oppgraderingsplan"];

function erEpost(s) {
  return typeof s === "string" && /^[^@\s]{1,64}@[^@\s]{1,200}\.[^@\s]{2,}$/.test(s) && s.length < 200;
}

// Unngår XSS i HTML-e-poster ved å escape brukerdata
function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ── Hjelpefunksjoner ──────────────────────────────────────────

// Escaper alle tekstverdier i et objekt (dypt). Brukes på resultatdata fra
// klienten før de settes inn i HTML-e-post, slik at ingen kan sende egen HTML
// fra rapport@boligeffekt.no. PDF-en bruker rådata (tegnes som tekst).
function escDeep(v) {
  if (typeof v === "string") return escHtml(v);
  if (Array.isArray(v)) return v.map(escDeep);
  if (v && typeof v === "object") {
    const ut = {};
    for (const [k, x] of Object.entries(v)) ut[k] = escDeep(x);
    return ut;
  }
  return v;
}

// Estimert Enova-støtte – samme regel som frontend og PDF:
// støtte_snitt per tiltak, maks 100 000 kr per bolig.
const ENOVA_MAKS_PER_BOLIG = 100000;
function estStøtte(t) { return Math.max(0, Number(t?.støtte_snitt ?? t?.støtte_max ?? 0) || 0); }
function sumStøtte(liste) { return Math.min(liste.reduce((s, t) => s + estStøtte(t), 0), ENOVA_MAKS_PER_BOLIG); }
function fmtStøtteK(t) { const v = estStøtte(t); return v > 0 ? `ca. ${Math.round(v / 1000)}k kr` : "ingen"; }


// ── Send e-post: Energirapport ────────────────────────────────
async function sendEpost(epostAdresse, pdfBytes, data) {
  console.log("[E-POST] Sender Energirapport til:", epostAdresse);
  console.log("[E-POST] Fra:", FROM_EMAIL);
  data = escDeep(data);
  const { merke, kwhPerM2, tiltak } = data.resultat;
  const totalStøtte = sumStøtte(tiltak.filter(t => t.prioritet === "høy"));

  const result = await resend.emails.send({
    from: FROM_EMAIL,
    to: epostAdresse,
    subject: `Din energirapport - Merke ${merke.merke} (${kwhPerM2} kWh/m²/år)`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:#f0ede8;padding:0 0 32px">
        <div style="background:#1b3a5c;padding:28px 32px">
          <h1 style="color:white;margin:0;font-size:22px">BoligEffekt</h1>
          <p style="color:rgba(255,255,255,0.6);margin:4px 0 0;font-size:13px">Din energirapport er klar</p>
        </div>
        <div style="padding:32px">
          <p style="color:#0f2540;font-size:16px;margin-bottom:24px">Hei,<br><br>Takk for kjøpet! Her er din komplette energirapport.</p>
          <div style="background:white;border-radius:12px;padding:24px;margin-bottom:20px;border:1px solid rgba(27,58,92,0.1)">
            <h2 style="color:#1b3a5c;margin:0 0 16px;font-size:18px">Ditt resultat</h2>
            <table style="width:100%;border-collapse:collapse">
              <tr><td style="padding:8px 0;color:#6b7a8d;font-size:14px">Energimerke</td><td style="padding:8px 0;font-weight:bold;color:#0f2540;text-align:right">Merke ${merke.merke} – ${merke.epbd}</td></tr>
              <tr style="border-top:1px solid #f0ede8"><td style="padding:8px 0;color:#6b7a8d;font-size:14px">Energibruk</td><td style="padding:8px 0;font-weight:bold;color:#0f2540;text-align:right">${kwhPerM2} kWh/m²/år</td></tr>
              <tr style="border-top:1px solid #f0ede8"><td style="padding:8px 0;color:#6b7a8d;font-size:14px">Mulig Enova-støtte</td><td style="padding:8px 0;font-weight:bold;color:#2ab55a;text-align:right">ca. ${totalStøtte.toLocaleString("no")} kr</td></tr>
            </table>
          </div>
          <div style="background:#1b3a5c;border-radius:12px;padding:20px;margin-bottom:20px">
            <p style="color:rgba(255,255,255,0.7);font-size:13px;margin:0 0 8px">Tips: Start med tiltakene markert "Anbefalt" i PDF-rapporten – de gir kortest tilbakebetalingstid.</p>
            <p style="color:rgba(255,255,255,0.7);font-size:13px;margin:0">Søk Enova-støtte på <a href="https://www.enova.no" style="color:#3ecf6e">enova.no</a> før du bestiller håndverkere.</p>
          </div>
          <p style="color:#6b7a8d;font-size:13px;line-height:1.6">Full rapport er vedlagt som PDF.<br>Spørsmål? Svar på denne e-posten.</p>
        </div>
        <div style="padding:0 32px;border-top:1px solid rgba(27,58,92,0.1)">
          <p style="color:#bbb;font-size:11px;line-height:1.6;margin-top:20px">BoligEffekt · Estimat basert på NS-EN ISO 52000 og TEK-historikk.<br>For offisielt energimerke kreves godkjent energirådgiver.</p>
        </div>
      </div>`,
    attachments: [{ filename: `BoligEffekt-rapport-merke-${merke.merke}.pdf`, content: Buffer.from(pdfBytes).toString("base64") }],
  });

  console.log("[E-POST] Resend respons (Energirapport):", JSON.stringify(result));
  if (result.error) {
    throw new Error(`Resend feil: ${result.error.message || JSON.stringify(result.error)}`);
  }
  return result;
}

// ── Send e-post: Oppgraderingsplan ────────────────────────────
async function sendEpostOppgradering(epostAdresse, pdfBytes, data) {
  console.log("[E-POST] Sender Oppgraderingsplan til:", epostAdresse);
  console.log("[E-POST] Fra:", FROM_EMAIL);
  data = escDeep(data);
  const res = data.resultat;
  const { merke, kwhPerM2 } = res;
  // Samme regler som PDF-en: maks én varmepumpe, merket regnes ut fra valgte tiltak
  const { tiltak: valgte } = rensTiltak(res.tiltak || []);
  const steg      = planSteg(res, valgte);
  const sluttMerke = steg.length ? steg[steg.length - 1].merkeEtter : merke.merke;
  const totInv    = valgte.reduce((s, t) => s + (t.kostnad_snitt || 0), 0);
  const totStøtte = sumStøtte(valgte);
  const netto     = Math.max(0, totInv - totStøtte);
  const totBes    = valgte.reduce((s, t) => s + (t.besparelse_kr || 0), 0);
  const harEnova  = valgte.some(t => t.kategori === "enova_kvalifisert");
  const sider     = (await PDFDocument.load(pdfBytes)).getPageCount();
  const kr        = n => `${Math.round(n || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ")} kr`;
  const tittel    = sluttMerke !== merke.merke ? `Din plan fra ${merke.merke} til ${sluttMerke}` : `Din oppgraderingsplan`;
  const serif     = "Georgia,'Times New Roman',serif";
  const sans      = "'DM Sans',Arial,Helvetica,sans-serif";

  const result = await resend.emails.send({
    from: FROM_EMAIL,
    to: epostAdresse,
    subject: `${tittel} - oppgraderingsplanen din fra BoligEffekt`,
    html: `
      <div style="font-family:${sans};max-width:600px;margin:0 auto;background:#F7F4EE;padding:28px 0 32px;color:#1F1B16">
        <div style="padding:0 32px 18px;border-bottom:1px solid #E4DDD2">
          <span style="font-family:${serif};font-size:20px;color:#1F1B16">BoligEffekt</span>
        </div>
        <div style="padding:28px 32px 0">
          <p style="font-size:12px;color:#1B3A5C;letter-spacing:0.06em;margin:0 0 8px">OPPGRADERINGSPLAN</p>
          <h1 style="font-family:${serif};font-weight:500;font-size:28px;line-height:1.2;margin:0 0 12px">${tittel}</h1>
          <p style="font-size:15px;line-height:1.6;color:#5E554A;margin:0 0 24px">Hei! Her er oppgraderingsplanen din. Hele rapporten ligger vedlagt som PDF (${sider} ${sider === 1 ? "side" : "sider"}).</p>

          <div style="background:#FFFFFF;border:1px solid #E4DDD2;border-radius:12px;padding:20px;margin-bottom:16px">
            <table style="width:100%;border-collapse:collapse;font-size:14px">
              ${[
                ["Energimerke i dag", `${merke.merke} (ca. ${kwhPerM2} kWh/m² per år)`],
                ["Etter planen", `${sluttMerke} (estimert)`],
                ["Samlet kostnad", `ca. ${kr(totInv)}`],
                ["Enova-støtte (estimert)", totStøtte > 0 ? `ca. ${kr(totStøtte)}` : "Ingen"],
                ["Kostnad etter støtte", kr(netto)],
                ["Sparer per år", kr(totBes)],
              ].map(([k, v], i) => `<tr${i ? ' style="border-top:1px solid #EFE9DF"' : ""}><td style="padding:8px 0;color:#5E554A">${k}</td><td style="padding:8px 0;text-align:right;font-weight:500">${v}</td></tr>`).join("")}
            </table>
          </div>

          ${steg.length ? `
          <div style="background:#FFFFFF;border:1px solid #E4DDD2;border-radius:12px;padding:20px;margin-bottom:16px">
            <h2 style="font-family:${serif};font-weight:500;font-size:18px;margin:0 0 12px">Planen steg for steg</h2>
            ${steg.map((t, i) => {
              const forrige = i === 0 ? merke.merke : steg[i - 1].merkeEtter;
              const nytt = t.merkeEtter !== forrige;
              return `<div style="padding:10px 0;${i ? "border-top:1px solid #EFE9DF" : ""}">
                <span style="display:inline-block;width:22px;height:22px;line-height:22px;border-radius:11px;background:#1B3A5C;color:#FFFFFF;text-align:center;font-size:12px;margin-right:10px">${i + 1}</span>
                <span style="font-weight:500;font-size:14px">${t.navn}</span>
                <span style="float:right;font-size:13px;color:${nytt ? "#157A3E" : "#5E554A"}">${nytt ? `Gir merke ${t.merkeEtter}` : `Fortsatt ${t.merkeEtter}`}</span>
              </div>`;
            }).join("")}
          </div>` : ""}

          ${harEnova ? `
          <div style="background:#EFE9DF;border-radius:12px;padding:18px 20px;margin-bottom:16px">
            <p style="margin:0;font-size:14px;line-height:1.6"><strong style="font-weight:500">Søk Enova før du bestiller arbeidet.</strong> Fakturaene må være datert etter at du har fått svar. Slik gjør du det står i rapporten, og du søker på <a href="https://www.enova.no/privat/" style="color:#1B3A5C">enova.no</a>.</p>
          </div>` : ""}

          <p style="font-size:14px;line-height:1.6;color:#5E554A;margin:20px 0 0">Spørsmål? Svar på denne e-posten.</p>
        </div>
        <div style="padding:20px 32px 0;margin-top:24px;border-top:1px solid #E4DDD2">
          <p style="color:#857B6F;font-size:12px;line-height:1.6;margin:0">Tallene er estimater fra BoligEffekt, ikke et offisielt energimerke. Offisielt energimerke krever en energirådgiver.</p>
        </div>
      </div>`,
    attachments: [{ filename: `BoligEffekt-oppgraderingsplan-merke-${merke.merke}.pdf`, content: Buffer.from(pdfBytes).toString("base64") }],
  });

  console.log("[E-POST] Resend respons (Oppgraderingsplan):", JSON.stringify(result));
  if (result.error) {
    throw new Error(`Resend feil: ${result.error.message || JSON.stringify(result.error)}`);
  }
  return result;
}

// Hjelpefunksjon brukt i e-post-HTML (returnerer statisk tall)

// ── API-endepunkter ───────────────────────────────────────────

// 1. Opprett Stripe betalingsøkt
app.post("/api/create-checkout", async (req, res) => {
  try {
    const { resultatId, email, resultatData, pakke } = req.body;

    // Validering
    if (!resultatId || typeof resultatId !== "string" || resultatId.length > 200)
      return res.status(400).json({ feil: "Ugyldig resultatId" });
    if (email && !erEpost(email))
      return res.status(400).json({ feil: "Ugyldig e-postadresse" });
    if (pakke && !GYLDIGE_PAKKER.includes(pakke))
      return res.status(400).json({ feil: "Ugyldig pakke" });
    if (!resultatData || typeof resultatData !== "object" || Array.isArray(resultatData))
      return res.status(400).json({ feil: "Mangler resultatData" });

    console.log("[CHECKOUT] Pakke:", pakke);

    const PAKKER = {
      energirapport:     { navn: "BoligEffekt – Energirapport",     beskrivelse: "Energimerke, tiltaksplan, Enova-støtteoversikt, EPBD-status og PDF-rapport", beløp: 19900 },
      oppgraderingsplan: { navn: "BoligEffekt – Oppgraderingsplan", beskrivelse: "Alt i Energirapport + økonomianalyse, handlingsplan, Enova-søknadspakke, søknadstekst og finansieringstips", beløp: 39900 },
    };
    const valgtPakke = PAKKER[pakke] || PAKKER.energirapport;

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      line_items: [{ price_data: { currency: "nok", product_data: { name: valgtPakke.navn, description: valgtPakke.beskrivelse }, unit_amount: valgtPakke.beløp }, quantity: 1 }],
      mode: "payment",
      customer_email: email || undefined,
      success_url: `${process.env.FRONTEND_URL}?session_id={CHECKOUT_SESSION_ID}&resultat=${resultatId}`,
      cancel_url: `${process.env.FRONTEND_URL}?avbrutt=true`,
      metadata: { resultatId, pakke: pakke || "energirapport", resultat_json: JSON.stringify(resultatData).slice(0, 490) },
      locale: "nb",
    });

    console.log("[CHECKOUT] Stripe session opprettet:", session.id);
    res.json({ url: session.url, sessionId: session.id });
  } catch (err) {
    console.error("[CHECKOUT] Feil:", err.message);
    res.status(500).json({ feil: "Kunne ikke opprette betalingsøkt. Prøv igjen." });
  }
});

// 2. Verifiser betaling
app.get("/api/verifiser-betaling", async (req, res) => {
  try {
    const { session_id } = req.query;
    if (!session_id || typeof session_id !== "string" || !/^cs_[a-zA-Z0-9_]{10,}$/.test(session_id))
      return res.status(400).json({ feil: "Ugyldig session_id" });
    const session = await stripe.checkout.sessions.retrieve(session_id);
    if (session.payment_status !== "paid") return res.json({ betalt: false });
    res.json({ betalt: true, epost: session.customer_email });
  } catch (err) {
    console.error("[VERIFISER] Feil:", err.message);
    res.status(400).json({ feil: "Kunne ikke verifisere betaling" });
  }
});

// Teller sendinger per Stripe-økt (i minnet – nullstilles ved omstart; flyttes
// til database når den er på plass).
const sendteØkter = new Map();
const MAKS_SENDINGER_PER_ØKT = 3;

// 3. Generer og send PDF etter betaling
app.post("/api/send-rapport", async (req, res) => {
  console.log("[RAPPORT] Mottatt forespørsel");
  try {
    const { session_id, resultatData, epost, pakke } = req.body;

    // Validering
    const erStripeSession = typeof session_id === "string" && /^cs_[a-zA-Z0-9_]{10,}$/.test(session_id);
    const erFreeSession   = FREE_MODE && typeof session_id === "string" && /^free_[a-zA-Z0-9_]{1,40}$/.test(session_id);
    if (!erStripeSession && !erFreeSession)
      return res.status(400).json({ feil: "Ugyldig session_id" });
    if (epost && !erEpost(epost))
      return res.status(400).json({ feil: "Ugyldig e-postadresse" });
    if (pakke && !GYLDIGE_PAKKER.includes(pakke))
      return res.status(400).json({ feil: "Ugyldig pakke" });
    if (!resultatData || typeof resultatData !== "object" || Array.isArray(resultatData))
      return res.status(400).json({ feil: "Mangler resultatData" });

    console.log("[RAPPORT] pakke:", pakke);
    console.log("[RAPPORT] resultatData nøkler:", resultatData ? Object.keys(resultatData) : "MANGLER");
    if (resultatData && resultatData.resultat) {
      console.log("[RAPPORT] resultat.tiltak antall:", resultatData.resultat.tiltak ? resultatData.resultat.tiltak.length : "MANGLER");
    }

    let kundeEpost;
    let valgtPakke;

    if (erFreeSession) {
      console.log("[RAPPORT] FREE_MODE - hopper over Stripe-verifisering");
      if (!epost) return res.status(400).json({ feil: "Mangler e-postadresse" });
      kundeEpost = epost;
      valgtPakke = pakke || "oppgraderingsplan";
    } else {
      // Verifiser betaling
      console.log("[RAPPORT] Verifiserer betaling hos Stripe...");
      const session = await stripe.checkout.sessions.retrieve(session_id);
      console.log("[RAPPORT] Stripe payment_status:", session.payment_status);

      if (session.payment_status !== "paid") {
        console.error("[RAPPORT] Betaling ikke bekreftet!");
        return res.status(403).json({ feil: "Betaling ikke bekreftet" });
      }

      // Betalt rapport sendes alltid til e-posten fra Stripe-betalingen når den finnes,
      // og høyst MAKS_SENDINGER_PER_ØKT ganger per betaling. Før kunne én betaling
      // brukes til å sende ubegrenset mange rapporter til vilkårlige adresser.
      kundeEpost = session.customer_email || epost;
      if (!kundeEpost) return res.status(400).json({ feil: "Mangler e-postadresse" });
      const antall = sendteØkter.get(session_id) || 0;
      if (antall >= MAKS_SENDINGER_PER_ØKT) {
        return res.status(429).json({ feil: "Rapporten er allerede sendt. Kontakt kontakt@boligeffekt.no hvis du trenger den på nytt." });
      }
      sendteØkter.set(session_id, antall + 1);
      valgtPakke = pakke || session.metadata?.pakke || "energirapport";
    }
    console.log("[RAPPORT] Kunde e-post:", kundeEpost, "| Pakke:", valgtPakke);

    // Generer PDF
    console.log("[RAPPORT] Genererer PDF...");
    const pdfBytes = await lagPDF(resultatData, valgtPakke);
    console.log("[RAPPORT] PDF generert:", pdfBytes.length, "bytes");

    // Send e-post
    console.log("[RAPPORT] Sender e-post via Resend...");
    if (valgtPakke === "oppgraderingsplan") {
      await sendEpostOppgradering(kundeEpost, pdfBytes, resultatData);
    } else {
      await sendEpost(kundeEpost, pdfBytes, resultatData);
    }

    console.log("[RAPPORT] E-post sendt OK til:", kundeEpost);
    res.json({ ok: true });
  } catch (err) {
    console.error("[RAPPORT] FEIL:", err.message);
    console.error("[RAPPORT] Stack:", err.stack);
    res.status(500).json({ feil: "Kunne ikke generere eller sende rapport. Kontakt support." });
  }
});

// 4. Stripe webhook
app.post("/webhook", async (req, res) => {
  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    console.error("[WEBHOOK] STRIPE_WEBHOOK_SECRET mangler – alle webhooks avvises");
    return res.status(500).end();
  }
  const sig = req.headers["stripe-signature"];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error("[WEBHOOK] Signatursjekk feilet:", err.message);
    return res.status(400).end();
  }
  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    console.log(`[WEBHOOK] Betaling mottatt: ${session.customer_email} – ${session.amount_total / 100} kr – pakke: ${session.metadata?.pakke}`);
  }
  res.json({ mottatt: true });
});

// 5. Lead-registrering
app.post("/api/lead", async (req, res) => {
  const { navn, telefon, epost, merke, tiltak, region, tidsramme, samtykke } = req.body;

  // Validering
  if (!navn || typeof navn !== "string" || navn.length > 100)
    return res.status(400).json({ feil: "Ugyldig navn" });
  if (!telefon || typeof telefon !== "string" || telefon.length > 20)
    return res.status(400).json({ feil: "Ugyldig telefon" });
  if (epost && !erEpost(epost))
    return res.status(400).json({ feil: "Ugyldig e-post" });
  if (merke && (typeof merke !== "string" || !/^[A-G]$/.test(merke)))
    return res.status(400).json({ feil: "Ugyldig merke" });
  if (tiltak && (!Array.isArray(tiltak) || tiltak.length > 20))
    return res.status(400).json({ feil: "Ugyldig tiltak" });
  if (region && (typeof region !== "string" || region.length > 120))
    return res.status(400).json({ feil: "Ugyldig region" });
  if (tidsramme && (typeof tidsramme !== "string" || tidsramme.length > 40))
    return res.status(400).json({ feil: "Ugyldig tidsramme" });
  // Samtykke registreres (frontend krever avkrysning før innsending). Vi avviser
  // IKKE manglende samtykke her – det ville koblet deploy-rekkefølgen frontend/backend
  // og brutt det live lead-skjemaet i deploy-vinduet. Leads uten samtykke skal ikke formidles.
  if (samtykke != null && typeof samtykke !== "boolean")
    return res.status(400).json({ feil: "Ugyldig samtykke" });

  console.log("[LEAD] Ny lead mottatt");

  // Lagre først, så går ikke henvendelsen tapt om e-posten feiler.
  const leadId = await leads.lagre({
    type: "kontakt", navn, telefon, epost, merke,
    tiltak: Array.isArray(tiltak) ? tiltak.map(t => String(t).slice(0, 80)) : null,
    region, tidsramme, samtykke,
  });

  // Escape all user data before inserting into HTML
  const TID_LABEL = { snarest: "Snarest mulig", "0-3": "Innen 3 mnd", "3-12": "Om 3–12 mnd", orientering: "Bare orientering" };
  const sNavn    = escHtml(navn);
  const sTelefon = escHtml(telefon);
  const sEpost   = escHtml(epost || "–");
  const sMerke   = escHtml(merke || "–");
  const sTiltak  = escHtml(Array.isArray(tiltak) ? tiltak.map(t => String(t).slice(0, 80)).join(", ") : "–");
  const sRegion  = escHtml(region || "–");
  const sTid     = escHtml(TID_LABEL[tidsramme] || tidsramme || "–");

  try {
    const sendt = await resend.emails.send({
      from: FROM_EMAIL,
      to: LEAD_MOTTAKER,
      subject: `Ny lead: ${sNavn} – Merke ${sMerke}`,
      html: `
        <div style="font-family:'DM Sans',Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;background:#F7F4EE;padding:24px 0 28px;color:#1F1B16">
          <div style="padding:0 28px 16px;border-bottom:1px solid #E4DDD2">
            <span style="font-family:Georgia,'Times New Roman',serif;font-size:19px">BoligEffekt</span>
          </div>
          <div style="padding:22px 28px 0">
            <p style="font-size:12px;color:#1B3A5C;letter-spacing:0.06em;margin:0 0 6px">NY HENVENDELSE</p>
            <h1 style="font-family:Georgia,'Times New Roman',serif;font-weight:500;font-size:24px;margin:0 0 16px">${sNavn}, merke ${sMerke}</h1>
            <table style="width:100%;border-collapse:collapse;background:#FFFFFF;border:1px solid #E4DDD2;border-radius:12px">
              ${[["Navn", sNavn], ["Telefon", sTelefon], ["E-post", sEpost], ["Region", sRegion], ["Energimerke", `Merke ${sMerke}`], ["Tidsramme", sTid], ["Tiltak", sTiltak],
                 ["Samtykke til deling", samtykke === true ? "Ja" : "NEI, ikke formidle"],
                 ["Lagret i databasen", leadId != null ? `Ja (nr. ${leadId})` : "Nei, bare denne e-posten"]]
                .map(([k, v], i) => `<tr><td style="padding:11px 16px;color:#5E554A;font-size:13px;${i ? "border-top:1px solid #EFE9DF;" : ""}width:38%;vertical-align:top">${k}</td><td style="padding:11px 16px;font-weight:500;font-size:13px;${i ? "border-top:1px solid #EFE9DF;" : ""}${(k === "Samtykke til deling" && samtykke !== true) || (k === "Lagret i databasen" && leadId == null) ? "color:#B45309" : ""}">${v}</td></tr>`).join("")}
            </table>
          </div>
        </div>`,
    });
    if (sendt?.error) throw new Error(sendt.error.message || JSON.stringify(sendt.error));
    await leads.markerSendt(leadId);
  } catch (err) {
    console.error("[LEAD] E-post feil:", err.message);
    // Er henvendelsen lagret, er den trygg selv om varselet feilet.
    // Uten lagring går den tapt, så da ber vi brukeren prøve igjen.
    if (leadId == null) return res.status(502).json({ feil: "Kunne ikke registrere forespørselen. Prøv igjen." });
  }

  res.json({ ok: true });
});

// 5b. Feedback fra FREE_MODE
app.post("/api/feedback", async (req, res) => {
  const { betalingsvilje, kommentar, merke } = req.body || {};

  const GYLDIG_VALG = ["199", "399", "nei"];
  if (!betalingsvilje || !GYLDIG_VALG.includes(betalingsvilje))
    return res.status(400).json({ feil: "Ugyldig valg" });
  if (kommentar && (typeof kommentar !== "string" || kommentar.length > 1000))
    return res.status(400).json({ feil: "Ugyldig kommentar" });
  if (merke && (typeof merke !== "string" || !/^[A-G]?$/.test(merke)))
    return res.status(400).json({ feil: "Ugyldig merke" });

  const sValg     = escHtml(betalingsvilje);
  const sKomm     = escHtml(kommentar || "(ingen kommentar)");
  const sMerke    = escHtml(merke || "-");
  const sNår      = new Date().toLocaleString("nb-NO");

  console.log(`[FEEDBACK] valg=${sValg} merke=${sMerke} kommentar="${(kommentar||"").slice(0,120)}"`);

  try {
    await resend.emails.send({
      from: FROM_EMAIL,
      to: LEAD_MOTTAKER,
      subject: `Feedback FREE_MODE: ${sValg}`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;background:#f0ede8;padding:0 0 28px">
          <div style="background:#1b3a5c;padding:22px 28px"><h2 style="color:white;margin:0;font-size:18px">BoligEffekt - Feedback</h2></div>
          <div style="padding:24px 28px">
            <table style="width:100%;border-collapse:collapse;background:white;border-radius:10px;overflow:hidden">
              ${[["Ville du betalt?", sValg], ["Energimerke", sMerke], ["Tidspunkt", sNår], ["Kommentar", sKomm]]
                .map(([k, v]) => `<tr><td style="padding:11px 16px;color:#6b7a8d;font-size:13px;border-bottom:1px solid #f0ede8;width:38%">${k}</td><td style="padding:11px 16px;color:#0f2540;font-size:13px;border-bottom:1px solid #f0ede8;white-space:pre-wrap">${v}</td></tr>`).join("")}
            </table>
          </div>
        </div>`,
    });
  } catch (err) {
    console.error("[FEEDBACK] E-post feil:", err.message);
  }

  res.json({ ok: true });
});

// 5d. E-postfangst fra betalingsmuren – fanger leads som IKKE kjøper med en gang.
// Sender brukeren et kort sammendrag av energimerket (oppfyller løftet på muren)
// og varsler eier om lead-en for oppfølging. Beskyttet av global rate-limit.
app.post("/api/capture-lead", async (req, res) => {
  const { epost, merke, kwhPerM2, tiltak, kilde } = req.body || {};

  if (!epost || !erEpost(epost))
    return res.status(400).json({ feil: "Ugyldig e-post" });
  if (merke && (typeof merke !== "string" || !/^[A-G]?$/.test(merke)))
    return res.status(400).json({ feil: "Ugyldig merke" });
  if (kwhPerM2 != null && (typeof kwhPerM2 !== "number" || kwhPerM2 < 0 || kwhPerM2 > 2000))
    return res.status(400).json({ feil: "Ugyldig kWh" });
  if (tiltak && (!Array.isArray(tiltak) || tiltak.length > 20))
    return res.status(400).json({ feil: "Ugyldig tiltak" });

  const sEpost  = escHtml(epost);
  const sMerke  = escHtml(merke || "-");
  const sKwh    = Number.isFinite(kwhPerM2) ? Math.round(kwhPerM2) : null;
  const tListe  = Array.isArray(tiltak) ? tiltak.map(t => String(t).slice(0, 80)).filter(Boolean).slice(0, 3) : [];
  const sTiltak = tListe.map(escHtml);
  const sKilde  = escHtml((typeof kilde === "string" ? kilde : "betalingsmur").slice(0, 40));
  const sNår    = new Date().toLocaleString("nb-NO");
  const lenke   = process.env.FRONTEND_URL || "https://boligeffekt.no";

  console.log(`[CAPTURE] e-postfangst merke=${sMerke} kilde=${sKilde}`);
  await leads.lagre({ type: "epostfangst", epost, merke, tiltak: tListe, region: null, tidsramme: null });

  // 1) Sammendrag til brukeren (det de ba om)
  try {
    await resend.emails.send({
      from: FROM_EMAIL,
      to: epost,
      subject: `Energimerket på boligen din: Merke ${sMerke}`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;background:#f4f0e8;padding:0 0 28px">
          <div style="background:#1b3a5c;padding:22px 28px"><h2 style="color:white;margin:0;font-size:18px">BoligEffekt</h2></div>
          <div style="padding:26px 28px">
            <p style="color:#0f2540;font-size:15px;margin:0 0 14px">Hei, og takk for at du brukte BoligEffekt.</p>
            <p style="color:#0f2540;font-size:15px;margin:0 0 18px">Her er energiestimatet for boligen din:</p>
            <table style="width:100%;border-collapse:collapse;background:white;border-radius:10px;overflow:hidden;margin-bottom:18px">
              <tr><td style="padding:12px 16px;color:#6b7a8d;font-size:13px;border-bottom:1px solid #f0ede8;width:50%">Estimert energimerke</td><td style="padding:12px 16px;font-weight:700;color:#0f2540;font-size:13px;border-bottom:1px solid #f0ede8">Merke ${sMerke}</td></tr>
              ${sKwh != null ? `<tr><td style="padding:12px 16px;color:#6b7a8d;font-size:13px">Beregnet forbruk</td><td style="padding:12px 16px;font-weight:700;color:#0f2540;font-size:13px">${sKwh} kWh/m²/år</td></tr>` : ""}
            </table>
            ${sTiltak.length ? `<p style="color:#0f2540;font-size:14px;margin:0 0 6px"><strong>Tiltak vi vil prioritere for din bolig:</strong></p><ul style="color:#0f2540;font-size:14px;margin:0 0 18px;padding-left:20px">${sTiltak.map(t => `<li style="margin-bottom:4px">${t}</li>`).join("")}</ul>` : ""}
            <p style="color:#0f2540;font-size:14px;margin:0 0 18px;line-height:1.6">Hele tiltaksplanen – med Enova-støtte, tilbakebetalingstid og rekkefølge – ligger klar i rapporten din.</p>
            <a href="${lenke}" style="display:inline-block;background:#2AB55A;color:white;text-decoration:none;font-weight:700;font-size:14px;padding:13px 26px;border-radius:10px">Se hele rapporten →</a>
            <p style="color:#9aa7b4;font-size:11px;margin:22px 0 0;line-height:1.5">Estimat, ikke offisiell energiattest. Du fikk denne e-posten fordi du ba om et sammendrag på boligeffekt.no.</p>
          </div>
        </div>`,
    });
  } catch (err) {
    console.error("[CAPTURE] Bruker-e-post feil:", err.message);
  }

  // 2) Varsling til eier (lead for oppfølging)
  try {
    await resend.emails.send({
      from: FROM_EMAIL,
      to: LEAD_MOTTAKER,
      subject: `Ny e-postfangst: Merke ${sMerke}`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;background:#f0ede8;padding:0 0 28px">
          <div style="background:#1b3a5c;padding:22px 28px"><h2 style="color:white;margin:0;font-size:18px">BoligEffekt – E-postfangst</h2></div>
          <div style="padding:24px 28px">
            <table style="width:100%;border-collapse:collapse;background:white;border-radius:10px;overflow:hidden">
              ${[["E-post", sEpost], ["Energimerke", `Merke ${sMerke}`], ["Kilde", sKilde], ["Tidspunkt", sNår]]
                .map(([k, v]) => `<tr><td style="padding:11px 16px;color:#6b7a8d;font-size:13px;border-bottom:1px solid #f0ede8;width:38%">${k}</td><td style="padding:11px 16px;font-weight:700;color:#0f2540;font-size:13px;border-bottom:1px solid #f0ede8">${v}</td></tr>`).join("")}
            </table>
            <p style="color:#6b7a8d;font-size:12px;margin:16px 0 0">Lead fanget på betalingsmuren (kjøpte ikke umiddelbart). Følg opp med rapport/Enova-tips.</p>
          </div>
        </div>`,
    });
  } catch (err) {
    console.error("[CAPTURE] Eier-varsling feil:", err.message);
  }

  res.json({ ok: true });
});

// 5c. Benchmark mot Enova-data (energimerker per byggeår-bøtte)
// Statisk lest fra data/enova-stats.json, oppdateres via enova-import.js.
const path = require("path");
let enovaStats = null;
try {
  enovaStats = require(path.join(__dirname, "data", "enova-stats.json"));
} catch (_) {
  console.log("[BENCHMARK] data/enova-stats.json mangler - /api/benchmark returnerer tom respons");
}

function byggeårBøtte(år) {
  if (!år || isNaN(år)) return null;
  if (år < 1950) return "Før 1950";
  if (år < 1970) return "1950-1969";
  if (år < 1987) return "1970-1986";
  if (år < 1998) return "1987-1997";
  if (år < 2008) return "1998-2007";
  if (år < 2018) return "2008-2017";
  return "Etter 2017";
}

app.get("/api/benchmark", (req, res) => {
  const år = parseInt(req.query.byggeår, 10);
  const bøtte = byggeårBøtte(år);
  if (!bøtte) return res.status(400).json({ feil: "Ugyldig byggeår" });
  if (!enovaStats || !enovaStats.perByggeårBøtte || !enovaStats.perByggeårBøtte[bøtte] || enovaStats.totaltAttester === 0) {
    return res.json({ tilgjengelig: false, bøtte });
  }
  const a = enovaStats.perByggeårBøtte[bøtte];
  res.json({
    tilgjengelig:   true,
    bøtte,
    totalt:         a.totalt,
    medianMerke:    a.median,
    snittKwhPerM2:  a.snittKwhPerM2,
    perMerke:       a.perMerke,
    oppdatert:      enovaStats.generertNår,
  });
});

// 6. Helsesjekk
app.get("/", (req, res) => res.json({ status: "ok" }));

// Eksport av henvendelser som CSV (åpnes i Excel/Numbers). Krever ADMIN_TOKEN,
// enten som "Authorization: Bearer <token>" eller ?token=<token> i nettleseren.
const adminLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });
function riktigToken(gitt) {
  const fasit = process.env.ADMIN_TOKEN || "";
  if (fasit.length < 20 || typeof gitt !== "string") return false;
  const a = crypto.createHash("sha256").update(gitt).digest();
  const b = crypto.createHash("sha256").update(fasit).digest();
  return crypto.timingSafeEqual(a, b);
}
app.get("/api/admin/leads.csv", adminLimiter, async (req, res) => {
  const header = req.get("authorization") || "";
  const gitt = header.startsWith("Bearer ") ? header.slice(7) : req.query.token;
  if (!riktigToken(gitt)) return res.status(401).json({ feil: "Ikke tilgang" });
  if (!leads.aktiv()) return res.status(503).json({ feil: "Databasen er ikke koblet til (DATABASE_URL mangler)" });
  try {
    const rader = await leads.hentAlle();
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="boligeffekt-henvendelser-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.set("Cache-Control", "no-store");
    res.send(leads.tilCsv(rader));
  } catch (err) {
    console.error("[ADMIN] Eksport feilet:", err.message);
    res.status(500).json({ feil: "Eksport feilet" });
  }
});

// ── Claude API via fetch (ingen SDK) ──────────────────────────
// Støtter flere mulige navn på API-nøkkelen i Railway/miljøvariabler
const CLAUDE_API_KEY =
  process.env.CLAUDE_TOKEN ||
  process.env.CLAUDE_API_KEY ||
  process.env.ANTHROPIC_API_KEY ||
  "";

// Modell-ID fra miljøvariabel, så den kan byttes uten kodeendring når en modell
// pensjoneres. Standard er Claude Sonnet 5.5.
const STANDARD_MODELL = "claude-sonnet-5-5";

// Pensjonerte modeller svarer 404 (not_found_error). Står en av disse i
// CLAUDE_MODEL i Railway, bruker vi standardmodellen i stedet og logger en advarsel.
const PENSJONERTE_MODELLER = new Set([
  "claude-sonnet-4-5-20250929",
  "claude-opus-4-1-20250805",
  "claude-opus-4-20250514",
  "claude-sonnet-4-20250514",
  "claude-3-haiku-20240307",
  "claude-3-7-sonnet-20250219",
  "claude-3-5-haiku-20241022",
  "claude-3-opus-20240229",
  "claude-3-5-sonnet-20241022",
  "claude-3-5-sonnet-20240620",
  "claude-3-sonnet-20240229",
]);

function velgModell(fraMiljo) {
  const navn = (fraMiljo || "").trim();
  if (!navn) return STANDARD_MODELL;
  if (PENSJONERTE_MODELLER.has(navn)) {
    console.warn(`⚠️  CLAUDE_MODEL=${navn} er pensjonert. Bruker ${STANDARD_MODELL}. Fjern eller endre CLAUDE_MODEL i Railway.`);
    return STANDARD_MODELL;
  }
  return navn;
}

const CLAUDE_MODEL = velgModell(process.env.CLAUDE_MODEL);

// Modeller som støtter automatisk reserve-modell på serveren (fallbacks: "default")
// når sikkerhetsfilteret avslår en forespørsel.
const STOTTER_FALLBACK = new Set([
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
]);

// Kall Claude. Returnerer den samlede teksten fra svaret.
// Claude Sonnet 5.5 tenker før den svarer (adaptiv tenkning). Tenkningen teller
// mot max_tokens, og svaret kan starte med en «thinking»-blokk. Derfor:
//  - effort "low": korte, raske svar til chat og tekstgenerering
//  - romslig max_tokens
//  - vi leser bare blokker av typen "text", ikke content[0]
async function callClaude({ system, messages, max_tokens = 2000 }) {
  if (!CLAUDE_API_KEY) throw new Error("Claude API-nøkkel mangler (sett CLAUDE_API_KEY i Railway)");
  const body = {
    model: CLAUDE_MODEL,
    max_tokens,
    messages,
    output_config: { effort: "low" },
  };
  if (system) body.system = system;
  const headers = {
    "x-api-key": CLAUDE_API_KEY,
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
  };
  if (STOTTER_FALLBACK.has(CLAUDE_MODEL)) {
    body.fallbacks = "default";
    headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
  }
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Claude API ${res.status} (modell ${CLAUDE_MODEL}): ${err}`);
  }
  const data = await res.json();
  if (data.stop_reason === "refusal") {
    throw new Error(`Claude avslo forespørselen (${data.stop_details?.category || "ukjent kategori"})`);
  }
  const tekst = (data.content || [])
    .filter(b => b.type === "text")
    .map(b => b.text)
    .join("")
    .trim();
  if (data.stop_reason === "max_tokens") {
    console.warn(`[CLAUDE] Svaret ble kuttet ved max_tokens=${max_tokens}`);
  }
  return tekst;
}

// 7. Chat
app.post("/api/chat", async (req, res) => {
  const { melding, historikk = [] } = req.body;
  if (!melding || typeof melding !== "string")
    return res.status(400).json({ feil: "Mangler melding" });
  if (melding.length > 2000)
    return res.status(400).json({ feil: "Melding for lang (maks 2000 tegn)" });
  if (!Array.isArray(historikk) || historikk.length > 30)
    return res.status(400).json({ feil: "Ugyldig historikk" });
  console.log("[CHAT] Melding mottatt");
  try {
    // API-et krever at samtalen starter med brukeren – hopp over velkomstmeldingen
    // fra assistenten som frontend legger først i historikken.
    const tidligere = historikk
      .filter(h => h && typeof h.innhold === "string" && h.innhold.length <= 4000)
      .map(h => ({ role: h.rolle === "user" ? "user" : "assistant", content: h.innhold }));
    while (tidligere.length && tidligere[0].role !== "user") tidligere.shift();
    const messages = [
      ...tidligere,
      { role: "user", content: melding },
    ];
    const claudeSvar = await callClaude({
      max_tokens: 2000,
      system: "Du er en hjelpsom energirådgiver for BoligEffekt. Du hjelper norske boligeiere med generelle spørsmål om energimerking (A-G skala), Enova-støtte, TEK17, EPBD 2024 og energioppgradering av boliger. Svar alltid på norsk. Vær konkret og hjelpsom. VIKTIG: Du skal IKKE gi spesifikke beregninger, tiltaksplaner, prioriteringer, Enova-søknadsveiledning eller detaljerte anbefalinger for enkeltboliger - dette er premiuminnhold som kun er tilgjengelig i en BoligEffekt-rapport. Hvis noen ber om slike detaljer, svar at dette får de i en rapport fra BoligEffekt. Du kan snakke generelt om temaene, men ikke erstatte rapporten.",
      messages,
    });
    const svar = claudeSvar || "Beklager, prøv igjen.";
    console.log("[CHAT] Svar lengde:", svar.length);
    res.json({ svar });
  } catch (err) {
    console.error("[CHAT] Feil:", err.message);
    res.status(500).json({ feil: "Kunne ikke hente svar akkurat nå." });
  }
});

// 8. Nyheter (cachet 24 timer)
let nyheterCache = { data: null, ts: 0 };
const NYHETER_TTL = 24 * 60 * 60 * 1000;

app.post("/api/nyheter", async (req, res) => {
  const tving = req.body?.tving === true;
  const nå = Date.now();
  if (!tving && nyheterCache.data && (nå - nyheterCache.ts < NYHETER_TTL)) {
    console.log("[NYHETER] Returnerer fra cache");
    return res.json({ nyheter: nyheterCache.data, fra_cache: true });
  }
  console.log("[NYHETER] Henter ferske nyheter fra Claude...");
  try {
    const claudeSvar = await callClaude({
      max_tokens: 4000,
      messages: [{
        role: "user",
        content: `Lag 5 korte, faktabaserte oppsummeringer om norsk energimerking, Enova-støtteordninger, EPBD-direktivet, TEK17 og boligoppgradering i Norge. VIKTIG: Ikke finn på nyhetshendelser, datoer eller kilder – beskriv kun faktisk gjeldende regelverk og ordninger du er sikker på. Bruk "kilde" til å angi hvilket tema/regelverk det gjelder (f.eks. "Enova-ordningen", "EPBD 2024"), og sett "dato" til "${new Date().toLocaleDateString("nb-NO")}" (genereringsdato). Svar KUN med JSON-array uten annen tekst:\n[{"tittel":"...","sammendrag":"...","dato":"DD.MM.ÅÅÅÅ","kilde":"..."},...]`
      }],
    });
    const tekst = claudeSvar || "[]";
    const match = tekst.match(/\[[\s\S]*\]/);
    if (!match) throw new Error("Ingen JSON i svar");
    const nyheter = JSON.parse(match[0]);
    nyheterCache = { data: nyheter, ts: nå };
    console.log("[NYHETER] Hentet", nyheter.length, "nyheter");
    res.json({ nyheter, fra_cache: false });
  } catch (err) {
    console.error("[NYHETER] Feil:", err.message);
    if (nyheterCache.data) return res.json({ nyheter: nyheterCache.data, fra_cache: true });
    res.status(500).json({ feil: "Kunne ikke hente nyheter akkurat nå" });
  }
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`✅ BoligEffekt backend kjører på port ${PORT}`);
  console.log(`   CLAUDE_API_KEY: ${CLAUDE_API_KEY ? "OK" : "MANGLER – chat og nyheter vil feile!"}`);
  console.log(`   CLAUDE_MODEL:   ${CLAUDE_MODEL}`);
  console.log(`   RESEND_API_KEY: ${process.env.RESEND_API_KEY ? "OK" : "MANGLER – e-post vil feile!"}`);
  console.log(`   FRONTEND_URL:   ${process.env.FRONTEND_URL || "ikke satt"}`);
});
