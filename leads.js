// Lagring av henvendelser (leads).
// Med DATABASE_URL satt (f.eks. Postgres på Railway) lagres hver henvendelse i tabellen
// "leads" før e-posten sendes. Da går ingen henvendelse tapt om e-posten feiler, og
// vi kan telle og eksportere dem. Uten DATABASE_URL virker alt som før (bare e-post).
let pool = null;
let klar = null;

function init(eksternPool) {
  if (eksternPool) { pool = eksternPool; return; }   // brukes i test
  if (!process.env.DATABASE_URL) return;
  const { Pool } = require("pg");
  // Lokalt og på Railways private nett (*.railway.internal) brukes ikke SSL.
  // Railways private nett er allerede kryptert.
  const lokal = /localhost|127\.0\.0\.1|\.railway\.internal/.test(process.env.DATABASE_URL);
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: lokal || process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false },
    max: 3,
  });
}

function aktiv() { return pool !== null; }

async function sikreTabell() {
  if (!pool) return;
  if (!klar) {
    klar = pool.query(`
      CREATE TABLE IF NOT EXISTS leads (
        id          SERIAL PRIMARY KEY,
        opprettet   TIMESTAMPTZ NOT NULL DEFAULT now(),
        type        TEXT NOT NULL,
        navn        TEXT,
        telefon     TEXT,
        epost       TEXT,
        merke       TEXT,
        tiltak      JSONB,
        region      TEXT,
        tidsramme   TEXT,
        samtykke    BOOLEAN,
        epost_sendt BOOLEAN NOT NULL DEFAULT false
      )`).catch(err => { klar = null; throw err; });
  }
  return klar;
}

// Lagrer en henvendelse. Returnerer id, eller null hvis lagring er av eller feiler.
async function lagre(l) {
  if (!pool) return null;
  try {
    await sikreTabell();
    const r = await pool.query(
      `INSERT INTO leads (type, navn, telefon, epost, merke, tiltak, region, tidsramme, samtykke)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [l.type, l.navn || null, l.telefon || null, l.epost || null, l.merke || null,
       l.tiltak ? JSON.stringify(l.tiltak) : null, l.region || null, l.tidsramme || null,
       typeof l.samtykke === "boolean" ? l.samtykke : null]
    );
    return r.rows[0].id;
  } catch (err) {
    console.error("[LEADS] Lagring feilet:", err.message);
    return null;
  }
}

async function markerSendt(id) {
  if (!pool || id == null) return;
  try { await pool.query("UPDATE leads SET epost_sendt = true WHERE id = $1", [id]); }
  catch (err) { console.error("[LEADS] Kunne ikke markere sendt:", err.message); }
}

async function hentAlle() {
  await sikreTabell();
  const r = await pool.query("SELECT * FROM leads ORDER BY opprettet DESC LIMIT 5000");
  return r.rows;
}

// CSV med semikolon (åpnes riktig i norsk Excel). Felter som starter med = + - @
// får en apostrof foran, så et regneark ikke tolker dem som formler.
function tilCsv(rader) {
  const kol = ["id", "opprettet", "type", "navn", "telefon", "epost", "merke", "tiltak", "region", "tidsramme", "samtykke", "epost_sendt"];
  const felt = v => {
    if (v == null) return "";
    let s = v instanceof Date ? v.toISOString() : typeof v === "object" ? (Array.isArray(v) ? v.join(", ") : JSON.stringify(v)) : String(v);
    if (/^[=+\-@]/.test(s)) s = "'" + s;
    return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return "﻿" + [kol.join(";"), ...rader.map(r => kol.map(k => felt(r[k])).join(";"))].join("\n");
}

module.exports = { init, aktiv, lagre, markerSendt, hentAlle, tilCsv };
