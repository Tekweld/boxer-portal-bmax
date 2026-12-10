// BLINDAGEM DO LEAD POR CNPJ (André, 01/12/2026). Regra do projeto: lead que uma REVENDA ou REPRESENTANTE já inseriu pelo Portal BMax (etiqueta "RD: BMAX") é da revenda; a Boxer
// não pode atendê-lo nem tratá-lo como lead novo. O Motor faz isso na "Consulta de Lead" (CNPJ já no funil BMAX = venda da revenda). Aqui o Agente PCI faz o mesmo ANTES de classificar:
// se o CNPJ do card (que ainda não é o card da revenda) já tem outro card RD: BMAX, o card é um DUPLICADO BLINDADO e o agente não o classifica como lead Boxer.
//
// Prazo (decisão do André): blindado enquanto o card da revenda estiver ATIVO, ou dentro de 60 dias (vinculo_dias do Motor) depois que ele foi encerrado
// (Venda Efetiva / Perdidos | Sem Perfil / Entrega Técnica). Passados os 60 dias, o lead vira lead normal da Boxer.
// Filial (mesma raiz de CNPJ, CNPJ diferente): NÃO blinda; só gera um aviso no comentário (mesma postura do Portal na Nova Negociação).
// REVENDA INATIVA NÃO BLINDA (André, 10/12/2026, caso WST inadimplente): vínculo com revenda desativada em Gestão → Revendas BMax é ignorado,
// e o lead volta a ser tratado como lead normal (Boxer/outra revenda do raio). Se o cadastro não puder ser lido, mantém a blindagem (conservador).

const { QueryTypes } = require("sequelize");

const VINCULO_DIAS_PADRAO = 60;
const FASES_ENCERRADAS = new Set(["venda efetiva", "perdidos | sem perfil", "entrega tecnica", "entrega técnica"]);
const norm = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const diasDesde = (iso, hoje) => iso ? (hoje.getTime() - new Date(iso).getTime()) / 86400000 : Infinity;

// outros = cards do MESMO CNPJ (não o card analisado): { id, fase, etiquetas[], criadoEm, atualizadoEm, revenda, representante, titulo }
// negociacoes = negociações do Portal para o CNPJ criadas por revenda/representante: { papel, revenda, em }
// unidades = cards de OUTRO CNPJ da mesma raiz com RD: BMAX ativo (só para aviso)
// Função pura.
function decidirBlindagem({ outros = [], negociacoes = [], unidades = [], hoje = new Date(), vinculoDias = VINCULO_DIAS_PADRAO, inativas = null } = {}) {
    const aviso = unidades.length ? `outra unidade da mesma empresa já está no funil BMAX (${unidades.map(u => u.titulo || u.id).slice(0, 2).join(", ")}): alinhar o atendimento` : null;
    const candidatos = [];
    for (const c of outros) {
        if (!(c.etiquetas || []).includes("RD: BMAX")) continue;
        const encerrado = FASES_ENCERRADAS.has(norm(c.fase));
        const idade = diasDesde(encerrado ? c.atualizadoEm : c.criadoEm, hoje);
        if (!encerrado) candidatos.push({ blindado: true, tipo: "card", cardId: c.id, fase: c.fase, revenda: c.revenda || null, representante: c.representante || null, desde: c.criadoEm, motivo: `CNPJ já está no funil BMAX (card ${c.id}, fase ${c.fase}${c.revenda ? ", revenda " + c.revenda : ""})`, quando: c.atualizadoEm });
        else if (idade <= vinculoDias) candidatos.push({ blindado: true, tipo: "card_encerrado", cardId: c.id, fase: c.fase, revenda: c.revenda || null, representante: c.representante || null, desde: c.criadoEm, motivo: `CNPJ do funil BMAX encerrado há ${Math.floor(idade)} dia(s) (card ${c.id}, fase ${c.fase}${c.revenda ? ", revenda " + c.revenda : ""}); vínculo de ${vinculoDias} dias ainda vale`, quando: c.atualizadoEm });
    }
    for (const n of negociacoes) {
        const idade = diasDesde(n.em, hoje);
        if (idade <= vinculoDias) candidatos.push({ blindado: true, tipo: "negociacao", cardId: null, fase: null, revenda: n.revenda && !/sem revenda/i.test(n.revenda) ? n.revenda : null, representante: null, desde: n.em, motivo: `negociação criada no Portal por ${n.papel}${n.revenda ? " (" + n.revenda + ")" : ""} há ${Math.floor(idade)} dia(s); vínculo de ${vinculoDias} dias`, quando: n.em });
    }
    const ehInativa = rev => !!(rev && inativas && inativas.has(norm(rev)));
    const ignoradas = [...new Set(candidatos.filter(c => ehInativa(c.revenda)).map(c => c.revenda))];
    const validos = candidatos.filter(c => !ehInativa(c.revenda));
    const avisoInativa = ignoradas.length ? `vínculo com revenda desativada no BMax (${ignoradas.join(", ")}) ignorado: o lead volta a ser tratado como lead normal` : null;
    if (!validos.length) return { blindado: false, avisoUnidade: aviso, revendaInativaIgnorada: ignoradas[0] || null, avisoInativa };
    candidatos.length = 0; candidatos.push(...validos);
    // o vínculo mais recente manda (card ativo vale mais que encerrado)
    candidatos.sort((a, b) => (a.tipo === "card" ? 0 : 1) - (b.tipo === "card" ? 0 : 1) || new Date(b.quando || 0) - new Date(a.quando || 0));
    return { ...candidatos[0], avisoUnidade: aviso, avisoInativa };
}

// Nomes (nome, nome no RD, grupo; normalizados) de revendas em que TODOS os cadastros estão inativos. null se não deu para ler (aí não ignora nada).
async function revendasInativas() {
    try {
        const { sbSistemasService } = require("../config/supabaseSistemas");
        const rows = await sbSistemasService("/comercial_revendas_bmax?select=nome,nome_rd,grupo,ativo&limit=2000");
        if (!Array.isArray(rows)) return null;
        const ativo = new Map();
        for (const r of rows) for (const k of [r.nome, r.nome_rd, r.grupo]) {
            const n = norm(k); if (!n) continue;
            ativo.set(n, (ativo.get(n) || false) || r.ativo !== false);
        }
        return new Set([...ativo].filter(([, a]) => !a).map(([n]) => n));
    } catch (e) { return null; }
}

// Leitura no cache do Portal (bmax_pipefy_cache_cards) e nas Negociações. cardId = o card que está sendo analisado (fica de fora).
async function verificar(sequelize, cnpj, cardId, { hoje = new Date(), vinculoDias = VINCULO_DIAS_PADRAO } = {}) {
    const d14 = String(cnpj || "").replace(/\D/g, "");
    if (d14.length !== 14) return { blindado: false };
    const exprCnpj = `regexp_replace(COALESCE(NULLIF(btrim(jsonb_path_query_first(c.card, '$.fields[*] ? (@.field.id == "cnpj").value') #>> '{}', '[]" '), ''), ''), '\\D', '', 'g')`;
    const campo = id => `NULLIF(btrim(jsonb_path_query_first(c.card, '$.fields[*] ? (@.field.id == "${id}").value') #>> '{}', '[]" '), '')`;
    const sel = `SELECT c.card_id::text AS id, c.card->>'title' AS titulo, c.card->'current_phase'->>'name' AS fase, c.card->>'created_at' AS criado, c.card->>'updated_at' AS atualizado, ${campo("revenda_loja")} AS revenda, ${campo("representante")} AS representante,
        (SELECT COALESCE(json_agg(x->>'name'), '[]'::json) FROM jsonb_array_elements(c.card->'labels') x) AS etiquetas FROM bmax_pipefy_cache_cards c WHERE c.pipe = 'CRM BOXER SOLDAS'`;
    const mapa = r => ({ id: r.id, titulo: r.titulo, fase: r.fase, criadoEm: r.criado, atualizadoEm: r.atualizado, revenda: r.revenda, representante: r.representante, etiquetas: require("./etiquetasEfetivas").etiquetasEfetivas(typeof r.etiquetas === "string" ? JSON.parse(r.etiquetas) : r.etiquetas) });
    const outros = (await sequelize.query(`${sel} AND c.card_id::text <> :id AND ${exprCnpj} = :cnpj`, { replacements: { id: String(cardId), cnpj: d14 }, type: QueryTypes.SELECT })).map(mapa);
    const unidades = (await sequelize.query(`${sel} AND ${exprCnpj} LIKE :raiz AND ${exprCnpj} <> :cnpj AND c.card->'labels' @> '[{"name":"RD: BMAX"}]'::jsonb`, { replacements: { raiz: d14.slice(0, 8) + "%", cnpj: d14 }, type: QueryTypes.SELECT })).map(mapa).filter(u => u.etiquetas.includes("RD: BMAX") && !FASES_ENCERRADAS.has(norm(u.fase)));
    const negociacoes = (await sequelize.query(`SELECT u.role AS papel, n.revenda, n."createdAt" AS em FROM "Negociacoes" n JOIN "Users" u ON u.id = n.user_id WHERE regexp_replace(n.cnpj, '\\D', '', 'g') = :cnpj AND u.role IN ('revenda','representante') ORDER BY n."createdAt" DESC LIMIT 5`, { replacements: { cnpj: d14 }, type: QueryTypes.SELECT })).map(n => ({ papel: n.papel, revenda: n.revenda, em: n.em }));
    const precisa = outros.length || negociacoes.length;
    return decidirBlindagem({ outros, negociacoes, unidades, hoje, vinculoDias, inativas: precisa ? await revendasInativas() : null });
}

module.exports = { decidirBlindagem, verificar, revendasInativas, FASES_ENCERRADAS, VINCULO_DIAS_PADRAO };
