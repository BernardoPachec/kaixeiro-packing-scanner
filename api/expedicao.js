// api/expedicao.js — Dados da aba Pedidos (expedicao.html).
//
// GET  /api/expedicao                 -> { hoje, proximo, pedidos:[...], locais:{SKU:[...]}, embalados:[shipment_id], sincronizado_em }
//        Abertos (não despachados) dos últimos 7 dias + tudo com prazo de hoje em diante.
//        Se a última sincronização com o ML tem mais de 10 min, roda uma antes (?rapido=1 pula).
// GET  /api/expedicao?sincronizar=1   -> força a busca no ML e devolve a lista
// POST /api/expedicao { acao:"separar", chaves:[...], shipment_ids:[...], feito:true|false, por? }
//        Marca/desmarca produtos como separados nos envios informados.

const { sbSelect, sbUpdate } = require("./_ml");
const { listarAbertos, proximoDia, locaisPorSku, sincronizar, ultimaSincronizacao, diaSP } = require("./_expedicao");
const { enviarParaGrupo, textoCancelado, chatsPermitidos } = require("./_telegram");

const enc = encodeURIComponent;

function readBody(req) {
  if (req.body && typeof req.body === "object") return Promise.resolve(req.body);
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      try { resolve(JSON.parse(b || "{}")); } catch { resolve({}); }
    });
  });
}
const send = (res, code, obj) => {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
};

async function listaCompleta(aviso) {
  const pedidos = await listarAbertos();
  const ids = pedidos.map((p) => p.shipment_id);
  const [locais, embalados, sincronizado_em] = await Promise.all([
    locaisPorSku(pedidos.flatMap((p) => (p.itens || []).map((i) => i.sku))),
    ids.length
      ? sbSelect("flex_embalagens", `shipment_id=in.(${ids.map(enc).join(",")})&select=shipment_id`).then((r) => [...new Set(r.map((x) => x.shipment_id))]).catch(() => [])
      : [],
    ultimaSincronizacao(),
  ]);
  return { ok: true, hoje: diaSP(), proximo: proximoDia(pedidos), pedidos, locais, embalados, sincronizado_em, aviso: aviso || null };
}

module.exports = async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET") {
      let aviso = null;
      const forcar = !!url.searchParams.get("sincronizar");
      const ultima = forcar ? null : await ultimaSincronizacao();
      const velha = !ultima || Date.now() - new Date(ultima).getTime() > 10 * 60 * 1000;
      if (forcar || (velha && !url.searchParams.get("rapido"))) {
        try {
          const r = await sincronizar({ dias: 4, semAviso: true });
          if (chatsPermitidos().length) for (const p of r.cancelados) await enviarParaGrupo(textoCancelado(p)).catch(() => {});
          if (r.faltou) aviso = `Faltou atualizar ${r.faltou} envio(s). Toque em atualizar de novo.`;
        } catch (e) {
          aviso = `Não consegui falar com o Mercado Livre agora (${e.message}). Mostrando o que já estava salvo.`;
        }
      }
      return send(res, 200, await listaCompleta(aviso));
    }

    if (req.method !== "POST") return send(res, 405, { ok: false, error: "Método não suportado." });
    const b = await readBody(req);
    if (b.acao !== "separar") return send(res, 400, { ok: false, error: "acao desconhecida." });

    const chaves = (Array.isArray(b.chaves) ? b.chaves : []).map(String).filter(Boolean).slice(0, 200);
    const ids = (Array.isArray(b.shipment_ids) ? b.shipment_ids : []).map(String).filter((x) => /^\d{6,20}$/.test(x)).slice(0, 300);
    if (!chaves.length || !ids.length) return send(res, 400, { ok: false, error: "Nada para marcar." });

    const rows = await sbSelect("expedicao_pedidos", `shipment_id=in.(${ids.map(enc).join(",")})&select=shipment_id,separados,itens`);
    const agora = new Date().toISOString();
    const atualizados = await Promise.all(rows.map((p) => {
      const doEnvio = new Set((p.itens || []).map((i) => i.chave));
      const set = new Set(p.separados || []);
      for (const c of chaves) if (doEnvio.has(c)) (b.feito ? set.add(c) : set.delete(c));
      return sbUpdate("expedicao_pedidos", `shipment_id=eq.${enc(p.shipment_id)}`, {
        separados: [...set],
        separado_por: b.por ? String(b.por).slice(0, 40) : null,
        separado_em: agora,
      }).then((r) => r[0]);
    }));
    return send(res, 200, { ok: true, pedidos: atualizados.filter(Boolean).map((p) => ({ shipment_id: p.shipment_id, separados: p.separados })) });
  } catch (e) {
    return send(res, 500, { ok: false, error: e.message });
  }
};

