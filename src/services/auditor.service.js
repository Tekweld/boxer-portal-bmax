const { sequelize } = require("../database");
const { QueryTypes } = require("sequelize");
const { sendEmail } = require("./email.service");
const { ESPERADOS, LIM_CREDITOS_24H, LIM_VALOR_24H } = require("./roboMonitor.service");
const A = require("./auditorCards.service");
const R = require("./auditorRelatorio.service");
const Corr = require("./auditorCorrecoes.service");
const AgenteZen = require("./agenteZen.service");
const C = require("../config/constants");
const { logger } = require("../logger");

// AUDITOR DIÁRIO (25/11/2026). REGRA ATUAL (André, 03/12/2026): o auditor CORRIGE sozinho o que tem CERTEZA (ver auditorCorrecoes.service.js: etiqueta
// "RD: Indústria" e responsável nos dois campos, validando o PCI com o Motor PCI) e deixa comentário no card; só AVISA o que tem dúvida ou não
// consegue resolver. Etiquetas: só acrescenta e só remove as que ele mesmo inseriu. (A regra antiga, "só avisa, nunca corrige", foi SUBSTITUÍDA.)
// As checagens abaixo apenas leem; o que ele grava no Portal são as tabelas dele (bmax_auditoria_*). O e-mail vai só para EMAIL_AUDITOR e só quando há
// achado novo ou um achado antigo que venceu o lembrete semanal. Um achado continua "aberto" até uma rodada não o encontrar mais; checagem que falhou
// ao rodar NUNCA marca seus achados como resolvidos.

const REAVISO_DIAS = 7;
const DIAS_MUDANCA_ABERTA = 3;      // uma mudança de PCI/produto/classe fica "aberta" por 3 dias e some sozinha
const LIMITE_LINHAS_EMAIL = 12;     // por tipo de checagem; o resto fica na aba Auditor diário
const TOLERANCIA_SALDO = 0.01;

const brl = x => "R$ " + Number(x).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const hojeBRT = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
const maquinaLegivel = m => { try { const a = JSON.parse(m); if (Array.isArray(a)) return a.join(", "); } catch (e) { /* texto simples */ } return String(m || "").trim(); };
const dataBr = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || "")); return m ? `${m[3]}/${m[2]}/${m[1]}` : "?"; };
const linkCard = id => (/^\d+$/.test(String(id)) ? `https://app.pipefy.com/open-cards/${id}` : null);
const VENDA = new Set([C.RD_STAGE_VENDIDO, C.RD_STAGE_VENDA_EFETIVADA, C.RD_STAGE_ENTREGA_TECNICA]);

// ─── Contexto: tudo que as checagens leem de fora (CRM e banco). Em teste é substituído por dados falsos. ──────────────────

function lerCard(deal, get) {
    return {
        id: String(deal.id || deal._id || ""), rdId: deal.rd_deal_id ? String(deal.rd_deal_id) : null, nome: deal.name || "",
        pci: get(deal, "PERFIL PCI"), segmento: get(deal, "SEGMENTO DE PRODUTO"), classe: get(deal, "CLASSE DE PREÇO"),
        revenda: get(deal, "REVENDA/LOJA"), representante: get(deal, "REPRESENTANTE"), responsavel: deal.user && deal.user.name ? String(deal.user.name).trim() : "", maquina: get(deal, "MÁQUINA DE INTERESSE"),
        valor: Number(deal.amount_total || 0), etapaId: deal.deal_stage ? deal.deal_stage.id : null, criadoEm: deal.created_at || null, deal,
        cnpj: String(get(deal, "CNPJ") || "").replace(/\D/g, ""), fechadoEm: deal.closed_at || deal.updated_at || null,
    };
}

function criarContexto({ dryRun, rodada = "manual" }) {
    let cache = null;
    return {
        dryRun, rodada, avisos: [],
        async cards() {
            if (!cache) {
                const rd = require("./rd.leads.service");
                cache = (await rd.getLeads("admin", "adm")).map(d => lerCard(d, rd.getCustomField));
            }
            return cache;
        },
        desfechoDoCard: d => require("./pci12Desfecho.service").desfechoDoCard(d),
        zen: { configurado: () => require("./zenNf.service").configurado(), notasDoCnpj: c => require("./zenNf.service").notasDoCnpj(c), itensDaNota: id => require("./zenNf.service").itensDaNota(id), pedidoDeVenda: id => require("./zenNf.service").pedidoDeVenda(id), tabelaBmax: () => require("./zenNf.service").tabelaBmax() },
        db: {
            async snapshot() {
                const rows = await sequelize.query(`SELECT card_id, pci, produto, classe FROM bmax_auditoria_cards_ultimo`, { type: QueryTypes.SELECT });
                return new Map(rows.map(r => [r.card_id, r]));
            },
            async creditados() {
                const rows = await sequelize.query(`SELECT DISTINCT lead_id FROM bmax_transacoes WHERE tipo = 'credito' AND lead_id IS NOT NULL`, { type: QueryTypes.SELECT });
                return new Set(rows.map(r => String(r.lead_id)));
            },
            // Saldo líquido de comissão por card (lead do Pipefy ou id antigo do RD) junto do card no cache do Pipefy, inclusive cards FORA do escopo,
            // que a lista do robô (getLeads) já descarta e por isso nunca estorna
            async creditosComCard() {
                return sequelize.query(
                    `WITH liq AS (
                        SELECT lead_id, tipo_agente, revenda, SUM(CASE WHEN tipo = 'credito' THEN valor ELSE -valor END)::float AS liquido
                          FROM bmax_transacoes WHERE lead_id IS NOT NULL GROUP BY 1, 2, 3
                         HAVING SUM(CASE WHEN tipo = 'credito' THEN valor ELSE -valor END) >= 0.01)
                     SELECT liq.lead_id, liq.tipo_agente, liq.revenda, liq.liquido, c.card_id::text AS card_id, c.card
                       FROM liq LEFT JOIN bmax_rd_pipefy_map m ON m.rd_deal_id = liq.lead_id
                       JOIN bmax_pipefy_cache_cards c ON c.card_id::text = COALESCE(m.pipefy_card_id::text, liq.lead_id)`, { type: QueryTypes.SELECT });
            },
            // Cards do cache do Pipefy com CNPJ preenchido (o filtro pela raiz da própria empresa é feito em achadosCnpjProprio)
            async cardsComCnpj() {
                return sequelize.query(
                    `SELECT c.card_id::text AS card_id, c.card FROM bmax_pipefy_cache_cards c
                      WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(c.card->'fields') f WHERE f->'field'->>'id' = 'cnpj' AND COALESCE(f->>'value', '') <> '')`,
                    { type: QueryTypes.SELECT });
            },
            async pcixPrazos() {
                return sequelize.query(`SELECT deal_id, iniciado_em FROM bmax_pcix_prazo WHERE encerrado_em IS NULL`, { type: QueryTypes.SELECT });
            },
            async ultimaRodadaAgendada() {
                const r = await sequelize.query(`SELECT iniciado_em FROM bmax_auditoria_execucoes WHERE rodada <> 'manual' ORDER BY iniciado_em DESC LIMIT 1`, { type: QueryTypes.SELECT });
                return r[0] ? new Date(r[0].iniciado_em) : null;
            },
            async mudancasRecentes() {
                return sequelize.query(
                    `SELECT id, card_id, campo, valor_antes, valor_depois, nome, revenda, severidade, detectado_em FROM bmax_auditoria_card_mudancas
                      WHERE detectado_em > now() - make_interval(days => :d) ORDER BY detectado_em DESC`, { replacements: { d: DIAS_MUDANCA_ABERTA }, type: QueryTypes.SELECT });
            },
            // Campos que os ROBÔS mudaram nos últimos dias (auditor em bmax_auditoria_correcoes, Agente PCI no AuditLogs): "card:campo" com campo = pci/produto/classe
            async mudancasDosRobos(dias = 7) {
                const mapa = { perfil_pci: "pci", segmento_de_produto: "produto", classe_de_pre_o: "classe" };
                const out = new Set();
                const cor = await sequelize.query(`SELECT card_id::text AS card, campo FROM bmax_auditoria_correcoes WHERE criado_em > now() - make_interval(days => :d) AND campo IN ('perfil_pci','segmento_de_produto','classe_de_pre_o')`, { replacements: { d: dias }, type: QueryTypes.SELECT });
                for (const r of cor) out.add(`${r.card}:${mapa[r.campo]}`);
                const ag = await sequelize.query(`SELECT entity_id AS card, metadata FROM "AuditLogs" WHERE username = 'agente-pci' AND action = 'agente_pci_gravou' AND "createdAt" > now() - make_interval(days => :d)`, { replacements: { d: dias }, type: QueryTypes.SELECT });
                for (const r of ag) { const m = typeof r.metadata === "string" ? JSON.parse(r.metadata) : (r.metadata || {}); for (const x of m.campos || []) if (mapa[x.campo]) out.add(`${r.card}:${mapa[x.campo]}`); }
                return out;
            },
            // grava as mudanças e atualiza o retrato (só as linhas novas ou alteradas) na mesma transação
            async gravar(mudancas, linhas) {
                await sequelize.transaction(async (transaction) => {
                    for (const m of mudancas) {
                        await sequelize.query(
                            `INSERT INTO bmax_auditoria_card_mudancas (card_id, campo, valor_antes, valor_depois, nome, revenda, severidade)
                             VALUES (:card_id, :campo, :antes, :depois, :nome, :revenda, :severidade)`, { replacements: m, type: QueryTypes.INSERT, transaction });
                    }
                    for (let i = 0; i < linhas.length; i += 400) {
                        const p = linhas.slice(i, i + 400);
                        await sequelize.query(
                            `INSERT INTO bmax_auditoria_cards_ultimo (card_id, pci, produto, classe, nome, revenda)
                             SELECT * FROM unnest(ARRAY[:ids]::text[], ARRAY[:pcis]::text[], ARRAY[:produtos]::text[], ARRAY[:classes]::text[], ARRAY[:nomes]::text[], ARRAY[:revendas]::text[])
                             ON CONFLICT (card_id) DO UPDATE SET pci = EXCLUDED.pci, produto = EXCLUDED.produto, classe = EXCLUDED.classe,
                                nome = EXCLUDED.nome, revenda = EXCLUDED.revenda, atualizado_em = now()`,
                            { replacements: { ids: p.map(x => x.card_id), pcis: p.map(x => x.pci), produtos: p.map(x => x.produto), classes: p.map(x => x.classe), nomes: p.map(x => x.nome), revendas: p.map(x => x.revenda) }, type: QueryTypes.INSERT, transaction });
                    }
                });
            },
            async prazos12a(ids) {
                if (!ids.length) return new Map();
                const rows = await sequelize.query(`SELECT deal_id, assumido_em, resultado FROM bmax_pci12a_prazo WHERE deal_id IN (:ids)`, { replacements: { ids }, type: QueryTypes.SELECT });
                return new Map(rows.map(r => [String(r.deal_id), r]));
            },
            async andamentos(ids) { return require("./negociacaoStatus.service").ultimosPorDeal(ids); },
            // Cheques de cashback (bmax_saques) e o que o ZEN diz deles (bmax_cheque_uso). Ver chequeUso.service.js e scripts/sql/cheques-uso-27-11-2026.sql
            cheques: {
                // usos guardados pelo robô cheques-zen, com o estado ATUAL do cheque no Portal (utilizado_em pode ter sido marcado depois da leitura)
                async usos() {
                    return sequelize.query(`SELECT u.codigo_cheque, u.pedido_id, u.codigo_existe, u.cliente_nome, u.cliente_cnpj, u.pedido_total, u.pedido_data, u.pedido_status, u.pedido_perfil, u.vendedor_nome,
                               s.revenda, s.tipo_uso, s.valor AS valor_cheque, s.status AS cheque_status, s.utilizado_em AS cheque_utilizado_em
                          FROM bmax_cheque_uso u LEFT JOIN bmax_saques s ON s.codigo_cheque = u.codigo_cheque`, { type: QueryTypes.SELECT });
                },
            },
            // Fatos da venda (Pipefy x ZEN) guardados para o Portal e para a visão de margem. Ver vendaNfSync.service.js e scripts/sql/vendas-nf-27-11-2026.sql
            vendaNf: {
                async nfsComItens() {
                    const rows = await sequelize.query(`SELECT DISTINCT nf_id FROM bmax_venda_nf_item`, { type: QueryTypes.SELECT });
                    return new Set(rows.map(r => String(r.nf_id)));
                },
                // itens já guardados (evita reler o ZEN a cada rodada): Map nf_id -> [{ codigo, descricao, modelo }]
                async itens(ids) {
                    if (!ids.length) return new Map();
                    const rows = await sequelize.query(`SELECT nf_id, produto_codigo AS codigo, produto_descricao AS descricao, tabela_bmax_modelo AS modelo FROM bmax_venda_nf_item WHERE nf_id IN (:ids)`, { replacements: { ids }, type: QueryTypes.SELECT });
                    const m = new Map();
                    for (const r of rows) { const k = String(r.nf_id); if (!m.has(k)) m.set(k, []); m.get(k).push({ codigo: r.codigo || "", descricao: r.descricao || "", modelo: r.modelo || "" }); }
                    return m;
                },
                gravar: regs => require("./vendaNfSync.service").gravar(sequelize, regs),
            },
        },
    };
}

// ─── Checagens (cada uma devolve uma lista de achados; só lê) ─────────────────────────────────────────────

// Saldo guardado (bmax_saldo) x soma dos lançamentos (bmax_transacoes). Fonte única do saldo = razão (regra de 25/11).
async function checarSaldoVsRazao() {
    const linhas = await sequelize.query(
        `SELECT COALESCE(s.tipo_agente, t.tipo_agente) AS tipo_agente, COALESCE(s.revenda, t.revenda) AS nome,
                s.saldo::float AS saldo, COALESCE(t.soma, 0)::float AS soma, (s.id IS NULL) AS sem_carteira
           FROM bmax_saldo s
           FULL OUTER JOIN (
                SELECT tipo_agente, revenda, SUM(CASE WHEN tipo = 'credito' THEN valor ELSE -valor END) AS soma
                  FROM bmax_transacoes GROUP BY tipo_agente, revenda
           ) t ON t.tipo_agente = s.tipo_agente AND t.revenda = s.revenda`,
        { type: QueryTypes.SELECT }
    );
    const achados = [];
    for (const l of linhas) {
        const saldo = l.sem_carteira ? 0 : Number(l.saldo || 0);
        const dif = Number((saldo - l.soma).toFixed(2));
        if (Math.abs(dif) < TOLERANCIA_SALDO) continue;
        achados.push({
            chave: `saldo_vs_razao:${l.tipo_agente}:${l.nome}`,
            grupo: "dinheiro", checagem: "saldo_vs_razao",
            severidade: Math.abs(dif) >= 100 ? "alta" : "media",
            titulo: l.sem_carteira
                ? `Há lançamentos sem carteira de saldo: ${l.tipo_agente} "${l.nome}" (soma dos lançamentos ${brl(l.soma)})`
                : `Saldo da carteira ${l.tipo_agente} "${l.nome}" difere da soma dos lançamentos em ${brl(dif)}`,
            detalhe: { tipo_agente: l.tipo_agente, carteira: l.nome, saldo_guardado: saldo, soma_dos_lancamentos: l.soma, diferenca: dif },
            acao: "NÃO corrigir o saldo ainda. Primeiro conferir no Extrato de Comissões se o erro está nos lançamentos (duplicidade, crédito sem débito, estorno).",
        });
    }
    return achados;
}

// Volume de créditos em 24h acima do limite do monitor dos robôs (incidente de 24/11). Só lê; não envia o e-mail do monitor.
// COMISSÃO EM VENDA FORA DO ESCOPO BMAX (André, 09/12/2026): consumível ou produto fora da tabela BMax não gera comissão. O robô de comissões não
// enxerga essas vendas (getLeads as descarta antes do cálculo), então crédito antigo ou lançado à mão nelas fica para sempre. O auditor só AVISA;
// o estorno é decisão do André (em 09/12/2026 foram estornados 18 cards, R$ 1.469,14). Um achado por card, com as contas e os valores.
function achadosCreditoForaEscopo(rows) {
    const E = require("./escopoBmax.service");
    const campo = (card, id) => { const f = ((card && card.fields) || []).find(x => x.field && x.field.id === id); return f && f.value != null ? String(f.value) : ""; };
    const porCard = new Map();
    for (const r of rows) {
        const card = typeof r.card === "string" ? JSON.parse(r.card) : (r.card || {});
        const maquina = campo(card, "m_quina_de_interesse"), segmento = campo(card, "segmento_de_produto"), pci = campo(card, "perfil_pci");
        let pciEscopo = pci; try { pciEscopo = E.pciParaEscopo(pci, card.created_at, false); } catch (_) { /* usa o PCI como está */ }
        const motivo = E.motivoForaDoEscopo(maquina, segmento, pciEscopo);
        if (!motivo) continue;
        const id = String(r.card_id);
        const a = porCard.get(id) || { id, titulo: String(card.title || id).trim(), motivo, maquina, pci, responsavel: campo(card, "respons_vel").replace(/^\[\s*"?|"?\s*\]$/g, "").trim(), contas: [], total: 0 };
        a.contas.push({ conta: r.revenda, agente: r.tipo_agente, valor: Number(Number(r.liquido).toFixed(2)), lead: r.lead_id });
        a.total = Number((a.total + Number(r.liquido)).toFixed(2));
        porCard.set(id, a);
    }
    return [...porCard.values()].map(a => {
        const oQue = a.motivo === "consumivel" ? "consumível" : "produto fora da tabela BMax";
        return {
            chave: `credito_fora_escopo:${a.id}`, grupo: "dinheiro", checagem: "credito_fora_escopo", severidade: "alta",
            titulo: `"${a.titulo}": ${brl(a.total)} de comissão creditada em venda fora do escopo BMax (${oQue}: ${String(a.maquina).replace(/[\[\]"]/g, "").slice(0, 60)}) para ${a.contas.map(c => `${c.conta} ${brl(c.valor)}`).join(", ")}`,
            detalhe: { card: a.id, nome: a.titulo, motivo: a.motivo, maquina: a.maquina, pci: a.pci, total: a.total, contas: a.contas, responsavel: a.responsavel || "(ninguém)" },
            link: linkCard(a.id),
            acao: "Consumível ou produto fora da tabela BMax não gera comissão, e o robô não estorna sozinho. Conferir a venda: se o card estiver certo, decidir o estorno; se a Máquina de interesse estiver errada, corrigir no Pipefy.",
        };
    });
}

async function checarCreditoForaEscopo(ctx) {
    return achadosCreditoForaEscopo(await ctx.db.creditosComCard());
}

// CNPJ DA PRÓPRIA EMPRESA (André, 10/12/2026): card com o CNPJ da Tekweld/Boxer é teste ou cadastro errado (caso Bianca Trevizan, PCI 12 que
// aparecia para a Ultra). O Portal já esconde o card ABERTO da revenda/representante; o auditor só AVISA. Perdidos ficam de fora. Venda fechada
// só é apontada se o card foi criado a partir de CNPJ_PROPRIO_VENDAS_DESDE (a venda real da Viviane Gueiros Belo, de 30/11, fica como está).
const CNPJ_PROPRIO_VENDAS_DESDE = new Date("2026-12-10T00:00:00-03:00");
function achadosCnpjProprio(rows) {
    const { ehCnpjProprio } = require("./cnpjProprio");
    const campo = (card, id) => { const f = ((card && card.fields) || []).find(x => x.field && x.field.id === id); return f && f.value != null ? String(f.value) : ""; };
    const achados = [];
    for (const r of rows) {
        const card = typeof r.card === "string" ? JSON.parse(r.card) : (r.card || {});
        const cnpj = campo(card, "cnpj");
        if (!ehCnpjProprio(cnpj)) continue;
        const fase = String((card.current_phase && card.current_phase.name) || "").trim();
        if (/^perdid/i.test(fase)) continue;
        const venda = /venda efetiva|entrega t[eé]cnica/i.test(fase);
        if (venda && !(new Date(card.created_at) >= CNPJ_PROPRIO_VENDAS_DESDE)) continue;
        const id = String(r.card_id), titulo = String(card.title || id).trim();
        const pci = campo(card, "perfil_pci"), revenda = campo(card, "revenda_loja"), rep = campo(card, "representante");
        achados.push({
            chave: `cnpj_proprio:${id}`, grupo: "cards", checagem: "cnpj_proprio", severidade: venda ? "alta" : "media",
            titulo: `"${titulo}" (${fase || "sem fase"}${pci ? ", " + pci : ""}${revenda ? ", " + revenda : ""}) usa o CNPJ da própria empresa (${cnpj})`,
            detalhe: { card: id, nome: titulo, fase, cnpj, pci, revenda, representante: rep, venda },
            link: linkCard(id),
            acao: venda
                ? "Venda com o CNPJ da própria empresa: conferir o cliente real e corrigir o CNPJ no Pipefy antes de a comissão ser creditada."
                : "Teste ou cadastro errado: o Portal já esconde este card da revenda e do representante. Corrigir o CNPJ do cliente ou mover para Perdidos.",
        });
    }
    return achados;
}

async function checarCnpjProprio(ctx) {
    return achadosCnpjProprio(await ctx.db.cardsComCnpj());
}

// NOME NO CAMPO REPRESENTANTE A AJUSTAR (André, 10/12/2026): opção do Pipefy é sempre válida (representante BMax, representante/funcionário Boxer de fora
// do BMax ou influenciador). Cobra só "Outro" e nome que não é opção do Pipefy, em card em aberto ou vendido (perdido não interessa).
async function checarRepSemCadastro(ctx) {
    const I = require("./influenciadores");
    const perdido = new Set([C.RD_STAGE_PERDIDO, C.RD_STAGE_PERDIDO_REVENDA, C.RD_STAGE_EXCLUIDO].filter(Boolean));
    const usados = new Map(), exemplos = new Map();
    for (const c of await ctx.cards()) {
        if (perdido.has(c.etapaId)) continue;
        const r = String(c.representante || "").trim(); if (!r) continue;
        usados.set(r, (usados.get(r) || 0) + 1);
        if (!exemplos.has(r)) exemplos.set(r, []);
        if (exemplos.get(r).length < 30) exemplos.get(r).push({ id: c.id, nome: c.nome, responsavel: c.responsavel || "" });
    }
    const pf = ctx.pipefyFetch || require("./pipefy.service").pipefyFetch;
    const r = await pf(`query($id: ID!) { pipe(id: $id) { start_form_fields { id options } } }`, { id: "307242360" });
    const campo = ((r && r.pipe && r.pipe.start_form_fields) || []).find(f => f.id === "representante");
    return I.nomesSemCadastro({ usados, opcoes: (campo && campo.options) || [] }).map(x => ({
        chave: `rep_sem_cadastro:${x.nome.toLowerCase()}`, grupo: "pessoas", checagem: "rep_sem_cadastro", severidade: "media",
        titulo: `Representante "${x.nome}" em ${x.cards} card(s) em aberto ou vendidos: ${x.motivo}`,
        detalhe: { nome: x.nome, total: x.cards, cards: exemplos.get(x.nome) || [] },
        acao: "Trocar pelo representante certo (representante BMax, representante/funcionário da Boxer ou influenciador) ou \"Sem representante\".",
    }));
}

// CLASSE DO CARD x NOTA DO ZEN (André, 10/12/2026): classe já preenchida NUNCA é alterada pelo auditor, mas se a nota ligada ao card indicar outra classe
// da tabela 2 (classePrecoNota.service.js, erro ≤ 0,15%), ele INFORMA para o responsável conferir (a comissão depende da classe).
function achadosClasseXNota(linhas, tab, CN) {
    const out = [];
    for (const { card, itens } of linhas) {
        const raw = typeof card === "string" ? JSON.parse(card) : card;
        const campo = id => { const f = (raw.fields || []).find(x => x.field && x.field.id === id); return f && f.value != null ? String(f.value) : ""; };
        const atual = campo("classe_de_pre_o").trim();
        const n = /^classe\s*(\d)$/i.exec(atual);
        if (!n || !itens.length) continue;
        const uf = (/\(([A-Z]{2})\)/.exec(campo("estado")) || [])[1] || null;
        const r = CN.classePelaNota(itens, uf, tab);
        if (!r.classe || r.classe === Number(n[1])) continue;
        const resp = ((raw.assignees || [])[0] || {}).name || campo("respons_vel").replace(/[\[\]"]/g, "");
        out.push({
            chave: `classe_x_nota:${raw.id}`, grupo: "cards", checagem: "classe_x_nota", severidade: "media",
            titulo: `"${String(raw.title || "").trim()}": classe no card ${atual}, mas o preço da nota do ZEN é da Classe ${r.classe}${resp ? ` · resp.: ${resp.trim()}` : ""}`,
            detalhe: { card: String(raw.id), classeCard: atual, classeNota: r.classe, origem: r.origem, ...(resp ? { responsavel: resp.trim() } : {}) },
            link: linkCard(raw.id),
            acao: `Conferir qual classe foi negociada e, se for o caso, corrigir no card (a comissão depende da classe). O auditor não altera classe já preenchida. Cálculo: ${r.origem}.`,
        });
    }
    return out;
}
async function checarClasseXNota() {
    const CN = require("./classePrecoNota.service");
    const linhas = await sequelize.query(`SELECT c.card_id::text AS card_id, c.card,
            COALESCE((SELECT json_agg(json_build_object('produto_codigo', i.produto_codigo, 'quantidade', i.quantidade, 'valor_produto', i.valor_produto, 'valor_unitario', i.valor_unitario))
               FROM bmax_venda_card_nf cn JOIN bmax_venda_nf n ON n.nf_id = cn.nf_id AND NOT COALESCE(n.devolvida, false) JOIN bmax_venda_nf_item i ON i.nf_id = n.nf_id
              WHERE cn.card_id::text = c.card_id::text), '[]'::json) AS itens
          FROM bmax_pipefy_cache_cards c WHERE EXISTS (SELECT 1 FROM bmax_venda_card_nf cn WHERE cn.card_id::text = c.card_id::text)`, { type: QueryTypes.SELECT });
    return achadosClasseXNota(linhas.map(l => ({ card: l.card, itens: typeof l.itens === "string" ? JSON.parse(l.itens) : l.itens })), await CN.carregarTabela(), CN);
}

async function checarCreditosAnormais() {
    const porTipo = await sequelize.query(
        `SELECT tipo_agente, count(*)::int n, COALESCE(sum(valor),0)::float v FROM bmax_transacoes
          WHERE tipo = 'credito' AND criado_em > now() - interval '24 hours' GROUP BY 1`, { type: QueryTypes.SELECT });
    const n = porTipo.reduce((s, x) => s + x.n, 0), v = porTipo.reduce((s, x) => s + x.v, 0);
    if (n <= LIM_CREDITOS_24H && v <= LIM_VALOR_24H) return [];
    return [{
        chave: `creditos_anormais:${hojeBRT()}`,
        grupo: "dinheiro", checagem: "creditos_anormais", severidade: "alta",
        titulo: `Volume anormal de créditos nas últimas 24h: ${n} créditos, ${brl(v)} (normal: até ${LIM_CREDITOS_24H} e ${brl(LIM_VALOR_24H)})`,
        detalhe: { creditos: n, valor: v, por_tipo: porTipo },
        acao: "Conferir se é venda grande legítima ou crédito duplicado (já aconteceu na virada para o Pipefy) antes de aprovar qualquer saque.",
    }];
}

// Robô esperado sem sucesso dentro do prazo, ou cuja última execução falhou. Mesma regra do vigia, sem enviar e-mail.
async function checarRobos() {
    const hist = await sequelize.query(`SELECT MIN(iniciado_em) AS desde FROM bmax_robo_execucoes`, { type: QueryTypes.SELECT });
    const desde = hist[0] && hist[0].desde ? new Date(hist[0].desde) : null;
    if (!desde || Date.now() - desde.getTime() < 30 * 3600 * 1000) return [];   // histórico curto: o vigia também espera
    const linhas = await sequelize.query(
        `SELECT robo, MAX(iniciado_em) FILTER (WHERE ok) AS ultimo_ok, MAX(iniciado_em) AS ultimo FROM bmax_robo_execucoes GROUP BY robo`, { type: QueryTypes.SELECT });
    const mapa = new Map(linhas.map(l => [l.robo, l]));
    const ultimas = await sequelize.query(
        `SELECT DISTINCT ON (robo) robo, ok, erro, iniciado_em FROM bmax_robo_execucoes WHERE robo <> 'alerta-creditos' ORDER BY robo, iniciado_em DESC`, { type: QueryTypes.SELECT });
    const achados = [];
    for (const [robo, horas] of Object.entries(ESPERADOS)) {
        const l = mapa.get(robo);
        const idadeH = l && l.ultimo_ok ? (Date.now() - new Date(l.ultimo_ok).getTime()) / 3600000 : null;
        if (idadeH === null || idadeH > horas) {
            achados.push({
                chave: `robo_sem_sucesso:${robo}`, grupo: "robos", checagem: "robo_sem_sucesso", severidade: "alta",
                titulo: idadeH === null ? `Robô "${robo}" nunca teve sucesso no histórico do monitor` : `Robô "${robo}" sem sucesso há ${Math.floor(idadeH)}h (limite ${horas}h)`,
                detalhe: { robo, ultimo_sucesso: l && l.ultimo_ok ? new Date(l.ultimo_ok).toISOString() : null, limite_horas: horas },
                acao: "Ver a última execução em Gestão > Auditor diário e o log da Vercel do robô.",
            });
        }
    }
    for (const u of ultimas) {
        if (u.ok || !(u.robo in ESPERADOS)) continue;
        achados.push({
            chave: `robo_ultima_falhou:${u.robo}`, grupo: "robos", checagem: "robo_ultima_falhou", severidade: "media",
            titulo: `A última execução do robô "${u.robo}" falhou`,
            detalhe: { robo: u.robo, quando: new Date(u.iniciado_em).toISOString(), erro: u.erro },
            acao: "Conferir o erro e se a próxima rodada já recuperou.",
        });
    }
    return achados;
}

// Nome do responsável pelo card, para o título de todo achado de card (quem precisa agir sabe a quem procurar).
const respTxt = c => ` · responsável: ${String(c && c.responsavel || "").trim() || "(ninguém)"}`;

// Venda concluída (Vendido / Venda Efetivada / Entrega Técnica, valor > 0) com PCI, produto, classe, revenda ou representante em branco.
// Sem PCI e Classe a comissão não é creditada; os demais atrapalham relatório e cobrança.
async function checarVendaSemDados(ctx) {
    const achados = [];
    for (const c of await ctx.cards()) {
        if (!VENDA.has(c.etapaId) || !(c.valor > 0)) continue;
        const faltando = A.camposFaltandoNaVenda(c);
        if (!faltando.length) continue;
        const bloqueiaComissao = faltando.includes("PCI") || faltando.includes("Classe de preço");
        const oQue = faltando.filter(f => f === "PCI" || f === "Classe de preço").join(" e ");
        achados.push({
            chave: `venda_sem_dados:${c.id}`, grupo: "cards", checagem: "venda_sem_dados", severidade: bloqueiaComissao ? "alta" : "media",
            titulo: `Venda "${c.nome}" (${String(c.revenda).trim() || "sem revenda"}, ${brl(c.valor)}) sem: ${faltando.join(", ")}${respTxt(c)}`,
            detalhe: { card: c.id, nome: c.nome, revenda: c.revenda, representante: c.representante, responsavel: c.responsavel || "", valor: c.valor, faltando },
            link: linkCard(c.id),
            acao: bloqueiaComissao ? `Preencher no card (${faltando.join(", ")}). Sem ${oQue} a comissão não é creditada. Se não se aplica, escolher a opção "Sem …" (vazio não vale).` : "Preencher no card para o relatório e a cobrança ficarem completos.",
        });
    }
    return achados;
}

// PCI que não combina com o produto do card (Robô = PCI 1,2,3,13; Laser = 4,5,6,14; Máquinas = 7 a 12b e 15). Segmento do card manda;
// sem segmento, usa o texto da "Máquina de interesse" só como indício (gravidade baixa).
async function checarPciXProduto(ctx) {
    const achados = [];
    for (const c of await ctx.cards()) {
        const r = A.pciIncompativelComProduto(c);
        if (!r) continue;
        const pciTxt = A.pciKey(c.pci);
        achados.push({
            chave: `pci_x_produto:${c.id}`, grupo: "cards", checagem: "pci_x_produto", severidade: r.origem === "segmento" ? "media" : "baixa",
            titulo: `"${c.nome}" (${String(c.revenda).trim() || "sem revenda"}): ${pciTxt} é de ${A.ROTULO_PRODUTO[r.esperado]}, mas ${r.origem === "segmento" ? "o produto do card" : "a máquina de interesse"} indica ${A.ROTULO_PRODUTO[r.encontrado]}${respTxt(c)}`,
            detalhe: { card: c.id, nome: c.nome, pci: pciTxt, esperado: r.esperado, encontrado: r.encontrado, origem: r.origem, maquina: c.maquina },
            link: linkCard(c.id),
            acao: "Conferir se o PCI ou o produto está errado e corrigir no card.",
        });
    }
    return achados;
}

// PCI X só vale para máquina que não é BMax e máscara. Acusa PCI X em produto da família BMax (deveria ser o PCI do produto) e em consumível.
async function checarPciXProduto2(ctx) {
    const E = require("./escopoBmax.service");
    if (!E.pcixAtivo()) return [];      // módulo PCI X desligado (PCIX_ATIVO)
    const achados = [];
    for (const c of await ctx.cards()) {
        if (A.pciKey(c.pci) !== "PCIX") continue;
        const tipo = E.tipoDoProduto(c.maquina);
        if (tipo !== "bmax" && tipo !== "consumivel") continue;
        achados.push({
            chave: `pcix_produto:${c.id}`, grupo: "cards", checagem: "pcix_produto", severidade: "media",
            titulo: `"${c.nome}" (${String(c.revenda).trim() || "sem revenda"}): PCI X com ${tipo === "bmax" ? "produto da linha BMax" : "consumível"} (${String(c.maquina).trim()}); PCI X é só para máquina que não é BMax e máscara${respTxt(c)}`,
            detalhe: { card: c.id, nome: c.nome, maquina: c.maquina, tipo, responsavel: c.responsavel || "", revenda: c.revenda },
            link: linkCard(c.id),
            acao: tipo === "bmax" ? "Trocar o PCI para o do produto BMax (13, 14 ou 15 se veio da revenda)." : "Consumível não é permitido no BMax: Sem PCI, Sem revenda, Sem representante e comentário no card.",
        });
    }
    return achados;
}

// Resumo diário do PCI X por revenda (quantos abertos, vencidos do prazo de 30 dias, vendidos e perdidos). Não é erro: é para o André acompanhar.
async function checarPciXResumo(ctx) {
    if (!require("./escopoBmax.service").pcixAtivo()) return [];      // módulo PCI X desligado (PCIX_ATIVO)
    const px = require("./pciX.service");
    const cards = (await ctx.cards()).filter(c => A.pciKey(c.pci) === "PCIX");
    if (!cards.length) return [];
    const prazos = new Map();
    try { for (const r of await ctx.db.pcixPrazos()) prazos.set(String(r.deal_id), r); } catch (e) { if (!ctx.dryRun) throw e; }
    const perdido = new Set([C.RD_STAGE_PERDIDO, C.RD_STAGE_PERDIDO_REVENDA, C.RD_STAGE_EXCLUIDO].filter(Boolean));
    const porRevenda = new Map();
    for (const c of cards) {
        const rev = String(c.revenda || "").trim() || "(sem revenda)";
        const g = porRevenda.get(rev) || { revenda: rev, abertos: 0, vencidos: 0, vendidos: 0, perdidos: 0, cards: [] };
        if (VENDA.has(c.etapaId)) g.vendidos++;
        else if (perdido.has(c.etapaId)) g.perdidos++;
        else {
            g.abertos++;
            const r = prazos.get(c.id) || (c.rdId && prazos.get(c.rdId));
            const dias = r ? px.situacao(r.iniciado_em).dias : 0;
            if (r && px.situacao(r.iniciado_em).vencido) g.vencidos++;
            g.cards.push({ id: c.id, nome: c.nome, dias, representante: String(c.representante || "").trim() || "(sem representante)", responsavel: c.responsavel || "" });
        }
        porRevenda.set(rev, g);
    }
    return [...porRevenda.values()].map(g => ({
        chave: `pcix_resumo:${g.revenda}`, grupo: "prazos", checagem: "pcix_resumo", severidade: "baixa", reavisoDias: 0.8,
        titulo: `PCI X · ${g.revenda}: ${g.abertos} em aberto${g.vencidos ? ` (${g.vencidos} com o prazo de 30 dias vencido)` : ""}, ${g.vendidos} vendido(s), ${g.perdidos} perdido(s)`,
        detalhe: g,
        acao: "Acompanhamento diário dos leads de produto não BMax repassados à revenda (sem cashback). Prazo de 30 dias.",
    }));
}

// PCI12 / PCI12a em aberto com responsável diferente do André Coelho (regra do projeto). Só avisa: quem decide e corrige é o André.
async function checarPci12Responsavel(ctx) {
    const achados = [];
    for (const c of await ctx.cards()) {
        if (VENDA.has(c.etapaId)) {
            // Vendido: o responsável é quem vendeu (12b) ou o André (12a). Mas PCI12 puro (pendente) não pode estar em venda: o PCI está errado.
            if (A.pciKey(c.pci) !== "PCI12") continue;
            achados.push({
                chave: `pci12_em_venda:${c.id}`, grupo: "cards", checagem: "pci12_responsavel", severidade: "media",
                titulo: `"${c.nome}" (${String(c.revenda).trim() || "sem revenda"}): vendido com PCI12 (pendente), que não pode concluir venda; deveria ser PCI12a ou PCI12b${respTxt(c)}`,
                detalhe: { card: c.id, nome: c.nome, pci: "PCI12", responsavel: String(c.responsavel || "").trim() || "(ninguém)", revenda: c.revenda },
                link: linkCard(c.id),
                acao: "Definir se foi 12a (revenda atende, responsável André) ou 12b (Boxer atende, responsável de quem vendeu) e corrigir o PCI no card. O auditor não corrige sozinho.",
            });
            continue;
        }
        const r = A.pci12ResponsavelErrado(c);
        if (!r) continue;
        achados.push({
            chave: `pci12_responsavel:${c.id}`, grupo: "cards", checagem: "pci12_responsavel", severidade: "media",
            titulo: `"${c.nome}" (${String(c.revenda).trim() || "sem revenda"}): ${A.pciKey(c.pci)} está com ${r.encontrado} como responsável; pela regra do projeto deve ser ${r.esperado}`,
            detalhe: { card: c.id, nome: c.nome, pci: A.pciKey(c.pci), responsavel: r.encontrado, esperado: r.esperado, revenda: c.revenda },
            link: linkCard(c.id),
            acao: "Conferir no Pipefy e devolver o responsável ao André Coelho (o auditor não corrige sozinho).",
        });
    }
    return achados;
}

// CHEQUES DE CASHBACK x PEDIDOS DO ZEN (27/11/2026). O uso da comissão da revenda é o saque que gera o cheque; o pedido do ZEN que o aplica cita o código na
// observação. O robô cheques-zen (chequeUso.service.js) guarda o vínculo em bmax_cheque_uso; ESTA checagem só lê o banco (nenhuma chamada ao ZEN) e só AVISA:
// (a) cheque citado no ZEN mas sem baixa no Portal; (b) pedido cita código que não existe. Não fixa perfil de pedido: bonificação pode vir como Brinde ou
// Bonificação; desconto vem em pedido de venda comum.
async function checarChequesZen(ctx) {
    if (!ctx.db || !ctx.db.cheques || !ctx.db.cheques.usos) return [];
    let usos;
    try { usos = await ctx.db.cheques.usos(); } catch (e) { if (ctx.dryRun) { ctx.avisos.push("Checagem dos cheques: a tabela bmax_cheque_uso ainda não existe."); return []; } throw e; }
    const achados = [];
    for (const u of usos) {
        const base = { cheque: u.codigo_cheque, pedido: u.pedido_id, nome: u.cliente_nome || "", cnpj: u.cliente_cnpj || "", pedidoTotal: u.pedido_total != null ? Number(u.pedido_total) : null, pedidoData: u.pedido_data ? String(u.pedido_data).slice(0, 10) : "", perfil: u.pedido_perfil || "", responsavel: u.vendedor_nome || "", revenda: u.revenda || "" };
        if (!u.codigo_existe) {
            achados.push({ chave: `cheque_codigo_desconhecido:${u.codigo_cheque}:${u.pedido_id}`, grupo: "dinheiro", checagem: "cheque_codigo_desconhecido", severidade: "alta",
                titulo: `Pedido ${u.pedido_id} do ZEN (${u.cliente_nome || "cliente"}, ${brl(base.pedidoTotal || 0)}, ${base.pedidoData}) cita o cheque ${u.codigo_cheque}, que não existe no Portal`, detalhe: base,
                acao: "Conferir o código digitado no pedido (erro de digitação?) ou se o cheque foi emitido fora do Portal. O auditor não altera nada." });
        } else if (u.cheque_status === "aprovado" && !u.cheque_utilizado_em) {
            achados.push({ chave: `cheque_usado_sem_baixa:${u.codigo_cheque}`, grupo: "dinheiro", checagem: "cheque_usado_sem_baixa", severidade: "media",
                titulo: `Cheque ${u.codigo_cheque} (${u.revenda || "revenda"}, ${u.tipo_uso || "uso"}, ${brl(Number(u.valor_cheque) || 0)}) já aparece no pedido ${u.pedido_id} do ZEN (${base.pedidoData}, ${u.pedido_status || "?"}), mas não está marcado como utilizado no Portal`, detalhe: base,
                acao: "Conferir o pedido e marcar o cheque como utilizado no Portal. O auditor não altera nada." });
        }
    }
    return achados;
}

// Guarda nas tabelas bmax_venda_* o que o Pipefy e o ZEN dizem de cada venda (sem nenhum cálculo). Incremental: nota que já tem itens guardados não é relida.
// Falha (inclusive tabela ainda não criada) vira aviso; não afeta os achados do auditor.
async function guardarVendasNf(ctx, comNotas, res, tabela, semCnpj = []) {
    if (ctx.dryRun || !ctx.db || !ctx.db.vendaNf || typeof ctx.zen.pedidoDeVenda !== "function") return;
    try {
        const Sync = require("./vendaNfSync.service");
        const vinculos = comNotas.filter(c => res.get(c.id)).map(c => ({ card: { id: c.id, nome: c.nome, cnpj: c.cnpj, valor: c.valor, fechadoEm: c.fechadoEm }, res: res.get(c.id) }))
            .concat(semCnpj.map(c => ({ card: { id: c.id, nome: c.nome, cnpj: c.cnpj, valor: c.valor, fechadoEm: c.fechadoEm }, res: { estado: "sem_cnpj", usadas: [] } })));
        const jaTem = await ctx.db.vendaNf.nfsComItens();
        const novas = Sync.notasParaDetalhar(vinculos, jaTem);
        const itensPorNf = new Map(), pedidos = new Map();
        const fila = novas.slice();
        await Promise.all(Array.from({ length: 6 }, async () => {
            while (fila.length) {
                const n = fila.shift();
                try {
                    itensPorNf.set(String(n.id), await ctx.zen.itensDaNota(n.id));
                    const pid = n.cab && n.cab.pedido_id;
                    if (pid && !pedidos.has(String(pid))) { const p = await ctx.zen.pedidoDeVenda(pid); if (p) pedidos.set(String(pid), p); }
                } catch (e) { logger.warn({ message: "Auditor: falha ao ler detalhe da nota no ZEN", nf: n.numero, error: e.message }); }
            }
        }));
        await ctx.db.vendaNf.gravar(Sync.prepararRegistros({ vinculos, itensPorNf, pedidos, tabela }));
    } catch (e) {
        logger.warn({ message: "Auditor: não foi possível guardar os fatos da venda (tabelas bmax_venda_*)", error: e.message });
        ctx.avisos.push("Fatos da venda (bmax_venda_*) não foram gravados: " + String(e.message).slice(0, 140));
    }
}

// Venda do CRM x nota no ZEN (Fase A, 27/11/2026): TODOS os cards de venda no escopo do Portal (sem janela de data). Só avisa; não altera Pipefy nem ZEN.
// 1) sem nota (só depois de 3 dias do fechamento); 2) valor do card diferente da nota em mais de 1% (André: acima de 1% já é erro);
// 3) produto do card diferente do que a nota vendeu (família da máquina x itens da nota + Tabela de Preços BMax).
async function checarVendasZen(ctx) {
    const V = require("./vendasZen.service");
    const hoje = hojeBRT();
    const cards = (await ctx.cards()).filter(c => VENDA.has(c.etapaId) && c.valor > 0 && !V.ehTeste(c) && A.pciKey(c.pci) !== "PCI12A");   // PCI12a: a revenda vende, não há nota da Boxer
    if (!cards.length) return [];
    if (!ctx.zen.configurado()) throw new Error("ZEN_EMAIL/ZEN_SENHA não configurados: não dá para conferir as vendas com o ZEN");
    const nfsPorCnpj = new Map(), grupo = new Set();
    let falhas = 0;
    const cnpjs = [...new Set(cards.filter(c => c.cnpj.length === 14).map(c => c.cnpj))];
    const fila = cnpjs.slice();
    await Promise.all(Array.from({ length: 6 }, async () => {
        while (fila.length) {
            const cnpj = fila.shift();
            try { const todas = await ctx.zen.notasDoCnpj(cnpj); if (V.ehCnpjDoGrupo(cnpj, todas)) grupo.add(cnpj); else nfsPorCnpj.set(cnpj, V.paraConferir(todas)); } catch (e) { falhas++; logger.warn({ message: "Auditor: falha ao ler notas do ZEN", error: e.message }); }
        }
    }));
    if (cnpjs.length && falhas === cnpjs.length) throw new Error("não foi possível ler nenhuma nota do ZEN");
    const comNotas = cards.filter(c => nfsPorCnpj.has(c.cnpj));
    const res = V.avaliarVendas(comNotas, nfsPorCnpj);
    let tabela = null;
    try { tabela = await ctx.zen.tabelaBmax(); } catch (e) { ctx.avisos.push("Tabela de Preços BMax indisponível: o produto foi conferido só pela descrição dos itens da nota."); }
    await guardarVendasNf(ctx, comNotas, res, tabela, cards.filter(x => x.cnpj.length !== 14));   // só grava as tabelas de fatos; nunca derruba a checagem
    // Itens das notas usadas: do banco quando já guardados (rápido); o ZEN só entra para o que ainda não foi guardado.
    let itensGuardados = new Map();
    if (ctx.db && ctx.db.vendaNf && typeof ctx.db.vendaNf.itens === "function") {
        try { itensGuardados = await ctx.db.vendaNf.itens([...new Set(comNotas.flatMap(c => ((res.get(c.id) || {}).usadas || []).map(n => n.id)).filter(i => i != null).map(Number))]); } catch (e) { itensGuardados = new Map(); }
    }
    const achados = [];
    // Venda sem CNPJ válido no card: não dá para ligar ao ZEN (nem à nota, nem ao cliente). Antes ficava de fora da conferência em silêncio.
    for (const c of cards.filter(x => x.cnpj.length !== 14)) {
        const base = { card: c.id, nome: c.nome, cnpj: c.cnpj || "", valorCard: c.valor, fechadoEm: String(c.fechadoEm || "").slice(0, 10), responsavel: String(c.responsavel || "").trim() || "(ninguém)", revenda: c.revenda };
        achados.push({
            chave: `venda_sem_cnpj_zen:${c.id}`, grupo: "cards", checagem: "venda_sem_cnpj_zen", severidade: "alta",   // sem CNPJ nenhuma conferência com o ZEN vale (André, 27/11/2026)
            titulo: `"${c.nome}" (${brl(c.valor)}, vendido em ${base.fechadoEm}): CNPJ ${c.cnpj ? "inválido (" + c.cnpj + ")" : "em branco"} no card; não dá para conferir a venda com o ZEN${respTxt(c)}`,
            detalhe: base, link: linkCard(c.id),
            acao: "Preencher o CNPJ correto no card do Pipefy. Sem ele a venda não se liga à nota nem ao cliente do ZEN.",
        });
    }
    // Card com o CNPJ da própria empresa (Tekweld/Boxer): não é o cliente; nenhuma nota é ligada.
    for (const c of cards.filter(x => grupo.has(x.cnpj))) {
        achados.push({
            chave: `venda_cnpj_grupo:${c.id}`, grupo: "cards", checagem: "venda_cnpj_grupo", severidade: "alta",
            titulo: `"${c.nome}" (${brl(c.valor)}, vendido em ${String(c.fechadoEm || "").slice(0, 10)}): o CNPJ do card (${c.cnpj}) é da própria empresa (Tekweld/Boxer), não do cliente${respTxt(c)}`,
            detalhe: { card: c.id, nome: c.nome, cnpj: c.cnpj, valorCard: c.valor, fechadoEm: String(c.fechadoEm || "").slice(0, 10), responsavel: String(c.responsavel || "").trim() || "(ninguém)", revenda: c.revenda },
            link: linkCard(c.id),
            acao: "Trocar pelo CNPJ (ou CPF) do cliente que comprou. Com o CNPJ da empresa, o auditor só acha notas internas (ex.: remessa de demonstração) e não confere a venda.",
        });
    }
    for (const c of comNotas) {
        const r = res.get(c.id);
        if (!r) continue;
        const base = { card: c.id, nome: c.nome, cnpj: c.cnpj, valorCard: c.valor, fechadoEm: String(c.fechadoEm || "").slice(0, 10), responsavel: String(c.responsavel || "").trim() || "(ninguém)", revenda: c.revenda };
        if (r.estado === "sem_nota") {
            if ((new Date(hoje) - new Date(String(c.fechadoEm).slice(0, 10))) / 86400000 < V.DIAS_ESPERA_SEM_NOTA) continue;
            achados.push({
                chave: `venda_sem_nota_zen:${c.id}`, grupo: "cards", checagem: "venda_sem_nota_zen", severidade: "media",
                titulo: `"${c.nome}" (${brl(c.valor)}, vendido em ${base.fechadoEm}): nenhuma nota do CNPJ no ZEN entre ${dataBr(r.janela && r.janela.de)} e ${dataBr(r.janela && r.janela.ate)} (30 dias antes/depois do fechamento)${respTxt(c)}`,
                detalhe: base, link: linkCard(c.id),
                acao: "Conferir se a nota foi emitida (talvez com outro CNPJ) ou se o card está vendido sem venda real. O auditor não altera nada.",
            });
            continue;
        }
        if (r.estado === "valor_diverge") {
            // JUSTIFICADA por comentário de pessoa autorizada (ex.: negociação extra com o proprietário): não cobra, mas registra no relatório.
            let justificada = false;
            try {
                const lerCom = ctx.comentariosCard || (id => require("./pipefy.service").getCardComments(id));
                const j = require("./justificativaDivergencia.service").acharJustificativa(await lerCom(c.id));
                if (j && j.complemento != null) {
                    // venda complementar: só aceita se nota + complemento = valor do card (até 1%)
                    const soma = r.notaTotal + j.complemento, ok = Math.abs(soma - c.valor) <= Math.max(0.05, c.valor * V.LIMITE_PCT);
                    if (ok) { ctx.avisos.push(`Venda complementar em "${c.nome}": nota ${r.nota} ${brl(r.notaTotal)} + complemento ${brl(j.complemento)} = card ${brl(c.valor)} (${j.por} em ${j.em}). Não cobrada.`); justificada = true; }
                    else r.complementoNaoFecha = { complemento: j.complemento, soma, falta: c.valor - soma };
                } else if (j) { ctx.avisos.push(`Divergência Pipefy x ZEN justificada em "${c.nome}" (card ${brl(c.valor)}, nota ${brl(r.notaTotal)}): ${j.por} em ${j.em}: "${j.texto.slice(0, 140)}". Não cobrada.`); justificada = true; }
            } catch (e) { /* sem ler os comentários: segue como divergência normal */ }
            // PARCELAMENTO (André, 10/12/2026, caso Scatto: card R$ 11.898, nota R$ 11.600 em 6x): card MAIOR que a nota com pedido parcelado
            // costuma ser juros do parcelamento (ou frete) somado no card. A comissão é sobre a nota: o card tem que ter o total da nota.
            let parcelado = null;
            if (!justificada && r.diff < 0 && r.pedidoId && ctx.zen.pedidoDeVenda) {
                try { const ped = await ctx.zen.pedidoDeVenda(r.pedidoId); const fp = String((ped && ped.forma_pagamento) || "").replace(/\s+/g, ""); if (fp.split("/").length > 1) parcelado = { forma: fp, parcelas: fp.split("/").length }; } catch (e) { /* sem o pedido: segue sem a dica */ }
            }
            const dicaParcela = parcelado ? ` Pedido ${r.pedidoId} parcelado em ${parcelado.parcelas}x (${parcelado.forma}): a diferença pode ser juros do parcelamento (ou frete) somado no card. Comissão é sobre a nota: o card deve ter o total da nota.` : "";
            // (André, 10/12/2026) acima de 1% a nota NÃO é ligada ao card: a mais parecida vai só como pista
            if (!justificada) achados.push({
                chave: `venda_valor_zen:${c.id}`, grupo: "cards", checagem: "venda_valor_zen", severidade: "media",
                titulo: `"${c.nome}" (${brl(c.valor)}, vendido em ${base.fechadoEm}): nenhuma nota do ZEN com o mesmo valor (até 1%) entre ${dataBr(r.janela && r.janela.de)} e ${dataBr(r.janela && r.janela.ate)}. A mais parecida: nota ${r.nota} ${brl(r.notaTotal)} de ${dataBr(r.notaData)} (diferença ${brl(r.diff)}, ${(r.pct * 100).toFixed(1).replace(".", ",")}%)${respTxt(c)}`,
                detalhe: { ...base, pista: r.nota, notaData: r.notaData, notaTotal: r.notaTotal, diferenca: r.diff, pct: r.pct, parcelado },
                link: linkCard(c.id),
                acao: `Conferir o valor e a data de fechamento do card com o pedido/nota da venda (o valor do card tem que ser o total da nota). Pode ser valor errado no card, faturamento parcial, ou a nota da venda está com outro CNPJ. A nota citada é só a mais parecida: o auditor não a liga ao card.${dicaParcela} Se houve venda complementar, o André, o Julio ou o Bruno comenta \"Divergência justificada: venda complementar de R$ valor\" e o auditor confere se nota + complemento = card. Outro motivo real: \"Divergência justificada: motivo e valor\".${r.complementoNaoFecha ? ` ATENÇÃO: o complemento comentado (${brl(r.complementoNaoFecha.complemento)}) não fecha a conta: nota + complemento = ${brl(r.complementoNaoFecha.soma)}, card ${brl(c.valor)}, diferença ${brl(r.complementoNaoFecha.falta)}.` : ""}`,
            });
        }
        // BRINDE DENTRO DO VALOR DO CARD (André, 10/12/2026): não há comissão sobre brinde; o card deve ter só o valor das notas de venda
        if (r.brindeNoCard) achados.push({
            chave: `venda_brinde_no_card:${c.id}`, grupo: "cards", checagem: "venda_brinde_no_card", severidade: "media",
            titulo: `"${c.nome}" (${brl(c.valor)}): o valor do card inclui a nota de brinde ${r.brindeNoCard.nota} (${brl(r.brindeNoCard.total)}); a venda é ${brl(r.brindeNoCard.valorCerto)} (nota ${r.nota})${respTxt(c)}`,
            detalhe: { ...base, nota: r.nota, notaBrinde: r.brindeNoCard.nota, valorBrinde: r.brindeNoCard.total, valorCerto: r.brindeNoCard.valorCerto },
            link: linkCard(c.id),
            acao: `Não há comissão sobre brinde: ajustar o valor do card para ${brl(r.brindeNoCard.valorCerto)} (só as notas de venda).`,
        });
        // NOTA DE OUTRO MÊS (André, 10/12/2026): o mês da venda influi no cálculo da comissão; avisa quando a nota ligada é de mês diferente do fechamento
        if (r.outroMes) achados.push({
            chave: `venda_mes_zen:${c.id}`, grupo: "cards", checagem: "venda_mes_zen", severidade: "media",
            titulo: `"${c.nome}" (${brl(c.valor)}): card fechado em ${r.outroMes.mesCard}, mas a nota ${r.nota} é de ${r.outroMes.mesNota}${respTxt(c)}`,
            detalhe: { ...base, nota: r.nota, mesCard: r.outroMes.mesCard, mesNota: r.outroMes.mesNota },
            link: linkCard(c.id),
            acao: "O mês influi no cálculo da comissão: conferir qual é a data certa da venda e, se for o caso, corrigir a data de fechamento do card.",
        });
        // produto: só nas vendas com nota ligada (valor igual ou soma)
        const usadas = r.usadas || [];
        if (!usadas.length) continue;
        try {
            const itens = [];
            for (const n of usadas) if (n.id != null) itens.push(...(itensGuardados.get(String(n.id)) || await ctx.zen.itensDaNota(n.id)));
            const p = V.produtoCompativel(c.maquina, c.segmento, itens, tabela);
            if (p.ok === false) {
                achados.push({
                    chave: `venda_produto_zen:${c.id}`, grupo: "cards", checagem: "venda_produto_zen", severidade: "media",
                    titulo: `"${c.nome}" (${brl(c.valor)}): card diz "${maquinaLegivel(c.maquina)}" e a nota ${r.nota} vendeu ${itens.map(i => i.descricao).filter(Boolean).slice(0, 3).join("; ").slice(0, 120) || "(itens sem descrição)"}${respTxt(c)}`,
                    detalhe: { ...base, maquinaCard: c.maquina, nota: r.nota, itens: itens.map(i => i.descricao).slice(0, 10) },
                    link: linkCard(c.id),
                    acao: "Se o cliente realmente comprou outro produto, corrigir a máquina (e o PCI/segmento, se mudar) no card do Pipefy. Se a nota não é dessa venda, conferir o vínculo. O auditor não altera nada.",
                });
            }
        } catch (e) { logger.warn({ message: "Auditor: falha ao ler itens da nota no ZEN", card: c.id, error: e.message }); }
    }
    return achados;
}

// Mudança de PCI, produto ou classe em relação ao último retrato. A 1ª rodada só grava a linha de base. Preencher campo vazio e a decisão
// PCI12 -> 12a/12b não contam. Gravidade: alta se a venda já foi creditada (a comissão pode ter ficado errada), média se vendida, baixa se aberta.
async function checarMudancasCampos(ctx) {
    let snapshot;
    try {
        snapshot = await ctx.db.snapshot();
    } catch (e) {
        if (!ctx.dryRun) throw e;
        ctx.avisos.push("Checagem de mudanças de PCI/produto/classe: as tabelas do auditor ainda não existem, então nada foi comparado.");
        return [];
    }
    const cards = await ctx.cards();
    const linhas = cards.map(c => ({ card_id: c.id, pci: A.pciKey(c.pci), produto: A.produtoKey(c.segmento), classe: A.classeKey(c.classe), nome: c.nome, revenda: String(c.revenda || "").trim() }));
    if (snapshot.size === 0) {
        if (!ctx.dryRun) await ctx.db.gravar([], linhas);
        ctx.avisos.push("Primeira rodada da checagem de mudanças: " + (ctx.dryRun ? "seria gravada" : "foi gravada") + " a linha de base de " + linhas.length + " cards. Mudanças só aparecem a partir da próxima rodada.");
        return [];
    }
    const creditados = await ctx.db.creditados();
    const novasMudancas = [], paraGravar = [];
    for (let i = 0; i < cards.length; i++) {
        const c = cards[i], l = linhas[i], antes = snapshot.get(l.card_id);
        if (!antes) { paraGravar.push(l); continue; }                     // card novo no escopo: só entra no retrato
        const mudou = A.diffCampos({ pci: antes.pci, produto: antes.produto, classe: antes.classe }, l);
        if (!mudou.length) continue;
        const creditado = creditados.has(c.id) || (c.rdId && creditados.has(c.rdId));
        const severidade = creditado ? "alta" : VENDA.has(c.etapaId) ? "media" : "baixa";
        for (const m of mudou) novasMudancas.push({ card_id: l.card_id, campo: m.campo, antes: m.de, depois: m.para, nome: l.nome, revenda: l.revenda, severidade });
        paraGravar.push(l);
    }
    if (!ctx.dryRun && (novasMudancas.length || paraGravar.length)) await ctx.db.gravar(novasMudancas, paraGravar);

    const respPorCard = new Map(cards.map(c => [String(c.id), c.responsavel]));
    const recentes = (await ctx.db.mudancasRecentes()).map(r => ({ ...r, antes: r.valor_antes, depois: r.valor_depois }));
    const emMemoria = ctx.dryRun ? novasMudancas.map(m => ({ ...m, id: `novo:${m.card_id}:${m.campo}` })) : [];
    // (André, 10/12/2026) 1) mudança feita pelo próprio auditor ou pelo Agente PCI não é aviso (ex.: Ilton, PCI 10 -> 11 pelo Motor com confiança alta: o
    // comentário do robô já explica no card); 2) pessoa autorizada comenta "Mudança confirmada" no card e o aviso some.
    let dosRobos = new Set();
    try { dosRobos = await ctx.db.mudancasDosRobos(); } catch (e) { /* sem a lista: mostra tudo, como antes */ }
    const lerCom = ctx.comentariosCard || (id => require("./pipefy.service").getCardComments(id));
    const { acharConfirmacaoMudanca } = require("./justificativaDivergencia.service");
    const visiveis = [];
    for (const m of [...recentes, ...emMemoria]) {
        if (dosRobos.has(`${m.card_id}:${m.campo}`)) continue;
        let conf = null;
        try { conf = acharConfirmacaoMudanca(await lerCom(String(m.card_id)), m.detectado_em ? new Date(new Date(m.detectado_em).getTime() - 86400000) : null); } catch (e) { /* sem comentários: segue o aviso */ }
        if (conf) { ctx.avisos.push(`Mudança confirmada em "${m.nome}" (${A.ROTULO_CAMPO[m.campo]} ${A.mostrarValor(m.campo, m.antes)} → ${A.mostrarValor(m.campo, m.depois)}): ${conf.por} em ${conf.em}.`); continue; }
        visiveis.push(m);
    }
    return visiveis.map(m => ({
        chave: `mudanca:${m.id}`, grupo: "cards", checagem: "mudanca_campos", severidade: m.severidade || "baixa",
        titulo: `"${m.nome}" (${m.revenda || "sem revenda"}): ${A.ROTULO_CAMPO[m.campo]} mudou de ${A.mostrarValor(m.campo, m.antes)} para ${A.mostrarValor(m.campo, m.depois)}${m.severidade === "alta" ? " (venda já creditada)" : ""}${respTxt({ responsavel: respPorCard.get(String(m.card_id)) })}`,
        detalhe: { card: m.card_id, campo: m.campo, antes: m.antes, depois: m.depois, botoes: require("./auditorMudancaLink.service").linksDaMudanca(m) },
        link: linkCard(m.card_id),
        acao: (m.severidade === "alta" ? "Conferir no Extrato de Comissões se a comissão já creditada continua correta e se a mudança foi intencional." : "Conferir se a mudança foi intencional.") + " Use os botões deste e-mail (\"Está certa\" encerra o aviso; \"Voltar\" grava o valor anterior no card) ou comente \"Mudança confirmada\" no card.",
    }));
}

// PCI12a em aberto sem resposta da revenda (nenhum andamento no Portal, ou último status Pendente/Sem retorno), por revenda e representante,
// para a cobrança. Casa os dois ids do card (Pipefy e RD): os controles antigos guardam o id do RD.
async function checarPci12aSemResposta(ctx) {
    const cards = (await ctx.cards()).filter(c => A.pciKey(c.pci) === "PCI12A" && !ctx.desfechoDoCard(c.deal));
    if (!cards.length) return [];
    const ids = [...new Set(cards.flatMap(c => [c.id, c.rdId]).filter(Boolean))];
    const [prazos, andamentos] = await Promise.all([ctx.db.prazos12a(ids), ctx.db.andamentos(ids)]);
    const agora = Date.now(), semResposta = [];
    for (const c of cards) {
        const prazo = prazos.get(c.id) || (c.rdId && prazos.get(c.rdId));
        if (prazo && prazo.resultado) continue;                                   // já tem desfecho no Portal
        if (!A.semRespostaDaRevenda(andamentos.get(c.id) || (c.rdId && andamentos.get(c.rdId)) || null)) continue;
        const desde = prazo && prazo.assumido_em ? new Date(prazo.assumido_em) : c.criadoEm ? new Date(c.criadoEm) : null;
        semResposta.push({ id: c.id, nome: c.nome, revenda: c.revenda, representante: c.representante, responsavel: c.responsavel, dias: desde ? Math.max(0, Math.floor((agora - desde.getTime()) / 86400000)) : 0 });
    }
    return A.agruparSemResposta(semResposta).map(g => ({
        chave: `pci12a_sem_resposta:${g.revenda}`, grupo: "prazos", checagem: "pci12a_sem_resposta", severidade: g.maisAntigoDias >= 50 ? "alta" : "media",
        titulo: `${g.revenda}: ${g.total} card(s) PCI12a sem resposta (o mais antigo há ${g.maisAntigoDias} dias) · rep.: ${Object.entries(g.representantes).map(([r, n]) => `${r} (${n})`).join(", ")}`,
        detalhe: { revenda: g.revenda, total: g.total, maisAntigoDias: g.maisAntigoDias, representantes: g.representantes, cards: g.cards },
        acao: "Cobrar a revenda (e avisar o representante) para registrar o andamento no Portal. O prazo do PCI12a é de 60 dias.",
    }));
}

// Rodadas agendadas (manhã 09h UTC, tarde 16h UTC): o intervalo normal entre duas é de 6 a 18h. Mais de 20h desde a rodada anterior = uma rodada
// não aconteceu (a Vercel pode pular cron). Só vale para rodada agendada; a manual e a simulação não entram. Some sozinho na rodada seguinte.
const LIMITE_RODADA_PERDIDA_H = 20;
async function checarRodadaPerdida(ctx) {
    if (ctx.dryRun || ctx.rodada === "manual") return [];
    const ultima = await ctx.db.ultimaRodadaAgendada();
    if (!ultima) return [];                       // primeira rodada agendada da história
    const horas = (Date.now() - ultima.getTime()) / 3600000;
    if (horas <= LIMITE_RODADA_PERDIDA_H) return [];
    return [{
        chave: `auditor_rodada_perdida:${hojeBRT()}`, grupo: "robos", checagem: "auditor_rodada_perdida", severidade: "media",
        titulo: `O auditor ficou ${Math.floor(horas)}h sem rodar (a rodada anterior foi em ${ultima.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}): pelo menos uma rodada não aconteceu`,
        detalhe: { ultima_rodada: ultima.toISOString(), horas: Math.floor(horas) },
        acao: "Provável pulo do cron da Vercel. Se repetir, mover o agendamento para um serviço com horário exato.",
    }];
}

// `cobre`: os tipos de achado (campo `checagem`) que esta função consegue dar como resolvidos quando roda sem erro e não os encontra mais.
const CHECAGENS = [
    { id: "saldo_vs_razao", grupo: "dinheiro", cobre: ["saldo_vs_razao"], roda: checarSaldoVsRazao },
    { id: "creditos_anormais", grupo: "dinheiro", cobre: ["creditos_anormais"], roda: checarCreditosAnormais },
    { id: "robos", grupo: "robos", cobre: ["robo_sem_sucesso", "robo_ultima_falhou"], roda: checarRobos },
    { id: "venda_sem_dados", grupo: "cards", cobre: ["venda_sem_dados"], roda: checarVendaSemDados },
    { id: "pci_x_produto", grupo: "cards", cobre: ["pci_x_produto"], roda: checarPciXProduto },
    { id: "pci12_responsavel", grupo: "cards", cobre: ["pci12_responsavel"], roda: checarPci12Responsavel },
    { id: "pcix_produto", grupo: "cards", cobre: ["pcix_produto"], roda: checarPciXProduto2 },
    { id: "pcix_resumo", grupo: "prazos", cobre: ["pcix_resumo"], roda: checarPciXResumo },
    { id: "cheques_zen", grupo: "dinheiro", cobre: ["cheque_usado_sem_baixa", "cheque_codigo_desconhecido"], roda: checarChequesZen },
    { id: "vendas_zen", grupo: "cards", cobre: ["venda_sem_nota_zen", "venda_valor_zen", "venda_produto_zen", "venda_sem_cnpj_zen", "venda_mes_zen", "venda_cnpj_grupo", "venda_brinde_no_card"], roda: checarVendasZen },
    { id: "mudancas_campos", grupo: "cards", cobre: ["mudanca_campos"], roda: checarMudancasCampos },
    { id: "pci12a_sem_resposta", grupo: "prazos", cobre: ["pci12a_sem_resposta"], roda: checarPci12aSemResposta },
    { id: "credito_fora_escopo", grupo: "dinheiro", cobre: ["credito_fora_escopo"], roda: checarCreditoForaEscopo },
    { id: "cnpj_proprio", grupo: "cards", cobre: ["cnpj_proprio"], roda: checarCnpjProprio },
    { id: "classe_x_nota", grupo: "cards", cobre: ["classe_x_nota"], roda: checarClasseXNota },
    { id: "rep_sem_cadastro", grupo: "pessoas", cobre: ["rep_sem_cadastro"], roda: checarRepSemCadastro },
    { id: "rodada_perdida", grupo: "robos", cobre: ["auditor_rodada_perdida"], roda: checarRodadaPerdida },
];

// ─── Comparação com o que já estava aberto (função pura, testada sem banco) ───────────────────────────────

// atuais: achados desta rodada. abertos: linhas de bmax_auditoria_achados com resolvido_em NULL.
// checagensOk: tipos de achado (`checagem`) cobertos por checagens que rodaram sem erro, mais a chave "auditor_checagem_falhou:<id>" de cada
// uma delas. Só o que está nesse conjunto pode ser dado como resolvido: checagem que falhou ao rodar nunca resolve nada.
function reconciliar(atuais, abertos, checagensOk, agora = new Date(), reavisoDias = REAVISO_DIAS) {
    const abertosPorChave = new Map(abertos.map(a => [a.chave, a]));
    const chavesAtuais = new Set(atuais.map(a => a.chave));
    const limite = agora.getTime() - reavisoDias * 86400000;
    const novos = [], persistentes = [];
    for (const a of atuais) (abertosPorChave.has(a.chave) ? persistentes : novos).push(a);
    const okSet = new Set(checagensOk);
    const resolvidos = abertos.filter(a => !chavesAtuais.has(a.chave) && (okSet.has(a.checagem) || okSet.has(a.chave)));
    // Persistente só volta ao e-mail quando venceu o lembrete semanal (ou nunca foi avisado)
    const lembretes = persistentes.filter(a => {
        const antigo = abertosPorChave.get(a.chave);
        const limiteDele = a.reavisoDias ? agora.getTime() - a.reavisoDias * 86400000 : limite;   // ex.: resumo do PCI X avisa todo dia
        return !antigo.ultimo_aviso_em || new Date(antigo.ultimo_aviso_em).getTime() < limiteDele;
    });
    return { novos, persistentes, resolvidos, lembretes, paraAvisar: [...novos, ...lembretes] };
}

// ─── E-mail ───────────────────────────────────────────────────────────────────────────────────────────────

const esc = s => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const COR_SEV = { alta: "#e30613", media: "#e8890c", baixa: "#6b7280" };

// Tema = tipo de achado. A ordem é a do e-mail e da aba: dinheiro primeiro, depois robôs, dados que travam comissão, mudanças, PCI x produto e cobrança.
const TEMAS = [
    ["saldo_vs_razao", "1. Saldo diferente do extrato"],
    ["creditos_anormais", "2. Créditos anormais nas últimas 24h"],
    ["auditor_checagem_falhou", "3. Checagens do auditor que falharam"],
    ["auditor_rodada_perdida", "3. Rodada do auditor que não aconteceu"],
    ["robo_sem_sucesso", "4. Robôs sem sucesso no prazo"],
    ["robo_ultima_falhou", "5. Robôs com a última execução falha"],
    ["venda_sem_dados", "6. Vendas com dados faltando"],
    ["mudanca_campos", "7. Mudanças de PCI, produto ou classe"],
    ["pci_x_produto", "8. PCI que não combina com o produto"],
    ["pci12_responsavel", "9. PCI12/12a com responsável que não é o André"],
    ["pcix_produto", "10. PCI X com produto que não cabe (BMax ou consumível)"],
    ["pcix_resumo", "11. PCI X por revenda (resumo diário)"],
    ["pci12a_sem_resposta", "12. Cobrança: PCI12a sem resposta da revenda"],
    ["venda_sem_nota_zen", "13. Venda do CRM sem nota no ZEN"],
    ["venda_valor_zen", "14. Nenhuma nota do ZEN com o valor do card (até 1%) a 30 dias do fechamento"],
    ["venda_produto_zen", "15. Produto do card diferente da nota do ZEN"],
    ["venda_sem_cnpj_zen", "16. Venda sem CNPJ válido no card"],
    ["correcao_duvida", "19. Dúvida do auditor: etiqueta ou responsável que ele não corrigiu"],
    ["cheque_usado_sem_baixa", "17. Cheque de cashback usado no ZEN sem baixa no Portal"],
    ["cheque_codigo_desconhecido", "18. Pedido do ZEN cita cheque que não existe no Portal"],
    ["credito_fora_escopo", "20. Comissão creditada em venda fora do escopo BMax (consumível ou fora da tabela)"],
    ["cnpj_proprio", "21. Card com o CNPJ da própria empresa (Tekweld/Boxer): teste ou cadastro errado"],
    ["rep_sem_cadastro", "22. Representante \"Outro\" ou nome fora das opções do Pipefy (ajustar no card)"],
    ["classe_x_nota", "23. Classe de preço do card diferente da classe do preço da nota do ZEN (só informa)"],
    ["venda_mes_zen", "24. Nota do ZEN de outro mês que o fechamento do card (influi na comissão)"],
    ["venda_cnpj_grupo", "25. Card com o CNPJ da própria empresa (Tekweld/Boxer) no lugar do cliente"],
    ["venda_brinde_no_card", "26. Valor do card inclui nota de brinde (sem comissão)"],
];
const ORDEM_SEV = { alta: 0, media: 1, baixa: 2 };
const ordemTema = c => { const i = TEMAS.findIndex(t => t[0] === c); return i < 0 ? TEMAS.length : i; };

// Cobrança do PCI12a: quem cobrar e de quê. Por representante (revendas e os cards, com link) e por revenda.
function blocoCobranca12a(achados) {
    if (!achados.length) return "";
    const totalCards = achados.reduce((s, a) => s + (a.detalhe.total || 0), 0);
    const porRep = {};
    for (const a of achados) for (const c of (a.detalhe.cards || [])) {
        const rep = (porRep[c.representante] = porRep[c.representante] || {});
        (rep[a.detalhe.revenda] = rep[a.detalhe.revenda] || []).push(c);
    }
    const cardLi = c => { const l = linkCard(c.id); return `${l ? `<a href="${esc(l)}">${esc(c.nome)}</a>` : esc(c.nome)} (${c.dias} dias${c.responsavel ? `, resp.: ${esc(c.responsavel)}` : ""})`; };
    const lista = Object.entries(porRep).sort((x, y) => Object.values(y[1]).flat().length - Object.values(x[1]).flat().length);
    return `<h3 style="margin:18px 0 6px">${esc(TEMAS.find(t => t[0] === "pci12a_sem_resposta")[1])} (${totalCards} cards em ${achados.length} revenda(s))</h3>
        <p style="margin:0 0 6px;color:#555;font-size:13px">Cards em que a revenda assumiu a venda e ainda não registrou andamento no Portal (ou deixou "Pendente"/"Sem retorno").</p>
        <p style="margin:10px 0 4px;color:#1d327b"><strong>Por representante</strong></p><ul style="margin:0;padding-left:18px">${lista.map(([rep, revs]) =>
            `<li style="margin-bottom:8px"><strong>${esc(rep)}</strong>: ${Object.values(revs).flat().length} card(s)<ul style="margin:2px 0 0;padding-left:18px">${Object.entries(revs).map(([rev, cs]) =>
                `<li>${esc(rev)} (${cs.length}): ${cs.map(cardLi).join("; ")}</li>`).join("")}</ul></li>`).join("")}</ul>
        <p style="margin:10px 0 4px;color:#1d327b"><strong>Por revenda</strong></p><ul style="margin:0;padding-left:18px">${achados.map(a =>
            `<li style="margin-bottom:4px"><strong>${esc(a.detalhe.revenda)}</strong>: ${a.detalhe.total} card(s), o mais antigo há ${a.detalhe.maisAntigoDias} dias${a.detalhe.maisAntigoDias >= 50 ? ' <span style="color:#e30613">(perto dos 60 dias)</span>' : ""}</li>`).join("")}</ul>`;
}

// E-mail do auditor (30/11/2026): sai enquanto houver caso ABERTO. Destaca os NOVOS, mostra há quantos dias cada pendência está aberta e quem é o RESPONSÁVEL pela ação.
// Casos resolvidos NÃO são reportados. A planilha anexa traz as mesmas ações separadas por responsável, com link do card no Pipefy.
function blocoCorrecoes(corr) {
    if (!corr) return "";
    const lista = corr.modo === "ligado" ? corr.aplicadas : corr.simuladas;
    if (!lista.length) return "";
    const ate = 25;
    const li = x => `<li style="margin:0 0 4px">${x.link ? `<a href="${esc(x.link)}">${esc(x.titulo)}</a>` : esc(x.titulo)}: ${esc(x.texto)}</li>`;
    return `<h3 style="margin:22px 0 6px;color:#166534">${corr.modo === "ligado" ? `O auditor corrigiu sozinho (${lista.length})` : `SIMULAÇÃO: o que o auditor corrigiria sozinho (${lista.length}), nada foi gravado`}</h3>
        <ul style="margin:0;padding-left:18px;font-size:13px">${lista.slice(0, ate).map(li).join("")}${lista.length > ate ? `<li style="list-style:none;margin-left:-18px;color:#555">... e mais ${lista.length - ate}.</li>` : ""}</ul>`;
}

// Resumo das duas planilhas fixas (cards x NF do ZEN e leads sem CNPJ válido), sempre no e-mail, mesmo zeradas
function blocoAnexosFixos(a) {
    if (!a) return "";
    const nf = a.nf.total ? `${a.nf.total} (${Object.entries(a.nf.porTipo).map(([t, n]) => `${esc(t)}: ${n}`).join(" · ")})` : "0";
    return `<div style="background:#eef2fb;border-left:4px solid #1d327b;padding:8px 12px;margin:12px 0;font-size:13px"><strong>Planilhas anexas (sempre as duas):</strong><br>
        Cards que não bateram com a NF do ZEN: <strong>${nf}</strong><br>Leads sem CNPJ válido (Lead e Em contato): <strong>${a.semCnpj}</strong></div>`;
}

// Botões de um clique no aviso de mudança (auditorMudancaLink.service.js)
function botoesMudanca(a) {
    const d = a && a.checagem === "mudanca_campos" ? (typeof a.detalhe === "string" ? JSON.parse(a.detalhe) : a.detalhe) : null;
    const b = d && d.botoes;
    if (!b || !b.certa) return "";
    const btn = (href, cor, txt) => `<a href="${esc(href)}" style="display:inline-block;margin:6px 6px 0 0;background:${cor};color:#fff;text-decoration:none;padding:5px 12px;border-radius:5px;font-size:13px">${esc(txt)}</a>`;
    return `<br>${btn(b.certa, "#1d7b3a", "✅ Está certa")}${b.voltar ? btn(b.voltar, "#e8890c", `↩️ Voltar para ${b.voltarPara}`) : ""}`;
}

function montarEmail({ novos = [], pendentes = [], lembretes = [], abertosTotal = 0, atuais = [], linhas = [], correcoes = null, anexosFixos = null }) {
    const pend = pendentes.length ? pendentes : lembretes;   // "lembretes" = nome antigo, mantido por compatibilidade
    const porChave = new Map();
    for (const l of linhas) if (!porChave.has(l.chave)) porChave.set(l.chave, l);
    const item = (a, ehNovo) => {
        const l = porChave.get(a.chave) || {};
        const cor = COR_SEV[a.severidade] || "#6b7280";
        const resp = l.responsavel ? `<br><span style="font-size:13px">Responsável: <strong>${esc(l.responsavel)}</strong>${ehNovo ? "" : ` · aberto há ${l.dias || 0} dia(s)`}</span>` : "";
        const fundo = ehNovo ? "background:#fff6d6;border-left:4px solid #e8890c;" : "border-left:4px solid #d9dde6;";
        return `<li style="margin:0 0 8px -18px;padding:6px 10px;list-style:none;${fundo}">${ehNovo ? '<span style="background:#e8890c;color:#fff;font-size:11px;font-weight:bold;padding:1px 6px;border-radius:8px">NOVO</span> ' : ""}<span style="color:${cor};font-weight:bold">${esc((a.severidade || "").toUpperCase())}</span> ${esc(R.semSufixoResp(a.titulo))}${resp}${a.acao ? `<br><span style="color:#555;font-size:13px">O que fazer: ${esc(a.acao)}</span>` : ""}${a.link ? ` &nbsp;<a href="${esc(a.link)}">abrir card</a>` : ""}${botoesMudanca(a)}</li>`;
    };
    const bloco = (titulo, lista, ehNovo) => {
        if (!lista.length) return "";
        const porTema = new Map();
        for (const a of lista) (porTema.has(a.checagem) ? porTema.get(a.checagem) : porTema.set(a.checagem, []).get(a.checagem)).push(a);
        const temas = [...porTema.entries()].sort((x, y) => ordemTema(x[0]) - ordemTema(y[0]));
        return `<h3 style="margin:22px 0 6px;${ehNovo ? "color:#b45309" : ""}">${esc(titulo)} (${lista.length})</h3>` + temas.map(([checagem, itens]) => {
            itens = itens.slice().sort((a, b) => (ORDEM_SEV[a.severidade] ?? 3) - (ORDEM_SEV[b.severidade] ?? 3));
            if (!ehNovo) itens.sort((a, b) => ((porChave.get(b.chave) || {}).dias || 0) - ((porChave.get(a.chave) || {}).dias || 0) || (ORDEM_SEV[a.severidade] ?? 3) - (ORDEM_SEV[b.severidade] ?? 3));
            const visiveis = itens.slice(0, LIMITE_LINHAS_EMAIL), resto = itens.length - visiveis.length;
            const tema = TEMAS.find(t => t[0] === checagem);
            return `<p style="margin:10px 0 4px;color:#1d327b"><strong>${esc(tema ? tema[1] : checagem)} (${itens.length})</strong></p><ul style="margin:0;padding-left:18px">${visiveis.map(a => item(a, ehNovo)).join("")}${resto > 0 ? `<li style="list-style:none;margin-left:-18px;color:#555">... e mais ${resto} do mesmo tipo: veja todos na planilha anexa e em Gestão &gt; Auditor diário.</li>` : ""}</ul>`;
        }).join("");
    };
    const tabelaResp = (() => {
        const r = R.resumoPorResponsavel(linhas);
        if (!r.length) return "";
        return `<h3 style="margin:22px 0 6px">Quem precisa agir (${r.length})</h3><table style="border-collapse:collapse;font-size:13px;width:100%"><tr style="background:#1d327b;color:#fff"><th align="left" style="padding:5px 8px">Responsável</th><th style="padding:5px 8px">Ações</th><th style="padding:5px 8px">Novas</th><th style="padding:5px 8px">Gravidade alta</th><th style="padding:5px 8px">Mais antiga</th></tr>${r.map(x => `<tr style="border-bottom:1px solid #e5e7eb"><td style="padding:5px 8px"><strong>${esc(x.responsavel)}</strong></td><td align="center">${x.total}</td><td align="center">${x.novos ? `<strong style="color:#b45309">${x.novos}</strong>` : 0}</td><td align="center">${x.altas || 0}</td><td align="center">${x.maisAntigoDias} dia(s)</td></tr>`).join("")}</table><p style="font-size:12px;color:#555;margin:6px 0 0">A planilha anexa tem uma aba por responsável, com o link de cada card, pronta para encaminhar.</p>`;
    })();
    const ehCobranca = a => a.checagem === "pci12a_sem_resposta";
    const antigas = pend.filter(a => ((porChave.get(a.chave) || {}).dias || 0) >= 7).length;
    const assunto = `BMAX - Auditor diário: ${novos.length} novo(s), ${abertosTotal} em aberto`;
    const html = `<div style="font-family:Arial,sans-serif;max-width:720px;margin:0 auto;padding:20px">
        <h2 style="color:#1d327b;margin-bottom:4px">Auditor diário do BMAX</h2>
        <p style="margin-top:0;color:#555"><strong>${abertosTotal}</strong> caso(s) em aberto · <strong style="color:#b45309">${novos.length} novo(s)</strong> nesta rodada · ${antigas} aberto(s) há 7 dias ou mais. Só aparecem casos que ainda precisam de ação.</p>
        ${blocoAnexosFixos(anexosFixos)}${blocoCorrecoes(correcoes)}${bloco("Novos nesta rodada", novos.filter(a => !ehCobranca(a)), true)}${tabelaResp}${bloco("Pendentes de resolução", pend.filter(a => !ehCobranca(a)), false)}${atuais.some(ehCobranca) ? blocoCobranca12a(atuais.filter(ehCobranca)) : ""}
        <p style="font-size:12px;color:#666;margin-top:24px">Aviso automático do Portal BMAX. O auditor corrige sozinho o que tem certeza (etiqueta &quot;RD: Indústria&quot; e responsável nos dois campos) e deixa um comentário no card; aqui só aparece o que ele tem dúvida ou não consegue resolver. O que foi resolvido deixa de aparecer. Detalhes em Gestão &gt; Auditor diário.</p></div>`;
    return { assunto, html };
}

// ─── Execução ─────────────────────────────────────────────────────────────────────────────────────────────

// dryRun: roda as checagens e devolve o resultado, sem gravar nada e sem enviar e-mail.
async function rodarAuditoria({ rodada = "manual", dryRun = false } = {}) {
    const t0 = Date.now();
    const ctx = criarContexto({ dryRun, rodada });
    const atuais = [], checagensOk = [], tempos = [];
    let erros = 0;

    // Correções automáticas (etiqueta e responsável) ANTES das checagens. ?dry=1 sempre simula; AUDITOR_CORRECOES=ligado grava de verdade.
    let correcoes = null;
    try {
        correcoes = await Corr.rodar({ modo: dryRun ? "simulacao" : Corr.modoAtual() });
        checagensOk.push("correcao_duvida", "auditor_checagem_falhou:correcoes");
        for (const x of correcoes.duvidas) {
            atuais.push({ chave: `correcao_duvida:${x.tipo}:${x.card}`, grupo: "cards", checagem: "correcao_duvida", severidade: "media",
                titulo: `"${x.titulo}": ${x.motivo}`, detalhe: { card: x.card, tipo: x.tipo, motivo: x.motivo, ...(x.responsavel ? { responsavel: x.responsavel } : {}) }, link: x.link,
                acao: x.tipo === "etiqueta" ? "Definir no Pipefy se o card é da Indústria e marcar a etiqueta."
                    : x.tipo === "sem_pci_incoerente" ? "Conferir no card: o PCI está como \"Sem PCI\" mas o Motor indica um PCI de máquina/laser/robô. Se o produto for mesmo desse tipo, trocar o PCI e escolher a classe de preço; se não for, nada a fazer."
                    : x.tipo === "vendido_incompleto" ? "Preencher no Pipefy o que falta no card vendido (PCI, CNPJ, valor total, revenda/representante): comissão e histórico da revenda dependem disso. O auditor já preencheu o que tinha certeza."
                    : x.tipo === "venda_consumivel" ? "Sua equipe vendeu consumível/acessório (peça de reposição). Conferir com o vendedor e orientar: esse item não deveria ser vendido pelo comercial."
                    : x.tipo === "pci_em_acessorio" ? "Item de consumível/acessório estava com PCI de máquina. Conferir o crédito de comissão/cashback lançado para essa venda."
                    : x.tipo === "cep_nao_encontrado" ? "Preencher o CEP no card (a consulta do CNPJ na BrasilAPI não achou)."
                    : x.tipo === "revenda_rep_incoerente" || x.tipo === "revenda_rep_conferir" ? "Conferir revenda/representante do card com o Motor PCI (a comissão depende disso)."
                    : x.tipo === "cep" ? "Conferir qual é o CEP do cliente e preencher o campo CEP."
                    : "Definir quem é o responsável e preencher os dois campos (cabeçalho e formulário)." });
        }
        for (const e of correcoes.erros) ctx.avisos.push(`Correção do card ${e.card}: ${e.erro}`);
        try { const inf = require("./influenciadores").influenciadoresAtuais(); if (inf.length) ctx.avisos.push(`Influenciadores de demanda reconhecidos no campo Representante (não são cobrados nem trocados): ${inf.join(", ")}. Para mudar: variável AUDITOR_INFLUENCIADORES na Vercel.`); } catch (e) { /* só informativo */ }
    } catch (e) {
        erros++;
        logger.error({ message: "Auditor: correções automáticas falharam", error: e.message });
        atuais.push({ chave: "auditor_checagem_falhou:correcoes", grupo: "cards", checagem: "auditor_checagem_falhou", severidade: "alta",
            titulo: `As correções automáticas do auditor falharam ao rodar: ${e.message}`, detalhe: { checagem: "correcoes", erro: e.message }, acao: "Ver o log da Vercel. Enquanto isso o auditor não está corrigindo nada." });
    }

    // Fase 3 do projeto "leads de revenda" (Agente ZEN): cruza CNPJ/NF do ZEN com os
    // leads confirmados pelo representante e cobra quem está parado. Roda por fora
    // do cache de cards do Pipefy — não compete com o orçamento de Corr.rodar().
    let agenteZen = null;
    try {
        agenteZen = await AgenteZen.rodar({ dryRun, rodada });
        for (const p of agenteZen.parados) atuais.push(p);
        for (const e of agenteZen.erros) ctx.avisos.push(`Agente ZEN (lead ${e.lead || "?"}): ${e.erro}`);
    } catch (e) {
        erros++;
        logger.error({ message: "Auditor: agente ZEN (leads de revenda) falhou", error: e.message });
        atuais.push({ chave: "auditor_checagem_falhou:agente_zen", grupo: "cards", checagem: "auditor_checagem_falhou", severidade: "alta",
            titulo: `O agente ZEN (leads de revenda) falhou ao rodar: ${e.message}`, detalhe: { checagem: "agente_zen", erro: e.message }, acao: "Ver o log da Vercel. Enquanto isso cadastro/venda de leads de revenda não está sendo detectado." });
    }

    for (const c of CHECAGENS) {
        const c0 = Date.now();
        try {
            const achados = await c.roda(ctx);
            achados.forEach(a => atuais.push(a));
            checagensOk.push(...c.cobre, `auditor_checagem_falhou:${c.id}`);
            tempos.push({ id: c.id, ms: Date.now() - c0, achados: achados.length });
        } catch (e) {
            erros++;
            logger.error({ message: "Auditor: checagem falhou", checagem: c.id, error: e.message });
            tempos.push({ id: c.id, ms: Date.now() - c0, erro: e.message });
            atuais.push({ chave: `auditor_checagem_falhou:${c.id}`, grupo: c.grupo, checagem: "auditor_checagem_falhou", severidade: "alta",
                titulo: `A checagem "${c.id}" do auditor falhou ao rodar: ${e.message}`, detalhe: { checagem: c.id, erro: e.message },
                acao: "Ver o log da Vercel. Enquanto isso essa checagem não está vigiando nada." });
        }
    }

    let tabelasAusentes = false;
    const abertos = await sequelize.query(`SELECT chave, checagem, grupo, titulo, ultimo_aviso_em, primeira_vez FROM bmax_auditoria_achados WHERE resolvido_em IS NULL`, { type: QueryTypes.SELECT })
        .catch(e => { if (!dryRun) throw e; tabelasAusentes = true; return []; });   // simulação funciona antes de o DDL ser aplicado
    const r = reconciliar(atuais, abertos, checagensOk);
    // Política de envio (30/11/2026): de manhã sai o relatório completo sempre que houver caso aberto; à tarde (e em rodada manual) só se houver caso NOVO.
    const temCorrecoes = !!(correcoes && (correcoes.aplicadas.length || correcoes.simuladas.length));
    const devePublicar = (atuais.length > 0 || temCorrecoes) && (rodada === "manha" || r.novos.length > 0 || !!(correcoes && correcoes.aplicadas.length));
    // Responsável por ação: o do card no Pipefy (fica gravado no detalhe do achado, para a tela e a planilha sob demanda)
    let cardsPorId = new Map();
    try { cardsPorId = new Map((await ctx.cards()).map(c => [String(c.id), { responsavel: c.responsavel, nome: c.nome, revenda: c.revenda, representante: c.representante }])); } catch (e) { ctx.avisos.push("Responsável por card não resolvido (Pipefy indisponível): " + String(e.message).slice(0, 100)); }
    R.enriquecerResponsavel(atuais, cardsPorId);

    const resumo = {
        ok: erros === 0, rodada, dryRun, duracaoMs: 0, checagens: tempos,
        total: atuais.length, novos: r.novos.length, persistentes: r.persistentes.length, resolvidos: r.resolvidos.length,
        lembretes: r.lembretes.length, avisados: 0, emailEnviado: false, avisos: ctx.avisos, correcoes, agenteZen,
    };
    if (dryRun) {
        resumo.duracaoMs = Date.now() - t0;
        resumo.achados = atuais;
        resumo.resolvidosLista = r.resolvidos.map(x => x.chave);
        resumo.emailSeriaEnviado = devePublicar;
        if (tabelasAusentes) resumo.avisos.push("As tabelas do auditor ainda não existem: tudo aparece como novo.");
        return resumo;
    }

    for (const a of atuais) {
        await sequelize.query(
            `INSERT INTO bmax_auditoria_achados (chave, grupo, checagem, severidade, titulo, detalhe, link, acao_sugerida)
             VALUES (:chave, :grupo, :checagem, :severidade, :titulo, CAST(:detalhe AS jsonb), :link, :acao)
             ON CONFLICT (chave) DO UPDATE SET
                severidade = EXCLUDED.severidade, titulo = EXCLUDED.titulo, detalhe = EXCLUDED.detalhe, link = EXCLUDED.link, acao_sugerida = EXCLUDED.acao_sugerida,
                primeira_vez = CASE WHEN bmax_auditoria_achados.resolvido_em IS NOT NULL THEN now() ELSE bmax_auditoria_achados.primeira_vez END,
                ultimo_aviso_em = CASE WHEN bmax_auditoria_achados.resolvido_em IS NOT NULL THEN NULL ELSE bmax_auditoria_achados.ultimo_aviso_em END,
                resolvido_em = NULL, ultima_vez = now()`,
            { replacements: { chave: a.chave, grupo: a.grupo, checagem: a.checagem, severidade: a.severidade || "media", titulo: a.titulo, detalhe: JSON.stringify(a.detalhe || {}), link: a.link || null, acao: a.acao || null }, type: QueryTypes.INSERT }
        );
    }
    if (r.resolvidos.length) {
        await sequelize.query(`UPDATE bmax_auditoria_achados SET resolvido_em = now() WHERE chave IN (:chaves) AND resolvido_em IS NULL`,
            { replacements: { chaves: r.resolvidos.map(x => x.chave) }, type: QueryTypes.UPDATE });
    }

    if (devePublicar) {
        const destino = process.env.EMAIL_AUDITOR;
        if (!destino) {
            erros++;
            resumo.erroEmail = "EMAIL_AUDITOR não configurado: há achados para avisar e nenhum e-mail foi enviado";
            logger.error({ message: resumo.erroEmail });
        } else {
            const linhas = R.linhasDeAcao(atuais, { novos: new Set(r.novos.map(a => a.chave)), primeiraVez: new Map(abertos.map(a => [a.chave, a.primeira_vez])), temas: new Map(TEMAS), agora: new Date(), cardsPorId });
            // Anexos fixos (André, 09/12/2026): cards x NF do ZEN (todos os abertos) e leads sem CNPJ válido, sempre juntos do e-mail
            const anexos = [];
            let anexosFixos = null;
            try {
                const A = require("./auditorAnexos.service");
                const nfLinhas = await A.carregarNfAbertos(sequelize);
                let semCnpj = [];
                try { semCnpj = await require("./agentePciResumo.service").listarLeadsSemCnpj(sequelize); } catch (e) { ctx.avisos.push("Lista de leads sem CNPJ não gerada: " + String(e.message).slice(0, 100)); }
                anexos.push({ filename: `Auditor_BMAX_cards_x_NF_ZEN_${hojeBRT()}.xlsx`, content: await A.gerarPlanilhaNf(nfLinhas) });
                anexos.push({ filename: `Auditor_BMAX_leads_sem_CNPJ_valido_${hojeBRT()}.xlsx`, content: await A.gerarPlanilhaSemCnpj(semCnpj) });
                anexosFixos = { nf: { total: nfLinhas.length, porTipo: A.contagemNf(nfLinhas) }, semCnpj: semCnpj.length };
            } catch (e) { ctx.avisos.push("Planilhas fixas do auditor não geradas: " + String(e.message).slice(0, 100)); }
            const { assunto, html } = montarEmail({ novos: r.novos, pendentes: r.persistentes, abertosTotal: atuais.length, atuais, linhas, correcoes, anexosFixos });
            try { anexos.push({ filename: `Auditor_BMAX_acoes_por_responsavel_${hojeBRT()}.xlsx`, content: await R.gerarPlanilha(linhas) }); } catch (e) { ctx.avisos.push("Planilha do auditor não gerada: " + String(e.message).slice(0, 100)); }
            const enviado = await sendEmail(destino, assunto, html, { anexos }).catch(() => false);
            if (enviado === false) {
                erros++;
                resumo.erroEmail = "falha ao enviar o e-mail do auditor";
            } else {
                resumo.emailEnviado = true;
                resumo.avisados = atuais.length;
                await sequelize.query(`UPDATE bmax_auditoria_achados SET ultimo_aviso_em = now() WHERE chave IN (:chaves)`,
                    { replacements: { chaves: atuais.map(x => x.chave) }, type: QueryTypes.UPDATE });
            }
        }
    }

    resumo.ok = erros === 0;
    if (erros) resumo.erros = erros;   // o monitor dos robôs (cronTracker) trata "erros" > 0 como falha e avisa o admin
    resumo.duracaoMs = Date.now() - t0;
    await sequelize.query(
        `INSERT INTO bmax_auditoria_execucoes (rodada, duracao_ms, total_achados, novos, resolvidos, avisados, email_enviado, resumo, erro)
         VALUES (:rodada, :ms, :total, :novos, :resolvidos, :avisados, :email, CAST(:resumo AS jsonb), :erro)`,
        { replacements: { rodada, ms: resumo.duracaoMs, total: resumo.total, novos: resumo.novos, resolvidos: resumo.resolvidos, avisados: resumo.avisados, email: resumo.emailEnviado, resumo: JSON.stringify({ checagens: tempos, avisos: ctx.avisos, correcoes: correcoes ? { modo: correcoes.modo, aplicadas: correcoes.aplicadas.length, simuladas: correcoes.simuladas.length, duvidas: correcoes.duvidas.length, erros: correcoes.erros.length } : null, agenteZen: agenteZen ? { cadastrados: agenteZen.cadastrados.length, vendidos: agenteZen.vendidos.length, cobrados3: agenteZen.cobrados3.length, cobrados7: agenteZen.cobrados7.length, parados: agenteZen.parados.length, erros: agenteZen.erros.length } : null }), erro: resumo.erroEmail || null }, type: QueryTypes.INSERT }
    );
    return resumo;
}

module.exports = {
    rodarAuditoria, reconciliar, montarEmail, CHECAGENS, REAVISO_DIAS, TEMAS,
    checarRodadaPerdida, checarPci12Responsavel, checarVendaSemDados, checarPciXProduto, checarMudancasCampos, checarPci12aSemResposta, checarVendasZen, checarChequesZen,
    checarCreditoForaEscopo, achadosCreditoForaEscopo, checarCnpjProprio, achadosCnpjProprio, checarRepSemCadastro, achadosClasseXNota,
};
