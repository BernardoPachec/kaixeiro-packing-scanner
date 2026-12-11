-- ============================================================
--  Kaixeiro · Aba Pedidos + bot do Telegram (10/12/2026)
--  Rode no SQL Editor do Supabase (uma vez). Seguro rodar de novo.
-- ============================================================

-- Um envio Flex ou Agência por linha. Gravado pelo webhook do ML (a cada venda) e pela
-- sincronização (pega o que o webhook perdeu). despachar_ate = prazo do ML para despachar
-- (estimated_handling_limit): existe antes de o ML liberar a etiqueta.
create table if not exists expedicao_pedidos (
  shipment_id        text primary key,
  order_ids          text[],
  tipo               text,            -- Flex | Agência / Ponto de coleta
  logistic_type      text,            -- self_service | drop_off | xd_drop_off
  despachar_ate      date,
  etiqueta_libera_em timestamptz,     -- quando o ML libera a etiqueta (buffering)
  ml_status          text,            -- pending | ready_to_ship | shipped | cancelled ...
  substatus          text,            -- buffered | ready_to_print | printed ...
  destinatario       text,
  cidade             text,
  itens              jsonb,           -- [{chave, item_id, variation_id, sku, titulo, variacao, quantidade, marca, foto, volume}]
  unidades           integer,
  separados          text[] default '{}',  -- chaves dos produtos já separados neste envio
  separado_por       text,
  separado_em        timestamptz,
  cancelado          boolean default false,
  notificado         boolean default false, -- já avisou no Telegram
  vendido_em         timestamptz,
  criado_em          timestamptz default now(),
  atualizado_em      timestamptz default now()
);
create index if not exists idx_expedicao_despachar on expedicao_pedidos(despachar_ate);
alter table expedicao_pedidos enable row level security;

-- Envios que não são Flex/Agência (Full, coleta): guardados para a sincronização não
-- consultar o ML de novo por eles.
create table if not exists expedicao_ignorados (
  shipment_id text primary key,
  criado_em   timestamptz default now()
);
alter table expedicao_ignorados enable row level security;

-- Pequenos valores de controle (ex.: horário da última sincronização com o ML).
create table if not exists expedicao_estado (
  chave text primary key,
  valor text
);
alter table expedicao_estado enable row level security;
