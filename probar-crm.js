"use strict";
// Prueba de src/crm.js contra un CRM simulado (sin red externa ni secretos reales).
const http = require("node:http");
const crypto = require("node:crypto");
const assert = require("node:assert");
const { crearCrm } = require("./src/crm");

module.exports = async function probarCrm() {
  const vacio = crearCrm({ baseUrl: "", token: "" });
  assert.strictEqual(vacio.activo(), false);
  assert.strictEqual(await vacio.ticketDe("1", {}), null, "sin configurar no hace nada");

  const vistas = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      vistas.push({ m: req.method, u: req.url, h: req.headers, raw });
      const j = (o, st = 200) => { res.writeHead(st, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      if (req.headers.authorization !== "Bearer tk") return j({ error: "no" }, 401);
      if (req.url === "/v1/soporte/tickets") return j({ ticket_id: 42 });
      if (req.url.startsWith("/v1/soporte/pendientes")) return j({ items: [{ id: 7, canal_id: "9", autor: "Vivi", mensaje: "hola" }] });
      if (req.url.startsWith("/v1/soporte/respuestas-rapidas")) return j({ items: [{ id: 1, nombre: "Saludo", mensaje: "Hi" }] });
      return j({ ok: true });
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const crm = crearCrm({ baseUrl: `http://127.0.0.1:${srv.address().port}/`, token: "tk", hmacSecret: "sec" });
    assert.strictEqual(await crm.ticketDe("9", { discordId: "1" }), 42);
    assert.strictEqual(await crm.ticketDe("9", {}), 42);
    assert.strictEqual(vistas.length, 1, "el ticket se cachea");
    const v = vistas[0];
    assert.strictEqual(v.h["idempotency-key"], "9:abierto");
    assert.strictEqual(v.h["x-firma"], "sha256=" + crypto.createHmac("sha256", "sec").update(v.raw).digest("hex"));
    assert.deepStrictEqual((await crm.pendientes()).map((p) => p.id), [7]);
    assert.strictEqual((await crm.respuestasRapidas(42))[0].nombre, "Saludo");
    assert.ok(vistas.at(-1).u.endsWith("?ticket_id=42"));
    await crm.entregado(7, { ok: true, discordMessageId: "55" });
    assert.deepStrictEqual(JSON.parse(vistas.at(-1).raw).discord_message_id, "55");
    await crm.cerrar(42, { estado: "resolved", solucion: "ok" });
    assert.strictEqual(vistas.at(-1).m, "PATCH");
    const malo = crearCrm({ baseUrl: `http://127.0.0.1:${srv.address().port}`, token: "otro" });
    assert.strictEqual(await malo.ticketDe("8", {}), null, "token malo: no rompe");
  } finally {
    srv.close();
  }
  await probarReintentos();
  probarRecorte();
  const { trozos, DEL_EQUIPO, esAyudaCrm } = require("./src/index.js");
  const t = trozos("a".repeat(4000));
  assert.ok(t.length === 3 && t.every((x) => x.length <= 1900) && t.join("") === "a".repeat(4000));
  assert.ok(typeof DEL_EQUIPO === "string" && esAyudaCrm);
  // Caída entre publicar y confirmar: al volver, la respuesta ya está en el canal y solo se confirma.
  const bot = require("./src/index.js");
  const { Collection } = require("discord.js");
  const enviados = [];
  const canal = { id: "C1", topic: bot.temaCanal({ uid: "U1", usuario: "zoe", lang: "en", estado: "abierto" }), isTextBased: () => true,
    send: async (o) => { const m = { id: "M" + (enviados.length + 1), content: o.content, createdTimestamp: Date.now(), author: { id: "BOT" } }; enviados.push(m); return m; },
    messages: { fetch: async () => new Collection(enviados.slice().reverse().map((m) => [m.id, m])) } };
  const antes = { u: bot.client.user, f: bot.client.channels.fetch, act: bot.crm.activo, p: bot.crm.pendientes, e: bot.crm.entregado };
  bot.client.user = { id: "BOT" };
  bot.client.channels.fetch = async (id) => (id === "C1" ? canal : null);
  const pend = [{ id: 9, canal_id: "C1", autor: "Vivi", mensaje: "Hola Zoe", creado_en: new Date(Date.now() - 1000).toISOString() }];
  const acks = [];
  let cae = true;
  bot.crm.pendientes = async () => pend.slice();
  bot.crm.entregado = async (id, r) => { if (cae) { cae = false; throw new Error("caida"); } acks.push([id, r]); pend.length = 0; };
  await bot.entregarDelCrm().catch(() => {});
  await bot.entregarDelCrm();
  assert.strictEqual(enviados.length, 1, "no se repite tras la caída");
  assert.deepStrictEqual(acks, [[9, { ok: true, discordMessageId: "M1" }]]);
  Object.assign(bot.crm, { pendientes: antes.p, entregado: antes.e }); bot.client.user = antes.u; bot.client.channels.fetch = antes.f;
  console.log("OK: conexion con el CRM (no-op sin secretos, idempotencia, firma, entregas sin repetir, respuestas rapidas)");
};

// El CRM tarda o cae un momento: ni se pierde el mensaje ni se duplica.
async function probarReintentos() {
  const guardados = [];
  let plan = [];
  let aperturas = 0;
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const j = (o, st = 200) => { res.writeHead(st, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      if (req.url === "/v1/soporte/tickets") return ++aperturas === 1 ? j({}, 502) : j({ ticket_id: 5 });
      if (req.method === "GET") return j({ items: guardados });
      const b = JSON.parse(raw);
      const paso = plan.shift() || "ok";
      if (paso === "400") return j({}, 400);
      if (paso !== "502") guardados.push({ body: b.mensaje, direction: b.direction, created_at: new Date().toISOString() });
      if (paso === "cuelga") return; // lo guardo pero nunca contesta
      return paso === "502" ? j({}, 502) : j({ ok: true }, 201);
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const crm = crearCrm({ baseUrl: `http://127.0.0.1:${srv.address().port}`, token: "tk", timeoutMs: 150, esperasMs: [10, 10] });
    assert.strictEqual(await crm.ticketDe("c", {}), 5, "abrir el ticket se reintenta");
    plan = ["502", "ok", "ok"];
    await Promise.all([crm.mensaje(5, { texto: "uno" }), crm.mensaje(5, { texto: "dos" })]);
    assert.deepStrictEqual(guardados.map((m) => m.body), ["uno", "dos"], "se reintenta y en orden");
    plan = ["cuelga"];
    assert.ok((await crm.mensaje(5, { texto: "tres" })).yaEstaba, "timeout pero guardado");
    assert.strictEqual(guardados.filter((m) => m.body === "tres").length, 1, "no se duplica");
    plan = ["400", "ok"];
    assert.strictEqual((await crm.mensaje(5, { texto: "malo" })).status, 400);
    assert.strictEqual(plan.length, 1, "un 400 no se reintenta");
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
}

// El respaldo de Pollinations tiene tope de 16.000 caracteres.
function probarRecorte() {
  const { recortar } = require("./src/ia");
  const { promptSistema } = require("./src/index.js");
  const largo = (ms) => ms.reduce((n, m) => n + m.content.length, 0);
  for (const lang of ["es", "en"]) {
    const ult = (lang === "es" ? "mi tracker no conecta " : "my tracker won't connect ").padEnd(1500, "x");
    const ms = [{ role: "system", content: promptSistema(lang) + "\n\nREPLY ONLY IN X" }, { role: "user", content: "Order: 12-345" }];
    for (let i = 0; i < 9; i++) ms.push({ role: i % 2 ? "assistant" : "user", content: "y".repeat(800) });
    ms.push({ role: "user", content: ult });
    const r = recortar(ms);
    assert.ok(largo(r) < 15800, `cabe en Pollinations (${lang}: ${largo(r)})`);
    assert.ok(/TEAM RULES/.test(r[0].content) && /REPLY ONLY IN X/.test(r[0].content) && !r[0].content.includes("@@GUIAS@@"), "conserva las reglas");
    assert.ok(r.some((m) => m.content === ult), "conserva el ultimo mensaje");
    assert.strictEqual(r[1].content, "Order: 12-345", "conserva el formulario del ticket");
  }
  const corto = [{ role: "user", content: "hola" }];
  assert.strictEqual(recortar(corto), corto);
}
