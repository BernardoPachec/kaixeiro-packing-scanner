// api/_expedicao.js — Núcleo da aba Pedidos (Flex + Agência) e do bot do Telegram.
//
// Cada envio Flex/Agência vira uma linha em `expedicao_pedidos` (supabase-expedicao.sql), com o
// prazo de despacho do ML (estimated_handling_limit) e quando a etiqueta é liberada (buffering).
// É isso que deixa ver "o que sai amanhã" antes de o ML liberar a etiqueta.
//
// Quem grava: ml-webhook.js (a cada venda / mudança de envio) e a sincronização
// (expedicao.js ?sincronizar=1 e o comando /atualizar do bot), que pega o que o webhook perdeu.

const { readTokenRow, mlFetchWithToken, getShipment, sbSelect, sbUpsert, sbUpdate, sbInsertIfNew } = require("./_ml");

const SELLER_ID = process.env.ML_SELLER_ID || "2225972641";
const TIPOS_NOSSOS = new Set(["self_service", "drop_off", "xd_drop_off"]);
const FINAIS = new Set(["shipped", "delivered", "not_delivered", "cancelled"]);
const COLS = "shipment_id,order_ids,tipo,logistic_type,despachar_ate,etiqueta_libera_em,ml_status,substatus,destinatario,cidade,itens,unidades,separados,separado_por,cancelado,notificado,vendido_em,atualizado_em";
const enc = encodeURIComponent;

// ---- Datas no fuso de Curitiba (o Vercel roda em UTC) ---------------------------------------

function diaSP(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(d); // AAAA-MM-DD
}
function somaDias(dia, n) {
  const d = new Date(dia + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const DIAS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
function rotuloDia(dia, hoje = diaSP()) {
  if (!dia) return "sem prazo";
  if (dia === hoje) return "hoje";
  if (dia === somaDias(hoje, 1)) return "amanhã";
  const d = new Date(dia + "T12:00:00Z");
  const base = `${DIAS[d.getUTCDay()]} ${dia.slice(8, 10)}/${dia.slice(5, 7)}`;
  return dia < hoje ? `${base} (atrasado)` : base;
}
// O ML manda "2026-12-11T00:00:00.000-03:00": só a data vale (a hora é enfeite, diz a doc).
const soData = (s) => (s ? String(s).slice(0, 10) : null);
function horaSP(iso) {
  if (!iso) return null;
  return new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
}

// ---- Leitura do ML --------------------------------------------------------------------------

// Chave de um produto para somar na lista de separação: SKU; sem SKU, anúncio + variação.
const chaveItem = (i) => i.sku || `${i.item_id || "?"}${i.variation_id ? ":" + i.variation_id : ""}`;

// Prazo e liberação da etiqueta pelo /lead_time, quando o /shipments não trouxe.
async function prazos(shipmentId, row) {
  const r = await mlFetchWithToken(`/shipments/${shipmentId}/lead_time`, row);
  const d = r.status === 200 ? r.data || {} : {};
  return {
    row: r.row,
    despachar_ate: d.estimated_handling_limit?.date || null,
    etiqueta_libera_em: d.buffering?.date || null,
  };
}

// Monta a linha completa de um envio (itens, marca, foto, prazo). Faz várias chamadas ao ML.
async function montarPedido(shipmentId, extra = {}) {
  const info = await getShipment(shipmentId);
  if (!info.ok) return null;
  let { despachar_ate, etiqueta_libera_em } = info;
  if (!despachar_ate || (info.substatus === "buffered" && !etiqueta_libera_em)) {
    const p = await prazos(shipmentId, await readTokenRow()).catch(() => ({}));
    despachar_ate = despachar_ate || p.despachar_ate;
    etiqueta_libera_em = etiqueta_libera_em || p.etiqueta_libera_em;
  }
  const itens = info.itens.map((i) => ({
    chave: chaveItem(i),
    item_id: i.item_id, variation_id: i.variation_id, sku: i.sku || null,
    titulo: i.title, variacao: i.variation || null, quantidade: i.quantity || 1,
    marca: i.marca || null, foto: i.foto || null, volume: i.volume || null,
  }));
  return {
    shipment_id: info.shipment_id,
    order_ids: [...new Set([info.order_id, ...(extra.order_ids || [])].filter(Boolean))],
    tipo: info.tipo,
    logistic_type: info.logistic_type,
    despachar_ate: soData(despachar_ate),
    etiqueta_libera_em: etiqueta_libera_em || null,
    ml_status: info.ml_status,
    substatus: info.substatus,
    destinatario: info.destinatario,
    cidade: info.cidade,
    itens,
    unidades: itens.reduce((s, i) => s + (i.quantidade || 0), 0),
    cancelado: info.ml_status === "cancelled",
    vendido_em: extra.vendido_em || info.criado_em || new Date().toISOString(),
    atualizado_em: new Date().toISOString(),
  };
}

// Processa um envio (webhook ou sincronização). Barato para envio que não é nosso ou que já
// está no banco: só 1 chamada ao ML. Devolve { acao, pedido, antes }.
//   acao: "ignorado" | "novo" | "atualizado" | "cancelou"
async function processarEnvio(shipmentId, extra = {}) {
  let row = await readTokenRow();
  const s = await mlFetchWithToken(`/shipments/${shipmentId}`, row);
  if (s.status !== 200 || !s.data) return { acao: "erro", status: s.status };
  const d = s.data;
  const logistic = d.logistic_type || d.logistic?.type || d.mode;
  if (!TIPOS_NOSSOS.has(logistic)) {
    await sbInsertIfNew("expedicao_ignorados", { shipment_id: String(shipmentId) }, "shipment_id").catch(() => {});
    return { acao: "ignorado", logistic };
  }

  const [antes] = await sbSelect("expedicao_pedidos", `shipment_id=eq.${enc(shipmentId)}&select=${COLS}`);
  if (antes) {
    const patch = {
      ml_status: d.status, substatus: d.substatus || null,
      cancelado: d.status === "cancelled",
      atualizado_em: new Date().toISOString(),
    };
    const prazo = soData(d.shipping_option?.estimated_handling_limit?.date || d.lead_time?.estimated_handling_limit?.date);
    if (prazo) patch.despachar_ate = prazo;
    const lib = d.shipping_option?.buffering?.date || d.lead_time?.buffering?.date;
    if (lib) patch.etiqueta_libera_em = lib;
    if (extra.order_ids?.length) patch.order_ids = [...new Set([...(antes.order_ids || []), ...extra.order_ids])];
    const [depois] = await sbUpdate("expedicao_pedidos", `shipment_id=eq.${enc(shipmentId)}`, patch);
    const cancelou = !antes.cancelado && patch.cancelado;
    return { acao: cancelou ? "cancelou" : "atualizado", pedido: depois || { ...antes, ...patch }, antes };
  }

  const pedido = await montarPedido(shipmentId, extra);
  if (!pedido) return { acao: "erro" };
  // Já despachado/cancelado quando chegou aqui (ex.: sincronização de dias atrás): grava
  // como já avisado, para não mandar mensagem velha no grupo.
  pedido.notificado = FINAIS.has(pedido.ml_status) || !!extra.semAviso;
  const novo = await sbInsertIfNew("expedicao_pedidos", pedido, "shipment_id");
  return { acao: novo ? "novo" : "atualizado", pedido };
}

// Busca no ML as vendas dos últimos dias e grava o que o webhook não pegou, além de atualizar
// o status dos envios ainda pendentes. Limitado para caber no tempo da função (60 s).
async function sincronizar({ dias = 4, semAviso = true } = {}) {
  const inicio = Date.now();
  const tempoOk = () => Date.now() - inicio < 45000;
  let row = await readTokenRow();
  const desde = new Date(Date.now() - dias * 86400000).toISOString().replace("Z", "-00:00");

  // 1) Pedidos pagos recentes -> envios
  const envios = new Map(); // shipment_id -> { order_ids, vendido_em }
  for (let off = 0; off < 300; off += 50) {
    const r = await mlFetchWithToken(`/orders/search?seller=${SELLER_ID}&order.status=paid&order.date_created.from=${enc(desde)}&sort=date_desc&limit=50&offset=${off}`, row);
    row = r.row;
    if (r.status !== 200) throw new Error(`Busca de pedidos no ML falhou (${r.status}).`);
    for (const o of r.data.results || []) {
      const sid = o.shipping?.id ? String(o.shipping.id) : null;
      if (!sid) continue;
      const e = envios.get(sid) || { order_ids: [], vendido_em: o.date_created };
      e.order_ids.push(String(o.id));
      envios.set(sid, e);
    }
    if (off + 50 >= (r.data.paging?.total || 0)) break;
  }

  const ids = [...envios.keys()];
  const [conhecidos, ignorados] = await Promise.all([
    ids.length ? sbSelect("expedicao_pedidos", `shipment_id=in.(${ids.map(enc).join(",")})&select=shipment_id`) : [],
    ids.length ? sbSelect("expedicao_ignorados", `shipment_id=in.(${ids.map(enc).join(",")})&select=shipment_id`).catch(() => []) : [],
  ]);
  const pular = new Set([...conhecidos, ...ignorados].map((x) => x.shipment_id));
  const novos = ids.filter((id) => !pular.has(id));

  // 2) Pendentes já gravados: atualiza status (pode ter sido impresso, despachado, cancelado)
  const pendentes = await sbSelect("expedicao_pedidos",
    `cancelado=eq.false&ml_status=not.in.(shipped,delivered,not_delivered,cancelled)&despachar_ate=gte.${somaDias(diaSP(), -7)}&select=shipment_id&limit=300`);

  const res = { novos: 0, atualizados: 0, ignorados: 0, erros: 0, cancelados: [], faltou: 0 };
  const fila = [...novos.map((id) => ({ id, extra: { ...envios.get(id), semAviso } })), ...pendentes.map((p) => ({ id: p.shipment_id, extra: {} }))];
  for (let k = 0; k < fila.length; k += 4) {
    if (!tempoOk()) { res.faltou = fila.length - k; break; }
    const lote = fila.slice(k, k + 4);
    const out = await Promise.all(lote.map(({ id, extra }) => processarEnvio(id, extra).catch(() => ({ acao: "erro" }))));
    for (const o of out) {
      if (o.acao === "novo") res.novos++;
      else if (o.acao === "atualizado") res.atualizados++;
      else if (o.acao === "cancelou") { res.atualizados++; res.cancelados.push(o.pedido); }
      else if (o.acao === "ignorado") res.ignorados++;
      else res.erros++;
    }
  }
  await sbUpsert("expedicao_estado", [{ chave: "ultima_sincronizacao", valor: new Date().toISOString() }], "chave").catch(() => {});
  return res;
}

async function ultimaSincronizacao() {
  const r = await sbSelect("expedicao_estado", "chave=eq.ultima_sincronizacao&select=valor").catch(() => []);
  return r[0]?.valor || null;
}

// ---- Consultas -------------------------------------------------------------------------------

const pendente = (p) => !p.cancelado && !FINAIS.has(p.ml_status);

// Pedidos ainda não despachados (de 7 dias atrás em diante) + despachados de hoje.
async function listarAbertos() {
  const hoje = diaSP();
  const rows = await sbSelect("expedicao_pedidos",
    `despachar_ate=gte.${somaDias(hoje, -7)}&select=${COLS}&order=despachar_ate.asc,vendido_em.asc&limit=1000`);
  return rows.filter((p) => pendente(p) || p.despachar_ate >= hoje);
}

// Próxima data de despacho depois de hoje que tem pedido pendente (pula fim de semana sozinho).
function proximoDia(pedidos, hoje = diaSP()) {
  const datas = [...new Set(pedidos.filter((p) => pendente(p) && p.despachar_ate > hoje).map((p) => p.despachar_ate))].sort();
  return datas[0] || somaDias(hoje, 1);
}

// Locais do mapa do estoque por SKU: { SKU: ["Sala 1 · B", ...] }
async function locaisPorSku(skus) {
  const lista = [...new Set(skus.filter(Boolean))];
  if (!lista.length) return {};
  const rows = await sbSelect("estoque_locais", `sku=in.(${lista.map((s) => `"${String(s).replace(/"/g, "")}"`).map(enc).join(",")})&select=sku,sala,local`).catch(() => []);
  const out = {};
  for (const r of rows) {
    const txt = `${String(r.sala).replace("sala", "Sala ")} · ${r.local}`;
    (out[r.sku] = out[r.sku] || []).includes(txt) || out[r.sku].push(txt);
  }
  return out;
}

// Soma por produto, agrupado por marca: a lista de separação.
function agregar(pedidos) {
  const porChave = new Map();
  for (const p of pedidos) {
    for (const i of p.itens || []) {
      const a = porChave.get(i.chave) || { ...i, quantidade: 0, pedidos: 0, separado: 0, envios: [] };
      a.quantidade += i.quantidade || 0;
      a.pedidos += 1;
      if ((p.separados || []).includes(i.chave)) a.separado += i.quantidade || 0;
      a.envios.push({ shipment_id: p.shipment_id, destinatario: p.destinatario, quantidade: i.quantidade, tipo: p.tipo });
      porChave.set(i.chave, a);
    }
  }
  const marcas = new Map();
  for (const a of porChave.values()) {
    const m = a.marca || "Sem marca";
    (marcas.get(m) || marcas.set(m, []).get(m)).push(a);
  }
  return [...marcas.entries()]
    .map(([marca, produtos]) => ({
      marca,
      unidades: produtos.reduce((s, x) => s + x.quantidade, 0),
      produtos: produtos.sort((x, y) => y.quantidade - x.quantidade || x.titulo.localeCompare(y.titulo, "pt-BR")),
    }))
    .sort((x, y) => (x.marca === "Sem marca") - (y.marca === "Sem marca") || x.marca.localeCompare(y.marca, "pt-BR"));
}

const normal = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
function filtrar(pedidos, { tipo, marca, busca } = {}) {
  return pedidos.filter((p) => {
    if (tipo === "flex" && p.logistic_type !== "self_service") return false;
    if (tipo === "agencia" && p.logistic_type === "self_service") return false;
    if (marca && !(p.itens || []).some((i) => normal(i.marca).includes(normal(marca)))) return false;
    if (busca) {
      const q = normal(busca);
      const alvo = normal([p.shipment_id, ...(p.order_ids || []), p.destinatario, p.cidade,
        ...(p.itens || []).flatMap((i) => [i.titulo, i.sku, i.marca, i.variacao, i.item_id])].join(" "));
      if (!q.split(/\s+/).every((t) => alvo.includes(t))) return false;
    }
    return true;
  });
}

function statusEtiqueta(p) {
  if (p.cancelado || p.ml_status === "cancelled") return "cancelado";
  if (FINAIS.has(p.ml_status)) return "despachado";
  if (p.substatus === "printed") return "impressa";
  if (p.ml_status === "ready_to_ship") return "liberada";
  return "aguardando";
}

module.exports = {
  diaSP, somaDias, rotuloDia, horaSP, soData,
  processarEnvio, montarPedido, sincronizar, ultimaSincronizacao,
  listarAbertos, proximoDia, locaisPorSku, agregar, filtrar, pendente, statusEtiqueta,
  COLS, FINAIS,
};
