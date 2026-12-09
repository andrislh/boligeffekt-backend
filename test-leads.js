// Test av lagring av henvendelser uten ekte database (falsk pool).
// Kjør: node test-leads.js
const assert = require("assert");
const leads = require("./leads");

const spørringer = [];
let rader = [];
const falskPool = {
  async query(sql, verdier) {
    spørringer.push(sql.trim().split(/\s+/).slice(0, 2).join(" "));
    if (/^\s*CREATE TABLE/.test(sql)) return { rows: [] };
    if (/^\s*INSERT/.test(sql)) { const id = rader.length + 1; rader.push({ id, verdier, epost_sendt: false }); return { rows: [{ id }] }; }
    if (/^\s*UPDATE/.test(sql)) { rader.find(r => r.id === verdier[0]).epost_sendt = true; return { rows: [] }; }
    if (/^\s*SELECT/.test(sql)) return { rows: rader.map(r => ({ id: r.id, type: r.verdier[0], navn: r.verdier[1], telefon: r.verdier[2], tiltak: JSON.parse(r.verdier[5] || "null"), epost_sendt: r.epost_sendt })) };
    throw new Error("ukjent spørring");
  },
};

(async () => {
  let ok = 0;
  const t = async (navn, fn) => { await fn(); ok++; console.log("✓", navn); };

  await t("uten database er lagring av, og lagre gir null", async () => {
    assert.strictEqual(leads.aktiv(), false);
    assert.strictEqual(await leads.lagre({ type: "kontakt", navn: "Ola" }), null);
  });

  leads.init(falskPool);

  await t("lagre oppretter tabellen én gang og returnerer id", async () => {
    const id1 = await leads.lagre({ type: "kontakt", navn: "Ola", telefon: "12345678", merke: "E", tiltak: ["Loft"], samtykke: true });
    const id2 = await leads.lagre({ type: "epostfangst", epost: "kari@example.no" });
    assert.deepStrictEqual([id1, id2], [1, 2]);
    assert.strictEqual(spørringer.filter(s => s === "CREATE TABLE").length, 1);
  });

  await t("markerSendt setter epost_sendt", async () => {
    await leads.markerSendt(1);
    assert.strictEqual(rader[0].epost_sendt, true);
    assert.strictEqual(rader[1].epost_sendt, false);
  });

  await t("CSV har semikolon, BOM og nøytraliserer formler", async () => {
    await leads.lagre({ type: "kontakt", navn: "=HYPERLINK(\"x\")", telefon: "+4712345678" });
    const csv = leads.tilCsv(await leads.hentAlle());
    assert.ok(csv.startsWith("﻿id;opprettet;type;navn"));
    assert.ok(csv.includes("'=HYPERLINK"), "formel skal få apostrof foran");
    assert.ok(csv.includes("'+4712345678"));
    assert.ok(csv.includes("Loft"));
  });

  await t("feil i databasen gir null, ikke krasj", async () => {
    leads.init({ query: async () => { throw new Error("nede"); } });
    assert.strictEqual(await leads.lagre({ type: "kontakt", navn: "Per" }), null);
  });

  console.log(`\n${ok} av 5 tester bestått`);
})().catch(e => { console.error("✗", e.message); process.exit(1); });
