// api/_ml.js — Núcleo compartilhado: token ML (persistido no Supabase) + chamadas à API do ML.
//
// Por que Supabase e não .env?
// No Vercel o sistema de arquivos é somente-leitura, então não dá pra reescrever o .env
// quando o Mercado Livre rotaciona o refresh_token. Guardamos os tokens numa linha da
// tabela `ml_tokens` no Supabase e atualizamos lá.

const ML_API = "https://api.mercadolibre.com";

const {
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  ML_CLIENT_ID,
  ML_CLIENT_SECRET,
} = process.env;

// ---- Supabase REST helpers (sem SDK, só fetch) ------------------------------

function sbHeaders() {
  return {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    "Content-Type": "application/json",
  };
}

async function sbSelect(table, query = "") {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, {
    headers: sbHeaders(),
  });
  if (!r.ok) throw new Error(`Supabase select ${table}: ${r.status} ${await r.text()}`);
  return r.json();
}

async function sbUpsert(table, rows, onConflict) {
  const q = onConflict ? `?on_conflict=${onConflict}` : "";
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}${q}`, {
    method: "POST",
    headers: { ...sbHeaders(), Prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify(rows),
  });
  if (!r.ok) throw new Error(`Supabase upsert ${table}: ${r.status} ${await r.text()}`);
  return r.json();
}

// Insere só se a linha ainda não existir (por `conflictCol`). Retorna true se inseriu
// agora (era nova) e false se já existia — usado pra dedup de notificação.
async function sbInsertIfNew(table, row, conflictCol) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=${conflictCol}`, {
    method: "POST",
    headers: { ...sbHeaders(), Prefer: "resolution=ignore-duplicates,return=representation" },
    body: JSON.stringify([row]),
  });
  if (!r.ok) throw new Error(`Supabase insert ${table}: ${r.status} ${await r.text()}`);
  const data = await r.json();
  return data.length > 0;
}

async function sbDelete(table, query) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, {
    method: "DELETE",
    headers: { ...sbHeaders(), Prefer: "return=representation" },
  });
  if (!r.ok) throw new Error(`Supabase delete ${table}: ${r.status} ${await r.text()}`);
  return r.json();
}

// Atualiza só as colunas passadas nas linhas que casam com o filtro (não cria linha nova).
async function sbUpdate(table, query, patch) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, {
    method: "PATCH",
    headers: { ...sbHeaders(), Prefer: "return=representation" },
    body: JSON.stringify(patch),
  });
  if (!r.ok) throw new Error(`Supabase update ${table}: ${r.status} ${await r.text()}`);
  return r.json();
}

// Chama uma função SQL (ex.: full_conferir) via PostgREST.
async function sbRpc(fn, args) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: sbHeaders(),
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error(`Supabase rpc ${fn}: ${r.status} ${await r.text()}`);
  return r.json();
}

// ---- Token ML ---------------------------------------------------------------

async function readTokenRow() {
  const rows = await sbSelect("ml_tokens", "id=eq.kaixeiro&select=*");
  if (!rows.length) {
    throw new Error(
      "Nenhum token em ml_tokens. Rode o seed inicial (veja SETUP.md) para gravar o refresh_token."
    );
  }
  return rows[0];
}

async function refreshToken(refresh_token) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: ML_CLIENT_ID,
    client_secret: ML_CLIENT_SECRET,
    refresh_token,
  });
  const r = await fetch(`${ML_API}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!r.ok) throw new Error(`Refresh falhou (${r.status}): ${await r.text()}`);
  const d = await r.json();
  const next = {
    id: "kaixeiro",
    access_token: d.access_token,
    refresh_token: d.refresh_token ?? refresh_token, // ML rotaciona o refresh
    updated_at: new Date().toISOString(),
  };
  await sbUpsert("ml_tokens", [next], "id");
  return next;
}

// Chama a API do ML (GET) com um token já em mãos; se der 401, refaz o refresh 1x e repete.
// Retorna também o `row` (possivelmente renovado) para o chamador reaproveitar.
async function mlFetchWithToken(path, row) {
  let res = await fetch(`${ML_API}${path}`, {
    headers: { Authorization: `Bearer ${row.access_token}` },
  });
  if (res.status === 401) {
    row = await refreshToken(row.refresh_token);
    res = await fetch(`${ML_API}${path}`, {
      headers: { Authorization: `Bearer ${row.access_token}` },
    });
  }
  const data = await res.json().catch(() => null);
  return { status: res.status, data, row };
}

// Mesma coisa, mas pra chamadas POST.
async function mlPostWithToken(path, body, row) {
  const doPost = (token) =>
    fetch(`${ML_API}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  let res = await doPost(row.access_token);
  if (res.status === 401) {
    row = await refreshToken(row.refresh_token);
    res = await doPost(row.access_token);
  }
  const data = await res.json().catch(() => null);
  return { status: res.status, data, row };
}

// Mesma coisa, mas lê o token do Supabase primeiro (uso avulso, fora do getShipment).
async function mlFetch(path) {
  const row = await readTokenRow();
  const { status, data } = await mlFetchWithToken(path, row);
  return { status, data };
}

// Uso avulso (lê o token do Supabase primeiro) pra chamadas POST na API do ML.
async function mlPost(path, body) {
  const row = await readTokenRow();
  const { status, data } = await mlPostWithToken(path, body, row);
  return { status, data };
}

// ---- Normalização de um envio (shipment) para o formato que a tela usa ------

const LOGISTIC_LABELS = {
  self_service: "Flex",
  drop_off: "Agência / Ponto de coleta",
  xd_drop_off: "Agência / Ponto de coleta",
  cross_docking: "Coleta (Cross-docking)",
  fulfillment: "Full",
};

async function getShipment(shipmentId) {
  const row = await readTokenRow();
  const s = await mlFetchWithToken(`/shipments/${shipmentId}`, row);
  if (s.status !== 200 || !s.data) {
    return { ok: false, status: s.status, error: s.data };
  }
  const d = s.data;

  // Itens do envio (produto + quantidade) — reaproveita o token já lido/renovado acima.
  const it = await mlFetchWithToken(`/shipments/${shipmentId}/items`, s.row);
  let items = [];
  if (it.status === 200 && Array.isArray(it.data)) {
    items = it.data.map((x) => ({
      item_id: x.item_id || x.id || x.item?.id || null,
      variation_id: x.variation_id || x.item?.variation_id || null,
      title: x.description || x.item?.title || x.title || `Item ${x.item_id || ""}`,
      quantity: x.quantity ?? 1,
      variation: x.variation_attributes
        ? x.variation_attributes.map((v) => v.value_name).join(" / ")
        : (x.variation_name || null),
    }));
  }

  // Detalhe de cada anúncio distinto do pedido (um GET por item_id): foto, e para a
  // conferência na bancada o EAN/GTIN, o SKU e a etiqueta Full (inventory_id), que é a chave
  // do checklist do anúncio. Com variação, vale o que estiver na variação vendida.
  let tokenRow = it.row || s.row;
  const detalhes = {};
  const uniqueItemIds = [...new Set(items.map((i) => i.item_id).filter(Boolean))];
  for (const itemId of uniqueItemIds) {
    const detail = await mlFetchWithToken(`/items/${itemId}`, tokenRow);
    tokenRow = detail.row;
    if (detail.status === 200 && detail.data) detalhes[itemId] = detail.data;
  }
  const attr = (attrs, id) => (attrs || []).filter((a) => a.id === id);
  const gtinsDe = (attrs) => attr(attrs, "GTIN").flatMap((a) =>
    [...String(a.value_name || "").split(/[,;\s]+/), ...(a.values || []).map((v) => v.name || "")]
  ).filter((v) => /^\d{8,14}$/.test(v));
  // Volumetria do produto: só para o que tem conteúdo (líquido, cera, pasta). Acessório
  // (canhão de snow foam, aplicador, flanela, escova...) não mostra. Abaixo de 1 kg vai em
  // gramas e abaixo de 1 L em ml (Bernardo, 29/11/2026). Não usa peso/capacidade da embalagem
  // (WEIGHT, VOLUME_CAPACITY): em acessório isso é o tamanho do frasco, não o conteúdo.
  const ATTR_VOLUME = ["NET_VOLUME", "UNIT_VOLUME", "NET_WEIGHT"];
  const ACESSORIO = /\b(canh[aã]o|lan[cç]a|espumador|pulverizador|borrifador|aplicador(es)?|flanela|toalha|microfibra|escova|pincel|boina|pad|esponja|luva|balde|frasco|gatilho|vazio|suporte|bico|mangueira|kit de aplicadores)\b/i;
  const formatarVolume = (txt) => {
    const m = String(txt || "").replace(/\s+/g, " ").match(/(\d+(?:[.,]\d+)?)\s?(ml|mililitros?|l|lt|litros?|g|gr|gramas?|kg|quilos?)\b/i);
    if (!m) return null;
    let n = Number(m[1].replace(",", ".")), u = m[2].toLowerCase();
    u = /^(l|lt|litros?)$/.test(u) ? "L" : /^(ml|mililitros?)$/.test(u) ? "ml" : /^(kg|quilos?)$/.test(u) ? "kg" : "g";
    if (u === "kg" && n < 1) { n *= 1000; u = "g"; }
    if (u === "L" && n < 1) { n *= 1000; u = "ml"; }
    const num = Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100).replace(".", ",");
    return `${num} ${u}`;
  };
  const volumeDe = (attrs) => {
    for (const id of ATTR_VOLUME) { const v = formatarVolume(attr(attrs, id)[0]?.value_name); if (v) return v; }
    return null;
  };
  const volumeDoItem = (i, d0, v) => {
    if (ACESSORIO.test(i.title || "")) return null;
    return volumeDe(v?.attributes) || volumeDe(d0.attributes) || formatarVolume(i.variation) || formatarVolume(i.title);
  };
  items = items.map((i) => {
    const d0 = detalhes[i.item_id];
    if (!d0) return { ...i, foto: null, gtins: [], sku: null, inventory_id: null, permalink: null };
    const v = (d0.variations || []).find((x) => String(x.id) === String(i.variation_id)) || null;
    const skuAttr = (attrs) => attr(attrs, "SELLER_SKU")[0]?.value_name || null;
    const foto = d0.pictures?.[0]?.secure_url || (d0.thumbnail || "").replace(/^http:/, "https:") || null;
    return {
      ...i,
      foto,
      gtins: [...new Set([...gtinsDe(v?.attributes), ...gtinsDe(d0.attributes)])],
      sku: skuAttr(v?.attributes) || v?.seller_custom_field || d0.seller_custom_field || skuAttr(d0.attributes),
      inventory_id: v?.inventory_id || d0.inventory_id || null,
      permalink: d0.permalink || null,
      marca: attr(d0.attributes, "BRAND")[0]?.value_name || null,
      volume: volumeDoItem(i, d0, v),
      preco: typeof d0.price === "number" ? d0.price : null,
    };
  });

  // Valor do pedido (aviso de pedido alto na bancada): o declarado no envio; sem ele, o total
  // do pedido (uma chamada a mais, só nesse caso); sem os dois, preço do anúncio x quantidade.
  let valor = typeof d.order_cost === "number" && d.order_cost > 0 ? d.order_cost : null;
  if (valor == null && d.order_id) {
    try {
      const o = await mlFetchWithToken(`/orders/${d.order_id}`, tokenRow);
      if (o.status === 200 && o.data) valor = o.data.total_amount ?? o.data.paid_amount ?? null;
    } catch (e) { /* segue sem o valor */ }
  }
  if (valor == null && items.length && items.every((i) => i.preco != null)) {
    valor = items.reduce((t, i) => t + i.preco * (i.quantity || 1), 0);
  }

  const logistic = d.logistic_type || d.mode;
  const addr = d.receiver_address || {};
  return {
    ok: true,
    shipment_id: String(d.id),
    order_id: d.order_id ? String(d.order_id) : null,
    ml_status: d.status,        // pending, ready_to_ship, shipped, delivered...
    substatus: d.substatus || null,               // "printed" quando a etiqueta já foi impressa 1x
    date_first_printed: d.date_first_printed || null,
    logistic_type: logistic,
    tipo: LOGISTIC_LABELS[logistic] || logistic || "Desconhecido",
    destinatario: addr.receiver_name || null,
    endereco: addr.address_line || null,
    bairro: addr.neighborhood?.name || null,
    complemento: addr.comment || null,
    cidade: addr.city?.name || null,
    valor,
    itens: items,
  };
}

// Dado um order_id, resolve o shipment_id associado (usado pelo webhook de vendas,
// que só recebe o order_id na notificação, não o envio).
async function getOrderShipmentId(orderId) {
  const r = await mlFetch(`/orders/${orderId}`);
  if (r.status !== 200 || !r.data) return null;
  return r.data.shipping?.id ? String(r.data.shipping.id) : null;
}

// Extrai o id do envio do conteúdo cru de um QR de etiqueta ML.
// O QR é um JSON como: {"id":"47501399671","sender_id":...,"hash_code":...}
function parseShipmentIdFromQR(raw) {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    if (j && j.id) return String(j.id);
  } catch (_) {}
  // fallback: primeiro número longo encontrado
  const m = String(raw).match(/\b(\d{9,})\b/);
  return m ? m[1] : null;
}

module.exports = {
  readTokenRow,
  mlFetchWithToken,
  mlFetch,
  mlPost,
  getShipment,
  getOrderShipmentId,
  parseShipmentIdFromQR,
  sbSelect,
  sbUpsert,
  sbInsertIfNew,
  sbDelete,
  sbUpdate,
  sbRpc,
  LOGISTIC_LABELS,
};
