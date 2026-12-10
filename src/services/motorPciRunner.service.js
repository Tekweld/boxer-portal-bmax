// AGENTE PCI — etapa 2: EXECUTOR. Pega cards novos da fase Lead, monta o plano (motorPciAgente.service) e, conforme a CHAVE, só simula ou grava.
// Chave AGENTE_PCI_MODO (variável de ambiente da Vercel):
//   "desligado" (padrão)  → não faz nada;
//   "simulacao"           → analisa e devolve o plano; NÃO grava no Pipefy, NÃO envia e-mail, NÃO registra auditoria (o card continua "novo" para a rodada real);
//   "gravar"              → grava no Pipefy + comentário + etiqueta, registra em AuditLogs (valor anterior, para desfazer) e manda UM e-mail de aviso por rodada.
// Cada card é tratado uma vez só (AuditLogs com action agente_pci_*). Antes de gravar, relê o card AO VIVO: se saiu da fase Lead, não mexe.
// Responsável: gravado como ASSIGNEE do card (o mesmo caminho do robô PCI 12, updateCard assignee_ids), só em card criado depois da entrada em produção.
// Os vendedores têm perfil "my_cards_only" no Pipefy: o card só aparece para eles quando é atribuído a eles — por isso gravar o responsável é o que faz o lead chegar.

const { logger } = require("../logger");
const A = require("./motorPciAgente.service");

const MODOS = ["desligado", "simulacao", "gravar"];
const LIMITE_POR_RODADA = 20;
const LIMITE_DIA_PADRAO = 50;   // cards que o agente pode ALTERAR por dia (gravar/avisar/resolver); AGENTE_PCI_LIMITE_DIA muda

// quantos cards o agente já alterou hoje (dia de Brasília). A renovação silenciosa de aviso não conta.
async function tratadosHoje(sequelize) {
    const [r] = await sequelize.query(`SELECT count(*)::int AS n FROM "AuditLogs" WHERE action IN ('agente_pci_gravou','agente_pci_avisou','agente_pci_resolvido','agente_pci_blindou') AND (metadata::jsonb->>'reanalisadoSemMudanca') IS DISTINCT FROM 'true' AND ("createdAt" AT TIME ZONE 'America/Sao_Paulo')::date = (now() AT TIME ZONE 'America/Sao_Paulo')::date`, { type: require("sequelize").QueryTypes.SELECT });
    return r ? r.n : 0;
}
// campos que SÓ o lead blindado grava (motivo/observação da perda), além dos de sempre
const CAMPOS_BLINDADO = new Set(["motivo_de_perda", "observa_o_da_perda"]);
const CAMPOS_GRAVAVEIS = new Set(["perfil_pci", "revenda_loja", "representante", "segmento_de_produto", "estado", "cidade", "classe_de_pre_o", "cep"]);

// Teto de alterações por dia. AGENTE_PCI_LIMITE_DIA vale até AGENTE_PCI_LIMITE_ATE (ISO, opcional); depois dessa data volta sozinho ao padrão de 50
// (usado para a revisão geral de 01/12/2026: limite alto só naquele dia, 50 por dia a partir de 02/12).
function tetoDoDia(env = process.env, agora = new Date()) {
    const lim = Number(env.AGENTE_PCI_LIMITE_DIA) || LIMITE_DIA_PADRAO;
    if (env.AGENTE_PCI_LIMITE_ATE && agora.getTime() > new Date(env.AGENTE_PCI_LIMITE_ATE).getTime()) return LIMITE_DIA_PADRAO;
    return lim;
}

function modoAtual(env = process.env) { const m = String(env.AGENTE_PCI_MODO || "desligado").trim().toLowerCase(); return MODOS.includes(m) ? m : "desligado"; }

async function opcoesDoPipefy(pipefyFetch) {
    const r = await pipefyFetch(`query { pipe(id: 307242360) { start_form_fields { id options } } }`);
    const f = id => ((r.pipe.start_form_fields.find(x => x.id === id) || {}).options) || [];
    return { motivo: f("motivo_de_perda"), pci: f("perfil_pci"), revenda: f("revenda_loja"), representante: f("representante"), estado: f("estado"), segmento: f("segmento_de_produto"), classe: f("classe_de_pre_o") };
}

// Cards da fase Lead (cache do Portal) que o agente ainda não tratou, mais os que ficaram EM DÚVIDA e foram alterados depois do aviso (reanálise).
// Card já gravado/ignorado não volta nunca. Card em dúvida só volta quando alguém mexe nele (updated_at maior que o aviso).
async function candidatos(sequelize, limite, modo) {
    return sequelize.query(`
        SELECT c.card, u.action AS ult_acao, u.status AS ult_status, u.metadata AS ult_meta FROM bmax_pipefy_cache_cards c
        LEFT JOIN LATERAL (SELECT a.action, a.status, a.metadata, a."createdAt" FROM "AuditLogs" a WHERE a.action LIKE 'agente_pci_%' AND a.entity_type = 'card' AND a.entity_id = c.card_id::text ORDER BY a."createdAt" DESC LIMIT 1) u ON true
        WHERE c.pipe = 'CRM BOXER SOLDAS' AND c.card->'current_phase'->>'name' IN ('Lead', 'Em contato')
          AND length(regexp_replace(COALESCE(NULLIF(btrim(jsonb_path_query_first(c.card, '$.fields[*] ? (@.field.id == "cnpj").value') #>> '{}', '[]" '), ''), ''), '\\D', '', 'g')) = 14
          AND (:modo <> 'simulacao' OR NOT EXISTS (SELECT 1 FROM "AuditLogs" s WHERE s.action = 'sim_agente_pci' AND s.entity_type = 'card' AND s.entity_id = c.card_id::text))
          AND (u.action IS NULL
               OR (u.action = 'agente_pci_avisou' AND u.status <> 'parcial' AND (c.card->>'updated_at')::timestamptz > u."createdAt")
               -- nova tentativa: a gravação falhou (total ou parcial), até 3 tentativas, com 30 min de intervalo
               OR (((u.action IN ('agente_pci_gravou','agente_pci_avisou') AND u.status = 'parcial') OR u.action = 'agente_pci_falhou')
                   AND COALESCE((u.metadata::jsonb->>'tentativas')::int, 1) < 3 AND u."createdAt" < now() - interval '30 minutes')
               -- REVISÃO GERAL (AGENTE_PCI_REVISAO_DESDE): reanalisa uma vez todo card tratado ANTES dessa data (depois da revisão o registro fica mais novo e ele não volta)
               OR (CAST(:revisao AS timestamptz) IS NOT NULL AND u."createdAt" < CAST(:revisao AS timestamptz) AND u.action <> 'agente_pci_desfez'))
        ORDER BY (u.status = 'parcial' OR u.action = 'agente_pci_falhou') DESC NULLS LAST, (c.card->>'created_at') DESC LIMIT :limite`, { replacements: { limite, modo, revisao: process.env.AGENTE_PCI_REVISAO_DESDE || null }, type: require("sequelize").QueryTypes.SELECT });
}

const LER_VIVO = `query($id: ID!) { card(id: $id) { id current_phase { name } labels { id name } } }`;

// nome do responsável (planilha: "Carlos", "Lucas Ferreira", "Max", "André Coelho") -> e-mail do membro no Pipefy
function emailDoResponsavel(nome) {
    const { PIPEFY_EMAIL_POR_DONO_RD } = require("../config/constants");
    const k = String(nome || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
    if (/^andre/.test(k)) return PIPEFY_EMAIL_POR_DONO_RD["Revenda"];
    const chave = Object.keys(PIPEFY_EMAIL_POR_DONO_RD).find(n => n !== "Revenda" && k.startsWith(n.toLowerCase()));
    return chave ? PIPEFY_EMAIL_POR_DONO_RD[chave] : null;
}
async function idDoMembro(email, deps) {
    if (!email) return null;
    if (!deps._membros) { const r = await deps.pipefyFetch(`query { pipe(id: 307242360) { members { user { id email } } } }`); deps._membros = new Map((r.pipe.members || []).map(m => [String(m.user.email).toLowerCase(), String(m.user.id)])); }
    return deps._membros.get(String(email).toLowerCase()) || null;
}

async function gravarPlano(plano, deps) {
    const vivo = (await deps.pipefyFetch(LER_VIVO, { id: plano.cardId })).card;
    if (!vivo || !vivo.current_phase || !A.FASES_AGENTE.includes(vivo.current_phase.name)) return { gravou: false, motivo: "card saiu das fases Lead/Em contato" };
    const feitos = [], falhas = [];
    // TRAVA DE ESCOPO: o agente só mexe nestes campos (CAMPOS_GRAVAVEIS), no responsável, na etiqueta ⚠ Incompleto e em comentário. Nada além disso, nunca muda de fase.
    const permitido = x => CAMPOS_GRAVAVEIS.has(x.campo) || (plano.acao === "blindado" && CAMPOS_BLINDADO.has(x.campo));
    for (const c of plano.campos.filter(permitido)) {
        try { await deps.updateCardField(plano.cardId, c.campo, c.para == null ? "" : c.para); feitos.push(c); }
        catch (e) { falhas.push({ campo: c.campo, rotulo: c.rotulo, erro: String(e.message || e).slice(0, 200) }); }
    }
    // Falha TOTAL na gravação dos campos (ex.: "Acesso negado", 01/12/2026): não comenta "classificou", não põe etiqueta e não marca o card como tratado
    // (o chamador registra "agente_pci_falhou" e tenta de novo depois). Antes, 69 cards receberam o comentário sem que nenhum campo fosse gravado.
    const querGravar = plano.campos.filter(permitido);
    if (querGravar.length && !feitos.length) return { gravou: false, falhaTotal: true, feitos, falhas };
    // Falha parcial: o comentário diz só o que foi gravado de verdade
    if (falhas.length && feitos.length) plano.comentario = `🤖 Agente PCI: gravei ${feitos.map(x => x.rotulo).join(", ")}, mas não consegui gravar ${falhas.map(x => x.rotulo || x.campo).join(", ")}. Por favor, confira esses campos.`;
    // Responsável (assignee) — só aparece no plano para card novo
    const resp = plano.campos.find(x => x.campo === "respons_vel");
    if (resp) {
        try {
            const id = await idDoMembro(emailDoResponsavel(resp.para), deps);
            if (!id) throw new Error(`não achei "${resp.para}" entre os membros do pipe`);
            await deps.pipefyFetch(`mutation($card: ID!, $assignees: [ID]!) { updateCard(input: { id: $card, assignee_ids: $assignees }) { card { id } } }`, { card: plano.cardId, assignees: [id] });
            feitos.push(resp);
        } catch (e) { falhas.push({ campo: "respons_vel", erro: String(e.message || e).slice(0, 200) }); plano.etiqueta = plano.etiqueta || A.ETIQUETA_INCOMPLETO; plano.aviso = plano.aviso || { motivos: [], sugestao: null }; plano.aviso.motivos.push("não consegui atribuir o responsável: " + String(e.message || e).slice(0, 120)); plano.acao = plano.acao === "gravar" ? "avisar" : plano.acao; }
    }
    // Acrescenta RD: Indústria (só ela, só se faltar) mantendo TODAS as outras etiquetas do card
    if (plano.adicionarEtiquetas && plano.adicionarEtiquetas.some(e => String(e.id) === String(A.ETIQUETA_INDUSTRIA.id)) && !(vivo.labels || []).some(l => String(l.id) === String(A.ETIQUETA_INDUSTRIA.id))) {
        try {
            const ids = [...new Set([...(vivo.labels || []).map(l => String(l.id)), String(A.ETIQUETA_INDUSTRIA.id)])];
            await deps.pipefyFetch(`mutation($id: ID!, $labels: [ID]) { updateCard(input: { id: $id, label_ids: $labels }) { card { id } } }`, { id: plano.cardId, labels: ids });
            vivo.labels = [...(vivo.labels || []), { id: A.ETIQUETA_INDUSTRIA.id, name: A.ETIQUETA_INDUSTRIA.name }];   // as próximas etiquetas partem do conjunto já atualizado
        } catch (e) { falhas.push({ campo: "etiqueta", erro: String(e.message || e).slice(0, 200) }); }
    }
    // etiquetas permitidas: só ⚠ Incompleto e (se configurada) a de blindado
    if (plano.etiqueta && [String(A.ETIQUETA_INCOMPLETO.id), String((A.etiquetaBlindado() || {}).id || "")].includes(String(plano.etiqueta.id))) {
        try {
            const ids = [...new Set([...(vivo.labels || []).map(l => String(l.id)), String(plano.etiqueta.id)])];   // acrescenta, preservando as demais
            await deps.pipefyFetch(`mutation($id: ID!, $labels: [ID]) { updateCard(input: { id: $id, label_ids: $labels }) { card { id } } }`, { id: plano.cardId, labels: ids });
        } catch (e) { falhas.push({ campo: "etiqueta", erro: String(e.message || e).slice(0, 200) }); }
    }
    if (plano.removerEtiqueta) {
        try {
            const ids = (vivo.labels || []).map(l => String(l.id)).filter(id => id !== String(A.ETIQUETA_INCOMPLETO.id));
            await deps.pipefyFetch(`mutation($id: ID!, $labels: [ID]) { updateCard(input: { id: $id, label_ids: $labels }) { card { id } } }`, { id: plano.cardId, labels: ids });
        } catch (e) { falhas.push({ campo: "etiqueta", erro: String(e.message || e).slice(0, 200) }); }
    }
    // Lead blindado: por último (depois dos campos e do comentário), move o card para Perdidos | Sem Perfil. Única mudança de fase que o agente faz.
    let moveu = false;
    if (plano.acao === "blindado" && plano.moverPara && String(plano.moverPara.id) === String(A.FASE_PERDIDOS.id)) {
        try { if (plano.comentario) { await deps.createComment(plano.cardId, plano.comentario); plano.comentario = null; } await deps.moveCardToPhase(plano.cardId, plano.moverPara.id); moveu = true; }
        catch (e) { falhas.push({ campo: "fase", rotulo: "Mudança de fase", erro: String(e.message || e).slice(0, 200) }); }
    }
    plano.moveu = moveu;
    if (plano.comentario) { try { await deps.createComment(plano.cardId, plano.comentario); } catch (e) { falhas.push({ campo: "comentario", erro: String(e.message || e).slice(0, 200) }); } }
    return { gravou: feitos.length > 0 || !!plano.etiqueta || !!plano.removerEtiqueta, feitos, falhas };
}

async function rodar({ modo = modoAtual(), limite = LIMITE_POR_RODADA, deps = {} } = {}) {
    if (modo === "desligado") return { modo, resumo: "agente desligado (AGENTE_PCI_MODO)" };
    const d = {
        sequelize: require("../database").sequelize, pipefyFetch: require("./pipefy.service").pipefyFetch, updateCardField: require("./pipefy.service").updateCardField,
        createComment: require("./pipefy.service").createComment, moveCardToPhase: require("./pipefy.service").moveCardToPhase, motor: require("./motorPciDados.service"),
        registrar: require("./audit.service").registrarAgente, enviarEmail: require("./email.service").sendEmail, blindagem: require("./motorPciBlindagem.service").verificar, ...deps,
    };
    // limite diário (só vale para gravação real)
    let restante = limite;
    if (modo === "gravar") {
        const teto = tetoDoDia();
        restante = Math.min(limite, teto - await tratadosHoje(d.sequelize));
        if (restante <= 0) return { modo, resumo: `limite diário de ${teto} cards atingido; o resto fica para amanhã`, planos: [] };
    }
    const cards = await candidatos(d.sequelize, restante, modo);
    if (!cards.length) return { modo, resumo: "nenhum card novo na fase Lead", planos: [] };
    const papeis = new Map((await d.sequelize.query(`SELECT DISTINCT ON (regexp_replace(n.cnpj, '\\D', '', 'g')) regexp_replace(n.cnpj, '\\D', '', 'g') AS cnpj, u.role, n.revenda, n."createdAt" AS em FROM "Negociacoes" n JOIN "Users" u ON u.id = n.user_id ORDER BY regexp_replace(n.cnpj, '\\D', '', 'g'), n."createdAt" DESC`, { type: require("sequelize").QueryTypes.SELECT })).map(r => [r.cnpj, { papel: r.role, revenda: r.revenda, em: r.em }]));
    const ctx = await d.motor.carregarContexto();
    const opcoes = await opcoesDoPipefy(d.pipefyFetch);
    await require("./influenciadores").carregarInfluenciadores({ pipefyFetch: d.pipefyFetch });   // representante que é influenciador nunca é trocado
    const planos = [], erros = [];
    for (const { card, ult_acao: ultAcao, ult_status: ultStatus, ult_meta: ultMeta } of cards) {
        try {
            // nova tentativa de uma gravação que falhou (total ou parcial) x reanálise de um card em dúvida que alguém alterou
            const tentativaAnterior = ultStatus === "parcial" || ultAcao === "agente_pci_falhou";
            const reanalise = ultAcao === "agente_pci_avisou" && !tentativaAnterior;
            const metaAnt = typeof ultMeta === "string" ? JSON.parse(ultMeta) : (ultMeta || {});
            const tentativas = tentativaAnterior ? (Number(metaAnt.tentativas) || 1) + 1 : 1;
            // reanálise: se uma pessoa já preencheu o PCI depois do aviso, respeita o que ela fez (não sobrescreve) e só tira a etiqueta ⚠ Incompleto
            let pciManual = null, resolvidoManual = null;
            if (reanalise) {
                const atual = d.motor.lerCard(card);
                // "preenchido à mão" = o PCI de hoje é DIFERENTE do que o card tinha quando o agente avisou (como o agente não apaga PCI, card em dúvida pode ter PCI desde o início)
                const pciAoAvisar = (metaAnt.aviso && metaAnt.aviso.pciAtual) || ((metaAnt.campos || []).find(c => c.campo === "perfil_pci") || {}).de || null;
                if (atual.pci && atual.pci !== pciAoAvisar) {
                    // Alguém preencheu o PCI à mão: o agente MANTÉM esse PCI, mas ainda revisa o card e completa os demais campos (revenda, representante, CEP…).
                    // Se não der para completar (continua faltando dado), só tira a etiqueta ⚠ Incompleto, como antes.
                    pciManual = atual.pci;
                    resolvidoManual = { cardId: String(card.id), titulo: card.title, link: A.linkDoCard(card.id), acao: "resolvido_manual", campos: [], removerEtiqueta: atual.etiquetas.includes(A.ETIQUETA_INCOMPLETO.name), comentario: "🤖 Agente PCI: vi que o PCI foi preenchido manualmente, então tirei a etiqueta ⚠ Incompleto e não alterei mais nada." };
                }
            }
            const cnpj = String((card.fields.find(f => f.field.id === "cnpj") || {}).value || "").replace(/\D/g, "");
            const neg = papeis.get(cnpj) || {};
            // a negociação do Portal só define a ORIGEM do card quando o card nasceu dela (criado até 3 dias da negociação); em outro card do mesmo CNPJ vale a blindagem com prazo de 60 dias
            const nasceuDaNeg = !!(neg.em && Math.abs(new Date(card.created_at) - new Date(neg.em)) <= 3 * 86400000);
            const blindagem = await d.blindagem(d.sequelize, cnpj, card.id);
            const a = await d.motor.analisarCard(card, ctx, { negociacaoPapel: nasceuDaNeg ? (neg.papel || null) : null, negociacaoRevenda: nasceuDaNeg ? (neg.revenda || null) : null, blindagem });
            const plano = A.montarPlano(a, opcoes, { goLive: process.env.AGENTE_PCI_GO_LIVE || "2026-11-30", preservarPci: !!pciManual });
            if (pciManual) {
                if (plano.acao === "gravar") {
                    plano.pciManual = pciManual; plano.removerEtiqueta = resolvidoManual.removerEtiqueta;
                    plano.comentario = "🤖 Agente PCI: vi que o PCI foi preenchido manualmente (" + pciManual + ") e o mantive. Revisei o card e completei os demais campos:\n" + (plano.comentario || "").split("\n").slice(1).join("\n");
                } else {
                    if (modo === "gravar") { const g = resolvidoManual.removerEtiqueta ? await gravarPlano(resolvidoManual, d) : { gravou: false }; await d.registrar({ action: "agente_pci_resolvido", entityId: resolvidoManual.cardId, status: "success", metadata: { titulo: resolvidoManual.titulo, falhas: g.falhas || [] } }); }
                    planos.push(resolvidoManual); continue;
                }
            }
            if (reanalise) {
                plano.reanalise = true;
                // continua em dúvida pelos MESMOS motivos: não repete comentário nem e-mail (só renova o registro para esperar a próxima mudança do card)
                if (plano.acao === "avisar" && JSON.stringify(((metaAnt.aviso || {}).motivos) || []) === JSON.stringify(plano.aviso.motivos)) {
                    plano.semNovidade = true;
                    if (modo === "gravar") await d.registrar({ action: "agente_pci_avisou", entityId: plano.cardId, status: "success", metadata: { ...metaAnt, reanalisadoSemMudanca: true } });
                    planos.push(plano); continue;
                }
                if (plano.acao === "gravar" && !pciManual) { plano.removerEtiqueta = true; plano.comentario = "🤖 Agente PCI: reanalisei este lead depois da atualização do card e agora consegui classificar.\n" + (plano.comentario || "").split("\n").slice(1).join("\n"); }
            }
            if (modo === "gravar") {
                // já blindado antes e continua blindado (revisão geral): não repete comentário
                if (plano.acao === "blindado" && ultAcao === "agente_pci_blindou") { await d.registrar({ action: "agente_pci_blindou", entityId: plano.cardId, status: "success", metadata: { titulo: plano.titulo, blindado: plano.blindado, campos: [], reanalisadoSemMudanca: true } }); plano.semNovidade = true; planos.push(plano); continue; }
                if (plano.acao === "gravar" || plano.acao === "avisar" || plano.acao === "blindado") {
                    // nova tentativa de card cuja gravação anterior falhou: avisa no comentário; em card em dúvida a etiqueta/comentário já existem, não repete
                    if (tentativaAnterior && plano.acao === "gravar" && ultAcao !== "agente_pci_falhou") plano.comentario = "🤖 Agente PCI: a gravação anterior deste card tinha falhado por permissão. Agora gravei de verdade:\n" + (plano.comentario || "").split("\n").slice(1).join("\n");
                    if (tentativaAnterior && plano.acao === "avisar") plano.comentario = null;
                    const g = await gravarPlano(plano, d); plano.gravacao = g;
                    if (g.falhaTotal) {
                        await d.registrar({ action: "agente_pci_falhou", entityId: plano.cardId, status: "falha", metadata: { titulo: plano.titulo, campos: plano.campos, falhas: g.falhas, tentativas } });
                        plano.acao = "falhou"; planos.push(plano); continue;
                    }
                    await d.registrar({ action: plano.acao === "gravar" ? "agente_pci_gravou" : plano.acao === "blindado" ? "agente_pci_blindou" : "agente_pci_avisou", entityId: plano.cardId, status: g.falhas && g.falhas.length ? "parcial" : "success", metadata: { titulo: plano.titulo, campos: plano.campos, desfazer: plano.acao === "gravar" ? plano.desfazer : plano.campos.map(c => ({ campo: c.campo, valorAnterior: c.de })), aviso: plano.aviso || null, blindado: plano.blindado || null, moveu: !!plano.moveu, faseOrigem: plano.faseOrigem || null, mensagemCliente: plano.mensagemCliente || null, lead: plano.lead || null, responsavelAtual: plano.responsavelAtual || null, falhas: g.falhas || [], motivoNaoGravou: g.motivo || null, tentativas } });
                } else {
                    await d.registrar({ action: "agente_pci_ignorou", entityId: plano.cardId, status: "success", metadata: { titulo: plano.titulo, motivo: plano.motivo } });   // marca como tratado: não reanalisa a cada ciclo
                }
            }
            if (modo === "simulacao") await d.registrar({ action: "sim_agente_pci", entityId: plano.cardId, status: "simulacao", metadata: { acao: plano.acao } });   // marca só para não repetir o e-mail de simulação
            planos.push(plano);
        } catch (e) { erros.push({ card: card.id, erro: String(e.message || e).slice(0, 200) }); logger.error({ message: "Agente PCI: erro ao tratar card", card: card.id, error: e.message }); }
    }
    let email = null;
    // Em modo "gravar" NÃO há e-mail por rodada (André, 01/12/2026): tudo — alterações, dúvidas e falhas — vai só no resumo diário das 06h (agentePciResumo).
    if (modo === "simulacao") {
        const sim = A.montarEmailSimulacao(planos, { dataBr: new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }) });
        if (sim) { try { const ok = await d.enviarEmail(process.env.AGENTE_PCI_EMAIL_SIMULACAO || "andre.coelho@boxersoldas.com.br", sim.assunto, sim.html); email = ok === false ? "falhou (Resend recusou)" : "simulação enviada só para o André"; } catch (e) { email = "falhou: " + e.message; } }
        else email = null;
    }
    const cont = a => planos.filter(p => p.acao === a).length;
    return { modo, resumo: { gravar: cont("gravar"), avisar: cont("avisar"), sem_mudanca: cont("sem_mudanca"), ignorar: cont("ignorar"), erros: erros.length }, email, erros, planos: modo === "simulacao" ? planos.map(p => ({ card: p.titulo, link: p.link, acao: p.acao, campos: p.campos.map(c => `${c.rotulo}: ${c.de || "(vazio)"} → ${c.para == null ? "(vazio)" : c.para}`), motivo: p.motivo || (p.aviso && p.aviso.motivos.join("; ")) || null })) : undefined };
}

// Desfaz o que o agente gravou num card (usa o valor anterior guardado em AuditLogs). Só em modo "gravar" faz sentido; devolve o que restaurou.
async function desfazer(cardId, { deps = {} } = {}) {
    const d = { sequelize: require("../database").sequelize, updateCardField: require("./pipefy.service").updateCardField, registrar: require("./audit.service").registrarAgente, ...deps };
    const [lin] = await d.sequelize.query(`SELECT metadata FROM "AuditLogs" WHERE entity_type = 'card' AND entity_id = :id AND action IN ('agente_pci_gravou','agente_pci_avisou','agente_pci_blindou') ORDER BY "createdAt" DESC LIMIT 1`, { replacements: { id: String(cardId) }, type: require("sequelize").QueryTypes.SELECT });
    if (!lin) return { ok: false, motivo: "o agente não tratou este card" };
    const md = typeof lin.metadata === "string" ? JSON.parse(lin.metadata) : lin.metadata;
    const restaurados = [];
    for (const x of md.desfazer || []) { if (x.campo === "respons_vel") continue; await d.updateCardField(String(cardId), x.campo, x.valorAnterior == null ? "" : x.valorAnterior); restaurados.push(x.campo); }
    if (md.moveu && md.faseOrigem) { await (d.moveCardToPhase || require("./pipefy.service").moveCardToPhase)(String(cardId), md.faseOrigem.id); restaurados.push("fase"); }
    await d.registrar({ action: "agente_pci_desfez", entityId: String(cardId), status: "success", metadata: { restaurados } });
    return { ok: true, restaurados };
}

module.exports = { tetoDoDia, tratadosHoje, LIMITE_DIA_PADRAO, emailDoResponsavel, rodar, desfazer, modoAtual, gravarPlano, MODOS, CAMPOS_GRAVAVEIS };
