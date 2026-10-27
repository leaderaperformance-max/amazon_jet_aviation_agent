-- Desligamento explícito da IA por conversa, até alguém ligar de novo.
-- Sem isso, tirar a etiqueta atendimento_ia só cala a IA até o resgate automático
-- de 15 min (lib/sla-takeover.ts), que devolve a etiqueta e faz a IA responder —
-- atropelando quem desligou de propósito (caso PAULO RICARDO, 27/10/2026).
-- A linha some quando a etiqueta volta (alguém religou) ou pela nota privada "#ia".
create table if not exists ia_desligada (
  session_id       text primary key,          -- mesma chave da memória (JID do WhatsApp)
  desligada_em     timestamptz not null default now(),
  desligada_por    text,                      -- quem pediu
  motivo           text,
  conversation_id  bigint
);

alter table ia_desligada enable row level security;
