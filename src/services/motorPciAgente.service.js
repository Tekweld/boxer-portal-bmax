// AGENTE PCI — etapa 2: transforma a análise do motor (motorPciDados.analisarCard) em um PLANO de gravação para o card.
// Este módulo é PURO (não lê nem escreve nada): quem chama decide se só mostra o plano (SIMULAÇÃO) ou se grava no Pipefy.
// Regras (André, 30/11/2026):
//  - só cards nas fases "Lead" e "Em contato" (Em contato incluída em 04/12/2026, pedido do André);
//  - lead de REVENDA (etiqueta "RD: BMAX", criado no Portal por revenda/representante ou pelo ADM em nome de revenda) NÃO é tocado;
//  - pode sobrescrever campos já preenchidos nessa fase (PCI, Revenda/Loja, Representante, Segmento, Estado, Cidade);
//  - dúvida ou confiança baixa: NÃO grava o PCI (fica vazio), põe a etiqueta "⚠ Incompleto" e avisa por e-mail com o link do card;
//  - Responsável só é definido em card criado depois da entrada em produção (não mexe nos que já existem).

const ETIQUETA_INCOMPLETO = { id: "318218387", name: "⚠ Incompleto" };
// Lead da Boxer classificado pelo agente passa a ter a etiqueta RD: Indústria (sem ela o Portal não mostra o card à revenda nem o conta como venda Indústria). SÓ ACRESCENTA: nunca remove outras.
const ETIQUETA_INDUSTRIA = { id: "318205346", name: "RD: Indústria" };
// Etiqueta do lead blindado: só é usada se existir no Pipefy e o id estiver em AGENTE_PCI_ETIQUETA_BLINDADO_ID (criada com autorização do André); sem ela o agente só comenta.
const etiquetaBlindado = () => (process.env.AGENTE_PCI_ETIQUETA_BLINDADO_ID ? { id: String(process.env.AGENTE_PCI_ETIQUETA_BLINDADO_ID), name: "🛡 Blindado (revenda)" } : null);
const MOTIVO_PERDA_BLINDADO = "CONSUMIDOR FINAL/ INDICADO A REVENDA";   // opção existente do campo Motivo de perda
const FASE_PERDIDOS = { id: "343661000", nome: "Perdidos | Sem Perfil" };
const FASE_LEAD_ID = "343660995";
// fases em que o agente atua (e para onde o desfazer devolve um blindado)
const FASES_AGENTE = ["Lead", "Em contato"];
const FASE_ID_POR_NOME = { "Lead": "343660995", "Em contato": "343660996" };
const DESTINATARIOS_AVISO = ["andre.coelho@boxersoldas.com.br", "lucas.landriny@boxersoldas.com.br", "marketing@boxersoldas.com.br"];
const semAcento = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const linkDoCard = id => `https://app.pipefy.com/open-cards/${id}`;

// Acha, entre as opções reais do campo no Pipefy, a que corresponde ao nome (igual sem acento/caixa). null = não existe (não grava).
function opcaoDoPipefy(opcoes, nome) {
    const k = semAcento(nome); if (!k || !Array.isArray(opcoes)) return null;
    return opcoes.find(o => semAcento(o) === k) || null;
}
// "Goiás (GO)" a partir da sigla
function opcaoDoEstado(opcoes, uf) { return Array.isArray(opcoes) && uf ? opcoes.find(o => new RegExp(`\\(${uf}\\)$`).test(o)) || null : null; }

// analise = retorno de analisarCard; opcoes = { pci:[], revenda:[], representante:[], estado:[], segmento:[] } (opções reais do Pipefy);
// goLive = "AAAA-MM-DD" a partir de quando o Responsável também é definido.
// preservarPci: alguém preencheu o PCI à mão (reanálise de card em dúvida): o PCI do card é MANTIDO e o agente só completa os demais campos.
function montarPlano(analise, opcoes = {}, { goLive = "2026-11-30", preservarPci = false } = {}) {
    const c = analise.card, r = analise.resultado || {};
    const base = { cardId: c.id, titulo: c.titulo, link: linkDoCard(c.id), campos: [], etiqueta: null, comentario: null, aviso: null, responsavelSugerido: null, desfazer: [] };
    if (!FASES_AGENTE.includes(c.fase)) return { ...base, acao: "ignorar", motivo: `fase "${c.fase}" (o agente só atua nas fases Lead e Em contato)` };
    // 12A/12B só nascem do fluxo da revenda (Portal); o agente nunca grava nem sobrescreve esses valores
    if (/12\s*[ab]/i.test(String(c.pci || ""))) return { ...base, acao: "ignorar", motivo: `PCI ${c.pci} já definido pelo fluxo da revenda: não é alterado` };
    // LEAD BLINDADO (o CNPJ já está no funil BMAX da revenda). Decisão do André (01/12/2026): marca CLARAMENTE que a revenda atende: PCI = Sem PCI, Revenda/Loja e Representante da dona,
    // Responsável = André até o fim do prazo, motivo de perda + observação, comentário com o link do card da revenda e mensagem sugerida ao cliente, e MOVE o card para
    // "Perdidos | Sem Perfil" (nada mais mexe nele). Só o agente faz essa mudança de fase, e só neste caso. Etiqueta de blindado: opcional (ver etiquetaBlindado).
    if (analise.origem && analise.origem.blindado) {
        const b = analise.origem.blindado, campos = [];
        const poeB = (campo, rotulo, de, para) => { if (para != null && String(de || "") !== String(para)) campos.push({ campo, rotulo, de: de || null, para }); };
        const semPci = opcaoDoPipefy(opcoes.pci, "Sem PCI"); if (semPci) poeB("perfil_pci", "PCI", c.pci, semPci);
        const rev = b.revenda ? opcaoDoPipefy(opcoes.revenda, b.revenda) : null; if (rev) poeB("revenda_loja", "Revenda/Loja", c.revenda, rev);
        const rep = b.representante ? opcaoDoPipefy(opcoes.representante, b.representante) : null; if (rep) poeB("representante", "Representante", c.representante, rep);
        if (semAcento(c.responsavel).indexOf("andre") !== 0) campos.push({ campo: "respons_vel", rotulo: "Responsável", de: c.responsavel || null, para: "André Coelho", observacao: "blindado: fica com o André até o fim do prazo" });
        const motivo = opcaoDoPipefy(opcoes.motivo, MOTIVO_PERDA_BLINDADO); if (motivo) poeB("motivo_de_perda", "Motivo de perda", null, motivo);
        const quem = (b.revenda || "uma revenda BMAX") + (b.representante ? " (representante " + b.representante + ")" : "");
        poeB("observa_o_da_perda", "Observação da perda", null, "Lead blindado: o CNPJ já é atendido pela revenda " + quem + (b.cardId ? " (card " + b.cardId + ")" : "") + ". Por política comercial a Boxer não vende direto ao consumidor; encaminhado à revenda BMAX/BPartner.");
        const lead = { titulo: c.titulo, cnpj: c.cnpj || null, cidade: c.cidade || null, estado: c.estado || null, contato: c.contato || null, telefone: c.telefone || null, email: c.email || null, maquina: c.maquina || null, aplicacao: c.aplicacao || null, interesse: c.interesse || null, campanha: c.campanha || null, fonte: c.fonte || null };
        const lin = (r, v) => (v ? "\n• " + r + ": " + String(v).replace(/\s+/g, " ").slice(0, 280) : "");
        const resumoLead = "\n\nO que o cliente pediu:" + (lin("Empresa", lead.titulo) + lin("CNPJ", lead.cnpj) + lin("Cidade/UF", [lead.cidade, lead.estado].filter(Boolean).join("/")) + lin("Contato", [lead.contato, lead.telefone, lead.email].filter(Boolean).join(" · ")) + lin("Máquina de interesse", lead.maquina) + lin("Aplicação", lead.aplicacao) + lin("Interesse", lead.interesse) + lin("Campanha/fonte", [lead.campanha, lead.fonte].filter(Boolean).join(" / ")) + lin("Última conversa/oportunidade", c.oportunidade || c.historico)) || "";
        const msg = "Olá! Identificamos que a sua empresa já está sendo atendida pela revenda " + (b.revenda || "parceira Boxer") + ", que continuará o seu atendimento. Por política comercial, a Boxer não vende direto ao consumidor: quem faz essa função comercial são os nossos parceiros revendedores BMAX/BPartner. Qualquer dúvida, é só falar com a revenda.";
        return { ...base, acao: "blindado", campos, desfazer: campos.map(x => ({ campo: x.campo, valorAnterior: x.de })), etiqueta: etiquetaBlindado(), blindado: b, responsavelAtual: c.responsavel || null, moverPara: FASE_PERDIDOS, faseOrigem: { id: FASE_ID_POR_NOME[c.fase] || FASE_LEAD_ID, nome: c.fase || "Lead" }, mensagemCliente: msg,
            comentario: "🛡 Agente PCI: LEAD BLINDADO. " + b.motivo + "." + (b.cardId ? "\nCard da revenda: " + linkDoCard(b.cardId) : "") + "\nQuem atende é a revenda" + (b.revenda ? " " + b.revenda : "") + (b.representante ? " (representante " + b.representante + ")" : "") + ". Marquei Sem PCI, a revenda e o representante, deixei o responsável com o André e movi o card para Perdidos | Sem Perfil.\n" + resumoLead + "\n\nMensagem sugerida ao cliente:\n" + msg, lead };
    }
    if (analise.origem && analise.origem.origem === "revenda") return { ...base, acao: "ignorar", motivo: `lead de revenda (${analise.origem.motivo}): não é alterado` };
    if (r.estado === "nao_se_aplica") return { ...base, acao: "ignorar", motivo: r.motivo || "não se aplica" };
    if (r.estado === "erro") return { ...base, acao: "ignorar", motivo: "erro na análise: " + (r.faltando || []).join("; ") };

    // com PCI preenchido à mão, a confiança baixa na classificação do PCI deixa de importar (o PCI é da pessoa); só falta de dado (estado diferente de definido) mantém a dúvida
    const duvida = r.estado === "duvida" || (!preservarPci && r.confianca === "baixa") || r.estado !== "definido";
    if (duvida) {
        const motivos = [...(r.faltando || []), ...(r.alertas || [])];
        return {
            ...base, acao: "avisar", etiqueta: ETIQUETA_INCOMPLETO,
            // POLÍTICA (André, 01/12/2026): o agente NUNCA apaga um PCI que já existe no card. Em dúvida, o PCI atual fica como está (ou vazio, se não tinha) e a pessoa confere.
            campos: [],
            sugestao: r.pci ? { pci: r.pci, revenda: r.revenda ? r.revenda.nome : "Sem revenda", representante: r.representante || "Sem representante", confianca: r.confianca } : null,
            aviso: { motivos: motivos.length ? motivos : ["classificação sem confiança suficiente"], sugestao: r.pci ? `${r.pci} (confiança ${r.confianca || "?"})` : null, pciAtual: c.pci || null },
            comentario: `🤖 Agente PCI: não consegui classificar este lead com segurança, então ${c.pci ? `mantive o PCI atual (${c.pci}) sem alterar` : "deixei o PCI em branco"}.\nMotivo: ${(motivos.length ? motivos : ["confiança insuficiente"]).join("; ")}.${r.pci ? `\nSugestão (não aplicada): ${r.pci}.` : ""}\nPor favor, confira${c.pci ? "" : " e preencha manualmente"}.`,
        };
    }

    if (/12\s*[ab]/i.test(String(r.pci || ""))) return { ...base, acao: "avisar", etiqueta: ETIQUETA_INCOMPLETO, campos: [], aviso: { motivos: ["o motor sugeriu 12A/12B, que o agente nunca grava (só PCI 12)"], sugestao: r.pci }, comentario: "🤖 Agente PCI: classificação inesperada (12A/12B); deixei sem alteração para conferência manual." };
    const novo = [];
    const poe = (campo, rotulo, de, para) => { if (para == null) return; if (String(de || "") === String(para) || (campo === "cidade" && semAcento(de) === semAcento(para))) return; novo.push({ campo, rotulo, de: de || null, para }); };
    const avisosCampo = [];
    // PCI: a opção do Pipefy tem o mesmo texto do motor ("PCI 11")
    const pci = opcaoDoPipefy(opcoes.pci, r.pci); if (r.pci && !pci) avisosCampo.push(`PCI "${r.pci}" não existe nas opções do Pipefy`);
    // POLÍTICA (André, 01/12/2026): PCI que já existe só é trocado quando o agente tem confiança ALTA. Divergência com confiança média = mantém o PCI do card, não altera NADA e avisa.
    if (!preservarPci && c.pci && pci && String(c.pci) !== String(pci) && r.confianca !== "alta") {
        return { ...base, acao: "avisar", etiqueta: ETIQUETA_INCOMPLETO, campos: [], aviso: { motivos: [`o PCI do card (${c.pci}) difere da sugestão do agente (${pci}, confiança ${r.confianca || "?"}): mantido, nada foi alterado`], sugestao: `${pci} (confiança ${r.confianca || "?"})`, pciAtual: c.pci },
            comentario: `🤖 Agente PCI: o PCI atual do card (${c.pci}) difere da minha sugestão (${pci}, confiança ${r.confianca || "?"}). Mantive o PCI atual e não alterei nada. Por favor, confira.` };
    }
    if (!preservarPci) poe("perfil_pci", "PCI", c.pci, pci);
    // Revenda / Representante
    const revNome = r.revenda ? r.revenda.nome : "Sem revenda";
    const rev = opcaoDoPipefy(opcoes.revenda, revNome) || (opcoes.revenda || []).find(o => semAcento(o).includes(semAcento(revNome)) || semAcento(revNome).includes(semAcento(o)) && semAcento(o).length > 5) || null;
    if (!rev) avisosCampo.push(`revenda "${revNome}" não encontrada nas opções do Pipefy`); else poe("revenda_loja", "Revenda/Loja", c.revenda, rev);
    const repNome = r.representante || "Sem representante";
    const rep = opcaoDoPipefy(opcoes.representante, repNome);
    // influenciador de demanda ou representante/funcionário da Boxer de fora do BMax no campo Representante: nunca é trocado pelo da cobertura (André, 10/12/2026)
    if (require("./influenciadores").mantemRepresentante(c.representante)) { /* mantém */ }
    else if (!rep) avisosCampo.push(`representante "${repNome}" não encontrado nas opções do Pipefy`); else poe("representante", "Representante", c.representante, rep);
    // Segmento (só com produto identificado)
    if (r.segmentoSugerido) { const seg = opcaoDoPipefy(opcoes.segmento, r.segmentoSugerido); if (seg) poe("segmento_de_produto", "Segmento de produto", c.segmento, seg); }
    // CEP: só preenche o que está vazio, usando o cadastro do CNPJ (nunca troca um CEP existente)
    if (analise.cep && analise.cep.usado && analise.cep.status === "vazio" && !String(c.cep || "").trim()) poe("cep", "CEP", c.cep, analise.cep.usado);   // REGRA (André, 09/12/2026): CEP só é preenchido quando VAZIO; nunca se altera um CEP existente
    // Localização pelo CNPJ
    const est = opcaoDoEstado(opcoes.estado, analise.geo && analise.geo.uf); if (est) poe("estado", "Estado", c.estado, est);
    if (analise.geo && analise.geo.cidade) poe("cidade", "Cidade", c.cidade, analise.geo.cidade);
    // Classe de preço sugerida (PCI 12 = classe 6, aguardando decisão da revenda)
    if (r.classePrecoSugerida) { const cl = opcaoDoPipefy(opcoes.classe, `Classe ${r.classePrecoSugerida}`); if (cl) poe("classe_de_pre_o", "Classe de preço", c.classe, cl); }

    // Responsável: só em card criado depois da entrada em produção
    const novoCard = c.criadoEm && String(c.criadoEm).slice(0, 10) >= goLive;
    const resp = analise.responsavel || null;
    const respNome = resp && (resp.nome || resp);
    const respAtual = c.responsavel || null;
    if (respNome && novoCard && semAcento(respAtual).indexOf(semAcento(respNome)) !== 0) novo.push({ campo: "respons_vel", rotulo: "Responsável", de: respAtual, para: respNome, observacao: "gravado só em card criado após a entrada em produção" });
    else if (respNome) base.responsavelSugerido = respNome;

    // Campo que o Pipefy não aceita (opção inexistente) vira aviso, sem gravar o resto "meio certo"
    if (avisosCampo.length) {
        return { ...base, acao: "avisar", etiqueta: ETIQUETA_INCOMPLETO, campos: [], aviso: { motivos: avisosCampo, sugestao: `${r.pci}`, pciAtual: c.pci || null }, comentario: `🤖 Agente PCI: classifiquei como ${r.pci}, mas não consegui gravar com segurança (${avisosCampo.join("; ")}). Não alterei nada; por favor, confira.` };
    }
    if (!novo.length) return { ...base, acao: "sem_mudanca", motivo: "o card já está como o agente classificaria", campos: [] };
    const linhas = novo.map(x => `• ${x.rotulo}: ${x.de ? `${x.de} → ` : ""}${x.para}`);
    return {
        ...base, acao: "gravar", campos: novo, desfazer: novo.map(x => ({ campo: x.campo, valorAnterior: x.de })), adicionarEtiquetas: (c.etiquetas || []).includes(ETIQUETA_INDUSTRIA.name) ? [] : [ETIQUETA_INDUSTRIA],
        comentario: `🤖 Agente PCI classificou este lead (${r.pci}, confiança ${r.confianca}).\n${linhas.join("\n")}\nOrigem: ${analise.origem.origem} (${analise.origem.motivo}). Raio de ${r.revenda ? `${r.revenda.km} km da revenda` : "nenhuma revenda"}.`,
    };
}

// E-mail ÚNICO com todos os cards em dúvida da rodada (com link clicável)
function montarEmailAviso(planos, { dataBr = "" } = {}) {
    const itens = planos.filter(p => p.acao === "avisar");
    if (!itens.length) return null;
    const esc = s => String(s == null ? "" : s).replace(/[&<>]/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[m]));
    const linhas = itens.map(p => `<tr><td style="padding:6px 8px;border-bottom:1px solid #e5e7eb"><a href="${p.link}">${esc(p.titulo)}</a></td><td style="padding:6px 8px;border-bottom:1px solid #e5e7eb">${esc(p.aviso.motivos.join("; "))}</td><td style="padding:6px 8px;border-bottom:1px solid #e5e7eb">${esc(p.aviso.sugestao || "—")}</td></tr>`).join("");
    return {
        para: DESTINATARIOS_AVISO,
        assunto: `Agente PCI: ${itens.length} lead(s) para conferir manualmente${dataBr ? " — " + dataBr : ""}`,
        html: `<div style="font-family:Arial,sans-serif;font-size:14px"><p>O agente PCI não conseguiu classificar com segurança os leads abaixo. O agente não alterou o PCI (se o card já tinha um, ele foi mantido) e o card recebeu a etiqueta <b>⚠ Incompleto</b>.</p><table style="border-collapse:collapse;width:100%"><tr style="background:#1d327b;color:#fff"><th align="left" style="padding:6px 8px">Card</th><th align="left" style="padding:6px 8px">Por que</th><th align="left" style="padding:6px 8px">Sugestão (não aplicada)</th></tr>${linhas}</table></div>`,
    };
}

// E-mail da SIMULAÇÃO (só para o André, enquanto a chave estiver em "simulacao"): o que o agente TERIA feito em cada card, como está hoje x como ficaria.
function montarEmailSimulacao(planos, { dataBr = "" } = {}) {
    const itens = planos.filter(p => p.acao === "gravar" || p.acao === "avisar");
    if (!itens.length) return null;
    const esc = s => String(s == null ? "" : s).replace(/[&<>]/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[m]));
    const td = "padding:6px 8px;border-bottom:1px solid #e5e7eb;vertical-align:top";
    const linhas = itens.map(p => {
        const mudancas = p.campos.map(c => `${esc(c.rotulo)}: <span style="color:#6b7280">${esc(c.de || "(vazio)")}</span> → <b>${esc(c.para == null ? "(vazio)" : c.para)}</b>`).join("<br>");
        const extra = p.acao === "avisar" ? `<i>Em dúvida: ${esc(p.aviso.motivos.join("; "))}</i>${p.aviso.sugestao ? "<br>Sugestão (não aplicada): " + esc(p.aviso.sugestao) : ""}<br>Receberia a etiqueta ⚠ Incompleto.` : (p.responsavelSugerido ? `Responsável sugerido (card antigo, não seria alterado): ${esc(p.responsavelSugerido)}` : "");
        return `<tr><td style="${td}"><a href="${p.link}">${esc(p.titulo)}</a></td><td style="${td}">${p.acao === "gravar" ? "Gravaria" : "Avisaria"}</td><td style="${td}">${[mudancas, extra].filter(Boolean).join("<br>")}</td></tr>`;
    }).join("");
    const ign = planos.length - itens.length;
    return {
        assunto: `[SIMULAÇÃO] Agente PCI: ${itens.length} card(s) analisados${dataBr ? " — " + dataBr : ""}`,
        html: `<div style="font-family:Arial,sans-serif;font-size:14px"><p><b>Modo simulação:</b> nada foi gravado no Pipefy. Abaixo, o que o agente <b>teria feito</b>${ign ? ` (mais ${ign} card(s) que ele não alteraria: lead de revenda, 12A/12B ou já corretos)` : ""}.</p><table style="border-collapse:collapse;width:100%"><tr style="background:#1d327b;color:#fff"><th align="left" style="padding:6px 8px">Card</th><th align="left" style="padding:6px 8px">Ação</th><th align="left" style="padding:6px 8px">Hoje → ficaria</th></tr>${linhas}</table></div>`,
    };
}

module.exports = { FASES_AGENTE, ETIQUETA_INDUSTRIA, FASE_PERDIDOS, FASE_LEAD_ID, MOTIVO_PERDA_BLINDADO, etiquetaBlindado, montarEmailSimulacao, ETIQUETA_INCOMPLETO, DESTINATARIOS_AVISO, opcaoDoPipefy, opcaoDoEstado, montarPlano, montarEmailAviso, linkDoCard };
