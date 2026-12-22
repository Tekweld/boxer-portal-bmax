# Documento Técnico — Portal BMax

> Referência técnica para quem for manter ou estender o Portal BMax. Descreve o que o código faz hoje (21/09/2026), não o que deveria fazer. Complementa a Bíblia Mestra e a Política Comercial (regras de negócio, público leigo) — este documento é para desenvolvedores.

## 1. O que é

Portal web para gestão de leads comerciais do programa BMax — o intermediário entre revendas parceiras, representantes comerciais e o RD Station CRM. Três papéis de login: **revenda**, **representante**, **adm**. Também gerencia cashback (crédito comercial que revendas acumulam por venda) e comissão de representantes.

## 2. Arquitetura

| Camada | Tecnologia |
|---|---|
| Backend | Node.js + Express 4, serverless na Vercel (`api/app.js`, maxDuration 60s) |
| ORM | Sequelize + `pg`, Postgres hospedado no Supabase (projeto **boxer-bmax**, `sa-east-1`) |
| Auth | JWT local (bcryptjs), expira em 1 dia. Não usa Supabase Auth. |
| CRM | RD Station CRM **API V1** (`https://crm.rdstation.com/api/v1`, token simples via query `?token=`) |
| Config compartilhada | Supabase **boxer-sistemas** (projeto separado do boxer-bmax!) — tabelas `comercial_*`, lidas via REST (`sbSistemasAnon`/`sbSistemasService`) |
| Email | Resend API (`RESEND_API_KEY`) |
| Frontend | SPA estática: `public/index.html` (markup) + `public/css/style.css` + `public/js/*.js` (sem bundler, sem framework) |
| Deploy | Vercel — **auto-deploy em produção a cada `git push origin main`**, sem etapa de aprovação intermediária |

**Dois bancos Postgres/Supabase diferentes, sem FK entre eles:**
- **`boxer-bmax`** (Postgres via Sequelize) — `Users`, `Revendas`, `RevendaFiliais`, `Representantes`, `Negociacoes`, `AuditLogs`, `RateLimitHits`, `bmax_saldo`, `bmax_transacoes`, `bmax_saques`, `bmax_pci12_tracking`, `bmax_grupos`. Acesso via Sequelize/`DATABASE_URL`.
- **`boxer-sistemas`** (Supabase, REST) — `comercial_revendas_bmax`, `comercial_representantes_bmax`, `comercial_bmax_config`, `comercial_bmax_admins`. Esse projeto é **compartilhado com o BMax Motor** (ver `bmax-motor/DOCUMENTACAO_TECNICA.md`) — é de lá que vem a tabela de comissão (`comercial_bmax_config`, chave `comissao_tabela`) que o Portal lê pra calcular cashback.

**Regra crítica de integridade:** nunca cruzar um registro do Postgres (`boxer-bmax`) com um do Supabase (`boxer-sistemas`) por nome/username — não existe FK real, e nomes de exibição mudam. Sempre por e-mail (ou outra chave estável explícita). Username do Postgres é o e-mail de login desde 11/09/2026 (antes era nome de exibição) — qualquer lookup antigo por nome quebra silenciosamente pra quem já migrou.

## 3. Modelo de dados (boxer-bmax, via Sequelize)

| Tabela | Propósito | Pontos de atenção |
|---|---|---|
| `Users` | Login (id, username=e-mail, password bcrypt, role) | role ENUM: adm/representante/revenda/funcionario |
| `Revendas` | 1:1 com User (PK = `user_id`). name, email, telefone, **grupo**, cnpj (unique), cep, cidade, estado | `grupo` agrupa lojas multi-filial do RD (ex: Luitex Sumaré/Americana/... todas sob grupo "Luitex") via tabela `bmax_grupos` |
| `RevendaFiliais` | Filiais de uma revenda (sede + adicionais) | **Criada manualmente em produção em 21/09/2026** — o `CREATE TABLE` nunca tinha rodado apesar do model/controller existir há tempo; toda criação de revenda nova quebrava com 500 até então. Ver seção 8. |
| `Representantes` | 1:1 com User. email | nome de exibição de verdade fica em `comercial_representantes_bmax` (Supabase), não aqui |
| `Negociacoes` | "Reserva" local de uma negociação nova criada pelo Portal (CNPJ, revenda, representante, `expires_at` = +60 dias) | é o registro do formulário "Nova Negociação", não reflete status do RD depois de criado |
| `AuditLogs` | Log de ações sensíveis (login, reset senha, etc) | escrita via `AuditLog(req, {...})` em `audit.service.js`; degrada graciosamente se a tabela não existir (`isAuditTableAvailable()`) |
| `RateLimitHits` | Rate limiting próprio (não usa lib externa) | `rateLimit.js` |
| `bmax_grupos` | Mapeia nome de loja no RD (`REVENDA/LOJA`) → `grupo` da revenda no Portal + `email_responsavel` | raw SQL via `sequelize.query`, não é model Sequelize |
| `bmax_saldo` | Saldo atual por `(tipo_agente, revenda)` — `revenda` aqui é "nome do agente" (revenda, representante ou vendedor_interno), coluna renomeável só no nome, não na função | `tipo_agente`: `revenda` \| `representante` \| `vendedor_interno` |
| `bmax_transacoes` | Histórico de crédito/débito, com `pci`, `classe_preco`, `comissao_pct` (colunas adicionadas 14/09/2026 — créditos antigos só têm isso embutido em texto livre na `descricao`) | `lead_id` referencia o deal no RD |
| `bmax_saques` | Pedido de saque de cashback (revenda solicita, representante aprova/recusa, gera código de cheque `BMAX-<ano>-<5 dígitos>`) | |
| `bmax_pci12_tracking` | Rastreia troca automática de responsável (48h úteis) enquanto um PCI12 está pendente | `deal_id`, `owner_original_id/nome`, `detectado_em`, `email_24h_enviado_em`, `revertido_em`, `resolvido_em`, `auto_12b_em` |
| `bmax_pci12a_prazo` | Início do prazo de 60 dias corridos do PCI12a (`assumido_em`, `arquivado_em`) | DDL em `scripts/create-pci-prazos-tables.js` |
| `bmax_orcamentos` | Orçamentos anexados à Nova Negociação (token do link fixo, caminho no Storage, `deal_id`, `nota_rd_em`, `revogado_em`, `aberturas`) | ver seção 8b; DDL em `scripts/create-orcamentos.js` |

## 4. Modelo de dados (boxer-sistemas, via REST — compartilhado com o Motor)

| Tabela | Propósito |
|---|---|
| `comercial_revendas_bmax` | Cadastro-mestre de revendas, **importado do ZEN** (`zen_id`, `rep`, lat/lng, `classe` Ouro/Prata/Diamante). Não é 1:1 com login do Portal — é normal ter cadastro sem login (revendas pequenas/inativas) e vice-versa. Editável via Gestão → Revendas (campo `ativo` controla se aparece na listagem por padrão). |
| `comercial_representantes_bmax` | Nome canônico, e-mail, `rd_alias` (reconcilia nome canônico com o nome vivo no picklist do RD, quando divergem), `ativo`, `tem_login` |
| `comercial_bmax_config` | Key-value genérico. Chaves conhecidas: `comissao_tabela` (tabela de comissão do Motor, lida pelo cashback do Portal), `representantes_bmax` (espelho legado que o Motor lê direto), `revenda_rd_snapshot`/`pci12_leads_avisados` (snapshots de controle dos crons do Portal) |
| `comercial_bmax_admins` | Quem tem acesso ao Motor (Supabase Auth, sistema separado do login do Portal) |

**Duas chaves de acesso:** `sbSistemasAnon` (anon key, maioria das leituras/escritas) e `sbSistemasService` (service_role, exigido só por `comercial_revendas_bmax`/`comercial_bmax_config`/`comercial_bmax_cobertura`/`comercial_bmax_vendedores` desde a "Lote 7" de centralização).

**Espelhamento Portal → Motor (lat/lng):** o Motor lê só `comercial_revendas_bmax` e só considera revenda `ativo` **com `lat`/`lng`** no cálculo de raio — sem coordenada a revenda existe no Portal mas "some" do mapa/raio do Motor. Toda escrita nessa tabela deve passar por `geocodeCep(cep, {cidade, estado})` (`src/services/geocode.service.js`: BrasilAPI → Nominatim por cidade/UF). Caminhos que gravam e já geocodificam: `POST/PATCH /admin/revendas-bmax` (Gestão) e criação de usuário revenda (`users.controller.js`). Caso MAQSOLDAS (07/10/2026): o fluxo de criar usuário gravava CEP mas não coordenada. Conferência: `GET /admin/revendas-bmax/espelhamento` (sem coordenada, sem CEP, sem CNPJ) e `POST /admin/revendas-bmax/geocodificar-pendentes` (lote de 15), ambos acionados pelo botão **Verificar Motor** em Gestão → Revendas.

**Upsert via REST — armadilha recorrente:** `Prefer: resolution=merge-duplicates` sozinho não basta, precisa de `?on_conflict=<coluna>` na URL. Pior: um `PATCH` filtrado por chave que não acha nenhuma linha devolve `200 OK` com array vazio — **não lança erro**. Um padrão comum no código antigo era `PATCH(...).catch(() => POST(...))` pra "criar se não existir" — isso nunca funcionava pra registro genuinamente novo, porque o `.catch()` nunca disparava. Já corrigido em `saveSnapshot` (app.js), criação de representante (`admin.routes.js`) e no espelho legado — mas **auditar qualquer upsert novo antes de copiar o padrão antigo de algum lugar não revisado**.

## 5. RD Station CRM V1 — integração

- Todas as escritas do Portal usam **um único token de integração** (`RD_CRM_TOKEN`), não OAuth por usuário — o RD não distingue quem no Portal disparou a chamada.
- Pipeline principal: **Indústria Interno** (`66151c1470449b000d54e914`). Existe também o pipeline **BMax** (`6a2bff35a294cf00226dd600`) — usado só no fechamento final (Vendido/Perdido). **Nunca mover um lead pendente pra esse pipeline por engano**: o dashboard do Portal só busca deals do pipeline Indústria Interno, então mover pra qualquer outro faz o card desaparecer do painel pra sempre, mesmo que o RD continue "correto" por fora. Isso já aconteceu e foi corrigido em 16-17/09/2026.
- **Anotações do RD não funcionam** — nem leitura (`GET /annotations?deal_id=`) nem escrita (`POST /deals/:id/annotations`, `/annotations`, `/deals/:id/notes`, `/notes` — todos 404). O mecanismo real pra "deixar um registro" num deal é **Tarefa** (`createTask()`), que funciona normalmente.
- Campo `REVENDA/LOJA` e `REPRESENTANTE` são picklists estritos (`allow_new:false`) — o RD aceita a chamada mas descarta silenciosamente qualquer valor fora da lista de opções. Por isso o picklist precisa ser sincronizado (`syncRevendasToRD`/`syncRepresentantesToRD`) **antes** de tentar gravar um nome novo em qualquer deal, ou a escrita simplesmente não persiste.
- IDs de custom field principais: `CNPJ=66549f56`, `ESTADO=67407ad5`, `CIDADE=69de7c5f`, `REPRESENTANTE=687562da` (label real tem espaço no fim: `"REPRESENTANTE "`), `REVENDA/LOJA=69a19ce3`, `MÁQUINA=69a1eaa6`, `PERFIL PCI=6a3ae566`, `SEGMENTO DE PRODUTO=6aa346e64ea34c002966dda8` (obrigatório pra aceitar a etapa Negociação — sempre "Máquinas" pra PCI12).

## 6. PCI12 — fluxo de caminho duplo

O caso mais complexo do sistema. PCI12 genérico vira um de dois caminhos quando a revenda/representante/adm escolhe no card:

- **PCI 12a = BOX>REV** — revenda atende o cliente diretamente. Responsável continua André (pseudo-dono fixo `RD_OWNERS["Revenda"]`).
- **PCI 12b = BOX+REV>IND** — Boxer assume a venda. Responsável = `lerPlanilhaResponsavel(cidade,estado)` (lookup em `src/data/ibge_responsaveis.json`, 10.741 municípios) ou o dono original pré-troca se a cidade não for encontrada.

**Nunca inverter esse mapeamento** (já aconteceu uma vez, 10/08/2026). Os dois caminhos **ficam no mesmo pipeline** (Indústria Interno), só mudam de etapa pra "Negociação" — nunca mudam de funil (ver seção 5).

**Troca automática de responsável (regra de 48 horas úteis):** ao detectar um PCI12 pendente (cron `sync-revenda-rep-rd`, 07h/10h/14h/17h de Brasília desde 14/10/2026), o responsável no RD vira André até a revenda escolher o caminho, ou até 48 **horas úteis** sem resposta (**sábado e domingo não contam**, feriados contam — `src/services/prazoUtil.service.js`). Tracking em `bmax_pci12_tracking`. Cron `pci12-followup` roda nos mesmos 4 horários (uma entrada por horário em `vercel.json`) e manda lembrete às 24h úteis + aplica o 12b às 48h úteis. **Escopo intencional:** só entram no tracking os leads que `getLeads("admin","adm")` retorna (pipeline Indústria Interno, criados a partir de 01/05/2026, excluindo Perdido/Excluído) — o mesmo recorte que aparece pro Portal. Não é bug trocar responsável só desses; leads fora desse recorte não são visíveis/acionáveis pela revenda de qualquer forma.

**Prazos automáticos do PCI12 (regra do André, 08/10/2026):**
- **PCI12 pendente → 48 horas úteis (seg-sex, desde 14/10/2026).** Todo PCI12 de revenda real vira responsável André e entra em `bmax_pci12_tracking` (inclusive o que já nasce com o André como dono: `owner_original_id = ''`). Sem escolha em 48h úteis (cron `pci12-followup`, 4x/dia), `aplicarCaminhoVenda(..., {automatico:true})` aplica o **PCI 12b**: etapa Negociação, responsável = dono anterior ao André (ou planilha por região), tarefa "Prazo de 48h expirou". Lead já vendido/perdido só é "resolvido" (a API recusa caminho em lead finalizado). O card continua visível, sem seletor, com o aviso discreto "Prazo de 48h expirou" (`prazo48hExpirou`) e o cashback segue o 12b. `?dry=1` lista sem escrever. Leads antigos: prazo contado da data de criação (`scripts/backfill-pci12-prazos.js`).
- **PCI12a → 60 dias corridos (fim de semana conta; decisão do André 14/10/2026).** Contados desde que a revenda assumiu (`bmax_pci12a_prazo.assumido_em`; leads antigos: data do log `SELECT_CAMINHO_VENDA`, senão hoje). O 12a **continua no funil Indústria**. Vencido sem venda/perda (cron `pci12a-prazo`, 1x/dia 11h UTC), o lead vai pro **funil BMAX, etapa "Prazo Vencido"** (`RD_STAGE_PERDIDO`), confirmado por leitura do deal. Lead vendido/perdido antes nunca é arquivado. Em Prazo Vencido ele sai do painel e **não bloqueia** nova negociação com o mesmo CNPJ (`dealBloqueiaDuplicata`). `?dry=1` lista sem escrever.
- DDL (aditivo, já aplicado em produção): `scripts/create-pci-prazos-tables.js`.
- **Status x etapa (09/10/2026):** nenhum lead com status final no RD (`win` true/false) pode ficar em etapa de andamento. Causa dos 15 casos achados: a revenda escolhia o caminho (12a/12b) num lead JÁ GANHO e `aplicarCaminhoVenda` o puxava de volta pra Negociação (tarefa "Revenda Autorizou"). Prevenção: a API recusa caminho em lead com `win` final e o card (`fechado`) não mostra seletor nem Vendido/Perdido. Garantia: cron diário `status-x-etapa` (`?dry=1` lista) move ganha → Venda Efetivada (Indústria) / Vendido (BMAX) e perdida → Perdidos|Sem Perfil (Indústria) / Prazo Vencido (BMAX); mover etapa preserva `win`, data de fechamento e valor. Auditoria: `node scripts/auditoria_status_x_etapa.js`.
- **Carteira do representante** é sempre pelo nome do RD (alias): `calcularComissoes` canoniza via `nomeCarteiraRepresentante`. Unificação de carteiras duplicadas: `scripts/unificar-carteira-representante.js <de> <para> --aplicar` (transacional, recalcula `saldo_apos`, faz backup em `scripts/backups/`, não versionado).

**Privacidade do contato do cliente:** nome/telefone só aparecem no drawer do card (e no e-mail) quando `pci === "PCI12A"` — regra que não pode ser esquecida, nunca em outro cenário/PCI. Fonte (`getContatoPrincipal(orgId, dealId, deal)`, corrigido 27/10/2026): 1) `deal.contacts` da listagem; 2) `GET /deals/:id/contacts` (o GET `/deals/:id` e o retorno do PUT NÃO trazem contatos); 3) `GET /organizations/:id` → `contacts`. Deals sem organização vinculada (caso "Departamento Compras") só têm contato nas fontes 1/2 — antes só a org era consultada e o contato sumia do drawer e do e-mail. Telefone formatado `(DD) 9XXXX-XXXX`.

## 6b. Escopo do Portal (o que aparece e o que gera cashback)

**Regra-mãe (André, 08/10/2026): só se calcula cashback de card/lead que é visível no Portal.** Por isso o filtro de escopo mora em `getLeads()` (`rd.leads.service.js`), a fonte única de cards, export, `recalcularComissoes`, `creditar-retroativo` e `getRepRevendas`. Sai do Portal (e não gera cashback) o lead cuja "Máquina de interesse" (a) contém o texto **"consum"** ou (b) cita produto conhecido fora da Tabela de Preços BMax (boxer-sistemas, tabela id=2 "Automação") sem citar nenhuma família BMax. Texto vazio/genérico nunca é escondido. As duas listas (famílias BMax / fora da tabela) ficam em `src/services/escopoBmax.service.js` — único lugar a editar. Créditos já lançados antes da regra **não são estornados** automaticamente. Auditoria: `node scripts/auditoria_escopo_bmax.js`.

**Caminho de venda:** lead em Venda Efetivada, Vendido, Entrega Técnica ou Perdido nunca mostra o seletor "Como deseja atender" (`leads.js`) e `aplicarCaminhoVenda` recusa (400) a definição de caminho nessas etapas.

## 6c. Avisos por WhatsApp (canal só de comunicação — EM PREPARAÇÃO, ainda sem envio)

Decisão do André (14/10/2026): o WhatsApp **não executa nada**; só avisa a revenda e manda o link do Portal. Provedor previsto: **Twilio** (mesma conta do PMA, com número novo exclusivo do BMAX; o número ainda está sendo obtido). Já construído, sem enviar nada:
- `telefone.service.js` (`normalizarCelularBR`): só celular BR (DDD + 9 dígitos) vira E.164.
- Coluna `Revendas.whatsapp_aceite_em` (aceite da revenda, exigência da Meta/LGPD) e tabela `bmax_whatsapp_envios` (dedupe: `UNIQUE(user_id,tipo,chave)`), DDL em `scripts/create-whatsapp-tables.js`.
- `PATCH /admin/users/:id/whatsapp` (celular + aceite, validado, com log) e botão **WhatsApp** na tela Usuários.
- `whatsappResumo.service.js` + `GET /admin/whatsapp/previa` + aba **WhatsApp** em Gestão: prévia do que seria enviado hoje.
Regras da prévia: sem nada a comunicar não sai mensagem; só login de revenda ativa, com celular válido e aceite; texto sem nome de cliente nem % de comissão. Avisos: PCI12 pendente (imediato), resumo diário (leads novos, cashback expirando em 30/15/7 dias, saldo disponível nos dias 1 e 15, lead 12a sem resultado aos 15/30/50 dias, incentivo a nova negociação às segundas se 30 dias sem negociação). **Falta**: provedor de envio (Twilio + modelos aprovados pela Meta), cron de envio com dedupe e preencher/validar os celulares (hoje 3 de 63 logins têm celular válido).

## 6d. Migração RD Station → Pipefy (ATIVA em produção desde 23/11/2026)

Decisão: o Portal fala com o **Pipefy** em vez do RD Station CRM, atrás de
`CRM_PROVIDER` (`pipefy` em produção desde 23/11/2026; `rd` continua sendo o
caminho de código original, religável a qualquer momento sem novo deploy,
se precisar reverter — já foi usado como mitigação de incidente uma vez,
ver abaixo). Guia completo (API, autenticação, limites, exemplos):
`guia_bmax_pipefy.md` (raiz do repo, **não versionado** — `.gitignore`, tem
e-mail de funcionário). Pendências e decisões em aberto:
`PIPEFY_PENDENCIAS.md`.

**Incidente de ativação e cache obrigatório (19-23/11/2026):** a primeira
tentativa de ligar a flag resultou em "0 leads" sem erro visível — causa:
leitura completa de cache frio do pipe principal (CRM BOXER SOLDAS, 7.640+
cards) levava ~94-139s, excedendo `maxDuration: 60` da Vercel (função morta
antes de responder). Resolvido persistindo o cache no banco
(`bmax_pipefy_cache_cards`/`bmax_pipefy_cache_estado`,
`scripts/create-pipefy-cache-tables.js`) e pré-aquecendo-o uma vez, local,
sem limite de tempo (`scripts/pre-aquecer-cache-pipefy.js`, chama
`fetchAllCardsConsultaLeadPipefy()` pros 4 pipes ativos) — a partir daí, a
Vercel sempre encontra o cache já quente e só faz leituras incrementais.
Esse pré-aquecimento **precisa ser repetido manualmente** se o cache do
banco for perdido (nova instância de banco, reset manual) — sem automação
hoje. Detalhes completos em `PIPEFY_PENDENCIAS.md`.

- **Variáveis:** `CRM_PROVIDER` (`rd`|`pipefy`), `PIPEFY_TOKEN` (conta de
  serviço), `PIPEFY_MAPA_JSON` (IDs de pipes/fases/campos/databases, num
  JSON só — gerado por `node scripts/gerar-pipefy-mapa-env.js` a partir de
  um `mapa_pipefy.json` local; em produção é a única fonte, já que o
  arquivo não versiona), `PIPEFY_CACHE_MIN` (padrão 30), `PIPEFY_PIPES_PORTAL`
  (padrão `INDÚSTRIA - INTERNO` — quais pipes alimentam `getLeads`; é o
  único funil que o painel RD lê hoje, `fetchAllDealsFromRD`/
  `RD_PIPELINE_INDUSTRIA`).
- **Escopo migrado** (funciona com a flag ligada): listar leads, criar
  negociação (em `INDÚSTRIA - INTERNO` ou `BMAX`, mesma regra de funil do
  RD), gravar etapa/campos/valor/responsável, checar duplicata por CNPJ (nos
  2 pipes onde a criação pode cair), tarefa/nota (viram comentário no
  card), `getDealById` (com resolução de ID do RD ↔ card do Pipefy),
  renomear/reatribuir representante e revenda (`findCardsByFieldValue` +
  `updatePhaseField` + `updateFieldEmVariosCards`, pipes BMAX e, pras de
  revenda, também `REVENDA - INTERNO`).
- **Tradução card→deal:** `pipefyLeads.service.js` (`cardParaDealFake`)
  traduz cada card do Pipefy pro mesmo formato de objeto que
  `getCustomField`/`mapDealToCard`/cálculo de cashback já leem — nenhuma
  dessas funções precisa saber que existe Pipefy. Nome da fase → etapa do
  RD e `win` vêm de uma tabela explícita por pipe
  (`PIPEFY_FASE_PARA_ETAPA_RD`, `pipefyConstants.js`), confirmada direto no
  código pros pipes `BMAX` e `INDÚSTRIA - INTERNO` (ver comentário lá); pipe
  adicionado via `PIPEFY_PIPES_PORTAL` sem entrada nessa tabela fica com
  `deal_stage.id = null` (avisado em log, não quebra).
- **Cache e limite de chamadas:** Pipefy Enterprise tem **10 mil
  chamadas/mês pra empresa inteira** (compartilhado com migração e
  integração n8n). Com o painel lendo `INDÚSTRIA - INTERNO` (~850 cards),
  uma releitura completa a cada `PIPEFY_CACHE_MIN` estouraria o limite
  sozinha — por isso o cache por pipe (`pipefyLeads.service.js`) só faz
  **leitura completa** no primeiro uso e 1x/dia; entre uma e outra, faz
  **leitura incremental** (`allCardsAtualizadosDesde`, filtro
  `updated_at gt <referência>` — **testado e confirmado na conta real,
  20/10/2026**; cai pra completa sozinha se falhar mesmo assim). A
  referência é o maior `updated_at` já visto no cache (não o relógio local,
  pra não perder alterações por diferença de fuso/relógio com o Pipefy).
  Gravação do próprio BMAX atualiza só o card alterado
  (`atualizarCardNoCache`), sem forçar releitura do pipe inteiro. A checagem
  de duplicidade por CNPJ, quando não acha no cache, força uma releitura
  INCREMENTAL (não completa — 23/10/2026, 2º adendo) antes de concluir que
  não há duplicata. `pipefyFetch` conta chamadas por dia em log
  (`logger.debug`, só a 1ª do dia e a cada 50 sobem pra `info`) — o limite
  real precisa ser acompanhado no painel do Pipefy. O cache também persiste
  em `bmax_pipefy_cache_cards`/`bmax_pipefy_cache_estado` (DDL:
  `scripts/create-pipefy-cache-tables.js`, 2º adendo): uma instância nova da
  Vercel carrega do banco antes de chamar o Pipefy, em vez de sempre começar
  com leitura completa — best-effort, nunca derruba o painel se o banco
  falhar. Gravação em lotes de 100 cards por consulta (3º adendo,
  23/10/2026 — uma consulta por card arriscava estourar o tempo-limite da
  função na Vercel numa leitura completa de ~850 cards). Uma leitura
  completa de RESERVA (quando a incremental falha) substitui a lista em
  cache, não soma a ela, e um card apagado some tanto da memória quanto do
  banco (mesmo adendo).
- **`bmax_rd_pipefy_map`** (DDL: `scripts/create-rd-pipefy-map-table.js`):
  correspondência `rd_deal_id ↔ pipefy_card_id`, usada por `resolverCardId`
  (que busca em todos os pipes do painel + BMAX, não só BMAX — 2º adendo) e
  `getDealById` (traduz pela tabela do pipe DO CARD, não sempre BMAX) —
  importada em massa depois da carga real via
  `scripts/importar-mapa-rd-pipefy.js <csv>`, ou preenchida sob demanda (1
  busca por negociação, `findCardByRdId`).
- **Bloqueado de propósito:** toda escrita no RD ainda não migrada (sync de
  picklist revenda/representante — `syncRevendasToRD`/
  `syncRepresentantesToRD` —, `createOrg`) lança erro explícito com a flag
  ligada, em vez de gravar em silêncio — ver `exigirProviderRd`
  (`rd.leads.service.js`) e a tabela completa em `PIPEFY_PENDENCIAS.md`.
- **Transferência BOX+REV>IND entre pipes** (Tarefa B1, 3º adendo, decisão
  tomada 26/10/2026): o caminho de venda "BOX+REV>IND" (`aplicarCaminhoVenda`,
  `caminhoVenda.service.js`) pede a etapa "Negociação" pra um card do
  BMAX — que não existe nesse pipe (só no INDÚSTRIA - INTERNO, "NEGOCIAÇÃO").
  Como o Pipefy não move card entre pipes, `updateLeadPipefy`
  (`transferirCardParaIndustria`, `pipefyLeads.service.js`) cria um card NOVO
  lá (copiando os campos comuns, PCI sempre preenchido, valor/data
  convertidos do formato BR do Pipefy), comenta a ligação nos dois cards,
  copia o responsável, move o de origem pra uma fase final própria do BMAX
  ("Transferido para a Indústria", fora do painel e da checagem de
  duplicidade) e grava a ligação em `bmax_pipefy_transferencias` (DDL:
  `scripts/create-pipefy-transferencias-table.js`). `resolverCardId` segue
  essa ligação (até o card vivo, em cadeia se precisar) depois de resolver um
  ID do RD — tabelas do BMAX que guardam o ID antigo continuam funcionando
  sem migração. Falha na criação do card novo aborta tudo (erro sobe); falha
  nas etapas seguintes só loga com os dois IDs, pra correção à mão.
- **Script de conferência** (`scripts/conferir-pipefy.js <id-do-card>`, 3º
  adendo): só leitura (1 chamada), imprime pipe/fase, o valor BRUTO das
  datas/valores que o Pipefy devolve e o resultado de
  `paraDataIso`/`parseValorMonetario`/`cardParaDealFake` — pra confirmar o
  formato real num card migrado antes da virada.
- **Confirmado na conta real em 26/10/2026** (3º adendo, seção 3): campos de
  data voltam como `DD/MM/AAAA` (ex.: `12/05/2026`) e os de moeda em formato
  BR (ex.: `1.234,56`), mesmo quando gravados como `2026-05-12`/`1234.56` —
  `paraDataIso`/`parseValorMonetario` já cobrem isso; troca de responsável
  (`updateCardAssignees`, `updateCard` com `assignee_ids`) funciona;
  `updatePhaseField` com `options` **substitui a lista inteira** de opções do
  campo (mandar a lista completa — antigas + nova — mantém todas e não muda
  o campo de obrigatório↔opcional; as 3 rotinas de renomear já fazem isso);
  `findCards` aceita a paginação (`first`/`after`) normalmente. Também
  confirmado (correção na transferência BOX+REV>IND, mesma data): um campo
  de CONEXÃO (ex.: "Contato", "Empresa") devolve em `value` os TÍTULOS dos
  registros ligados, não os IDs — os IDs de verdade vêm de
  `array_value`/`connectedRepoItems[].id` (ver `getCard`, `pipefy.service.js`).
- **Em produção desde 23-24/11/2026**: `PIPEFY_MAPA_JSON`/token de serviço,
  tabelas do cache (`scripts/create-pipefy-cache-tables.js`, já
  pré-aquecidas), `bmax_rd_pipefy_map`/`bmax_pipefy_transferencias`
  (`scripts/create-rd-pipefy-map-table.js`/
  `scripts/create-pipefy-transferencias-table.js`) e `CRM_PROVIDER=pipefy`
  ativo. Sincronismo de revenda/representante e Consulta de Lead do Motor
  também migrados (Fases 6 e 7, 19/11/2026 — ver "Migrada" em
  `PIPEFY_PENDENCIAS.md`). Campos "Data de fechamento no RD"/"Motivo de
  perda" já existem no mapa; `closed_at` já é lido a partir do primeiro
  (23/11/2026 — ver "Corte de data" em `PIPEFY_PENDENCIAS.md`); "Motivo de
  perda" ainda sem nenhum consumidor no código. **Ainda em aberto**
  (registrado em `PIPEFY_PENDENCIAS.md`): estender as 3 rotinas de renomear
  pro CRM BOXER SOLDAS.

## 7. Cashback e comissão

- **Cálculo:** PCI + classe de preço + tipo de agente → percentual em `comercial_bmax_config` (chave `comissao_tabela`, mesma fonte do Motor; linhas `{pci, agente, valores[classe 1..6]}`, agentes `Revenda`, `Rep`, `RepExcecao`, `VI/VT`) → multiplica pelo `amount_total` do deal. O robô considera deals em Venda Efetivada, Vendido ou Entrega Técnica com valor > 0. **A revenda só recebe nos PCI 6, 9, 12b, 13, 14 e 15** (`REVENDA_RECEBE_COMISSAO`, `visibilidadePci.service.js`); PCI12A, PCI16 e PCI X nunca geram comissão (`PCI_SEM_COMISSAO`). Para a revenda o percentual varia por classe só nos PCI 13/14/15; o Vendedor Interno/Técnico varia por classe em todos os PCIs com comissão. Não existe campo `por_classe`: a própria matriz guarda o valor de cada classe. Falta PCI ou Classe de Preço = não credita (`faltando`). *(Revisado contra o código em 25/11/2026.)*
- **Três tipos de agente creditado por venda:** `revenda`, `representante`, `vendedor_interno` — cada um com seu próprio saldo em `bmax_saldo`/`bmax_transacoes` (`tipo_agente`). A carteira é sempre pelo nome único (`nomeUnico`): loja de grupo credita na carteira do grupo.
- **Cron `recalcular-comissoes`** (4x/dia): reconcilia o saldo real contra o que a regra de comissão diz que deveria estar creditado agora, pra toda venda efetivada — idempotente, só lança a diferença; a rotina aceita `{ dryRun: true }` (simulação). Endpoints manuais (admin): `POST /api/cashback/recalcular` e `POST /api/cashback/creditar-retroativo`.
- **"Sem Revenda" nunca recebe crédito de revenda** (fix 21/09/2026) — é um valor legítimo pra dado (venda direta, sem parceira), mas não é uma conta que existe pra receber comissão. Constante `REVENDA_SEM_CREDITO` (`constants.js`) usada nos pontos de crédito/agregação — nunca na validação de dado, onde "Sem Revenda" continua opção normal.
- **O card nunca mostra estimativa (regra do André, 25/11/2026).** Revenda, admin e representante veem no card só o que já foi creditado no razão (`creditosMap` para a revenda, `creditosRepMap` para o representante). Venda concluída e ainda não creditada mostra "a creditar" (`cashbackPendente`); falta PCI/Classe mostra dados pendentes (`cashbackFaltando`). O "Cashback Total" do admin é o saldo do razão, igual ao extrato e à tela da revenda (fonte única, ver "Coerência de números" no Registro de 23–25/11). O saldo real do representante existe (`tipo_agente='representante'`, alimentado pelo mesmo robô) e aparece no Extrato de Comissões do admin; *não reconferido em 25/11 se alguma tela do próprio representante mostra o saldo dele.*
- **Créditos da revenda expiram em 180 dias**; comissão de representante e vendedor interno não expira. Cheques (saque aprovado) valem 30 dias. Cron `expirar-cashback` diário processa expirados e avisa 30/15 dias antes (só créditos de revenda).
- **A proteção contra crédito duplicado está no robô, não em `creditarCashback`:** `recalcularComissoes` soma, por lead+agente, os créditos já lançados sob o id do Pipefy E sob o `rd_deal_id` e só lança a diferença (a falta dessa regra gerou os R$ 114.616,97 duplicados de 24/11). `creditarCashback` em si continua sem dedup: quem o chamar direto pode duplicar.

## 8. Bugs de infraestrutura já encontrados e corrigidos (histórico útil pra não repetir)

- **Tabela `RevendaFiliais` nunca existia** em produção (21/09/2026) — bloqueava a criação de qualquer revenda nova (não só filiais), porque toda revenda nova cria uma "filial principal" dentro da mesma transação Sequelize. Se aparecer `relation "X" does not exist` em produção, checar se a tabela foi realmente criada — não existe pipeline de migration automática nesse projeto (sem sequelize-cli, sem pasta `migrations/`); tabelas novas em `src/models/` precisam de `CREATE TABLE` manual em produção.
- **`public/js/*.js` são referenciados com `?v=N`** em `index.html` — editar o JS sem subir o `N` faz o navegador continuar servindo a versão cacheada antiga, mesmo com o arquivo novo já publicado (já causou "corrigi mas não aparece" 2x). Sempre bumpar no mesmo commit.
- **`git push origin main` dispara deploy automático em produção** (integração GitHub↔Vercel) — não existe "só commitar local com segurança"; qualquer push posterior leva junto todo commit ainda não enviado, mesmo commits que não deveriam ir ao ar ainda.
- **Filtro de revenda multi-loja no frontend** (`leads.js`) chegou a refiltrar `API_LEADS` por igualdade exata de nome, duplicando (mal) o que o backend já faz certo via `bmax_grupos` — só "funcionava" pra Luitex por um hack de substring hardcoded. Removido; o backend já entrega a lista certa pro papel `revenda`, o front não deveria refiltrar de novo.
- **Cache do Pipefy no banco e a leitura completa de ~139 s (25/11/2026)** — a leitura completa do pipe CRM BOXER SOLDAS (~7.700 cards) leva ~139 s e a Vercel mata a função em 60 s. Quando a consulta ao Pipefy ganhou o campo de etiquetas e o painel passou a filtrar por "RD: Indústria", o cache antigo não tinha etiquetas e o painel ficou com 0 leads por horas, sem erro visível. Regra: ao mudar a consulta (`CAMPOS_CARD_LISTAGEM`) ou filtrar por campo novo, refazer o cache (`bmax_pipefy_cache_cards`/`bmax_pipefy_cache_estado`) localmente com o token de administrador, ANTES de publicar, e depois fazer um deploy para reiniciar as instâncias. Detalhe no `.claude/memory/feedback_bmax_cache_pipefy_preaquecer.md`.
- **E-mails de "Nova Negociação"** (`negociacao.service.js`) ainda usam `getRepresentativeEmailByName()` puro, sem o fallback `rdToEmail` que foi adicionado em 17/09/2026 pros e-mails de caminho PCI12 — mesma classe de bug (username hoje é e-mail, não nome) pode estar afetando esse fluxo também; não verificado/corrigido ainda.

## 8b. Orçamentos anexados à Nova Negociação (14/10/2026)

De 1 a 3 arquivos por negociação (PDF, PNG/JPG, Word, Excel; 10 MB cada), campo "Orçamento" do formulário — **obrigatório para todos os perfis** (adm, representante, revenda; regra imposta em `createNegociacao`, no servidor, além da tela). **Não usa a API v2 do RD** (anexo na aba "Arquivos" só existe na v2, que exige OAuth com refresh token rotativo — por isso o Portal saiu da v2): o card recebe UMA nota (`POST /activities`, texto sem acento) com links fixos do Portal.

| Peça | Detalhe |
|---|---|
| Tabela `bmax_orcamentos` (Postgres boxer-bmax) | `token` (192 bits, UNIQUE), `user_id`, `nome_arquivo`, `caminho`, `status` (`pendente`→`anexado`), `negociacao_id`, `deal_id`, `nota_rd_em`, `revogado_em`, `aberturas`. DDL: `scripts/create-orcamentos.js` (também cria o bucket) |
| Bucket `bmax-orcamentos` (Storage do Supabase boxer-sistemas) | privado, 10 MB; upload direto do navegador por URL assinada (`POST /api/negociacoes/orcamento-upload-url`) — não passa pelo limite de 4,5 MB da Vercel |
| Link fixo `GET /api/orcamento/:token` | **sem login** (quem abre é o time Boxer no RD), nunca expira, revogável (`revogado_em`), conta aberturas; redireciona para URL temporária (10 min) do Storage; rate limit 60/15 min por IP |
| Falha na nota | negociação não falha: arquivo fica vinculado e o cron `sync-revenda-rep-rd` reenvia (`reenviarNotasPendentes`) |
| Limpeza | uploads `pendente` com mais de 3 dias são apagados de forma preguiçosa ao emitir novo upload (sem cron novo) |

Código: `src/services/orcamento.service.js`; `createNote` em `rd.leads.service.js`; CSP `connectSrc` libera o domínio do Supabase em `src/app.js`.

## 9. Crons (Vercel, `vercel.json`)

| Rota | Horário (UTC) | Faz |
|---|---|---|
| `/api/cron/expirar-cashback` | 10:00 (1x/dia) | Processa créditos/cheques expirados, avisa 30/15 dias antes |
| `/api/cron/sync-revenda-rep-rd` | 10:00, 13:00, 17:00, 20:00 (= 07h, 10h, 14h, 17h Brasília, desde 14/10/2026) | Sincroniza picklists RD, detecta PCI12 novo (troca responsável p/ André, avisa + inicia tracking 48h úteis); varre leads em aberto com revenda sem login e avisa o admin (1x por lead); reenvia notas de orçamento pendentes |
| `/api/cron/sync-consulta-lead` | 12:00, 17:00, 21:00 | Pré-computa índice de "Consulta de Lead" (evita timeout de 60s calculando na hora) |
| `/api/cron/recalcular-comissoes` | 12:00, 15:00, 18:00, 21:00 | Reconcilia saldo real vs regra de comissão atual |
| `/api/cron/pci12-followup` | 10:00, 13:00, 17:00, 20:00 (= 07h, 10h, 14h, 17h Brasília, desde 14/10/2026) | Lembrete 24h úteis + 12b automático 48h úteis dos PCI12 pendentes — NÃO conta prazo de card cuja revenda não tem login (zera o relógio) |
| `/api/cron/auditor?rodada=manha` | 09:00 (= 06h Brasília, desde 25/11/2026) | Auditor diário: roda as checagens, grava achados e avisa o André por e-mail só quando há achado novo. NUNCA corrige nada (ver seção "Auditor diário") |
| `/api/cron/auditor?rodada=tarde` | 16:00 (= 13h Brasília, desde 25/11/2026) | Segunda rodada do auditor diário |
| `/api/cron/cheques-zen` | 08:30 e 15:30 (= 05:30 e 12:30 Brasília, desde 27/11/2026) | Varre os pedidos novos do ZEN, acha os que citam código de cheque de cashback e guarda (incremental e retomável) |
| `/api/cron/despachante` | a cada 10 min (`*/10 * * * *`, desde 27/11/2026) | Rede de segurança: roda a rodada de qualquer robô que ficou sem sucesso depois do horário (ver "Despachante dos robôs") |

**Prazos sem fim de semana (14/10/2026):** os prazos de 24h/48h do PCI12 pendente contam só segunda a sexta (horário de Brasília), via `src/services/prazoUtil.service.js` (`horasUteisEntre`). Sábado e domingo não contam; **feriados não são descontados**. O prazo de 60 dias do PCI12a **continua em dias corridos**. `detectado_em`/`assumido_em` são `timestamp without time zone` gravados em UTC pelo `now()` do Postgres e lidos em UTC pela Vercel — ao rodar scripts locais em UTC-3 o valor lido aparece 3h adiantado (só leitura local; use `TZ=UTC`).

Todas autenticadas via header `Authorization: Bearer <CRON_SECRET>`. Vercel Hobby só permite 1 `schedule` por entrada rodando 1x/dia — múltiplos horários no mesmo cron = múltiplas entradas em `vercel.json`, não uma única com "várias vezes ao dia". **O horário no Hobby é impreciso:** o cron dispara em qualquer momento dentro da hora programada (observado: 11:00 UTC rodando às 11:57) e, em 25/11/2026, algumas chamadas das 11h-13h UTC não aconteceram. Por isso o auditor trata rodada ausente como achado. **Em 26/11/2026 a Vercel pulou também a rodada da manhã do auditor e quase todos os robôs entre 21:30 UTC de 25/11 e 12:28 UTC de 26/11, e o plano foi mudado para Pro** (cron no minuto agendado; `maxDuration` pode subir até 300 s). Falta confirmar a pontualidade dos crons depois da troca; se os crons registrados continuarem atrasados, um deploy (mesmo vazio) registra tudo de novo. Para ver o que a Vercel registrou: `MSYS_NO_PATHCONV=1 vercel api "/v9/projects/boxer-portal-bmax" --raw --scope boxer-soldas1` (campo `crons`).

## 10. Papel no ecossistema BMax

- **RD Station CRM V1** — fonte de verdade dos deals/leads.
- **BMax Motor** (`bmax-motor`, ver `DOCUMENTACAO_TECNICA.md` de lá) — classifica leads nos 16 PCIs, calcula a tabela de comissão que o Portal lê via `comercial_bmax_config`. Compartilha o Supabase `boxer-sistemas` com o Portal, mas é um app separado (Supabase Auth, hospedagem própria).
- **Política Comercial / Bíblia Mestra** — definem as regras de negócio que o código aqui implementa.

## 11. Nova Negociação: PCI, roteamento e travas (27–28/10/2026)

**Nova Negociação da revenda: PCI por produto + quem atende (28/10/2026, caso MAQSOLDAS):** lead TRAZIDO PELA REVENDA tem PCI fixo pela regra do projeto, pelo produto escolhido (`PCI_POR_SEGMENTO` em `constants.js`: Máquinas=PCI 15, Laser=PCI 14, Robô=PCI 13) e esse PCI nunca vira 12a/12b (12a/12b é só lead enviado PELA Boxer à revenda, fluxo "Como deseja atender este lead?"). O formulário pede 3 coisas: **Produto** (grava também o campo SEGMENTO DE PRODUTO no RD), **Caminho de Venda** (BOX>REV revenda vende / BOX+REV>IND Boxer vende e paga comissão) e, quando a Boxer vende, **Quem atende o cliente?** (revenda | vendedor Boxer). Roteamento (`encaminharLeadDaRevenda` em `caminhoVenda.service.js`): atende = revenda → o card fica no funil BMAX (etapa Assumido, dono "Revenda"), NÃO vai para vendedor Boxer, tarefa "Revenda conduz o atendimento"; atende = Boxer → vai para Negociação (Indústria) com o vendedor da região (planilha; confere ANTES de criar o card) e tarefa "Revenda Autorizou". O caminho só decide o destino, nunca o PCI. O representante da revenda é preenchido automaticamente pelo cadastro (`resolverRepresentanteDaRevenda`, nome do RD via alias). Playbook da revenda atualizado (2 páginas). **Representante/Admin (mesmo dia):** o campo "Funil" foi REMOVIDO do formulário e substituído pelas mesmas perguntas (produto, caminho, quem atende), com os mesmos caminhos: revenda atende → card no BMAX com dono "Revenda" (Responsável não é pedido); Boxer atende → vai para Negociação (Indústria) com o Responsável escolhido no formulário. O PCI continua escolhido à mão; 13/14/15 travam o produto (Robô/Laser/Máquinas) e o servidor recusa PCI × produto divergentes. Exceção: PCI 12/12a/12b (lead enviado pela Boxer à revenda) não faz as perguntas e nasce no funil Indústria Interno, seguindo o fluxo do PCI12 (a revenda decide depois). O funil é decidido só no servidor (`createNegociacao`), nunca pelo navegador.

**Contato do cliente obrigatório (30/10/2026):** os cards criados por Nova Negociação nasciam SEM contato no RD (o `createLead` só criava organização + deal e o formulário não pedia nada). Agora, para revenda, representante e admin, o formulário exige **Nome do Contato** e **Telefone com DDD** (10–11 números; E-mail opcional, validado se preenchido). `validarContatoLead` roda no servidor ANTES de criar o card; após o deal, `criarContatoDoLead` faz `POST /contacts` com `deal_ids` (padrão do GVX; fallback `POST /deals/:id/contacts`) — o contato aparece no painel "Contatos" do card e é lido por `getContatoPrincipal`. Se o RD recusar o contato, o card é mantido, os dados vão numa nota (sem acento) e a resposta traz `avisos`. Não há coluna nova no Postgres (o RD é a fonte). Cards antigos não foram corrigidos (decisão do André: só os próximos). Teste: `scripts/teste-contato-lead-30-10-2026.js` (card testeSC, contato de teste ficou lá).

**Trava de duplicidade na Nova Negociação (28/10/2026, caso CARTHOMS):** o mesmo cliente entrou 2x (BMAX por Victor em 13/10 com CNPJ válido; Indústria por Luitex em 14/10 com CNPJ digitado errado, dígitos trocados) porque a trava só comparava o CNPJ como texto exato. Agora, em todos os perfis: (1) `cnpjValido` (dígito verificador) no navegador e no servidor — CNPJ inválido é recusado; (2) `getLeadDuplicadoPorNome`: lead ativo (qualquer funil) com o mesmo nome (ignorando espaço/pontuação, ≥8 caracteres) NA MESMA CIDADE bloqueia o cadastro com a indicação do lead existente. A varredura de 28/10 achou, fora testes, 4 pares de cards com o mesmo CNPJ (Tecnoservice, Gascat, Asmontec/Departamento Compras, Volt Energia) criados antes dessa trava e CNPJs inválidos (Mecalor truncado) — limpeza manual pendente.

**Filiais (mesma empresa) — Portal e Motor (28/10/2026):** `analisarUnidadesDaEmpresa` lista leads ativos com a mesma raiz de CNPJ (8 dígitos) e CNPJ diferente, marcando `mesmaCidade`. Nova Negociação: unidade na mesma cidade NÃO bloqueia (filiais são legítimas), mas grava nota ATENCAO no card e a resposta da criação traz `avisos` (o formulário mostra aviso de 12s). Motor: a consulta por CNPJ devolve `cnpjInvalido`, `unidades` e `cidadeConsultada` (BrasilAPI, 3s, opcional) e o Motor destaca unidade na mesma cidade (ver DOCUMENTACAO_TECNICA do Motor). Filiais em outras cidades aparecem só como informação.

**Decisão do André (28/10/2026) sobre CNPJ repetido:** continua valendo o conceito atual — o Portal BLOQUEIA CNPJ repetido (e CNPJ inválido, e nome igual na mesma cidade). A ideia de "dono do cliente com várias negociações" ficou só como melhoria futura.

**Portal não mostra cards em etapa perdido/excluído:** `getLeads()` exclui `RD_STAGE_EXCLUIDO` (Indústria "PERDIDOS | SEM PERFIL") e `RD_STAGE_PERDIDO` (BMAX, hoje "Prazo Vencido") para todos os perfis. Fechar um duplicado = mover para essas etapas (a API não marca a etiqueta "Perdida" — `win` — e o cron `status-x-etapa` só corrige o sentido ganha/perdida → etapa).

## 12. Revendas, logins e nomes únicos (27–28/10/2026)

**Revenda + login juntos e nome único (28/10/2026):** em Gestão → Revendas BMax → Nova Revenda, a caixa "Criar também o login" (marcada por padrão) cria no mesmo passo: cadastro (`comercial_revendas_bmax`, com `nome_rd` sempre preenchido), login (`Users` role revenda, usuário = e-mail em minúsculas, senha inicial = parte antes do @), `Revendas` (name = nome no RD) + filial principal, vínculo `user_id` no cadastro, acesso ao Motor (Supabase Auth) e sincronização do picklist REVENDA/LOJA do RD (`services/revendaLogin.service.js`, `POST /admin/revendas-bmax` com `criar_login`). Valida tudo antes de gravar (e-mail, CNPJ 14 dígitos, CEP 8, cidade/UF, e-mail e CNPJ ainda sem login). Credenciais por e-mail só se marcado. **Nome no RD único:** POST/PATCH recusam nome (nome_rd, senão nome) já usado por outra revenda ATIVA. Limitação conhecida: `Revendas.cnpj` é UNIQUE no Postgres, então um 2º login para a mesma revenda ainda não é possível (modelo de revenda com código único, em planejamento). `GET /admin/revendas-rd?simples=1` devolve só a lista do RD (o modal Editar Revenda não varre mais todos os leads).

**Lead com revenda sem login (28/10/2026, caso Heitor/Suprimig):** `revendaVinculo.service.js` decide se um nome de REVENDA/LOJA do RD é "vinculado" (algum login do Portal o enxerga via `Revendas.name` ou `bmax_grupos`). (1) `pci12-followup`: se o nome do card não tem login, o prazo de 24h/48h NÃO conta (`detectado_em` é zerado a cada rodada) e o card sai em `resultado.semVinculo`; (2) `sync-revenda-rep-rd`: varre leads em aberto sem login e envia e-mail 1x por lead ao admin (`EMAIL_FALLBACK` ou André; snapshot `leads_sem_login_avisados`); (3) painel admin: alerta "Revenda sem login" (`revendaSemLogin` em cada card; `leads.js`) e o alerta "Sem revenda" agora inclui o valor literal "Sem Revenda". Causa raiz: o RD tem nomes duplicados da mesma revenda (nome do ZEN × nome curto); a consolidação de nomes (planilha de agrupamento) elimina a duplicidade.

**Nome do representante no RD:** o REPRESENTANTE tem dois nomes para o mesmo representante (Victor: "Victor Lantyer" = 212 cards e "Victor VLM" = 175, em 28/10). Os dois aparecem no painel dele (`loginToNomes`), mas carteira/relatórios por nome ficam divididos — consolidar em um nome. Hoje `resolverRepresentanteDaRevenda` grava o ALIAS do cadastro (`rd_alias`).

**Modelo em planejamento (revenda com código único):** revenda/grupo com código único juntando lojas (CNPJs), logins e representantes ligados pelo código — ver `project_bmax_modelo_revenda_grupo` na memória e as planilhas `Documentação/Proposta_agrupamento_revendas*.xlsx`. Ordem: consolidar nomes → login por código (resolve o UNIQUE de `Revendas.cnpj`) → representante com múltipla escolha.

## 13. Telas: login e barra do topo

**"Esqueci minha senha" (tela de login, 27/10/2026):** link abaixo do formulário abre caixa para usuário/e-mail e chama `POST /api/auth/forgot-password` (rate limit próprio); o endpoint avisa por e-mail todos os admins e responde sempre a mesma mensagem genérica (não revela se o usuário existe). O texto digitado agora é escapado no HTML do e-mail (antes entrava cru) e o assunto não aceita quebra de linha.

**Ícone "Regras e cashback" (barra do topo, 27/10/2026):** botão ⓘ ao lado de "Gestão/Sair", visível após login para todos os perfis; abre modal estático (`#regrasOverlay` em `index.html`, lógica em `app.js`) com % de cashback por PCI (lead da revenda: PCI13 1,5–4,0%, PCI14 1,7–4,0%, PCI15 3,0–5,0%; lead da Boxer: PCI6 1,5%, PCI9/12B 2,0%), regras essenciais (60 dias, 48h úteis, 30 dias, cashback após faturamento), decisão do PCI12 e passos da revenda. Valores digitados no HTML (vêm dos slides da Imersão BMAX) — se a tabela `comissao_tabela` mudar, atualizar o modal.

## 14. Auditoria, logs e scripts de manutenção

**Robô de 48h nunca sobrescreve escolha de caminho (3/11/2026, caso Telha Fabrica):** em 08/10 a escolha BOX>REV (12a) foi gravada na auditoria (`SELECT_CAMINHO_VENDA`) e o RD devolveu PCI 12a, mas o PCI do card voltou a "PCI 12" por causa desconhecida (a API do RD não mostra autor de edição; ver Histórico do card no RD). O cron `pci12-followup` só reconhece resposta pelo PCI atual, então às 14:29 aplicou 12b automático por cima. Correções: (1) o cron consulta `buscarEscolhaCaminhoNaAuditoria` antes de aplicar o 12b — se já há escolha com sucesso, NÃO aplica e lista o deal em `escolhaPreservada` (resposta do cron + log warn), mantendo o rastreamento aberto para o admin conferir; (2) em `aplicarCaminhoVenda` o `updateLead` agora roda ANTES de criar a tarefa (RD recusando o update não deixa tarefa "Revenda Assumiu" órfã). Card corrigido por `scripts/corrigir-telha-fabrica-3-11-2026.js` (PCI 12a, dono "Revenda", tarefa de 48h encerrada, prazo 60 dias registrado; backup em scripts/backups). Varredura `scripts/diag-padrao-12a-sobrescrito-30-11.js`: único caso (os 12 outros 12b automáticos não têm escolha na auditoria). Nota: datas gravadas no Postgres (AuditLogs/tracking) estão +3h em relação ao horário real.

- **Quem fez o quê:** tabela `AuditLogs` (usuário, perfil, ação, entidade, IP, metadata) — ex.: `CREATE_NEGOCIACAO`, `SELECT_CAMINHO_VENDA`, `UPDATE_RESULTADO_LEAD`, `VIEW_CONTATO_CLIENTE`, `LOGIN_*` — cruzada com a tabela `Negociacoes` (CNPJ como foi digitado) e com tarefas/notas do RD. Ações feitas direto no RD (ex.: editar campo) NÃO ficam em nenhum log e a API v1 não expõe o histórico de campo.
- **Logs da Vercel** guardam ~1h; o nível "error" no CLI costuma ser ruído (aviso DEP0169 no stderr com status 200). Para saber se um robô rodou, olhe o efeito no banco (`bmax_pci12_tracking`, `bmax_pci12a_prazo`) — as execuções de 16–27/10 confirmaram 07h/10h/14h/17h Brasília (com atraso de minutos, plano Hobby).
- **RD v1:** não apaga deals; recusa (422) alteração se faltar campo obrigatório da etapa (ex.: ESTADO, CLASSE DE PREÇO, SEGMENTO DE PRODUTO em etapas finais) e, por isso, cards perdidos antigos sem esses campos não aceitam edição pela API.
- **Scripts de 27–28/10 (todos com simulação por padrão e `--aplicar`; backups em `scripts/backups/`, não versionado):** `ativar-brasolda-trianorte-27-10-2026.js`, `criar-login-ultra-maquinas-28-10-2026.js`, `corrigir-pci12-sem-vinculo-28-10-2026.js`, `renomear-revenda-cards-28-10-2026.js`, `preencher-representante-cards-28-10-2026.js`, `ajustes-cards-28-10-2026.js`, `gerar-proposta-agrupamento.js` e `-v2.js` (somente leitura, geram planilha), `gerar-playbook-revenda.py` (Playbook da revenda, 2 páginas).
- **Deploy:** `git push origin main` publica sozinho na Vercel (a conta `andreboxer` voltou a ter escrita em 28/10/2026). Alterou `public/js/*.js` ou CSS? Subir o `?v=` em `public/index.html`.

### Extrato de Comissões: colunas NF (ZEN) e % Comissão (05/11/2026)
- Tela Gestão › Extrato de Comissões e o Excel exportado ganharam **NF (ZEN)** e **% Comissão** (com PCI · Classe embaixo). Código: `enriquecerNfEPct` em `src/routes/admin.routes.js`.
- **% Comissão** = `bmax_transacoes.comissao_pct` gravado no crédito (PCI × Classe de Preço × matriz da política). Lançamentos antigos sem ele (54 de 227 em 05/11) são recalculados pela matriz atual e marcados com `*` / "(estimado)".
- **NF** = `src/services/zenNf.service.js` (somente leitura). Fonte principal: NFs de saída com a **tag `bmax`** no ZEN (`GET /fiscal/outgoingInvoice?q=tags==bmax`; `=like=` não funciona em tags; case-insensitive; também existe na venda `/sale/sale`). Casa pelo CNPJ do card, janela −45/+90 dias do fechamento e melhor combinação de até 3 notas contra o valor do card. Sem nota com tag, cai na busca por CNPJ e marca `†`; `~` = não fecha com o valor do card.
- Exige `ZEN_EMAIL` e `ZEN_SENHA` nas variáveis do Portal na Vercel; sem elas a coluna mostra "—" (não quebra). Cache de 15 min.
- Teste: `scripts/teste-extrato-nf-pct-5-11-2026.js <.env do Motor>`.

### Fase 2 do cashback automático — fechamento de venda por NF (SIMULAÇÃO, 05/11/2026)
- `src/services/cashbackNf.service.js` (`simular()`) + rota `GET /api/cron/cashback-nf` (Bearer CRON_SECRET/CRON_TRIGGER_KEY; `?aplicar=1` é recusado — ainda não liberado). Só lê: RD (cards abertos de revenda, PCI 12a/12b/13/14/15, etapas Assumido/Negociação/Lead, criados desde 01/05/2026) × ZEN (NF após a criação do card, pelo CNPJ).
- Decisões: **FECHARIA** (NF com tag `bmax`, PCI e Classe ok), **REVISAR** (NF sem tag, várias notas, sem Classe/regra, CNPJ inválido), **AGUARDAR** (sem NF), **ERRO**.
- Ação planejada ao ligar: `amount_unique` = soma das NFs; mover para Venda Efetivada (funil Indústria Interno) ou Vendido (BMAX) **e marcar win=true** — mover etapa NÃO marca o card como ganho. `updateLead` agora aceita `data.win` (testado no testeSC: `{deal:{win:true}}` → 200, win=true, closed_at preenchido). Depois `recalcularComissoes` credita.
- Planilha: `scripts/simulacao-cashback-nf-5-11-2026.js <.env do Motor>` → `Documentação/Simulacao_fechamento_por_NF_05-11-2026.xlsx`.
- 05/11/2026: 42 candidatos, todos AGUARDAR (nenhum com NF ainda). Teste do card testeSC deixou ele com win=true (etapa inalterada).
- **PENDENTE (05/11/2026, em pausa a pedido do André):** a simulação publicada **soma todas as NFs com tag `bmax`** do CNPJ após a criação do card — incorreto, pois um card é uma negociação e o cliente pode ter várias compras. Antes de ligar o fechamento é preciso definir o vínculo NF↔card: (1) NF única + valor compatível (1%) ou (2) ID do card do RD na observação/campo do pedido no ZEN. Até lá o robô só simula (`?aplicar` recusado). Histórico completo na memória do projeto (`.claude/memory/project_bmax_pendencias.md`).

### Termo de Formalização Digital BPartner — Fase 1 (06/11/2026)
- Especificação: `Documentação/BMax_Portal_Termo_de_Formalizacao_Digital_v2.md` (v2.1). Fluxo: **revenda (grupo) → representante (testemunha) → Boxer (admin em Gestão › Termos BPartner)**; Prata/Ouro só formalizam; **Diamante só vira Diamante após o admin confirmar a compra das 2 máquinas (prazo de 30 dias)**, senão `encerrado_sem_compra` e o grupo segue Ouro. Sem menção a exclusividade e sem percentuais no texto.
- **Banco (boxer-sistemas, schema public, só tabelas novas):** `comercial_bmax_conteudos_programa` (texto versionado; seed v1 por programa), `comercial_bmax_termos`, `comercial_bmax_termo_lojas` (cópia do cadastro + dados informados pela revenda), `comercial_bmax_termo_aprovacoes` (nome, cargo, **CPF obrigatório**, IP, user-agent), `comercial_bmax_termo_auditoria` (**imutável: trigger recusa UPDATE/DELETE**), bucket privado `bmax-termos` (comprovantes PDF). DDL: `scripts/sql/termos-fase1.sql` (aplicado em 06/11/2026). RLS ativo, sem policies (só service_role no backend).
- **Interruptor `termos_ativo`** (`comercial_bmax_config`, nasce `false`): desligado, revenda/representante não veem nada; admin liga/desliga na própria aba. Opção `termos_aprovador_diferente` (true = quem emitiu não aprova).
- **Código:** `src/services/termos.service.js` (validações CNPJ/CPF/CEP, texto + hash SHA-256, elegibilidade, fluxo, `aplicarCadastro`, prazos, e-mails Resend), `src/services/termosPdf.service.js` (pdfkit), `src/routes/termos.routes.js` (`/api/termos`), cron `/api/cron/termos-prazos` (13h UTC; encerra vencidos e avisa 5 dias antes), UI `public/js/termos.js` (admin.js?v=39, termos.js?v=2, app.js?v=29), testes `termos.service.test.js` (14 testes, banco em memória).
- **Preenchimento automático do cadastro (e do Motor):** na etapa da revenda ela informa razão social, **CNPJ, CEP (em destaque, máscara 00000-000, valida UF via BrasilAPI), logradouro, número, bairro, cidade, UF** de TODAS as lojas (e pode acrescentar lojas). Na aprovação da Boxer, `aplicarCadastro` grava em `comercial_revendas_bmax`: `cnpj`/`cep` só com dígitos, `endereco` ("Logradouro, nº - Bairro"), cidade, estado, **lat/lng** (geocodeCep) (sem mesorregião). O Motor lê esse mesmo cadastro, então passa a enxergar os dados certos sem mudança de código. Nunca altera `nome`/`nome_rd`; lojas adicionais NÃO são criadas sozinhas (ficam listadas em `cadastro_atualizado` na auditoria para cadastro manual). Há "Simular atualização do cadastro" (nada gravado) antes de aprovar.
- **Achado (06/11/2026):** `mesorregiao_ibge` estava vazia nas 58 lojas ativas; CEP tinha formato misto (um com hífen). O termo padroniza e preenche, mas só para os grupos que passarem por ele.
- Acesso: admin vê tudo; revenda só os termos do seu grupo (`comercial_revendas_bmax.user_id` → `grupo`); representante só se for a testemunha designada (resolvida pelo alias do RD). Aprovador Boxer = usuário `adm`.
- Fora da Fase 1: convite por token para grupo sem login e criação do login na aprovação (Fase 2); editor de textos e marca d'água configurável (Fase 3).

**Ajustes de 06/11/2026 (decisões do André):**
- **Qualquer grupo pode receber qualquer programa**: sem restrição de estado (Diamante também em SP) nem de classe de origem. O programa do termo define a classe final das lojas incluídas (Prata/Ouro na aprovação; Diamante após a compra das 2 máquinas); diferenças de classe aparecem como aviso na emissão e na simulação.
- **Mesorregião fora do termo**: não é mais preenchida nem exigida. A referência geográfica é o **raio de 50 km** (mesmo critério do PCI). Achado: o Motor (`bmax-motor/index.html`, `checkDiamante`) só considera Diamante que tenha `mesorregiao_ibge`, e o campo está vazio nas 58 lojas ativas — hoje o aviso "Revenda Diamante disponível" nunca dispara. Ajuste do Motor para usar o raio fica pendente de autorização (muda o comportamento para o SDR).
- **Proteção do cadastro** (`planejarCadastro`/`aplicarCadastro`): (1) CNPJ informado que já existe em OUTRA loja do cadastro é recusado já na etapa da revenda e bloqueia a aprovação; (2) **troca de CNPJ de loja existente** só é gravada com confirmação explícita do admin (`confirmarCnpj`), pois pode ser erro de digitação; (3) nunca renomeia e nunca cria loja (lojas adicionais ficam listadas); (4) loja com login no Portal tem o espelho (`Revendas` e filial principal: cep, cidade, estado e CNPJ confirmado) sincronizado, com checagem de CNPJ único; (5) a simulação mostra tudo isso sem gravar.
- Outros consumidores do cadastro `comercial_revendas_bmax`: Motor (lê direto, sem cache próprio), scripts do Motor (`sincronizar_excel_bmax.py` etc.) e o RD (picklist por nome — o termo não muda nomes). `bmax_grupos` (agrupamento do cashback) NÃO é alterado pelo termo.

**Termo BPartner — correções antes do piloto (09/11/2026):** (1) **loja sem grupo vira "grupo de uma loja só"** (chave `loja:<id>` na tela de emissão): 23 das 58 lojas ativas não têm `grupo` e 3 dos 4 pilotos (Technofer, Eletrosolda, Suprimig) estavam nesse caso — antes não dava para emitir; `minhas()` também acha a pendência pelas lojas do termo. (2) **Emissão bloqueada se nenhuma loja do grupo tem login** (a confirmação por convite/token é a Fase 2). (3) **Defeito corrigido na testemunha:** `resolverRepresentanteReal` procurava o usuário pelo nome do representante, mas o login hoje é o e-mail (`getAliasMaps.rdToUsername` devolve o nome, não o login); agora liga nome → alias do RD → e-mail → `User`. Provado com os dados reais (somente leitura): os 4 pilotos emitem e todos os representantes têm login e e-mail. Testes: 44 (inclui loja sem grupo e grupo sem login). Linhas legadas "REP > IND"/"REP+REV > IND" da Tabela de Preços t=2 removidas (60→48 comissões) com backup e `scripts/restaurar-linhas-rep-tabela-precos-t2.js`.

**Portal sem cards / leitura do RD (13/11/2026):** o RD **ignora** `created_at_start` (o filtro não filtrava nada); o Portal baixava o funil Indústria INTEIRO (4.716 cards, 24 páginas de ~2 s = 55–78 s) e a Vercel cancelava a função em 60 s ("Task timed out") → painel vazio para todos. Corrigido em `rd.leads.service.js` (`fetchAllDealsFromRD`): usa os filtros que o RD respeita — `created_at_period=true&start_date=2026-05-01&end_date=` (944 cards) e `win=true&closed_at_period=true&start_date=&end_date=` (158 vendas fechadas desde o corte) — em paralelo: **322 cards em ~11 s**. `getLeads` passa a aceitar também **venda ganha (win) fechada desde 01/05/2026 mesmo em card criado antes** (ciclo longo): +14 vendas, entre elas Mendes, VMF, ENGETECH e BBA (R$ 996,70 de comissão de representante e R$ 1.608,90 de revenda passam a ser creditados no próximo recálculo). Se o RD voltar a limitar (429) ou o funil crescer muito, o próximo passo é cache persistente no Supabase.

## Unificação de nomes de representante e corte de vendas (16/11/2026)
- Mapa: Victor Lantyer→Victor VLM, Caio Tito→Caio P Mancini, Carlos Alberto→Carlos, Patrick Ferreira→Patrick, Weberson Rodrigues→Weberson. Aplicado em todos os funis do RD (461+230 cards), com nota em cada card; nomes antigos removidos da lista do campo REPRESENTANTE; `rd_alias` zerado em `comercial_representantes_bmax`; carteiras `bmax_saldo`/`bmax_transacoes` renomeadas.
- Campos obrigatórios vazios foram preenchidos com valores neutros ("Sem PCI", "Sem Classe", "Sem Revenda", segmento derivado da máquina/produto ou "Não se aplica", opção criada no campo SEGMENTO DE PRODUTO). Histórico/rollback em `Documentação/Backups_Banco/unificacao_reps_13-11-2026_*.json`.
- `getLeads`: card criado desde 01/05/2026 entra; criado antes só entra se ganho e fechado desde 01/09/2026 (`DATA_CORTE_VENDAS_ANTIGAS`).

## Módulo "Performance de Revendas" (16/11/2026)
- Aba **Performance** no admin (somente `adm`). Rota `GET /api/admin/performance-revendas?de=&ate=` (YYYY-MM-DD) → `src/services/performanceRevendas.service.js` (somente leitura); front em `public/js/performance.js`.
- Fontes: cards do RD via `getLeads` (leads por data de criação, vendas por data de fechamento; etapas Vendido/Venda Efetivada/Entrega Técnica com valor > 0), razão `bmax_transacoes`/`bmax_saldo` (tipo_agente='revenda'; cashback gerado = créditos − ajustes de recálculo; resgatado = débitos com saque), PCI12: `bmax_pci12_tracking` (desde 30/07/2026), `bmax_pci12a_prazo` e `AuditLogs` SELECT_CAMINHO_VENDA (desde 10/09/2026).
- PCI12: caminho final = escolha registrada (quem escolheu = revenda ou equipe, pelo role do usuário) > 12b automático (48h) > PCI atual do card. 12a assumidos → vendidos / perdidos (win=false, etapa Perdido ou Excluído) / em aberto; o front exibe % 12a vendidos, em aberto e perdidos.
- O serviço devolve componentes aditivos por loja; o front soma por grupo (cadastro `grupo`), aplica filtros (busca, UF, classe, representante, PCI, com/sem venda), ordenação, colunas ocultáveis (localStorage `perfColsOcultas`), comparação, detalhe de leads e exportação CSV. "Sem Revenda"/vazio ficam fora da tabela (resumo à parte).
- Nomes do campo REVENDA/LOJA do RD sem cadastro em Revendas BMax aparecem com a marca "sem cadastro" (ex.: "31603, C. S. Ferramentas Ltda").

## Funcionário Boxer com o módulo do Representante + ajustes da Performance (16/11/2026)
- Perfil `funcionario`: passa a listar leads (`GET /api/leads`, visibilidade total como antes), definir caminho PCI12 (`POST /api/leads/pci`) e criar Nova Negociação (`POST /api/negociacoes` e `/orcamento-upload-url`), com as mesmas regras do representante/admin (produto, caminho, quem atende, orçamento obrigatório). Na tela: botão Nova Negociação e bloco de representante/PCI/responsável visíveis; card de cashback/comissão escondido (funcionário não tem carteira); Gestão, extrato e cashback continuam bloqueados (403).
- Performance de Revendas: (1) resolvedor de nomes — `comercial_revendas_bmax.nome` (nome longo do ZEN) e `nome_rd` apontam para a mesma linha (ex.: "31023, Heitor… Suprimig…" = Suprimig); nomes só conhecidos em `bmax_grupos` usam a linha do grupo; (2) lê também o funil BMAX Interno (`fetchDealsBmaxInterno`, somente leitura) e busca por id os cards do histórico PCI12 que estejam fora dos funis lidos; (3) etapa "Prazo Vencido" (id RD_STAGE_PERDIDO no funil BMAX) vira situação própria `a12_vencidos`; (4) cards de teste (nome começando com "Teste") ficam fora dos indicadores.
- REGRA (André, 16/11/2026): o Portal principal (`getLeads`) NÃO precisa ler o funil BMAX Interno. Quando a revenda escolhe vender (BOX>REV, PCI 12a), ela deixa de ganhar comissão — por isso o card segue para outro funil/etapa e fica fora do cálculo. Só o módulo Performance lê esse funil, para medir o funil 12a.

- Performance — painel "12a perto do prazo" (16/11/2026): `prazo12a` no retorno do serviço lista todo 12a ainda aberto (independe do filtro de período) com dias desde o aceite (`bmax_pci12a_prazo.assumido_em`, senão data da escolha na auditoria) e dias restantes do prazo de 60; o front mostra card + painel com corte configurável (padrão 45 dias), chips por revenda e destaque para vencidos/≤10 dias.

- Performance — correção "perdido × prazo vencido" (16/11/2026): a etapa RD_STAGE_PERDIDO (funil BMAX; no RD chama-se "Prazo Vencido") recebe tanto o card que a revenda marca como "Perdido" no Portal (`UPDATE_RESULTADO_LEAD`) quanto o que o robô `pci12a-prazo` arquiva aos 60 dias. Só o robô grava `bmax_pci12a_prazo.arquivado_em`; portanto na etapa + arquivado = "prazo vencido", na etapa sem arquivamento = "perdido pela revenda". Os 4 cards 12a nessa etapa em 16/11 foram marcados Perdido pelas revendas (WST 13-14/10, Luitex 09/10); o robô nunca arquivou nenhum (o primeiro a completar 60 dias seria Departamento Compras, em 17/11). O painel 12a mostra "Assumiu em" (data do SELECT_CAMINHO_VENDA) e "Vence em"; 3 dos 34 leads não têm registro de aceite (data = dia em que o robô os viu) e aparecem com asterisco.

## Etapa "Perdido pela Revenda" e data de assumir do PCI12a (16/11/2026)
- Nova etapa do funil BMAX **Perdido pela Revenda** (`RD_STAGE_PERDIDO_REVENDA = 6afb723153734400239f4226`, criada pelo André). É o destino do botão "Perdido" da revenda (`updateLeadResultado`) e do `status-x-etapa` (BMAX). A etapa **Prazo Vencido** (`RD_STAGE_PERDIDO = ...dd603`) fica só para o arquivamento automático de 60 dias do PCI12a. A nova etapa entra em todas as listas de etapas finais/excluídas (getLeads, caminhoVenda, whatsappResumo, cron pci12a-prazo) e conta como "perdido" na Performance.
- Migração feita em 16/11/2026: 5 cards marcados Perdido pela revenda (Vértice, Brasalum e Frazão — WST; Fibertechnic — Luitex; Fabio Alessandro — Eletro Solda) foram movidos de Prazo Vencido para Perdido pela Revenda, cada um com nota explicando a movimentação. Histórico: `Documentação/Backups_Banco/perdido_pela_revenda_movimentacao_16-11-2026.json`. Volt Energia (Technofer, R$ 0) ficou em Prazo Vencido por não ter registro de perda pela revenda.
- Data de assumir (prazo de 60 dias): 1) clique em "Eu assumo a venda" (auditoria SELECT_CAMINHO_VENDA); 2) se não houver, `buscarDataAssumidoNoRD` lê do próprio card no RD a tarefa "Revenda Assumiu o Atendimento" (assunto + campo de anotação "Revenda selecionou o caminho BOX>REV…") ou "Revenda conduz o atendimento", e por fim notas do card. O robô `pci12a-prazo` usa essa ordem ao registrar leads novos; o painel "12a perto do prazo" mostra a fonte (ⓘ = RD, * = estimada). Em 16/11 foram corrigidas no controle 2 datas sem clique (Evergreen, André Troiani/Total Soldas; backup `pci12a_prazo_assumido_em_ANTES_16-11-2026.json`). Fibertechnic diverge (clique 10/09 × tarefa 17/09) — Luitex verifica manualmente.

- Performance — cards clicáveis (17/11/2026): clicar num card filtra a tabela para as revendas que têm leads naquele indicador (colunas "Leads no filtro"/"Valor no filtro") e lista abaixo os leads (revenda, lead, PCI, etapa, situação, valor, caminho, quem decidiu, data de assumir, dias); clicar de novo limpa. O serviço devolve `leads12` por revenda (histórico PCI12 lead a lead). "Decididos 12a" e "12a assumidos" eram o mesmo conjunto — viraram um card só ("12a: revenda assumiu"). "Aguardando decisão" passou a contar só PCI12 sem caminho E ainda aberto (vendas já efetivadas com PCI 12 sem escolha registrada não contam). Datas de assumir ajustadas no controle por orientação do André: Fibertechnic = data da tarefa no RD (17/09/2026), Vértice = 21/09/2026 (anotação da Khymberlee passando para a Indústria); backup em Backups_Banco/pci12a_prazo_fibertechnic_vertice_ANTES_16-11-2026.json.

## Termos BPartner (erro 404), aba Representantes BMax e cadastro Ipanema (17/11/2026)
- **Erro da aba Termos BPartner:** a tela chamava `GET /api/termos/` (com barra no final); em produção a Vercel responde 404 próprio (NOT_FOUND) para o caminho com barra final, enquanto `/api/termos` e `/api/termos/flag` funcionam. Corrigido em `public/js/termos.js` (`tApi("")`). Regra: nunca chamar a API com barra no final.
- **Aba Representantes BMax** virou a gestão completa dos representantes (antes era só a lista de nomes da Cobertura): Editar (nome, e-mail, telefone, senha, convite ao Motor, ativo), Redefinir senha (reaproveita o modal de reset do login), Criar login (quando não há), Ativar/Desativar, Excluir (ou Excluir login), busca e filtro por status, contagem de revendas ativas por representante. Fonte: `comercial_representantes_bmax` + logins (`GET /admin/users`); toda gravação passa pelo `PUT /admin/representantes-bmax`, que espelha a lista legada usada pela Cobertura/Motor. As funções antigas da lista (`rep-bmax-list`) deixaram de ser usadas pela tela.
- **Cadastro da Ipanema** (`comercial_revendas_bmax` id 40eedb81…): `nome_rd = "Ipanema Soldas (LT)"`, `user_id = 23` (login luccas@ipanemasoldas.com.br), e-mail do login e `ativo = true` (classe Ouro, rep Fernando Augusto, Sorocaba/SP). Backup: Backups_Banco/cadastro_ipanema_ANTES_17-11-2026.json.
- **Termo digital:** a aba Termos BPartner é a tela de gestão do mesmo Termo de Formalização Digital. Testes: 44 passam (jest). Prévia de emissão (somente leitura) OK para Suprimig (Prata, completo), Technofer (Ouro, falta endereço) e Ipanema (Ouro, falta CNPJ/CEP/endereço — a revenda preenche no formulário). Recurso segue DESLIGADO até o piloto.

## Integridade e interligação (itens 1, 2 e 3 — 17/11/2026)
**1. Representante deixa de ser texto livre.**
- Banco (boxer-sistemas, migration `fk_representante_cobertura_revendas`): `comercial_bmax_cobertura.rep_bmax` e `comercial_revendas_bmax.rep` viraram chave estrangeira de `comercial_representantes_bmax.nome` (`ON UPDATE CASCADE ON DELETE SET NULL`, `NOT VALID` — vale para gravações novas; Cris/Makoto, antigos e inativos, não bloqueiam). Renomear o representante no cadastro corrige sozinho a Cobertura e as revendas; excluir deixa cidades/revendas sem representante. Testado em transação com rollback.
- API (`admin.routes.js`): `repCanonico()` valida e normaliza o nome em `POST/PATCH /revendas-bmax`, `PATCH/POST /cobertura` e no upload de planilha da Cobertura (a planilha inteira é recusada, sem gravar nada, se houver representante inexistente; a mensagem lista os nomes e as linhas).
**2. Cadastro de revenda incompleto não fica ativo.** `faltaParaAtivar()`: ativa exige classe, cidade e estado (representante continua opcional — há regiões sem representante). Vale ao criar, ao ativar e ao esvaziar esses campos de uma revenda ativa. `vincularLoginSeExistir()`: ao criar/editar, se já existe login do Portal (tabela Revendas) com o mesmo nome e sem vínculo, liga sozinho (`user_id` e e-mail) — caso Ipanema.
**3. Desfecho do 12a no Portal e robôs que avisam.**
- `bmax_pci12a_prazo` ganhou `resultado` (vendido | perdido | vencido | null = aberto), `resultado_em`, `resultado_origem` (portal | robo | rd). Quem grava: botão Vendido/Perdido da revenda (`updateLeadResultado`), robô dos 60 dias e a reconciliação diária com o RD (`pci12Desfecho.service.js`, dentro do robô `pci12a-prazo`; pega também mudança manual no RD). A Performance usa esse desfecho antes de inferir pela etapa.
- `bmax_robo_execucoes` + `roboMonitor.service.js`: middleware em `/api/cron/*` grava cada execução (status, duração, resumo) ANTES de responder e manda e-mail ao admin (`EMAIL_FALLBACK`) na primeira falha (e no máx. 1x por dia enquanto falhar). Ignora `?dry=1` e chamadas sem segredo. Vigia diário `/api/cron/vigia-robos` (22:30 UTC) avisa se algum robô esperado não teve sucesso em 30h (só cobra depois de 30h de histórico do monitor).
- Backfill em 17/11/2026: 4 perdidos pela revenda, 1 vendido (Alpha Industrial) e 1 vencido (Departamento Compras — arquivado pelo robô nesse mesmo dia).

- Robôs — garantia contra 401 silencioso (17/11/2026): o 401 visto no teste do vigia foi só o segredo da máquina local (diferente do de produção); em produção o `CRON_SECRET` existe na Vercel e o robô `recalcular-comissoes` rodou com HTTP 200 às 15:33 UTC. Para nunca passar em silêncio: o monitor agora trata 401/403 recebido do agendador da Vercel (user-agent `vercel-cron`) como FALHA e manda e-mail ("o CRON_SECRET que a Vercel envia não confere com o do servidor"); 401 de outros chamadores segue ignorado. O próprio `vigia-robos` passou a ser registrado e é vigiado: se não rodar com sucesso há mais de 50h, o próximo robô que rodar avisa por e-mail.

## Atualização 23-25/11/2026 — Pipefy em produção, cashback por grupo, PCI X

Detalhe completo em `Documentação/Registro_Mudancas_Portal_BMax_23-25-11-2026.md` (pasta do projeto). Pontos técnicos:

- **Dois ids por lead.** Id do Pipefy (numérico) é o principal; o do RD fica em `deal.rd_deal_id` (campo "ID no RD CRM"). Tabelas antigas (`bmax_transacoes.lead_id`, `bmax_pci12_tracking`, `bmax_pci12a_prazo`, AuditLogs) guardam o id do RD. Todo consumidor deve casar pelos dois (ver `comissao.service.recalcularComissoes`, `performanceRevendas` → `canon()`, `admin.routes` dealMap, `getNomesDeLeads`).
- **Robô de comissões** é idempotente por lead+agente somando créditos sob os dois ids; aceita `{ dryRun: true }`.
- **Cashback por grupo:** `codigoUnico.nomeUnico(nome)` devolve o nome do grupo quando a loja pertence a um; `saldo.service` grava sempre pela carteira do grupo; `debitarCashbackGrupo` reparte o saque.
- **Novas tabelas:** `bmax_lead_andamento` (status/perda/venda; coluna `lead_nome`), `bmax_pcix_prazo`.
- **Novos robôs:** `/api/cron/pcix-prazo` (30 dias, alertas 15/25/30 e semanal). `roboMonitor.verificarCreditosAnormais` roda depois de `recalcular-comissoes`, `cashback-nf` e `vigia-robos` (limite 40 créditos ou R$ 25 mil em 24 h; e-mail só aos administradores).
- **Novos endpoints:** `POST /api/leads/andamento`, `GET /api/leads/andamento/:dealId`, `GET /api/leads/andamento/relatorio/perdas`; `POST /api/leads/resultado` agora exige motivo no "Perdido" e aceita admin só nos PCI X.
- **Cards:** campos novos `andamento`, `pcix`, `quemVende`, `revendaGrupo`, `rdDealId`.
- **Pipefy:** mapeamento Vendido/Perdido da revenda → fases do CRM BOXER SOLDAS em `pipefyConstants.PREFERENCIA_ETAPA_RD_PARA_FASE`; "PCI X" em `PIPEFY_PCI_OPCOES`; `updatePhaseField` com `label: String!`.
- **Token de administrador do Pipefy** (`PIPEFY_TOKEN_ADMIN`) só no `.env` local; scripts em `scripts/codigo-unico/pipefy_*.js`.

## Auditor diário (25/11/2026)

Agente que confere o Portal 2x por dia (06h e 13h Brasília, `/api/cron/auditor?rodada=manha|tarde`) e avisa o André por e-mail. **Só lê e avisa: não corrige nada.** Escreve apenas nas próprias tabelas (`bmax_auditoria_achados`, `bmax_auditoria_execucoes`, `bmax_auditoria_cards_ultimo`, `bmax_auditoria_card_mudancas`; DDL em `scripts/create-auditor-tables.js`).

- **E-mail:** só para `EMAIL_AUDITOR` (variável da Vercel), só com achado novo ou lembrete semanal. Temas em ordem fixa: saldo, créditos anormais, checagens/rodadas do auditor, robôs, vendas com dados faltando, mudanças de PCI/produto/classe, PCI x produto, cobrança do PCI12a por representante e revenda (com link dos cards). Máximo de 12 linhas por tema no e-mail; o resto fica na aba.
- **Aba Gestão > Auditor diário:** achados abertos e resolvidos, últimas execuções e "Rodar simulação agora" (não grava nada e não envia e-mail). Rotas admin: `GET /api/auditor/achados`, `GET /api/auditor/execucoes`, `POST /api/auditor/simular`.
- **Checagens:** saldo x razão; créditos anormais em 24h; robôs sem sucesso ou com última execução falha; venda sem PCI/produto/classe/revenda/representante; PCI incompatível com o produto; mudança de PCI/produto/classe entre rodadas; PCI12a sem resposta da revenda (casa os dois ids, Pipefy e RD); rodada do auditor que não aconteceu. Checagem que falha ao rodar vira achado e nunca resolve os achados dela.
- **Arquivos:** `src/services/auditor.service.js`, `src/services/auditorCards.service.js` (regras puras), `src/routes/auditor.routes.js`, `public/js/auditor.js`.
- **Estado em 26/11:** a primeira rodada real ainda não aconteceu (cron não disparou na manhã; ver nota de crons na seção 9).
- **Pendente:** colocar `auditor` em `ESPERADOS` (`roboMonitor.service.js`) depois da primeira rodada real bem-sucedida; ampliar as checagens (cards duplicados, ids órfãos, status x etapa, etiqueta ausente, prazos parados, cadastro de pessoas).

## Responsável do PCI12 e vendas (26/11/2026)

- **Regra:** PCI12 pendente e 12a têm responsável André Coelho; 12b tem o responsável de quem vendeu; PCI12 puro não pode estar em venda (só 12a ou 12b); perdido fica como está.
- **Consumível/produto fora da tabela BMax:** fora do Portal (`escopoBmax.service.js`). No Pipefy o card fica Sem PCI, Sem revenda, Sem representante, com comentário.
- **Troca de responsável no Pipefy (48 h e detector):** `PIPEFY_EMAIL_POR_DONO_RD`, `EMAIL_ANDRE` e `donoRdPorEmail` em `src/config/constants.js` ligam o dono do RD (nome) ao membro do Pipefy (e-mail); usados por `resolverAssigneeId` e `cardParaDealFake` (`pipefyLeads.service.js`) e pelo detector em `app.js` (`jaEAndre`). Reaplicar o mesmo valor num campo de responsável limpa o assignee: usar `updateCardAssignees`.
- **Auditor:** checagem `pci12_responsavel` cobre responsável errado (aberto) e `pci12_em_venda`; títulos de achados de card terminam com "· responsável: Nome" (`respTxt` em `auditor.service.js`).


## Despachante dos robôs (27/11/2026)
- **Problema:** a Vercel dispara cada cron uma vez e não tenta de novo. Em 25–27/11 várias rodadas não aconteceram (auditor das 06h, recalcular-comissoes, pci12a-prazo, sync-consulta-lead), de forma aleatória por entrada, e o vigia antigo só reclamava depois de 30 h.
- **Solução:** cron `/api/cron/despachante` a cada 10 min (`src/services/despachante.service.js`). Lê a agenda dos robôs (espelho do `vercel.json`, em UTC), consulta `bmax_robo_execucoes` e, se a rodada já passou há mais de 10 min sem sucesso depois do horário, **chama o robô** (catch-up). Atraso de uma rodada perdida: minutos, não horas.
- **Segurança:** cada rodada é reservada em `bmax_robo_disparo` (nunca dois disparos juntos), 12 min entre tentativas, no máximo 3; na 3ª falha avisa os admins por e-mail. Os crons individuais continuam; o despachante só age quando falta sucesso. Robôs são idempotentes. O despachante só grava em `bmax_robo_execucoes` quando aciona algo.
- **Teste de consistência:** `despachante.service.test.js` falha se a agenda do despachante divergir do `vercel.json`. **Ao criar ou mudar um cron, atualize as duas listas.**
- **Segunda linha de defesa (opcional):** `.github/workflows/despachante.yml` chama o despachante a cada ~15 min a partir do GitHub; se a resposta não for 2xx o workflow falha e o GitHub avisa por e-mail. Exige o segredo `CRON_TRIGGER_KEY` no GitHub e a mesma variável na Vercel; sem o segredo não faz nada.
- **Auditor:** a checagem vendas_zen leva ~190 s na 1ª rodada (lê todas as notas e itens). A partir da 2ª, os itens vêm das tabelas `bmax_venda_*` e não do ZEN. `maxDuration` = 300 s.
- **Regras de segurança do despachante por robô (27/11/2026):** os 23 crons do `vercel.json` **continuam** e rodam como sempre; o despachante é só rede de segurança (a cada 10 min) e **não substitui nada**. Carência de 10 min depois do horário, para não competir com o cron normal. Robôs que mandam e-mail sem controle de repetição (`expirar-cashback`, `termos-prazos`, `vigia-robos`) são marcados `soAusente`: só são recuperados se não houve **nenhuma** execução desde o horário (uma falha não é repetida, pois o monitor já avisa os admins). Robôs diários só são recuperados em horário comercial (janela fecha até 21h de Brasília), nunca de madrugada. A janela de cada rodada é menor que o intervalo até a rodada seguinte do mesmo robô. Simulação de 14 dias: com a Vercel perfeita o despachante só age em falha real do robô; com 20% de perda de disparos, atraso máximo de 41 min e nenhuma rodada sem sucesso (exceto robô `soAusente` que falhou); com 50%, atraso máximo de 81 min; nenhuma execução em dobro de robô sem controle de repetição.

## Uso do cashback (cheque) x pedido do ZEN (27/11/2026)
- Regra do André: o uso da comissão da revenda é o saque que gera o cheque (`bmax_saques.codigo_cheque`); o pedido do ZEN que o aplica cita o código na observação (`properties.comments` de `/sale/sale`); o custo do uso entra na margem desse pedido. Cheque de bonificação vira pedido de perfil Brinde ou Bonificação; só o desconto vem em pedido de venda comum (o Portal não filtra por perfil).
- Robô `/api/cron/cheques-zen` (08:30 e 15:30 UTC): `chequeUso.service.js#sincronizar`, incremental pela marca `bmax_zen_varredura`. Grava `bmax_cheque_uso` e `bmax_cheque_uso_item`. O ZEN não filtra a observação e a página de 100 pedidos leva ~11 s.
- Auditor: `cheque_usado_sem_baixa` e `cheque_codigo_desconhecido`, lendo só o banco. DDL: `scripts/sql/cheques-uso-27-11-2026.sql`.

## Fatos da venda Pipefy x ZEN e views para a margem (27/11/2026)
- **Princípio:** o Portal só guarda o que o Pipefy, o ZEN e o razão dizem, sem calcular. Quem calcula margem lê as views. Arquivo de conhecimento para outros agentes: `Documentação/Base_Conhecimento_Comissoes_BMax_para_Margem_27-11-2026.md`.
- **Tabelas (Postgres boxer-bmax):** `bmax_cliente_zen`, `bmax_venda_vinculo` (estado ok/ok_soma/valor_diverge/sem_nota/sem_cnpj), `bmax_venda_card_nf`, `bmax_venda_nf` (nota + pedido, com observação e perfil do pedido), `bmax_venda_nf_item`, `bmax_cheque_uso`, `bmax_cheque_uso_item`, `bmax_zen_varredura`, `bmax_robo_disparo`. DDL em `scripts/sql/` (índice em `LEIA-ME.md`).
- **Views:** `vw_bmax_comissao_lancamentos`, `vw_bmax_comissao_por_venda`, `vw_bmax_inconsistencias_margem`, `vw_bmax_cards_venda`, `vw_bmax_vendas`, `vw_bmax_venda_itens`, `vw_bmax_cheques`, `vw_bmax_cheque_itens`. Papel de leitura opcional: `bmax_margem_leitura`.
- **Quem preenche:** a checagem `vendas_zen` do auditor (vínculo, nota, itens, cliente; `vendasZen.service.js`, `vendaNfSync.service.js`; incremental) e o robô `cheques-zen` (`chequeUso.service.js`). Leitura do ZEN em `zenNf.service.js` (NF, itens, pedido, itens do pedido, varredura de pedidos retomável; 3 tentativas por chamada).
- **Regras:** valor do card x nota até 1% é aceito, acima é erro; soma de 2 a 6 notas; card sem CNPJ válido = gravidade alta; cards de teste ficam de fora; o uso do cashback é o saque que gera o cheque e o custo entra na margem do pedido do ZEN que cita o código.
- **Armadilhas:** scripts locais precisam de `CRM_PROVIDER=pipefy`; `bmax_transacoes.lead_id` tem os dois ids (RD e Pipefy) e o mapa `bmax_rd_pipefy_map` os liga; o ZEN não filtra pela observação do pedido e leva 11 a 27 s por 100 pedidos.

## Agente PCI e ajustes de 30/11/2026
- **Agente PCI (etapa 2 do motor):** classifica os leads da fase Lead do pipe CRM BOXER SOLDAS e grava PCI, Revenda/Loja, Representante, Segmento, CEP, Estado, Cidade, Classe de preço, Responsável (assignee), etiqueta "⚠ Incompleto" e comentário. Roda a cada 10 min no despachante (`/api/cron/despachante`). Arquivos: `motorPci.service.js` (regra), `motorPciDados.service.js` (CNPJ/CEP/cobertura/preços), `motorPciAgente.service.js` (plano e e-mails), `motorPciRunner.service.js` (executor), `agentePciResumo.service.js` (resumo diário).
- **Chave:** `AGENTE_PCI_MODO` = `desligado` | `simulacao` | `gravar` (hoje `gravar`); limite 50 cards/dia (`AGENTE_PCI_LIMITE_DIA`), 20 por ciclo; `AGENTE_PCI_GO_LIVE` (responsável só em card criado a partir da data).
- **Regras:** só fase Lead; relê o card ao vivo; não toca lead de revenda nem PCI 12A/12B (nunca grava); dúvida = PCI em branco + etiqueta + comentário + e-mail; reanálise quando o card é alterado; respeita PCI preenchido à mão. Trava de escopo em `CAMPOS_GRAVAVEIS`.
- **Auditoria:** `AuditLogs` (usuário `agente-pci`, actions `agente_pci_*`), com o valor anterior para `desfazer(cardId)`.
- **E-mails:** aviso imediato dos cards em dúvida (André, Lucas Landriny, marketing) e **resumo diário** às 09:00 UTC (06h Brasília; cron `/api/cron/agente-pci-resumo`, na agenda do despachante) com o dia anterior.
- **CEP:** campo numérico `cep` no Pipefy; `normalizarCep` aceita qualquer formato e recompõe o zero à esquerda; valida em BrasilAPI/ViaCEP; confere a cidade com a do CNPJ; preenche pelo CNPJ quando falta.
- **Preço para o valor:** tabela BMax `?t=2`, coluna "c/ desconto" (pv_sp x ICMS do estado ÷ (1 − impostos) x multiplicador), sempre classe 6 e origem Revenda.
- **Vendedor técnico:** `src/data/ibge_area_vendedores_2026-11-30.json` (planilha 17/11 + DDD 14/19 por cidade + DDD 35 = Max), usado também por `responsavel.service.js` (PCI12B). Cobertura em `comercial_bmax_cobertura`: GO = Weberson, PR sem rep = Patrick.
- **PCI 12A:** o admin vê e age (Vendido/Perdido/andamento) como a revenda; representante e funcionário veem o aviso "Aguardando a revenda" (`leads.js`, `leadPermitido`).
- **Saque de cashback em nome da revenda:** representante (revendas dele) e admin (revenda do filtro) solicitam; nasce pendente; auditado (`SAQUE_SOLICITADO_EM_NOME_DA_REVENDA`); **só outro administrador aprova** (`erroAprovacaoEmNome`). Rotas novas: `GET /api/cashback/minhas-revendas`; `GET /api/cashback/saldo?revenda=` (representante).
- **Nova Negociação:** o campo "Faixa de valor" foi removido; o agente estima o valor.
- Registro completo: `Documentação/Registro_Mudancas_Portal_BMax_30-11-2026.md`.

## Agente PCI: blindagem, reanálise e resumo (01/12/2026)
- **Incidente e política:** a 1ª rodada (30/11) falhou em 100% das gravações de campo ("Acesso negado": o `PIPEFY_TOKEN` da Vercel era de uma conta "member"; hoje Admin do Pipe). Falha total não comenta nem marca como tratado (`agente_pci_falhou`, 3 tentativas), falha parcial comenta só o gravado. O agente **nunca apaga PCI**; só troca PCI existente com confiança alta.
- **Limites:** 50 cards/dia (`AGENTE_PCI_LIMITE_DIA`, e `AGENTE_PCI_LIMITE_ATE` faz o valor alto valer só até a data). Revisão geral: `AGENTE_PCI_REVISAO_DESDE` reanalisa uma vez todo card tratado antes da data. Sem e-mail por rodada.
- **Blindagem por CNPJ** (`motorPciBlindagem.service.js`): CNPJ com outro card `RD: BMAX` ativo, ou encerrado há até 60 dias (`vinculo_dias`), ou negociação do Portal por revenda/representante em 60 dias. Lead blindado: Sem PCI, Revenda/Representante da dona, Responsável André, motivo de perda "CONSUMIDOR FINAL/ INDICADO A REVENDA", comentário completo com mensagem sugerida ao cliente e **move para Perdidos | Sem Perfil** (única mudança de fase do agente; `desfazer` devolve ao Lead). Filial só avisa. Aviso diário ao representante por e-mail.
- **Reanálise:** card Incompleto volta quando alguém o altera; PCI preenchido à mão é mantido e os demais campos são completados. O agente lê o cache do Portal (até 30 min de atraso).
- **Resumo diário (06h):** e-mail curto em tabela (✔ preencheu / ✎ alterou / — não mexeu) com seção de ação manual para Leads sem CNPJ válido, mais **planilha Excel anexa** com o detalhe (antes/depois). Um card = um registro por dia (`agentePciResumo.service.js`).
- Registro completo: `Documentação/Registro_Mudancas_Portal_BMax_01-12-2026.md`.

## Auditor diário: correções automáticas (03/12/2026)

Regra do André (substitui "o auditor só avisa"): o auditor **corrige sozinho o que tem certeza** e deixa comentário no card; só alerta o que tem dúvida ou não consegue resolver.
Código: `src/services/auditorCorrecoes.service.js` (roda no início de cada rodada do auditor, antes das checagens).
- **Etiquetas:** só ACRESCENTA `RD: Indústria` (cards abertos "Qualificado"/"Via IA", ou sem etiqueta com PCI 1–12B) e só REMOVE a que ele mesmo inseriu (tabela `bmax_auditoria_correcoes`, tipo `etiqueta_add`), se o card virar RD: BMAX/SDR/Revenda. Nunca troca nem tira outra etiqueta. Card vendido/perdido nunca recebe (entraria na comissão).
- **Responsável nos DOIS campos** (cabeçalho do card + campo ativo `respons_vel`; o arquivado é ignorado), em todos os PCIs: valida o PCI com o Motor PCI (`motorPciDados.analisarCard`), corrige o PCI 1–11 só com confiança ALTA e lead da Boxer, e grava o responsável: PCI 12/12A = André (firme); PCI 1–11 e 12B = Vendedor Técnico do município; PCI 13–16/X = só iguala se um campo estiver vazio. Divergência sem regra = dúvida (alerta).
- **Modo:** `AUDITOR_CORRECOES` = `simulacao` (padrão; só mostra o que faria no e-mail/resultado) ou `ligado` (grava). `?dry=1` sempre simula. Limite de 40 ações por rodada. Cada ação é registrada em `bmax_auditoria_correcoes` (antes/depois).

## Nova Negociação: Estado automático, responsável "Boxer vende" e travas (03/12/2026)

- **Estado obrigatório e automático** (`src/services/ufDoLead.service.js`, `descobrirUf`): vale para todos os perfis. Usa o Estado digitado (sigla ou nome), confere com a UF do CEP (divergência bloqueia com mensagem clara) e, sem Estado, descobre pelo CEP e depois pelo CNPJ. Sem UF, o cadastro não segue. O CRM (Pipefy) passou a exigir o campo Estado.
- **Responsável quando a revenda atende:** `BOX>REV` (revenda vende sozinha) = "Revenda" (André). `BOX+REV>IND` (Boxer vende) = Vendedor Técnico do município (planilha de áreas); ele não contata o cliente, mas acompanha orçamento e pedido. Sem vendedor mapeado, cai em "Revenda" e registra aviso. Textos da tela e da tarefa do RD atualizados (`negociacoes.js?v=30`).
- **Trava 2, teste de contrato** (`contratoPipefy.test.js` + `__fixtures__/crm_start_form.json`): o retrato real do formulário inicial do Pipefy é comparado ao que o Portal envia em 4 cenários; qualquer campo obrigatório não enviado reprova. Se o Pipefy exigir campo novo, renovar o retrato.
- **Trava 3, auditor** (`auditorCorrecoes.service.js`): cards nascidos de Nova Negociação nos últimos 60 dias ganham Segmento/Estado quando o Motor tem certeza; negociação sem card no CRM vira dúvida `negociacao_sem_card` (alerta ao André). PCI 13–16 cujo comentário diz "Caminho: Boxer vende" tem como responsável esperado o Vendedor Técnico do município, não o André.

## Auditor: lê notas/comentários e confere cards vendidos (03/12/2026)
- **Leitura de tudo o que há no card** (`pistasCard.service.js`): Notas, Aplicação, Histórico da conversa e comentários (exceto os do próprio auditor/Portal). O texto dos comentários é somado às Notas antes de o Motor PCI analisar (máquina, local, quantidade). `extrairPistas` acha CEP, CNPJ (só com dígito verificador válido), quantidade de máquinas e modelos (LQ/RM/Hardmig/AluTIG).
- **CEP vazio**: preenchido pelo campo Cidade, pelas Notas/comentários (só se houver UM CEP; dois CEPs = alerta `cep`) ou pelo CNPJ. Mesma validação de região do CNPJ.
- **Cards vendidos (Venda Efetiva / Entrega técnica), só vendas a partir de 03/12/2026** (`MARCO_VENDIDOS`; data = Data de fechamento ou, sem ela, primeira entrada na fase vendida via `phases_history`): obrigatórios PCI, CNPJ, Valor total e, havendo revenda no caminho (PCI 13–16, Portal diz que veio de revenda, ou um dos dois preenchidos), Revenda/Loja e Representante. O auditor **corrige o que tem certeza**, relendo o card ao vivo antes de gravar, registrando em `bmax_auditoria_correcoes` e comentando no card: PCI pelo Motor com confiança alta, CNPJ se houver UM único CNPJ válido nas notas/comentários, Valor total se Produtos tem uma única linha 1x. O que sobra (revenda, representante etc.) vira alerta `vendido_incompleto` no e-mail diário; o que ele gravou aparece em Correções. Até 15 vendidos por rodada. **O legado migrado do RD (607 incompletos em 03/12) não é tocado e não gera alerta.**
- Cards Perdidos: nenhuma varredura nem aviso.

## PCI 12 em destaque e Agente PCI em Em contato (04/12/2026)
- **Tela (leads.js v39, style.css v25):** card PCI 12 ainda sem caminho escolhido ganha a classe `lead-pci12-pendente` (borda vermelha de 3 px). Para o login de revenda, `ordenarCards` põe primeiro os PCI 12 pendentes, depois os PCI 12a em aberto, depois o resto (etapa/data como antes). Card vendido/perdido não sobe.
- **Agente PCI:** fases Lead e Em contato (`FASES_AGENTE` em `motorPciAgente.service.js`; candidatos, releitura ao vivo e lista de "sem CNPJ" do resumo seguem as duas fases).
- **Lição do caso RWKA:** card criado direto no Pipefy sem a etiqueta `RD: Indústria` não existe para o Portal (painel, revenda, robô de 48 h). Etiquetas aceitas são configuráveis em `PORTAL_ETIQUETAS_VENDA_INDUSTRIA`. **SUPERADO em 05/12/2026:** a regra de entrada mudou (ver a seção de 05/12 abaixo).
- **Motor:** Consulta de Lead identifica o Pipefy como fonte (Cloudflare Pages, Action `deploy_on_push.yml`).
- Registro: `Documentação/Registro_Mudancas_Portal_BMax_04-12-2026.md`.

## Quem entra no Portal, vendas retidas e campos obrigatórios (05/12/2026)

Regras definidas pelo André em 05/12/2026 (substituem a "regra final de 25/11"):

- **Entrada no Portal (`ehFunilPortal`, rd.leads.service.js):** entra TODO card, menos os que carregam `RD: Revenda` (lojista que quer comprar para revender) ou `RD: BMAX` (a revenda vende sozinha: só Performance e Consulta de Lead, nunca painel nem comissão). `RD: SDR`, Qualificado, ⚠ Incompleto, Lead antigo KB, Meta Ads, Via IA, 12A, Retorno urgente, Hardmig555mv - LT e card sem etiqueta são Indústria. A lista de exclusão é configuração (`PORTAL_ETIQUETAS_FORA`, padrão `RD: Revenda,RD: BMAX`) para o SDR sair no futuro; `RD: Indústria` no card sempre vence a exclusão. A env antiga `PORTAL_ETIQUETAS_VENDA_INDUSTRIA` não é mais lida.
- **Datas que valem (já eram a regra, agora também do auditor):** card CRIADO desde 01/05/2026 ("Data de criação (RD)"; sem ela, a data do Pipefy) OU card antigo VENDIDO com "Data de fechamento" desde 01/09/2026. `dentroDaJanelaPortal` no auditor aplica o mesmo critério. Nunca usar o `created_at` do Pipefy em card migrado (18/11).
- **Dinheiro (comissao.service.js, `recalcularComissoes`):** entrar no Portal não gera comissão. Venda **retida** = não credita e não debita (o que já foi pago fica): (a) sem a etiqueta `RD: Indústria` (a etiqueta é o ato de aprovação do André, `vendaLiberadaParaComissao`) ou (b) com campo obrigatório faltando. O retorno traz `retidos_aprovacao` e `retidos_incompletos` (com os campos faltantes).
- **Campos obrigatórios da venda (`vendaCompleta.service.js`):** PCI (não vale "Sem PCI"), CNPJ (14 dígitos), Revenda/Loja e Representante (valem "Sem revenda" e "Sem representante"), Classe de preço (escolha MANUAL do nível de preço do produto, quanto maior mais comissão: o auditor NUNCA a preenche) e Responsável. `Pistas.lacunasDoVendido` usa a mesma lista.
- **PCI 12B paga comissão** (revenda 2%, representante 1% e vendedor interno por classe); só 12A, 16 e X são sem comissão.
- **Auditor (verificarVendidos):** confere toda venda da janela do Portal. Fechada a partir de 03/12 (`MARCO_VENDIDOS`): corrige o que tem certeza (PCI pelo Motor com confiança alta, CNPJ único nas notas, valor de produto único). Fechada antes: só PROPÕE e alerta (mexer mudaria comissão já lançada). Cards além do orçamento de leituras da rodada ainda geram alerta (só com os dados do card). O PCI X continua só para card criado a partir de 01/12/2026 (valor definido pelo André; o código ainda usa `PCIX_CORTE` de 23/11).
- **Pendências futuras:** (1) validar se o que está no Pipefy reflete o faturamento do ZEN (tag `bmax` + Observações no pedido); (2) investigar por que 17 créditos (≈ R$ 1.696 em 10 cards, vários PCI 12B) completos e aprovados ainda não foram lançados pelo robô.

## Início do representante no BMax (07/12/2026)

- Coluna `bmax_desde date` em `public.comercial_representantes_bmax` (boxer-sistemas). Comissão de representante só nasce de venda **fechada** (`closed_at`) em data >= `bmax_desde`; a data do cadastro/lançamento nunca vale.
- Datas: Hugo Carpanese e Fernando Marques 01/11/2026; Patrick e Weberson 01/01/2027; demais 01/05/2026 (início do projeto). Cadastro **sem data não recebe** até alguém preencher (admin → Representantes BMax → "Início no BMax"; o formulário avisa).
- Código: `representantesInicio.service.js` (`carregarInicios`, `representanteElegivel`). `recalcularComissoes` usa o guard e, para venda fora do período, ajusta o valor para 0 (estorna sozinho o que já foi pago); retorno traz `representante_fora_do_periodo`. A rota manual de crédito (`cashback.routes.js`) também respeita. Cadastro ilegível = não credita nem estorna representante. Representante fora do cadastro (ex.: Cristina Perez) mantém o comportamento antigo. Sem data de fechamento: só vale para quem está desde o início do projeto.
- Revenda e vendedor interno não são afetados por esta regra.

### Editar representante nunca cria cadastro/login novo (08/12/2026)
Causa dos duplicados (Fernando Marques 04/12, Francisco Campopiano 08/12): na aba Usuários, o "Editar" de representante com login passava o `username` (= e-mail) e a tela não achava o cadastro (nome ≠ e-mail), abrindo "Novo representante" com o e-mail no Nome; ao salvar nascia cadastro duplicado/renomeado e, com senha, um login sem vínculo. Correções: `/admin/users` devolve `repNome` (nome do cadastro); `editarRepresentanteDeUsuarios(nome, email)` acha por nome ou e-mail e, se não achar, avisa em vez de criar; o PUT `/representantes-bmax` localiza o login por nome, e-mail ou `Representante.email` (e cria novo com username = e-mail); `createUser` não renomeia cadastro existente; índice único em `lower(email)` no banco e checagem de e-mail duplicado no PUT/tela.

### Acesso ao BMax Motor automático (08/12/2026)
O Motor só abre para e-mail ativo em `comercial_bmax_admins` (após o login do Supabase Auth). Antes só entrava quem fosse "convidado" na edição do representante: Francisco, Hugo, Patrick e Weberson (reps) e Lucas Ferreira, Cristina Perez e Claudineia (internos) ficaram de fora ("Você não tem acesso ao BMax Motor"). Corrigido: backfill dos 7 (reps = perfil `representante`; internos = `usuario`) e `acessoMotor.service.js` (`garantirAcessoMotor`, ignore-duplicates: nunca rebaixa admin nem reativa quem foi desativado) chamado no PUT `/representantes-bmax` (todo rep ativo com e-mail) e na criação de usuário representante/funcionário/adm. Observação: o e-mail também precisa existir no Supabase Auth (senha); sem isso o erro é "Email ou senha incorretos".

## Regra de preenchimento: vazio = erro, "Sem …" = resposta válida (09/12/2026)

- **Célula vazia é erro; "Sem PCI", "Sem revenda", "Sem representante", "Sem Classe" e segmento "Não se aplica" são respostas válidas** (campo preenchido). Código: `vendaCompleta.lacunasObrigatorias`, `auditorCards.camposFaltandoNaVenda` (`preenchido`, `ehSemPci`).
- **Classe de preço** só é exigida quando há PCI real; com "Sem PCI" é opcional (a opção "Sem Classe" existe no Pipefy para deixar claro que foi respondido).
- **Comissão** (`cashback.calcularComissoes`): "Sem PCI" = venda válida sem comissão e sem pendência; PCI vazio = pendência (`faltando`, retida).
- **Coerência** (o "Sem …" precisa fazer sentido pelo Motor PCI): card ABERTO com "Sem PCI" é tratado como sem PCI e o auditor corrige quando o Motor define com confiança alta (`planejarPci`). Card VENDIDO com "Sem PCI" mas Motor definindo PCI com confiança alta gera alerta `sem_pci_incoerente` (só PROPÕE: comissão em jogo). Caso duvidoso (Motor sem certeza) não corrige nem alerta.
- Texto do alerta `venda_sem_dados` lista só os campos realmente vazios.

## Auditor: CEP, acessórios pela tabela de preços, coerência de revenda/representante e divergência justificada (09/12/2026)

- **CEP:** vazio é preenchido com o CEP do cadastro do CNPJ (BrasilAPI/Receita), em card aberto E vendido, em qualquer data. **Um CEP já preenchido nunca é alterado** (nem pelo Agente PCI). Se a consulta não achar, alerta `cep_nao_encontrado`.
- **Acessório/consumível pelo NOME** (`catalogoProdutos.service.js`): compara a "Máquina de interesse" com a Tabela de Preços Boxer (`public.produtos`, tabelas 1 e 2, inclui itens `somente_2027` e peças; os preços de 2027 ficam em `public.preco_futuro` e não interferem, só o nome importa). Equipamento x acessório vem da categoria. Ambíguo, desconhecido, misto ou família BMax (Troly/chiller/RTB...) = não julga. Sem o banco, cai na lista do escopo.
  - Item acessório/consumível: o Motor nunca propõe PCI de máquina (`planejarPci`).
  - Venda fechada com PCI vazio: grava "Sem PCI" + "Não se aplica" (a partir de 03/12; antes só propõe). Venda com PCI de máquina: alerta `pci_em_acessorio` (só propõe).
- **Coerência de revenda/representante** (`planejarRevendaRep`): só julga lead da Boxer com Motor definido em confiança alta e produto não acessório. "Sem revenda" com revenda no raio e "Sem representante" com representante na cobertura = incoerente. Card aberto (PCI 1 a 11): corrige. Venda fechada: alerta `revenda_rep_incoerente` (só propõe). Revenda/representante reais diferentes do Motor só geram aviso.
- **Divergência Pipefy x ZEN justificada** (`justificativaDivergencia.service.js`): comentário no card de pessoa autorizada (padrão André Coelho; ampliável pela variável `AUDITOR_JUSTIFICADORES`) com "Divergência justificada: motivo e valor" (ou texto livre citando a diferença entre ZEN e Pipefy). O auditor deixa de cobrar e registra quem/quando/texto nos avisos do relatório.
- **Rodízio (09/12/2026):** quando há mais casos que o limite da rodada (15 vendidos, 10 abertos), o ponto de partida avança `max` a cada janela de 6 horas (`rodizioInicio`/`girar`, sem guardar estado) e dá a volta: ninguém fica para trás. Autorizados a justificar divergência: André Coelho, Julio e Bruno (primeiro nome) + `AUDITOR_JUSTIFICADORES`.
- **Campo vazio em venda (09/12/2026):** em toda venda da janela do projeto (criada desde 01/05/2026 ou fechada desde 01/09/2026) o auditor preenche o que está VAZIO: PCI, CNPJ das notas, valor total, CEP e, quando o Motor está certo (alta, lead da Boxer), revenda e representante ("Sem revenda"/"Sem representante" quando o Motor não acha). Nunca troca valor existente; trocar valor só em venda fechada desde 03/12/2026. Classe de preço continua só alerta.
- **Consumível/acessório:** card ABERTO com PCI real (inclusive 12, 12A e 12B) volta para "Sem PCI" + "Não se aplica" e fica na Boxer (`verificarAcessoriosAbertos`). Venda fechada desde 03/12 com PCI de máquina em item acessório também é corrigida. Venda nova de consumível/acessório gera o aviso `venda_consumivel` para o André (a equipe não deveria vender peça de reposição); o auditor deduplica por card.
- **Toda Obra (card 1479802129):** movido a pedido do André para Perdidos (motivo "COMPROU EM PARCEIROS BOXER SOLDAS"): venda feita pela revenda Obramax.

- **Modo do auditor (09/12/2026):** `AUDITOR_CORRECOES=ligado` em produção desde 09/12/2026 (deploy do commit 4700da6). Antes estava em simulação. O Pipefy passa a ser gravado pelas regras acima.

## 12A vendido pela revenda vira RD: BMAX e continua venda Indústria (09/12/2026)

Decisão do André: lead PCI 12A que a revenda vende passa de `RD: Indústria` para `RD: BMAX` (responsabilidade da revenda) com a etiqueta `12A – Vendido (revenda)`, mas continua contando como venda Indústria, sem peso reduzido, para o Portal, o BAV, o marketing e o ROI.

- **Leitura (`src/services/etiquetasEfetivas.js`):** card com `RD: BMAX` + `12A – Vendido (revenda)` é lido como `RD: Indústria` em `pipefyLeads`, `motorPciDados`, `auditorCorrecoes` e `motorPciBlindagem`. Portal, comissão, Negociações Blindadas, Agente PCI e Auditor se comportam como antes da troca. BMAX comum (blindada) não muda.
- **Troca (`pci12Rastreio.trocarEtiquetaVendido`):** só ao VENDER. Remove `RD: Indústria`, soma `RD: BMAX` e `12A – Vendido`, preserva as demais, em uma mutação, idempotente. Chamada pelo botão de venda e pela reconciliação (`pci12Desfecho.reconciliar`) quando a venda foi marcada à mão no Pipefy. 12A aberto, perdido e vencido ficam `RD: Indústria`.
- **Chave:** `PCI12A_TROCA_ETIQUETA=ligado` liga a troca; sem ela (padrão) só registra no log o que trocaria (simulação).
- **Sem vínculo nem trava (decisão do André, 09/12):** o 12A vendido não é Negociação Blindada, não aparece como "FUNIL BMAX" na Consulta de Lead do Motor (a tela do Motor só chama `/api/motor/consulta-lead` do Portal, então o repo `bmax-motor` não muda) e não bloqueia nova negociação do mesmo CNPJ (`deal.vendido_12a` em `dealBloqueiaDuplicata` e `dealBateComCnpj`).
- **BAV ajustado em 09/12/2026 (bav-boxer 11b1022):** conta `RD: BMAX` + `12A – Vendido` como Indústria. Antes, o BAV (`bav-boxer/backend/app/crm_pipefy.py`) só considerava Indústria o card com `RD: Indústria`; precisa contar também `RD: BMAX` + `12A – Vendido (revenda)`. Ordem para ligar: deploy do Portal, ajuste do BAV, depois a chave.
- **Medição de 09/12:** só 1 12A vendido no controle e nenhum card com a etiqueta; 24 12A abertos.

## Auditor: anexos fixos, comissão fora do escopo; Motor por município (09/12/2026)

- **Anexos fixos (`auditorAnexos.service.js`, commit e1d4b37):** todo e-mail do auditor leva `Auditor_BMAX_cards_x_NF_ZEN_<data>.xlsx` (todos os achados abertos de `venda_valor_zen`, `venda_produto_zen`, `venda_sem_nota_zen` e `venda_sem_cnpj_zen` em `bmax_auditoria_achados`, não só os da rodada) e `Auditor_BMAX_leads_sem_CNPJ_valido_<data>.xlsx` (fases Lead e Em contato, `agentePciResumo.listarLeadsSemCnpj`). Planilha vazia sai com "Nenhum caso". O corpo do e-mail traz o resumo por tipo. O e-mail continua saindo só quando `devePublicar`.
- **Checagem `credito_fora_escopo` (tema 20, commit 7a95b97):** `ctx.db.creditosComCard()` soma o saldo líquido de comissão por (lead, tipo de agente, conta) em `bmax_transacoes` e liga ao card pelo `bmax_rd_pipefy_map` e o `bmax_pipefy_cache_cards` (não usa `getLeads`, que descarta venda fora do escopo antes do cálculo da comissão). `achadosCreditoForaEscopo` aplica `escopoBmax.motivoForaDoEscopo` (consumível ou produto fora da tabela BMax) e gera um achado por card (grupo dinheiro, gravidade alta, responsável Gestão). **Só avisa; nunca estorna** (decisão do André, 09/12). Testes em `auditorCreditoForaEscopo.test.js`.
- **Estorno pontual (09/12/2026, decisão do André):** 18 cards fora do escopo com 29 créditos (R$ 1.469,14) foram estornados por script avulso (débito com o `lead_id` do crédito original, descrição "Estorno: venda fora do escopo BMax ... decisão André 09/12/2026"). Backup em `Documentação/Backup_estorno_fora_escopo_09-12-2026.json`.
- **Motor: vendedor técnico por município (item 36):** `public.comercial_bmax_cobertura` (Supabase boxer-sistemas) ganhou `vendedor_tecnico`, `tecnico_aplicacao` e `responsavel_comercial`, carregadas da planilha IBGE de 30/11 (`scripts/gerar-sql-area-vendedores.js` → `scripts/sql/cobertura-area-vendedores-09-12-2026.sql`, commit 87f7c09). O Motor (`bmax-motor/index.html`, commit ca9b47b) usa `getVendedorDoLead(geo)`: vendedor técnico do município; se vazio, cai na tabela por DDD (`comercial_bmax_vendedores`, onde o DDD 35 passou para o Max).
- **Cuidado com simulação local:** `vercel env pull` traz as variáveis sensíveis como "[SENSITIVE]" (`CRM_PROVIDER`, `PIPEFY_MAPA_JSON`, chaves Supabase); localmente o `getLeads` cai no RD. Não confiar em simulação local do robô de comissões; consultar o cache do Pipefy no banco.

## CNPJ da própria empresa em card (10/12/2026)

- **Regra (André):** card com o CNPJ da Tekweld/Boxer (raiz `13.881.630`, matriz e filiais) é teste ou cadastro errado, não cliente. Caso de origem: "Bianca Trevizan" (card 1480453932, PCI 12, Negociação), que aparecia para a Ultra Máquinas com o CNPJ 13.881.630/0001-64 sem pontuação. O André moveu o card para Perdidos em 10/12.
- **`src/services/cnpjProprio.js`:** `ehCnpjProprio(cnpj)` compara pela raiz; lista configurável em `CNPJS_PROPRIOS` (raízes ou CNPJs, separados por vírgula; padrão `13881630`).
- **Portal (`rd.leads.service.getLeads`):** para revenda e representante, card ABERTO com CNPJ próprio não aparece. Venda fechada não é tocada (comissão e Performance iguais). O admin continua vendo tudo.
- **Auditor, tema 21 `cnpj_proprio`:** aviso por card (Gestão). Ignora Perdidos. Card aberto = gravidade média; venda fechada só é apontada se o card foi criado a partir de 10/12/2026, com gravidade alta. A venda real da Viviane Gueiros Belo (1485028622, de 30/11, com o CNPJ da Tekweld) fica como está, por decisão do André. Só avisa; não altera o Pipefy.

## Auditor: o que ele aprendeu em 10/12/2026 (casos USELIGAS, ATUALDRIVES, Ilton, MACOL, SANTOS, TUBOARTE, Alpha)

- **Consumível/acessório com PCI de máquina em venda:** corrigido para "Sem PCI" + "Não se aplica" em QUALQUER venda da janela (antes só vendas desde 03/12; o resto ficava em "PROPÕE"). Não muda dinheiro: venda fora do escopo já não gera comissão e o crédito antigo é avisado no tema 20.
- **CEP vazio em venda fora da janela do Portal (legado) ou fora do funil:** agora também é preenchido pelo CNPJ (BrasilAPI). Antes o legado era pulado antes da regra do CEP (ex.: MACOL).
- **Venda fora do funil do Portal** (`RD: BMAX` ou `RD: Revenda` sem `RD: Indústria`, lidas por `etiquetasEfetivas`): não é cobrada por classe, revenda, representante etc., porque não gera comissão nem entra no Portal (ex.: Alpha Industrial Solutions, 12A antigo do funil BMAX). Só o CEP é preenchido. O 12A com a etiqueta "12A – Vendido (revenda)" continua cobrado como Indústria.
- **Motivo de cada campo não preenchido** (`porqueNaoPreencheu`): a dúvida "card vendido com campo obrigatório vazio" agora diz, campo a campo, por que o auditor não preencheu (Máquina de interesse vazia ou "Outro", Motor sem confiança alta, lead de outra origem, classe depende do preço negociado, etc.). Quando o card ainda não foi analisado (fila maior que 15 vendas por rodada), a mensagem diz isso.
- **Responsável no relatório:** lido do próprio card (topo ou formulário). Antes, card que não está na lista do Portal (consumível, RD: BMAX) saía como "(sem responsável no card)".
- **Mudanças de PCI/produto/classe:** a mudança feita pelo próprio auditor (`bmax_auditoria_correcoes`) ou pelo Agente PCI (`AuditLogs`, `agente_pci_gravou`) nos últimos 7 dias não gera aviso (ex.: Ilton). Para encerrar um aviso de mudança feita por pessoa, André, Julio ou Bruno comentam no card **"Mudança confirmada"** (pode completar com o motivo); vale o comentário posterior à mudança (`acharConfirmacaoMudanca`).
- **Influenciadores e nomes do campo Representante** (`src/services/influenciadores.js`): influenciadores = **SANTOS** e **RPC - Robertinho** (`AUDITOR_INFLUENCIADORES` substitui a lista). Regra do André (10/12/2026): **todo nome que é opção do campo Representante no Pipefy é válido** (representante BMax, representante/funcionário da Boxer de fora do BMax, ex.: Joyce Florencio, José Maria, ou influenciador) e **permanece preenchido**: nenhum robô troca pelo da cobertura um nome que não seja representante BMax (`mantemRepresentante`; sem o cadastro carregado, mantém qualquer nome). A checagem **22 `rep_sem_cadastro`** cobra ajuste só de **"Outro"** e de nome que não é opção do Pipefy, em card aberto ou vendido (perdido não conta); em 10/12 havia 12 cards com "Outro" fora de Perdidos.
- **Botões no e-mail para o aviso de mudança** (`auditorMudancaLink.service.js`, rotas `GET/POST /api/auditor/mudanca/:id/:acao`): cada aviso de mudança de PCI/produto/classe traz "✅ Está certa" (encerra o aviso) e "↩️ Voltar para X" (grava o valor anterior no Pipefy, comenta no card, registra como correção de robô para não virar novo aviso, encerra o aviso). Link assinado (HMAC com `AUDITOR_LINK_SECRET` ou `JWT_SECRET`), vale 14 dias; o GET só mostra a página com o botão e quem executa é o POST (pré-visualizador de e-mail não dispara nada). Log em AuditLogs (`auditor_mudanca_confirmada` / `auditor_mudanca_desfeita`). Comentar "Mudança confirmada" no card continua valendo. O botão na aba Auditor diário foi retirado (o André preferiu o e-mail/card).
- **Classe de preço pela nota do ZEN** (`classePrecoNota.service.js`): com a classe vazia num card vendido, o auditor pega o preço unitário líquido de cada máquina/laser/robô da nota ligada ao card (`bmax_venda_card_nf` + `bmax_venda_nf_item`) e inverte a fórmula da tabela 2 (pv_sp × mult_4_icms(UF) ÷ (1 − mult_total/100) × multiplicador da classe). Preenche só se bater com UMA classe com erro ≤ 0,15% (segmentos Boxer e Revenda; empate entre eles, itens discordando, desconto abaixo da Classe 1, acima da maior classe ou entre classes: não preenche e diz o motivo). Medição de 10/12: de 113 cards com nota, 19 batem com uma classe (12 iguais ao card, 6 diferentes, TUBOARTE vazio → Classe 4); o resto é preço negociado fora da tabela ou de tabela antiga. Card com classe já preenchida **nunca** é alterado (decisão do André, 10/12), mas a checagem **23 `classe_x_nota`** INFORMA quando a nota do ZEN indica outra classe (com responsável e link). **Só vendas fechadas a partir de 01/12/2026** (`CLASSE_DESDE`; data de fechamento ou entrada na fase vendida). **Sem nota ligada**, usa o Valor total do card como se fosse só a máquina de Máquina de interesse (um único modelo; ÷ quantidade escrita no card): se bater com uma classe (mesmos 0,15%), marca; com frete/outros itens não bate e nada é marcado. Teste em vendas já classificadas: o valor do card bateu em 9, 6 iguais à classe do card. As 6 divergências card × nota foram mandadas ao André em planilha (Classe_de_preco_card_x_nota_ZEN_10-12-2026.xlsx).
- **Máquina de interesse vazia em venda:** o auditor preenche com a opção do Pipefy quando Aplicação, Notas, Produtos, Produto recomendado, Histórico da conversa ou comentários citam UM único modelo (`maquinaDosTextos`; ex.: TUBOARTE "Plasma HARDCUT 82 CNC" → Hardcut 82). Dois modelos ou só termos genéricos: não adivinha. O Motor PCI já lia esses textos para o tipo de produto.
- **PCI 12A vendido** (PCI 12A, etiqueta "12A – Vendido (revenda)" ou 12A antigo do funil BMAX): quem vendeu foi a revenda; o auditor não cobra campos de venda Indústria nem gera dúvida. Só preenche o CEP vazio.
- **Fila das vendas:** em 10/12 eram 427 vendas a conferir, 15 por rodada (até 14 dias de espera). Agora vão primeiro as 135 com pendência real (15 por rodada, com o Motor) e, numa fila própria, as 291 que só precisam do CEP (25 por rodada, só consulta o CNPJ, sem o Motor; `MAX_CEP_POR_RODADA`). Venda antiga sem CEP achado não vira alerta.


## Auditor: vínculo card x nota do ZEN (10/12/2026, noite — casos MACOL, Agavi, Truck Ceg, Viviane, Rosman, Jjcorp, Scatto)

Código: `src/services/vendasZen.service.js` (regra do vínculo), `auditor.service.js` (`checarVendasZen`), `justificativaDivergencia.service.js`. Commits 7a83013, 05f86d0 (no ar 10/12 ~16h BRT), 9e83ec3, 252a935, f8dd98c, 07cc6d1 (no ar 10/12 noite).

- **Regra obrigatória (André):** a nota só é ligada ao card se bater nos TRÊS critérios: (1) mesmo CNPJ; (2) data aproximada: emitida até **30 dias** antes ou depois da data de fechamento do card (`JANELA_DIAS`); (3) valor igual com margem de **até 1%** (também vale a soma de 2 a 6 notas de venda). Acima de 1% NÃO liga: o aviso `venda_valor_zen` cita a nota mais parecida (data + valor) só como pista (`detalhe.pista`). Acabou a faixa "1% a 4% com valor sugerido". Medição dos 108 vínculos certos: mediana 0 dia, 90% entre −14 e +4 dias.
- **Distribuição entre cards do mesmo CNPJ** (`distribuirNotas`): antes cada card escolhia por valor, em ordem de fechamento (MACOL: o card de maio pegou a nota de junho de mesmo valor). Agora as notas são repartidas de uma vez, só entre pares válidos, pelo menor total de dias entre nota e fechamento (exata até 8 cards e 12 notas).
- **Só nota de venda** (`ehNotaDeVenda`): operação fiscal "Venda…" (inclui "Venda não contribuinte") e "Remessa venda futura". "Remessa demonstração" e outras nunca são ligadas (caso Viviane: card ligado à remessa de demonstração do LQ1550 do showroom). Sem operação informada: aceita.
- **Brinde** (`ehBrinde`, `paraConferir`): nota "Saída de brinde" NUNCA é ligada nem somada (não há comissão sobre brinde). Só é lida para o **tema 26 `venda_brinde_no_card`**: quando o card fica maior que a nota de venda exatamente no valor de uma nota de brinde do mesmo cliente (Rosman: card R$ 40.359 = venda R$ 40.120 + brinde R$ 239), avisa para o card ficar com o valor da venda.
- **Soma exata ganha** de nota única só aproximada (até 1% mas não exata).
- **Tema 24 `venda_mes_zen`:** nota ligada de mês diferente do fechamento do card (o mês influi na comissão). Medição de 10/12: 8 casos, todos com a nota no mês anterior.
- **Tema 25 `venda_cnpj_grupo`** (alta): card de venda com o CNPJ da própria empresa (`CNPJ_GRUPO` = Tekweld 13881630000164, ou notas do CNPJ em nome de Tekweld/Boxer Soldas). Nenhuma nota é ligada; pede o CNPJ/CPF do cliente.
- **Venda complementar** (caso Agavi): comentário de pessoa autorizada (André, Julio, Bruno ou `AUDITOR_JUSTIFICADORES`) "Divergência justificada: venda complementar de R$ valor" (sem a palavra "sem nota", decisão do André). `valorComplementar` lê o valor; o auditor só aceita se nota + complemento = valor do card (até 1%); senão continua cobrando e mostra quanto falta.
- **Política Comercial BMax V9, 10.2:** nota ~3% menor que o card (razão 0,965–0,975) traz a dica do desconto de PIX/à vista. Parcelado (20% + 8x) e cartão até 10x são SEM juros: parcelamento nunca explica card maior que a nota (a dica de juros de 10/12 foi revertida, c53dd45). Resumo da política em `.claude/memory/reference_bmax_politica_comercial.md`.
- **Aviso "sem nota":** agora diz a janela exata ("entre dd/mm e dd/mm, 30 dias antes/depois do fechamento").
- **Máquina do card no aviso de produto:** sai legível (`Outro`, não `["Outro"]`).
- **Limite conhecido:** o login do ZEN com o `.env` local devolve "auth 400" (credencial local antiga); em produção funciona. Conferência local só pelas notas guardadas em `bmax_venda_nf` (que guarda só as notas ligadas).

## Revenda desativada: fora do Motor e saque bloqueado (10/12/2026, caso WST inadimplente)

- **Onde:** Gestão → Revendas BMax → **Desativar** (PATCH `/api/admin/revendas-bmax/:id` com `ativo:false`), gravado em `comercial_revendas_bmax.ativo` no Supabase **boxer-sistemas**. Essa tabela é a fonte compartilhada: o Motor PCI (`bmax-motor`, `r.ativo !== false`), o Portal (`motorPciDados`/`motorPci`, `ativo=eq.true` nas listas) e os demais sistemas que leem o cadastro passam a ignorar a revenda na hora, sem deploy.
- **Efeitos:** (1) sai do Motor: nenhum lead novo é direcionado a ela (tela do Motor, Agente PCI e auditor); (2) **saque bloqueado** (`saque.service.revendaBloqueada`): pedir saque (revenda, representante em nome dela ou admin) e aprovar saque pendente devolvem erro; o saldo fica **congelado**, não é apagado, e volta a valer ao reativar.
- **Regra de bloqueio:** bloqueada = existe cadastro com o nome (nome, nome no RD ou grupo) e NENHUM deles ativo. Revenda com várias lojas no mesmo grupo (ex.: WST tem 3 cadastros, 2 ativos em 10/12) só fica bloqueada quando TODAS as lojas forem desativadas. Se o cadastro não puder ser consultado, o saque não é liberado (segurança).
- **Ainda NÃO bloqueia** (decisão pendente do André): login da revenda, novos créditos de cashback de vendas que fecharem, cards abertos que já estão com ela (PCI 12/12A).
- **Política:** Política Comercial BMax cap. 4: inadimplência zera a nota e tira a revenda do programa.
- **Blindagem por CNPJ (motorPciBlindagem):** só o vínculo de 60 dias depois de um card ENCERRADO com revenda inativa deixa de blindar o lead (o Agente PCI/auditor tratam como lead normal e o comentário avisa). Card ABERTO de revenda inativa continua blindado: a revenda termina o que já está com ela (decisão do André, 14/12/2026, caso WST). Se o cadastro não puder ser lido, a blindagem é mantida.
- **Validação (10/12/2026):** com as 3 lojas da WST inativas, o Motor no CEP 09930-270 (Diadema, endereço da WST) listou só revendas ativas no raio de 50 km (Aldesoldas 8,9 km, Metatrônica 10,3 km, Ultra Maquinas SP 0002/0006 15,5 km, AlugaASoldas 31,5 km).

## Conferência Portal x Pipefy x RD (14/12/2026)
Conferência card x ZEN SEM FRETE (14/12/2026, casos Automatsmart, Nespr, BR Indústria, Ambipar): o valor do card é o da venda sem frete. A NF traz o frete (R$ 120 a 178 por UF, Política V9 item 11) e o card não; o total do PEDIDO de venda do ZEN é o valor sem frete (ex.: NF 128814 R$ 3.379,85 = pedido 34145 R$ 3.259,85 + R$ 120). `vendasZen.service.js`: a nota casa com o card pelo total da NF OU pelo total do pedido (`n.pedidoTotal`), com a mesma tolerância de 1%, e só quando a NF é maior ou igual ao pedido (NF menor = faturamento parcial, não liga sozinha). O auditor (`checarVendasZen`) lê o pedido apenas das notas até 25% acima do card, na janela de ±30 dias. Em produção (leitura): 2 dos 13 vínculos em divergência passam a ligar (Automatsmart e Nespr); os outros 11 são divergência real ou nota fora da janela.
VALOR EXATAMENTE IGUAL (André, 14/12/2026): o objetivo é o Valor total do card igual ao do ZEN, ao centavo. A nota continua sendo LIGADA com folga de 1% (só para achar a venda), mas toda diferença maior que R$ 0,005 vira o alerta `venda_valor_exato` (tema 27 do e-mail): "ajustar o Valor total para R$ X". O valor certo é o total do pedido (sem frete) quando existe e fecha; senão o da nota; em várias notas, a soma. O auditor lê o pedido de toda nota até 25% acima do card, inclusive dentro de 1%. Não há correção automática do valor (mexe em comissão); só alerta. Hoje, 23 das 106 vendas ligadas têm diferença (leitura no banco). Faturamento parcial (card maior que a nota) segue como já definido; nota muito anterior ao fechamento (fora dos 30 dias) é caso antigo que o auditor em dia evita.
AGENTE ÚNICO BMax (15/12/2026), RELATÓRIO ÚNICO (substitui os e-mails antigos, sem chave de liga/desliga). SÓ EM DIA ÚTIL (15/12/2026): os crons do auditor em vercel.json são `0 9 * * 1-5` e `0 16 * * 1-5` (UTC; 06h e 13h Brasília), o despachante não recupera rodada de sábado/domingo (`diasUteis` na AGENDA) e, na segunda-feira, a seção do Agente PCI cobre sexta a domingo. O Agente PCI continua classificando cards todos os dias, a cada 10 minutos; os avisos aos representantes (cron agente-pci-resumo) continuam diários. O agente manda UM e-mail da equipe: "BMAX - Relatório do agente" (`auditor.service.montarEmail`). Manhã (06h Brasília): correções aplicadas, seção "Agente PCI: o que fez" (resumo do dia anterior + leads sem CNPJ, de `agentePciResumo.secaoDoDia`), quem precisa agir e os casos novos e pendentes. Tarde (13h): só sai se houver caso novo ou correção aplicada. Anexos: cards x NF do ZEN, ações por responsável e, de manhã, o detalhe do Agente PCI (a planilha separada de leads sem CNPJ foi eliminada: ela já está na seção e no detalhe). Destinatários: um lugar só, `agenteUnico.destinatarios()` = `EMAIL_AUDITOR` + equipe fixa (André, Lucas, marketing), sem duplicados. REMOVIDO: o e-mail diário separado do Agente PCI (`enviarResumoDiario`), o aviso por rodada do Agente PCI (`montarEmailAviso`, código morto desde 01/12), a lista fixa `DESTINATARIOS_AVISO`/`DESTINATARIOS_RESUMO`, a chave `AGENTE_EMAIL_UNICO` e a planilha de leads sem CNPJ. Continuam, por serem outro assunto: avisos aos representantes (e-mail para o REPRESENTANTE, cron `agente-pci-resumo`, que mantém o nome por causa da agenda do despachante), e-mails das robôs de prazo para as revendas, alertas operacionais dos robôs (vigia, despachante) e o e-mail do modo simulação do Agente PCI (só André, só em simulação). REGISTRO: as escritas seguem separadas (AuditLogs `agente_pci_*` x correções do auditor); unir quebraria o desfazer de cada um. ROBÔS DE PRAZO (`REGRAS_PRAZO` em `agenteUnico.service.js`): os 6 (pci12a-prazo, pcix-prazo, blindadas-prazo, pci12-followup, status-x-etapa, termos-prazos) estão catalogados no agente e acionáveis por `/api/cron/agente?escopo=prazo&regra=NOME&dry=1`; a lógica NÃO foi movida (fecham card e avisam revenda; mover um por vez com teste de equivalência; status-x-etapa e pci12-followup usam o adaptador legado rd.leads.service e precisam de revisão antes).
AGENTE ÚNICO BMax (15/12/2026), ETAPA 1 (ponto de entrada e chave únicos): `agenteUnico.service.js` junta o Agente PCI (`motorPciRunner`: cards novos em Lead, a cada 10 min, via despachante) e o auditor (`auditor.service` + `auditorCorrecoes`: todos os cards, 2x/dia) num ponto de entrada (`rodar({ escopo: "rapido" | "completo" })`) e numa chave (`AGENTE_MODO` = desligado | simulacao | gravar). Nenhuma regra foi reescrita: o rápido chama `motorPciRunner.rodar`, o completo chama `rodarAuditoria`. Sem AGENTE_MODO (ou inválido), cada parte segue a chave antiga (AGENTE_PCI_MODO e AUDITOR_CORRECOES), então o deploy não muda nada até a chave ser criada na Vercel. Com AGENTE_MODO=gravar, o Agente PCI grava e as correções do auditor ficam ligadas; simulacao simula os dois; desligado para o Agente PCI e deixa as correções em simulação. Rota manual: `/api/cron/agente?escopo=rapido|completo&dry=1` (mesma autenticação dos crons). O despachante e `/api/cron/auditor` passam a chamar o ponto de entrada único; a resposta ganha os campos `agente` e `escopo`. Próximas etapas: (2) registro único (AuditLogs `agente_pci_*` x correções do auditor) e um e-mail só; (3) os robôs de prazo (pci12a-prazo, pcix-prazo, blindadas-prazo, pci12-followup, status-x-etapa, termos-prazos) como regras do mesmo agente. Ficam separados: despachante (vigia independente), robôs de dinheiro (comissões, cashback, cheques) e sincronizações com o RD.
Auditor, ajustes de 14/12/2026 (noite): (1) DOIS CEPs: "CEP" (número) e "CEP da empresa" (texto com hífen) ficam sempre preenchidos; o auditor copia o preenchido para o vazio em cards abertos e vendidos (até 60 por rodada, em rodízio). (2) Venda 12A vendida pela revenda / fora do funil: o Representante VAZIO é preenchido pela cobertura do município (Motor); "Sem representante" é resposta e não se mexe. (3) Venda NOVA (fechada desde 03/12/2026): o Representante é corrigido pela cobertura quando é "Sem representante" ou difere dela; o robô de comissões recalcula sozinho. Revenda e venda anterior a 03/12 seguem só como proposta no e-mail (dinheiro retroativo). (4) Card aberto com Segmento "Não se aplica" e PCI vazio vira "Sem PCI". (5) Blindagem: idade de card encerrado passa a usar a "Data de fechamento" (o auditor escreve em card antigo e mexe no updated_at, o que rejuvenescia o vínculo de 60 dias).
Correções do caso Companhia Brasileira (14/12/2026, 2 cards abertos do mesmo CNPJ: Aldesoldas 12A x Metatrônica PCI 6):
- Causa 1: o robô dos 60 dias arquivava o 12A quando o CRM era o RD, e o card do Pipefy (cópia da migração de 18/11) ficou aberto; o robô pula linha arquivada. Correção: `pci12CardAberto.service.js`, chamado no cron `pci12a-prazo`, aplica o desfecho (vencido/perdido) do controle ao card aberto (fase final + etiqueta "12A – Prazo vencido" + comentário), só se o PCI ao vivo ainda é 12A; até 20 cards por rodada; idempotente. Cards na fase "Timming" já contam como fora do painel e não são movidos.
- Causa 2: a blindagem só olhava "RD: BMAX". Agora card PCI 12A aberto com revenda e prazo não vencido também protege o CNPJ.
- Causa 3: ninguém comparava cards abertos do mesmo CNPJ. O auditor passa a listar como dúvida (`cnpj_duplicado`) CNPJs com 2+ cards abertos de venda (fora "RD: Revenda"); só avisa, não altera.
- Leads de revenda da migração (etiqueta "RD: Revenda", Interesse vazio): o auditor preenche Interesse = Revenda só nos cards em Lead / Em contato e fora da Cristina, para entrar no roteamento (representante + Hub). Os 155 em Negociação (etapa "Representantes" no RD, criados de 03/2025 a 11/2026, já com o representante) NÃO são mexidos.
- Pipefy ao vivo 7.818 cards x cache do Portal 7.817 (1 Lead recém-criado). Os cards do Portal vêm do Pipefy (CRM_PROVIDER=pipefy por padrão); o arquivo rd.leads.service.js é só o adaptador legado.
- Tela de Performance, 12A em aberto = 21 = 18 do Pipefy + Ultra Maquinas x2 (assumidos em 14/12) + Ipanema M.S.B12 (PCI 12 com controle de prazo). 7 cards 12A abertos no Pipefy estão vencido/perdido no controle do Portal (Luitex Sumaré, Companhia Brasileira, Alcav Tech e 4 da WST: SJG, Atual Cargas, Aleizon, Modelação) e 5 linhas do controle de 19/11 não têm card no Pipefy.
- RD ainda tem 7.924 negociações; 319 sem card ligado no Pipefy (212 com card do mesmo CNPJ/nome, 107 sem). Formulário do site FORM REVENDA/REPRESENTANTES ainda grava só no RD (funil REVENDA - INTERNO, etapa Representantes).
- 13 CNPJs com 2+ cards abertos no Pipefy (planilha Documentação/Conferencia_Portal_Pipefy_RD_14-12-2026.xlsx). 13 negociações de teste do RD foram movidas para PERDIDOS | SEM PERFIL.

## Agente: janela, Perdidos, funis e valor exato (15 a 17/12/2026)
Estado completo e lições em `.claude/memory/project_bmax_agente_unico_estado_2026_12_17.md`; manual de operação em `MANUAL_OPERACAO_AGENTE.md`.
- **Janela fixa (`auditorCorrecoes.dentroDaJanelaPortal`):** só card criado desde 01/05/2026 (`data_de_cria_o_rd`, senão `created_at`) ou vendido com fechamento desde 01/09/2026. Em `rodar`, `idsForaDaJanela` (fora da janela OU fase "Perdidos…") alimenta um wrapper `barrar` sobre `updateCardField`, `updateCardAssignees`, `createComment` e mutações de `pipefyFetch`: qualquer escrita nesses cards lança "card X fora da janela do Portal: o auditor não grava". O laço principal e o espelho de CEP também filtram a janela (commits cbb63ee, eaf3038). Foi removida a exceção antiga de "CEP vazio em venda antiga".
- **Perdidos é intocável** em qualquer data (c72b972).
- **Funil por etiqueta (`tipoFunil`, `etiquetasEfetivasDoCard`):** industria / bmax / revenda; sem etiqueta de funil ou SDR = industria. Para não-Indústria o auditor completa só CEP (2 campos), cidade, estado, CNPJ, interesse, etiqueta, responsável e representante (`verificarRepresentanteBmax` para RD: BMAX: representante da negociação do Portal, senão o do Motor; só vazio/"Sem representante"); nunca PCI, segmento, revenda/loja, classe, valor ou ZEN. `limparFunilDuplo` apaga a etiqueta de funil extra quando há duas (vale Indústria). `motorPciAgente.montarPlano` devolve `acao: "ignorar"` para cards só Revenda/BMAX (6520e5d).
- **Valor exato (`vendasZen.service.js`):** `esperado` do alerta `venda_valor_exato` (tema 27) = total do PEDIDO (sem frete) sempre que uma nota única cobre o pedido inteiro (`n.total >= pedidoTotal - 0.05`), mesmo com o card no total da NF; faturamento parcial (NF menor que o pedido) não troca pelo pedido. `bateNota`/`pedidoValeParaCard` seguem com folga de 1% só para ligar a nota ao card. Caso Ambipar (1479801338) e outros 2 (d5a0fdd). O auditor só avisa; nunca grava Valor total.
- **Reversão de 15/12:** 525 edições fora da janela (espelho de CEP sem filtro + exceção de venda antiga) revertidas no Pipefy com releitura; correções marcadas `desfeito_em`; 4 cards do Agente PCI via `AuditLogs.desfazer`.
- **Cobertura de testes:** `auditorCorrecoes.service.test.js` (janela, funil, funil duplo, representante BMAX) e `vendasZen.service.test.js` (valor exato com frete e faturamento parcial). Suíte: 52 suítes, 764 testes.

## Auditor: "Produto provável" no campo Produtos (17/12/2026)

Regra do André: além do Segmento de produto (Máquinas/Laser/Robo), o auditor passa a tentar preencher também o campo **Produtos** (texto livre) quando ele está vazio — nunca sobrescreve um valor já existente. Código: `produtoProvavelPelaAnalise` (`auditorCorrecoes.service.js`), chamada tanto na correção de vendidos quanto na de cards abertos (**desacoplada** da checagem de Segmento/Estado — roda em qualquer card industrial aberto com Produtos vazio, não só revenda incompleta).
- **Confiança do Motor PCI < alta**: grava só o segmento (mesmo texto que já iria pro campo Segmento de produto).
- **Confiança alta**: tenta, nesta ordem, (1) um **modelo exato** citado no card/conversa/comentários (`pistasCard.extrairPistas().modelos`: códigos LQ/RM/Hardmig/AluTIG) batendo contra a Tabela de Preços Boxer (`catalogoProdutos.encontrarModeloExato`, só itens tipo **equipamento** — peças/acessórios que citam o mesmo modelo no nome, ex. "Placa de controle ALUTIG200ACDC", não contam nem geram falsa ambiguidade: achado real, card 1490090485); (2) sem modelo no texto, o modelo já resolvido na "Máquina de interesse" (`analise.catalogo.modelo`); (3) sem modelo nenhum, mas com um **único** processo de solda citado em texto livre sem código (MIG/MAG/TIG/Plasma/Multiprocesso, `pistasCard.extrairPistas().processos`) e produto tipo "maquina" (laser/robô não têm essa subdivisão): grava "Máquinas (MIG)" — achado real, card 1490303625, "Indicada linha MIG da Boxer" sem nenhum código de modelo. Mais de um modelo ou mais de um processo citado = ambíguo, não adivinha (cai no segmento puro).
- **Modo de teste por card único**: `GET /api/cron/auditor?dry=1&card=<id do Pipefy>` roda só as correções automáticas pra ESSE card (busca ao vivo, sem escanear o pipe inteiro nem gastar cota à toa), ignorando o resto da rodada e sem mandar e-mail. Threading: `app.js` → `agenteUnico.service.rodar({ escopo: "completo", cardId })` → `auditor.service.rodarAuditoria({ cardId })` → `auditorCorrecoes.rodar({ cardId })`.

- **Máquina de interesse pela NF em qualquer opção (18/12/2026):** na correção pela nota do ZEN (planejarCorrecaoPelaNota, achado enda_produto_zen), os itens da NF são classificados em QUALQUER opção da lista (maquinasDaNf: item cujo nome abre a opção; consumível/acessório pela tabela de preços Boxer ou palavra-chave vira Consumíveis). O auditor troca a máquina quando o card está Outro/vazio ou quando a máquina do card não tem nenhuma opção em comum com a nota (nota de valor igual, ex.: card Laser LQ1550 e NF de óculos); se o card já bate com parte da nota, não mexe. O Segmento acompanha (ex.: só Consumíveis -> Não se aplica). Sem a opção Consumíveis na lista, itens de consumível são ignorados.

- **Regras de 21/12/2026 (auditor + Agente PCI):** (1) **Sem PCI => Sem revenda + Sem representante** em venda da janela (consumível/acessório também Segmento Não se aplica): `verificarVendidos` lê o card ao vivo, só grava se ainda estiver Sem PCI, registra em `bmax_auditoria_correcoes` e comenta ("Sem PCI não gera comissão e não entra no projeto BMax"). (2) **PCI de venda fora da linha é trocado direto** quando o Motor define PCI com confiança alta e a revenda e o representante do próprio card já batem com o Motor (ou ambos Sem): só o PCI estava errado (`planejarRevisaoVenda`, casos Dione e Pollo). Se revenda ou representante divergem, continua só proposta. (3) **Alerta "auditor ficou Nh sem rodar"** ignora sábado e domingo (`horasUteisEntre`; o cron do auditor é segunda a sexta). (4) **Agente PCI lê os comentários** do lead (sem os do próprio sistema) quando o card não traz máquina/segmento/aplicação/histórico: lead do site com "Máquina de interesse: Alutig 350" só nos comentários agora chega ao Motor como histórico da conversa. Classe de preço continua só sugerida em PCI 12 (escolha manual nos demais).

## PCI12A vencido: responsável devolvido ao vendedor técnico (20-21/12/2026)

Gap relatado pelo André via Pipefy (caso "ANDRE TROIANI DA COSTA LTDA"): quando os 60 dias do PCI12A venciam sem a revenda marcar venda nem perda, o robô `pci12a-prazo` (`app.js`) só arquivava o card (etiqueta + fechamento + motivo + observação + comentário) — o campo Responsável ficava com André (dono fixo da revenda) e ninguém do time de vendedores Boxer ficava sabendo que o lead talvez valesse a pena retomar.

- **Correção (`app.js`, ramo `vencido`):** antes de chamar `registrarVencido`, o robô agora resolve o vendedor técnico da região com `lerPlanilhaResponsavel(cidade, estado)` (`responsavel.service.js`, mesma planilha já usada no caminho PCI12B) e, se encontrado, atualiza o Responsável do lead (`updateLead(dealId, { data: { owner_id } })`) via `RD_OWNERS` (`constants.js`).
- **Melhor esforço:** se não achar responsável pro município, o campo Responsável fica como está (com André), só loga um `logger.warn` — o resto do arquivamento (etiqueta, fechamento, motivo, observação, `marcarArquivado12a`, `registrarResultado12a`) segue normalmente de qualquer forma.
- **Comentário do card:** `registrarVencido` (`pci12Rastreio.service.js`) ganhou um 3º argumento `{ responsavelNome }`; quando preenchido, o comentário automático do arquivamento passa a citar quem recebeu o card de volta e por quê ("Responsável devolvido para Nome — vale tentar contato também, a revenda pode já ter falado com o cliente mas não fechou.").

## PCI12A "Vendido - aguardando estoque": fôlego de 60 dias + aviso no auditor (21/12/2026)

Segundo caso trazido pelo André (card real "João - Compras Detroit Brasil", id 1479772706): a revenda já fecha a venda com o cliente final, mas falta a máquina chegar no estoque pra Boxer faturar pra revenda — o botão "Marcar como Vendido" (exige valor final, reflete o faturamento da Boxer) só faz sentido depois disso. Sem nenhum status pra esse meio-termo, o robô dos 60 dias via esses cards como "sem resposta" e arquivava como SEM RETORNO — e, com a correção acima, devolveria o card ao vendedor com uma mensagem de "tente contato também" mesmo a venda já estando fechada.

- **Novo status** `"Vendido - aguardando estoque"` (`negociacaoStatus.service.js`, também replicado em `ANDAMENTO_STATUS` de `public/js/leads.js`): selecionável no mesmo dropdown de andamento de sempre; grava em `bmax_lead_andamento` e posta anotação no card via `registrar(...)`, sem plumbing extra.
- **Fôlego de +60 dias corridos** (`PRAZO_EXTRA_AGUARDANDO_ESTOQUE_DIAS`, função pura `aindaNoPrazoDeEstoque(ultimoAndamento, agora)`), contado a partir de QUANDO a revenda marcou o status (não do `assumido_em` original). O cron `pci12a-prazo` busca em lote o último andamento de todos os PCI12A em aberto (`ultimosPorDeal`) e, ao chegar nos 60 dias normais, pula o arquivamento enquanto esse fôlego valer (`resultado.aguardandoEstoque++`). Não pausa pra sempre: marcar o status de novo reinicia o fôlego a partir da nova marcação; se vencer sem a venda fechar de fato, arquiva normalmente (mesmo fluxo de devolução de responsável acima).
- **Aviso no auditor diário:** novo tema "12b. PCI12a vendido, aguardando estoque pra faturar (acompanhamento)" (`checarPci12aAguardandoEstoque`, `auditor.service.js`; helper puro `aguardandoEstoque` em `auditorCards.service.js`), agrupado por revenda/representante, com os dias desde que o status foi marcado — só acompanhamento, não é cobrança (usa o renderizador genérico de bloco/item do e-mail, não o `blocoCobranca12a`).

## Limite de reaviso do alerta de erro + 429/Idempotency-Key no Resend (21/12/2026)

Levantamento de outro Claude (`Documentação/16-envio-automatico-de-email.md`) sobre risco de estourar o limite de envio de e-mail apontou que `errorMiddleware.js` mandava um e-mail (`alertarAdminErro`) por TODA requisição que caísse em erro 500, sem nenhum controle — diferente de `roboMonitor.service.js`, que já reavisa no máximo 1x/24h por robô.

- **Novo serviço `erroAlertas.service.js`** (tabela nova `bmax_erros_alertados`, criada automaticamente): `podeAlertar(method, url, mensagem)` monta uma chave normalizada (rota sem id numérico/uuid + mensagem do erro) e só deixa alertar de novo depois de `ERRO_REAVISO_MINUTOS` (variável de ambiente, padrão 60); enquanto dentro da janela, só incrementa `ocorrencias` e não manda e-mail. Falha na própria checagem (banco fora do ar) cai aberta: alerta mesmo assim, pra nunca perder um alerta de verdade.
- **`errorMiddleware.js`** chama `podeAlertar` antes de `alertarAdminErro`; quando há ocorrências acumuladas desde o último aviso, isso entra no corpo do e-mail. Continua fire-and-forget: a resposta de erro 500 ao usuário nunca espera essa checagem.
- **De quebra (itens §5.1/§5.2 do mesmo levantamento, só neste sistema por ora):** `email.service.js` (`sendEmail`) passa a tratar o `429` do Resend com retry e backoff — até 3 tentativas, respeitando o header `Retry-After` quando enviado, senão backoff crescente (500ms, depois 1s); qualquer outro erro continua sem retry. Toda chamada manda `Idempotency-Key` (mesma chave em todas as tentativas de uma mesma chamada), pra o Resend não duplicar o e-mail se a própria função serverless reenviar a requisição após um timeout.
- **Ainda não feito** (fora do pedido original): o mesmo tratamento de 429/Idempotency-Key nos outros sistemas que usam Resend (Hub, Hub novo, GVX, Monitor de Pedidos, Requisições); o webhook de bounce/reclamação do Resend (§5.3 do levantamento).
- **Limpeza (21/12/2026):** removido `resend.service.js`, código morto que duplicava `email.service.js` quase byte a byte (inclusive mandava senha em texto claro em `sendWelcomeEmail`) e não era importado em lugar nenhum do projeto.
