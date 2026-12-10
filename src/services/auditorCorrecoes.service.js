// CORREÇÕES AUTOMÁTICAS DO AUDITOR (André, 03/12/2026). O auditor corrige sozinho o que tem CERTEZA e deixa comentário no card; só vira alerta
// (e-mail para o André) o que ele tem dúvida ou não consegue resolver. Regras:
//  1. ETIQUETAS: só ACRESCENTA ("RD: Indústria") e só REMOVE a que ELE MESMO inseriu (tabela bmax_auditoria_correcoes). Nunca troca nem tira
//     etiqueta que já estava no card. "Qualificado" (SDR-IA) é Indústria. Só em card ABERTO (card vendido com a etiqueta nova entraria na comissão).
//  2. RESPONSÁVEL: o Pipefy tem dois campos (cabeçalho do card e o campo ativo "Responsável" do formulário; o outro, arquivado, é ignorado).
//     Antes de preencher, valida o PCI com o Motor PCI (motorPciDados.analisarCard); corrige o PCI quando o motor tem confiança ALTA, e então grava
//     o responsável pelo PCI nos DOIS campos. PCI 12/12A = André (regra firme); PCI 1 a 11 e 12B = Vendedor Técnico do município (planilha de áreas);
//     PCI 13 a 16 e X: o Portal define, o auditor só iguala os dois campos quando um deles está vazio.
// Modo (AUDITOR_CORRECOES): "simulacao" (padrão: só devolve o que FARIA, não grava nada) ou "ligado". ?dry=1 do cron sempre simula.

const { QueryTypes } = require("sequelize");
const { logger } = require("../logger");
const A = require("./auditorCards.service");
const Catalogo = require("./catalogoProdutos.service");
const Pistas = require("./pistasCard.service");

const PIPE_ID = "307242360";
const PIPE_NOME = "CRM BOXER SOLDAS";
const FASES_ABERTAS = new Set(["Lead", "Em contato", "Negociação", "Demonstração"]);
const ETIQUETA_INDUSTRIA = { id: "318205346", name: "RD: Indústria" };
const OUTROS_FUNIS = ["RD: SDR", "RD: Revenda", "RD: BMAX"];
const ORIGEM_SDR_IA = ["Qualificado", "Via IA (WhatsApp)"];
// Lead que quer ser REVENDEDOR (formulário "Interesse = Revenda", ex.: loja física): etiqueta RD: Revenda e responsável Cristina, a vendedora desse tipo de cliente
const ETIQUETA_REVENDA = { id: null, name: "RD: Revenda" };     // o id é resolvido pelo nome no pipe
const EMAIL_CRISTINA = "vendas.3@boxersoldas.com.br";
const LIMITE_POR_RODADA = 40;
const EMAIL_ANDRE = "andre.coelho@boxersoldas.com.br";

const modoAtual = (env = process.env) => (String(env.AUDITOR_CORRECOES || "simulacao").trim().toLowerCase() === "ligado" ? "ligado" : "simulacao");
const semAcento = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

// ─── Leitura do card cru do Pipefy ────────────────────────────────────────────────────────────────────────

function campoDoCard(card, id) { const f = (card.fields || []).find(x => x.field && x.field.id === id); return f && f.value != null ? String(f.value) : ""; }
// valor do campo "Responsável" do formulário: lista JSON de NOMES de membros (ex.: ["Carlos Alberto Fernandes "]) ou "[]"
function nomesDoCampoResponsavel(valor) {
    try { const a = JSON.parse(valor || "[]"); return (Array.isArray(a) ? a : [a]).map(x => String(x || "").trim()).filter(Boolean); }
    catch (e) { return String(valor || "").trim() ? [String(valor).trim()] : []; }
}
// membros do pipe: { porNomeOuEmail: Map(minúsculo -> {id,email,name}) }
function indexarMembros(membros) {
    const m = new Map();
    for (const u of membros || []) { const reg = { id: String(u.id), email: String(u.email).toLowerCase(), name: String(u.name || "").trim() }; m.set(reg.name.toLowerCase(), reg); m.set(reg.email, reg); }
    return m;
}
function estadoDoCard(card, membros) {
    const header = (card.assignees || []).map(a => String(a.email || "").toLowerCase()).filter(Boolean);
    const form = nomesDoCampoResponsavel(campoDoCard(card, "respons_vel")).map(n => { const r = membros.get(n.toLowerCase()); return r ? r.email : "?" + n; });
    return {
        id: String(card.id), titulo: card.title || "", fase: card.current_phase && card.current_phase.name, etiquetas: require("./etiquetasEfetivas").etiquetasEfetivasDoCard(card),
        pci: campoDoCard(card, "perfil_pci"), header, form,
        interesse: campoDoCard(card, "interesse_compra_ou_revenda").trim(), segmento: campoDoCard(card, "segmento_de_produto").trim(), estado: campoDoCard(card, "estado").trim(),
        cep: campoDoCard(card, "cep").trim(), cidade: campoDoCard(card, "cidade").trim(),
    };
}

// ─── Regras puras (testadas sem banco nem Pipefy) ─────────────────────────────────────────────────────────

// ETIQUETAS. Devolve { acao: "nada"|"adicionar"|"duvida", etiqueta, motivo }.
function planejarEtiqueta(c) {
    if (!FASES_ABERTAS.has(c.fase)) return { acao: "nada" };                       // vendido/perdido: não mexe (entraria na comissão)
    const et = c.etiquetas || [];
    if (et.includes(ETIQUETA_INDUSTRIA.name)) return { acao: "nada" };
    if (et.some(e => OUTROS_FUNIS.includes(e))) return { acao: "nada" };            // já tem funil definido (SDR, Revenda, BMAX): não é da Indústria
    if (c.interesse === "Revenda") return { acao: "adicionar", etiqueta: ETIQUETA_REVENDA, motivo: 'o lead quer ser revendedor (formulário "Interesse = Revenda"): é do funil Revenda, não da Indústria' };
    if (et.some(e => ORIGEM_SDR_IA.includes(e))) return { acao: "adicionar", etiqueta: ETIQUETA_INDUSTRIA, motivo: 'lead do SDR-IA ("Qualificado"/"Via IA") é da Indústria e ficava fora do Portal' };
    const k = A.pciKey(c.pci);
    const pciIndustria = /^PCI([1-9]|1[0-2])[AB]?$/.test(k);
    // PCI da Indústria (1 a 12B) e nenhuma etiqueta de funil: o PCI manda, o card é da Indústria (etiquetas de campanha ou "12A – Revenda atende" não são funil)
    if (pciIndustria) return { acao: "adicionar", etiqueta: ETIQUETA_INDUSTRIA, motivo: `${c.pci} é PCI de lead da Indústria e o card não tinha etiqueta de funil` };
    if (!et.length && !k) return { acao: "duvida", motivo: "card sem etiqueta e sem PCI: não dá para saber se é da Indústria" };
    if (!et.length) return { acao: "duvida", motivo: `card sem etiqueta com ${c.pci}: não dá para saber se é da Indústria` };
    return { acao: "nada" };                                                        // etiquetas de campanha etc.: o auditor não decide
}

// Remover só o que o próprio auditor inseriu, quando o card passou a ter outro funil (BMAX, SDR ou Revenda)
function deveRemoverEtiquetaInserida(c, inseriuIndustria) {
    return !!inseriuIndustria && (c.etiquetas || []).includes(ETIQUETA_INDUSTRIA.name) && (c.etiquetas || []).some(e => OUTROS_FUNIS.includes(e));
}

// PCI: só corrige com confiança ALTA do motor, lead da Boxer, PCI do card vazio ou 1 a 11. Nunca mexe em 12/12A/12B, 13 a 16 e X (decisão da revenda ou do Portal).
// Exceção (André, 03/12/2026: "mais certo definir do que não definir"): com confiança MÉDIA o auditor também corrige quando o PCI atual é de OUTRO produto
// que o Motor enxerga (ex.: PCI de robô num lead de laser sem nenhum sinal de robô): o PCI atual já está comprovadamente errado.
function planejarPci({ pciCard, analise }) {
    const r = analise && analise.resultado;
    if (analise && analise.catalogo && (analise.catalogo.tipo === "acessorio" || analise.catalogo.tipo === "consumivel")) return null;   // item é acessório/consumível pelo nome (tabela de preços): nunca PCI de máquina
    const k0 = A.pciKey(pciCard);
    const prodMotor = analise && analise.produto && ({ maquina: "maquinas" }[analise.produto.produto] || analise.produto.produto);
    const pciDeOutroProduto = !!(k0 && A.PRODUTO_POR_PCI[k0] && prodMotor && A.PRODUTO_POR_PCI[k0] !== prodMotor);
    const confOk = !!r && (r.confianca === "alta" || (r.confianca === "media" && pciDeOutroProduto));
    if (!r || r.estado !== "definido" || !confOk || !analise.origem || analise.origem.origem !== "boxer") return null;
    if (!(r.codigo >= 1 && r.codigo <= 11)) return null;
    const k = A.pciKey(pciCard);
    if (k === `PCI${r.codigo}`) return null;
    if (k && !/^PCI([1-9]|1[01])$/.test(k)) return null;
    return { de: pciCard || null, para: `PCI ${r.codigo}`, codigo: r.codigo };
}

// Lê os comentários do card e devolve o responsável que o Portal escreveu na criação ("[Tarefa · task · prazo ... · responsável Revenda]"). "não informado" não conta.
function responsavelDosComentarios(comentarios) {
    for (const c of [...(comentarios || [])].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))) {
        const m = /responsável\s+([^\]·]+?)\s*\]/i.exec(String(c.text || ""));
        if (m && !/n[ãa]o informado/i.test(m[1])) return m[1].trim();
    }
    return null;
}

// Caminho que o Portal escreveu no comentário do card: "Boxer vende ..." (BOX+REV>IND) ou "Revenda vende" (BOX>REV). null se não achar.
function caminhoDosComentarios(comentarios) {
    for (const c of [...(comentarios || [])].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))) {
        const m = /Caminho:\s*(Boxer vende|Revenda vende)/i.exec(String(c.text || ""));
        if (m) return /^boxer/i.test(m[1]) ? "BOX+REV>IND" : "BOX>REV";
    }
    return null;
}

// RESPONSÁVEL. header/form: e-mails (form pode ter "?nome" quando o nome não é de nenhum membro). esperado: { email, nome, firme, motivo } ou null.
// Devolve { acao: "nada"|"definir"|"copiar"|"duvida", para (e-mail), motivo }.
function planejarResponsavel({ header, form, esperado }) {
    const iguais = header.length === 1 && form.length === 1 && header[0] === form[0];
    if (esperado) {
        if (iguais && header[0] === esperado.email) return { acao: "nada" };
        if (iguais && !esperado.firme) return { acao: "nada" };   // os dois campos concordam numa pessoa: troca deliberada (ex.: vendedor que já está em contato). Só a regra firme (PCI 12/12A, 13-16, revenda nova) sobrescreve.
        return { acao: "definir", para: esperado.email, motivo: esperado.motivo };
    }
    if (iguais) return { acao: "nada" };
    if (header.length === 1 && !form.length) return { acao: "copiar", para: header[0], motivo: "campo Responsável do formulário vazio: copiei o do cabeçalho" };
    if (form.length === 1 && !form[0].startsWith("?") && !header.length) return { acao: "copiar", para: form[0], motivo: "cabeçalho do card sem responsável: copiei o do formulário" };
    if (!header.length && !form.length) return { acao: "duvida", motivo: "sem responsável nos dois campos e o PCI não define quem deve ser" };
    return { acao: "duvida", motivo: `os dois campos de responsável divergem (cabeçalho: ${header.join(", ") || "vazio"}; formulário: ${form.join(", ") || "vazio"}) e o PCI não define quem deve ser` };
}

// ─── Execução ─────────────────────────────────────────────────────────────────────────────────────────────

async function garantirTabela(sequelize) {
    await sequelize.query(`CREATE TABLE IF NOT EXISTS bmax_auditoria_correcoes (
        id BIGSERIAL PRIMARY KEY, card_id TEXT NOT NULL, tipo TEXT NOT NULL, campo TEXT, antes TEXT, depois TEXT, motivo TEXT,
        criado_em TIMESTAMPTZ NOT NULL DEFAULT now(), desfeito_em TIMESTAMPTZ)`, { type: QueryTypes.RAW });
    await sequelize.query(`CREATE INDEX IF NOT EXISTS bmax_auditoria_correcoes_card ON bmax_auditoria_correcoes (card_id)`, { type: QueryTypes.RAW });
}

async function idDaEtiqueta(d, nome) {
    const lista = (await d.pipefyFetch(`query($id: ID!) { pipe(id: $id) { labels { id name } } }`, { id: PIPE_ID })).pipe.labels || [];
    const l = lista.find(x => semAcento(x.name) === semAcento(nome));
    if (!l) throw new Error(`etiqueta "${nome}" não existe no pipe`);
    return String(l.id);
}
// Segmento e Estado de um card de revenda que nasceu incompleto: vêm do Motor (produto pelo texto da máquina; UF pelo CNPJ/CEP), só quando o motor está seguro
function planejarCampos({ c, analise, opcoes, cepInfo = null, soCep = false, cepTexto = null }) {
    const out = [];
    const r = (analise && analise.resultado) || {};
    // CEP: o campo é obrigatório. Se estiver vazio, vem do que a pessoa digitou no campo Cidade ("CEP 18730-000"), do que está escrito nas notas/comentários
    // do card (cepTexto) ou, na falta, do cadastro do CNPJ (certeza: é o endereço oficial)
    if (!c.cep) {
        let m = /\bcep\D{0,3}(\d{5})\D?(\d{3})\b/i.exec(c.cidade || "");
        let origemCep = "estava digitado no campo Cidade", daCidade = true;
        if (!m && /^\d{8}$/.test(String(cepTexto || ""))) { m = [null, cepTexto.slice(0, 5), cepTexto.slice(5)]; origemCep = "estava escrito nas notas/comentários do card"; daCidade = false; }
        const geoCnpj = analise && analise.geo && /^\d{8}$/.test(String(analise.geo.cep || "")) && analise.geo.fonteCnpj ? analise.geo : null;
        const titulo = t => String(t).toLowerCase().replace(/(^|\s)(\S)/g, (x, a, b) => a + b.toUpperCase());
        // o CEP digitado vale se a consulta o conhece OU se bate na região (4 primeiros dígitos) do CEP do cadastro do CNPJ (CEP "geral" de município pequeno não aparece nas bases)
        const digitadoOk = m && (cepInfo || (geoCnpj && geoCnpj.cep.slice(0, 4) === m[1].slice(0, 4)));
        if (digitadoOk) {
            out.push({ campo: "cep", rotulo: "CEP", de: null, para: m[1] + m[2], origem: origemCep });
            const cid = (cepInfo && cepInfo.cidade) || (geoCnpj && geoCnpj.cidade && titulo(geoCnpj.cidade));
            if (cid && (daCidade || !c.cidade)) out.push({ campo: "cidade", rotulo: "Cidade", de: c.cidade, para: cid, origem: daCidade ? "o campo tinha o CEP em vez da cidade" : "cidade do CEP" });
        } else if (analise && analise.geo && /^\d{8}$/.test(String(analise.geo.cep || "")) && analise.geo.fonteCnpj) {
            out.push({ campo: "cep", rotulo: "CEP", de: null, para: String(analise.geo.cep), origem: "CEP do cadastro do CNPJ na Receita" });
            if (/^\s*cep\b/i.test(c.cidade || "") && analise.geo.cidade) out.push({ campo: "cidade", rotulo: "Cidade", de: c.cidade, para: String(analise.geo.cidade).toLowerCase().replace(/(^|\s)(\S)/g, (x, a, b) => a + b.toUpperCase()), origem: "o campo tinha um CEP inválido em vez da cidade; cidade do cadastro do CNPJ" });
        }
    }
    if (soCep) return out;
    if (!c.segmento && r.segmentoSugerido && analise.produto && !analise.produto.fraca && analise.produto.confianca === "alta") {   // Segmento só com CERTEZA (confiança alta do Motor)
        const o = (opcoes.segmento || []).find(x => semAcento(x) === semAcento(r.segmentoSugerido));
        if (o) out.push({ campo: "segmento_de_produto", rotulo: "Segmento de produto", de: null, para: o });
    }
    const uf = analise && analise.geo && analise.geo.uf;
    if (!c.estado && uf) {
        const o = (opcoes.estado || []).find(x => x.endsWith(`(${uf})`));
        if (o) out.push({ campo: "estado", rotulo: "Estado", de: null, para: o });
    }
    return out;
}

function emailDoResponsavel(nome) { return require("./motorPciRunner.service").emailDoResponsavel(nome); }

// Análise do Motor PCI para o card (lê CNPJ/CEP; não grava nada). Mesmo preparo do Agente PCI: papel da negociação e blindagem.
// Comentários do card (cache por rodada). Falha de leitura não derruba a análise.
async function comentariosDe(id, d) {
    d._comCache = d._comCache || new Map();
    if (!d._comCache.has(id)) { try { d._comCache.set(id, (await d.comentarios(id)) || []); } catch (e) { d._comCache.set(id, []); } }
    return d._comCache.get(id);
}
// Cópia do card com o texto dos comentários somado às Notas: assim o Motor lê tudo o que a equipe escreveu (máquina, local, quantidade...).
async function cardComComentarios(cardRaw, d) {
    const txt = Pistas.textoDosComentarios(await comentariosDe(String(cardRaw.id), d));
    if (!txt) return cardRaw;
    const campos = (cardRaw.fields || []).filter(f => !(f.field && f.field.id === "notas"));
    const notas = campoDoCard(cardRaw, "notas");
    return { ...cardRaw, fields: [...campos, { name: "Notas", value: [notas, txt].filter(Boolean).join("\n"), field: { id: "notas" } }] };
}

async function analisar(cardRaw, d) {
    cardRaw = await cardComComentarios(cardRaw, d);
    const ctx = await d.contextoMotor();
    const cnpj = String(campoDoCard(cardRaw, "cnpj")).replace(/\D/g, "");
    const neg = d.papeis.get(cnpj) || {};
    const nasceu = !!(neg.em && Math.abs(new Date(cardRaw.created_at) - new Date(neg.em)) <= 3 * 86400000);
    const blindagem = await d.blindagem(cnpj, cardRaw.id).catch(() => null);
    const analise = await d.motor.analisarCard(cardRaw, ctx, { negociacaoPapel: nasceu ? neg.papel || null : null, negociacaoRevenda: nasceu ? neg.revenda || null : null, blindagem });
    try { if (analise) analise.catalogo = await Catalogo.classificarMaquina(campoDoCard(cardRaw, "m_quina_de_interesse")); } catch (e) { /* sem catálogo: segue só com o Motor */ }
    return analise;
}
async function analisarSeguro(cardRaw, d) { try { return await analisar(cardRaw, d); } catch (e) { return null; } }

// O que o motor diz para o card: { pciPlano, esperado, erro }
async function validarComMotor(cardRaw, estado, d) {
    const k = A.pciKey(estado.pci);
    // PCI 12 e 12A: regra firme do projeto (André), sem depender de geografia
    if (k === "PCI12" || k === "PCI12A") return { pciPlano: null, esperado: { email: EMAIL_ANDRE, nome: "André Coelho", firme: true, motivo: `${estado.pci}: o André acompanha (regra do projeto)` } };
    if (k === "PCIX") return { pciPlano: null, esperado: null };
    // PCI 13 a 16 (lead da revenda pelo Portal): o Portal já escreveu quem é o responsável no primeiro comentário do card ("[Tarefa ... responsável Revenda]"; "Revenda" = André)
    if (/^PCI1[3-6]$/.test(k)) {
        const coment = await d.comentarios(estado.id);
        let nome = responsavelDosComentarios(coment);
        // Revenda atende, mas a BOXER vende (BOX+REV>IND): o responsável é o Vendedor Técnico do município (regra de 03/12/2026), não o André
        if (nome && /^revenda$/i.test(nome) && caminhoDosComentarios(coment) === "BOX+REV>IND") {
            const analise = await analisarSeguro(cardRaw, d);
            const area = analise && analise.geo && analise.geo.ibge ? d.motor.areaDoMunicipio(analise.geo.ibge) : null;
            const vend = area && area.vendedorTecnico;
            if (vend && emailDoResponsavel(vend)) return { pciPlano: null, esperado: { email: emailDoResponsavel(vend), nome: vend, firme: true, motivo: `${estado.pci}: a Boxer vende (BOX+REV>IND), então o responsável é o Vendedor Técnico do município` } };
            return { pciPlano: null, esperado: null, motivoSemEsperado: "a Boxer vende, mas não achei o Vendedor Técnico do município do lead" };
        }
        const email = nome ? (/^revenda$/i.test(nome) ? EMAIL_ANDRE : emailDoResponsavel(nome)) : null;
        return email ? { pciPlano: null, esperado: { email, nome: /^revenda$/i.test(nome) ? "André Coelho" : nome, firme: true, motivo: `${estado.pci}: responsável definido pelo Portal na criação do card (comentário: "responsável ${nome}")` } } : { pciPlano: null, esperado: null, motivoSemEsperado: "o comentário do Portal não traz o responsável" };
    }
    try {
        const analise = await analisar(cardRaw, d);
        const pciPlano = planejarPci({ pciCard: estado.pci, analise });
        const codigoFinal = pciPlano ? pciPlano.codigo : (/^PCI([1-9]|1[01])$/.test(k) ? Number(k.slice(3)) : k === "PCI12B" ? 12 : null);
        if (codigoFinal == null) return { pciPlano, esperado: null };
        // 12B e 1 a 11 -> Vendedor Técnico do município (o motor só calcula o responsável quando ELE definiu o PCI; aqui usa o PCI final do card)
        const area = analise.geo && analise.geo.ibge ? d.motor.areaDoMunicipio(analise.geo.ibge) : null;
        const resp = codigoFinal === 12 ? { nome: area && area.vendedorTecnico } : require("./motorPci.service").responsavelDoCard({ codigo: codigoFinal, area });
        const email = resp && resp.nome ? emailDoResponsavel(resp.nome) : null;
        if (!email) return { pciPlano, esperado: null, motivoSemEsperado: analise.geo && analise.geo.ibge ? "município sem Vendedor Técnico mapeado" : "não consegui localizar o município do lead (CNPJ/CEP)" };
        return { pciPlano, esperado: { email, nome: resp.nome, firme: false, motivo: `PCI ${codigoFinal}: Vendedor Técnico do município (planilha de áreas)` } };
    } catch (e) { return { pciPlano: null, esperado: null, erro: String(e.message || e).slice(0, 160) }; }
}

const ehFaseVendida = nome => /^(venda efetiva|entrega tecnica)$/.test(semAcento(nome));
// MARCO (André, 03/12/2026): só as vendas fechadas a partir de hoje são conferidas/corrigidas. O legado migrado do RD não é tocado nem gera alerta.
const MARCO_VENDIDOS = new Date("2026-12-03T00:00:00-03:00");
// JANELA DO PORTAL (André, 05/12/2026): o auditor enxerga os mesmos cards que o Portal. Entra card CRIADO desde 01/05/2026 ("Data de criação (RD)"; sem ela, a
// data do Pipefy) ou VENDIDO com fechamento desde 01/09/2026 (card antigo, ciclo longo). Venda fechada a partir do MARCO é corrigida com certeza; venda
// anterior ao MARCO só é conferida e PROPOSTA (mexer nela muda comissão já lançada: aprovação do André).
const JANELA_CRIACAO = "2026-05-01";
const JANELA_VENDAS_ANTIGAS = "2026-09-01";
const isoDoCampo = v => { const m = /(\d{2})\/(\d{2})\/(\d{4})/.exec(String(v || "")) || /(\d{4})-(\d{2})-(\d{2})/.exec(String(v || "")); return m ? (m[1].length === 4 ? `${m[1]}-${m[2]}-${m[3]}` : `${m[3]}-${m[2]}-${m[1]}`) : null; };
function dentroDaJanelaPortal(raw) {
    const criacao = isoDoCampo(campoDoCard(raw, "data_de_cria_o_rd")) || String(raw.created_at || "").slice(0, 10);
    if (criacao && criacao >= JANELA_CRIACAO) return true;
    const fechamento = isoDoCampo(campoDoCard(raw, "data_de_fechamento"));
    return !!fechamento && fechamento >= JANELA_VENDAS_ANTIGAS;
}
const MAX_VENDIDOS_POR_RODADA = 15;
const MAX_CEP_POR_RODADA = 25;   // vendas antigas que só precisam do CEP (consulta barata ao CNPJ)

// Quando o card foi vendido: "Data de fechamento" (dd/mm/aaaa) ou, sem ela, a primeira vez que entrou na fase vendida (lido ao vivo do Pipefy).
async function dataDoVendido(raw, d) {
    const m = /(\d{2})\/(\d{2})\/(\d{4})/.exec(campoDoCard(raw, "data_de_fechamento"));
    if (m) return new Date(`${m[3]}-${m[2]}-${m[1]}T12:00:00-03:00`);
    try {
        const h = (await d.pipefyFetch(`query($id: ID!) { card(id: $id) { phases_history { phase { name } firstTimeIn } } }`, { id: String(raw.id) })).card.phases_history || [];
        const t = h.filter(x => ehFaseVendida(x.phase && x.phase.name) && x.firstTimeIn).map(x => new Date(x.firstTimeIn)).sort((a, b) => a - b)[0];
        return t || null;
    } catch (e) { return null; }
}

// Valor total quando o campo Produtos tem uma única linha "1x MODELO — R$ 56.500,00" (certeza); mais de uma linha ou quantidade diferente de 1 = não adivinha.
function valorDosProdutos(produtos) {
    const linhas = String(produtos || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (linhas.length !== 1) return null;
    const m = /^1\s*x\b.*R\$\s*([\d.]+,\d{2})\s*$/i.exec(linhas[0]);
    return m ? m[1] : null;
}

// Confere os cards vendidos. VENDA NOVA (desde o marco) incompleta: corrige o que tem certeza (PCI pelo Motor com confiança alta, CNPJ único achado nas
// notas/comentários, Valor total de produto único) e alerta o resto. Legado: só conta. opts: { aplicar, registrar(c,tipo,campo,antes,depois,motivo), feito(c,texto) }.
// COERÊNCIA DE REVENDA E REPRESENTANTE (André, 09/12/2026): "Sem revenda" e "Sem representante" são respostas válidas, mas têm que fazer sentido pelas regras do Motor PCI.
// Só julga lead da BOXER com o Motor DEFINIDO em confiança ALTA e produto que não é acessório/consumível. Devolve { plano: [{campo,rotulo,de,para,motivo}], avisos: [] }.
// plano = divergência certa ("Sem revenda" mas há revenda no raio; "Sem representante" mas a cobertura tem representante). avisos = diferença que só merece conferência.
function planejarRevendaRep({ revenda, representante, analise, opcoes = {} }) {
    const out = { plano: [], avisos: [] };
    const r = analise && analise.resultado;
    if (!r || r.estado !== "definido" || r.confianca !== "alta" || !analise.origem || analise.origem.origem !== "boxer") return out;
    if (analise.catalogo && (analise.catalogo.tipo === "acessorio" || analise.catalogo.tipo === "consumivel")) return out;
    const igual = (a, b) => semAcento(a).replace(/[^a-z0-9]/g, "") === semAcento(b).replace(/[^a-z0-9]/g, "");
    const semRev = /^sem\s*revenda$/.test(semAcento(revenda)), semRep = /^sem\s*representante$/.test(semAcento(representante));
    const Agente = require("./motorPciAgente.service");
    const noRaio = r.revendasNoRaio || [];
    if (semRev && r.revenda) {
        const opc = Agente.opcaoDoPipefy(opcoes.revenda, r.revenda.nome);
        if (opc) out.plano.push({ campo: "revenda_loja", rotulo: "Revenda/Loja", de: revenda, para: opc, motivo: `o Motor achou a revenda ${r.revenda.nome} a ${r.revenda.km} km (dentro do raio)` });
        else out.avisos.push(`"Sem revenda", mas há a revenda ${r.revenda.nome} a ${r.revenda.km} km e ela não está nas opções do Pipefy`);
    } else if (!semRev && String(revenda || "").trim()) {
        if (!noRaio.length) out.avisos.push(`revenda "${String(revenda).trim()}" no card, mas o Motor não achou nenhuma revenda no raio`);
        else if (!noRaio.some(x => igual(x.nome, revenda))) out.avisos.push(`revenda "${String(revenda).trim()}" não está entre as do raio (${noRaio.slice(0, 3).map(x => `${x.nome} ${x.km} km`).join("; ")})`);
    }
    if (semRep && r.representante) {
        const opc = Agente.opcaoDoPipefy(opcoes.representante, r.representante);
        if (opc) out.plano.push({ campo: "representante", rotulo: "Representante", de: representante, para: opc, motivo: `a cobertura do município tem o representante ${r.representante}` });
        else out.avisos.push(`"Sem representante", mas a cobertura indica ${r.representante} e ele não está nas opções do Pipefy`);
    } else if (!semRep && String(representante || "").trim() && r.representante && !igual(representante, r.representante)
        && !require("./influenciadores").mantemRepresentante(representante)) {   // influenciador ou representante/funcionário Boxer de fora do BMax é válido (André, 10/12/2026)
        out.avisos.push(`representante "${String(representante).trim()}" difere do da cobertura (${r.representante})`);
    }
    return out;
}

async function opcoesRevendaRep(d) {
    if (d._opcoesRR) return d._opcoesRR;
    const r = await d.pipefyFetch(`query($id: ID!) { pipe(id: $id) { start_form_fields { id options } } }`, { id: PIPE_ID });
    const f = id => ((r.pipe.start_form_fields.find(x => x.id === id) || {}).options) || [];
    return (d._opcoesRR = { revenda: f("revenda_loja"), representante: f("representante"), maquina: f("m_quina_de_interesse") });
}

// RODÍZIO (André, 09/12/2026): quando há mais casos que o limite da rodada, o ponto de partida avança a cada janela de 6 horas (sem guardar estado), para nenhum card ficar
// para trás. Cada rodada trata exatamente `max` casos e a seguinte começa onde esta parou.
function rodizioInicio(total, max, agora = Date.now()) {
    if (total <= max) return 0;
    return (Math.floor(agora / (6 * 3600 * 1000)) * max) % total;
}
const girar = (lista, inicio) => [...lista.slice(inicio), ...lista.slice(0, inicio)];

// Card ABERTO de consumível/acessório com PCI real (inclusive 12, 12A e 12B, que levariam o lead à revenda): volta para "Sem PCI" + "Não se aplica" e fica na Boxer (André, 09/12/2026).
async function verificarAcessoriosAbertos(cards, d, { aplicar = false, registrar = async () => {}, feito = () => {} } = {}) {
    const r = { examinados: 0, corrigidos: 0 };
    for (const raw of cards) {
        if (r.examinados >= MAX_RR_ABERTOS) break;
        if (!FASES_ABERTAS.has(raw.current_phase && raw.current_phase.name) || !dentroDaJanelaPortal(raw)) continue;
        const pciK = A.pciKey(campoDoCard(raw, "perfil_pci"));
        if (!pciK || pciK === "PCIX" || /^PCI1[3-9]/.test(pciK)) continue;   // 13 a 16 são leads da revenda pelo Portal: não mexe
        let cls = { tipo: null };
        try { cls = await Catalogo.classificarMaquina(campoDoCard(raw, "m_quina_de_interesse")); } catch (e) { continue; }
        if (cls.tipo !== "acessorio" && cls.tipo !== "consumivel") continue;
        r.examinados++;
        const c = { id: String(raw.id), titulo: raw.title || "" };
        const de = campoDoCard(raw, "perfil_pci");
        const why = `a máquina de interesse "${cls.item || ""}" é ${cls.tipo === "consumivel" ? "consumível" : "acessório/ferramenta"} (${cls.fonte === "tabela_de_precos" ? "tabela de preços Boxer" : "lista do escopo BMax"}): não tem PCI de máquina e não vai para a revenda`;
        if (aplicar) {
            const vivo = (await d.pipefyFetch(`query($id: ID!) { card(id: $id) { fields { value field { id } } } }`, { id: c.id })).card;
            if (!vivo || A.pciKey(campoDoCard(vivo, "perfil_pci")) !== pciK) continue;
            await d.updateCardField(c.id, "perfil_pci", "Sem PCI"); await registrar(c, "pci", "perfil_pci", de, "Sem PCI", why);
            const seg = campoDoCard(vivo, "segmento_de_produto");
            if (A.produtoKey(seg)) { await d.updateCardField(c.id, "segmento_de_produto", "Não se aplica"); await registrar(c, "campo", "segmento_de_produto", seg, "Não se aplica", why); }
            await d.createComment(c.id, `🤖 Auditor: PCI corrigido de ${de} para "Sem PCI" e segmento para "Não se aplica": ${why}.`);
            r.corrigidos++;
        }
        feito(c, `${aplicar ? "corrigiu" : "corrigiria"} ${de} para "Sem PCI" (${why})`);
    }
    return r;
}

const MAX_RR_ABERTOS = 10;
// Cards ABERTOS com "Sem revenda"/"Sem representante" incoerentes: corrige com certeza (Motor alta) e avisa o que é só conferência. Nunca mexe em card que já tem revenda/representante real.
async function verificarRevendaRepAbertos(cards, d, { aplicar = false, registrar = async () => {}, feito = () => {}, duvida = () => {} } = {}) {
    const r = { examinados: 0, corrigidos: 0, candidatos: 0 };
    const fila = cards.filter(raw => {
        if (!FASES_ABERTAS.has(raw.current_phase && raw.current_phase.name) || !dentroDaJanelaPortal(raw)) return false;
        const pci = campoDoCard(raw, "perfil_pci"), revenda = campoDoCard(raw, "revenda_loja"), rep = campoDoCard(raw, "representante");
        const semRev = /^sem\s*revenda$/.test(semAcento(revenda)), semRep = /^sem\s*representante$/.test(semAcento(rep));
        return (semRev || semRep) && !!A.pciKey(pci) && !/^PCI(1[2-9]|X)/.test(A.pciKey(pci));   // só PCI 1 a 11 (lead da Boxer); 12 em diante o Portal conduz
    });
    r.candidatos = fila.length;
    for (const raw of girar(fila, rodizioInicio(fila.length, MAX_RR_ABERTOS))) {
        if (r.examinados >= MAX_RR_ABERTOS) break;
        const pci = campoDoCard(raw, "perfil_pci"), revenda = campoDoCard(raw, "revenda_loja"), rep = campoDoCard(raw, "representante");
        r.examinados++;
        const c = { id: String(raw.id), titulo: raw.title || "" };
        const an = await analisarSeguro(raw, d);
        if (!an) continue;
        const pl = planejarRevendaRep({ revenda, representante: rep, analise: an, opcoes: await opcoesRevendaRep(d) });
        for (const a of pl.avisos) duvida(c, "revenda_rep_conferir", a);
        if (!pl.plano.length) continue;
        const notas = [];
        for (const x of pl.plano) {
            if (aplicar) {
                const vivo = (await d.pipefyFetch(`query($id: ID!) { card(id: $id) { fields { value field { id } } } }`, { id: c.id })).card;
                const atual = vivo ? campoDoCard(vivo, x.campo) : x.de;
                if (!/^sem\s/.test(semAcento(atual))) continue;   // alguém já preencheu entre a leitura e agora
                await d.updateCardField(c.id, x.campo, x.para);
                await registrar(c, "campo", x.campo, x.de, x.para, "coerência com o Motor PCI: " + x.motivo);
                notas.push(`${x.rotulo}: ${x.de} → ${x.para} (${x.motivo}).`); r.corrigidos++;
            }
            feito(c, `${aplicar ? "corrigiu" : "corrigiria"} ${x.rotulo} de "${x.de}" para "${x.para}" (${x.motivo})`);
        }
        if (aplicar && notas.length) await d.createComment(c.id, "🤖 Auditor: " + notas.join(" "));
    }
    return r;
}

// MÁQUINA DE INTERESSE VAZIA (André, 10/12/2026): o modelo costuma estar escrito em Aplicação, Notas, Produtos, Produto recomendado, Histórico da conversa ou
// nos comentários (ex.: TUBOARTE: "Plasma HARDCUT 82 CNC" e "Comprou cut 82"). Devolve a opção do Pipefy quando os textos citam UM único modelo; com dois ou
// mais modelos diferentes não adivinha. Opções genéricas (Outro, Não sabe, Consumíveis, Laser sem modelo, Robô) nunca são escolhidas pelo texto.
const MAQ_GENERICAS = /^(outro|nao sabe|consumiveis|laser \(modelo nao informado\)|robo \/ braco robotico)$/;
function maquinaDosTextos(opcoes, textos) {
    const compacto = s => semAcento(s).replace(/[^a-z0-9]/g, "");
    const texto = compacto((textos || []).filter(Boolean).join(" | "));
    if (!texto) return null;
    const achadas = new Set();
    for (const o of opcoes || []) {
        if (MAQ_GENERICAS.test(semAcento(o).trim())) continue;
        const k = compacto(o);
        const chaves = new Set([k]);
        if (/^hard/.test(k) && k.length > 6) chaves.add(k.slice(4));                       // "Hardcut 82" também como "cut 82"
        const pal = String(o).trim().split(/\s+/);
        if (pal.length >= 2) { const resto = compacto(pal.slice(1).join(" ")); if (resto.length >= 5 && /\d/.test(resto) && /[a-z]/.test(resto)) chaves.add(resto); }   // "Laser LQ1250" -> "lq1250"
        if ([...chaves].some(c => c.length >= 4 && texto.includes(c))) achadas.add(o);
    }
    // "Hardcut 105X" contém "Hardcut 10..."? não: as chaves são o nome inteiro; mas descarta a opção contida em outra achada (ex.: "Migflex 250" x "Migflex 2500")
    const lista = [...achadas].filter(o => ![...achadas].some(x => x !== o && compacto(x).includes(compacto(o))));
    return lista.length === 1 ? lista[0] : null;
}

async function verificarVendidos(cards, d, opts = {}) {
    const { aplicar = false, registrar = async () => {}, feito = () => {} } = opts;
    const r = { total: 0, incompletos: 0, recentes: 0, antigos: 0, porCampo: {}, alertas: [], corrigidos: 0 };
    let tratados = 0;
    const fila = [];   // casos que precisam de conferência (triagem barata, sem rede); depois tratados em rodízio
    const respPorCard = new Map();   // responsável de cada card vendido (topo ou formulário), para o relatório não dizer "sem responsável" à toa
    for (const raw of cards) {
        if (!ehFaseVendida(raw.current_phase && raw.current_phase.name)) continue;
        r.total++;
        const cnpj = String(campoDoCard(raw, "cnpj")).replace(/\D/g, "");
        const neg = d.papeis && d.papeis.get(cnpj);
        const base = { pci: campoDoCard(raw, "perfil_pci"), cnpj, valorTotal: campoDoCard(raw, "valor_total"), revenda: campoDoCard(raw, "revenda_loja"), representante: campoDoCard(raw, "representante"), classePreco: campoDoCard(raw, "classe_de_pre_o"), responsavel: ((raw.assignees || [])[0] || {}).name || campoDoCard(raw, "respons_vel"), papelRevenda: !!(neg && neg.revenda) };
        const janela = dentroDaJanelaPortal(raw);
        respPorCard.set(String(raw.id), String(base.responsavel || "").replace(/^\[\s*"?|"?\s*\]$/g, "").trim());
        // FORA DO FUNIL DO PORTAL (André, 10/12/2026): venda com "RD: BMAX" (a revenda vendeu sozinha) ou "RD: Revenda" sem "RD: Indústria" não é venda
        // Indústria: não gera comissão nem entra no Portal, então não se cobra classe, revenda, representante etc. Ex.: Alpha Industrial Solutions (12A antigo
        // do funil BMAX do RD). O 12A vendido com a etiqueta "12A – Vendido (revenda)" é lido como Indústria (etiquetasEfetivas) e continua cobrado.
        const efet = require("./etiquetasEfetivas").etiquetasEfetivasDoCard(raw);
        // PCI 12A VENDIDO (André, 10/12/2026): quem vendeu foi a revenda; não se cobra mais como venda Indústria (classe, revenda, representante...) e não vira
        // dúvida. Vale para o 12A com a etiqueta "12A – Vendido (revenda)" e para o 12A antigo do funil BMAX. Só o CEP vazio continua sendo preenchido.
        const vendido12a = A.pciKey(base.pci) === "PCI12A" || ((raw.labels || []).some(l => /^12a\s*[–—-]\s*vendido/i.test(String(l && l.name || "").trim())));
        const foraDoPortal = vendido12a || (!efet.includes("RD: Indústria") && efet.some(e => e === "RD: BMAX" || e === "RD: Revenda"));
        const lac0 = foraDoPortal ? [] : Pistas.lacunasDoVendido(base);
        if (lac0.length) r.incompletos++;
        // CEP (André, 09/12/2026): o campo CEP é obrigatório em todo card do BMax; vazio = o auditor busca o CEP do CNPJ (BrasilAPI) e preenche, sem exceção de data.
        const cepVazio = !campoDoCard(raw, "cep").trim() && cnpj.length === 14;
        // fora da janela do Portal (legado) ou fora do funil: só o CEP vazio é preenchido (10/12/2026: antes o legado ficava sem CEP, ex. MACOL); nada mais é tocado
        if (!janela || foraDoPortal) { if (!janela && lac0.length) r.antigos++; if (cepVazio) fila.push({ raw, cnpj, base, soCep: true }); continue; }
        // ACESSÓRIO/CONSUMÍVEL pelo NOME da máquina de interesse (tabela de preços Boxer): a resposta certa é "Sem PCI" + "Não se aplica", nunca PCI de máquina.
        let cls = { tipo: null };
        try { cls = await Catalogo.classificarMaquina(campoDoCard(raw, "m_quina_de_interesse")); } catch (e) { cls = { tipo: null }; }
        const acess = cls.tipo === "acessorio" || cls.tipo === "consumivel";
        const pciK = A.pciKey(base.pci), semPci = A.ehSemPci(base.pci);
        const pciRealEmAcessorio = acess && !!pciK && pciK !== "PCIX";
        const precisaCoerencia = semPci && !acess;
        const precisaRR = !acess && !!pciK && !/^PCI(1[2-9]|X)/.test(pciK) && (/^sem\s*(revenda|representante)$/.test(semAcento(base.revenda)) || /^sem\s*(revenda|representante)$/.test(semAcento(base.representante)));
        // VENDA NOVA de consumível/acessório (fechada desde o marco): o André é avisado SEMPRE, porque a equipe não deveria vender peça de reposição (09/12/2026)
        const mF = /(\d{2})\/(\d{2})\/(\d{4})/.exec(campoDoCard(raw, "data_de_fechamento"));
        const vendaAcessorioNova = acess && !!mF && new Date(`${mF[3]}-${mF[2]}-${mF[1]}T12:00:00-03:00`) >= MARCO_VENDIDOS;
        if (!lac0.length && !cepVazio && !precisaCoerencia && !pciRealEmAcessorio && !precisaRR && !vendaAcessorioNova) continue;
        fila.push({ raw, cnpj, base, lac0, cepVazio, cls, acess, pciK, semPci, pciRealEmAcessorio, precisaCoerencia, precisaRR, vendaAcessorioNova, janela });
    }
    r.candidatos = fila.length;
    // CEP vazio: busca o CEP do cadastro do CNPJ (BrasilAPI) e grava; nunca altera um CEP existente nem outro campo
    const preencherCep = async (c, link, cnpj, raw, obterAn, notas) => {
        const a3 = await obterAn();
        const camposCep = (a3 ? planejarCampos({ c: { cep: "", cidade: "", segmento: "x", estado: "x" }, analise: a3, opcoes: {}, soCep: true }) : []).filter(x => x.campo === "cep");
        if (!camposCep.length) { r.alertas.push({ card: c.id, titulo: c.titulo, link, tipo: "cep_nao_encontrado", motivo: `card vendido sem CEP e não consegui o CEP do CNPJ ${cnpj} na BrasilAPI/Receita (consulta fora do ar ou CNPJ sem endereço). Preencher o CEP no card` }); return; }
        if (!aplicar) { for (const x of camposCep) feito(c, `preencheria ${x.rotulo} do card vendido: ${x.para} (${x.origem})`); return; }
        const vivo = (await d.pipefyFetch(`query($id: ID!) { card(id: $id) { fields { value field { id } } } }`, { id: c.id })).card;
        if (vivo && String(campoDoCard(vivo, "cep") || "").trim()) return;
        for (const x of camposCep) { await d.updateCardField(c.id, x.campo, x.para); await registrar(c, "campo", x.campo, x.de, x.para, "CEP do cadastro do CNPJ (BrasilAPI)"); notas.push(`${x.rotulo} preenchido: ${x.para} (${x.origem}).`); feito(c, `preencheu ${x.rotulo} do card vendido: ${x.para} (${x.origem})`); r.corrigidos++; }
    };
    // PRIORIDADE (André, 10/12/2026): a fila chegou a 427 vendas e um caso como o TUBOARTE esperava até 14 dias. Primeiro as vendas com pendência real (rodízio de
    // MAX_VENDIDOS_POR_RODADA, com o Motor); depois, numa fila própria e barata, as que só precisam do CEP (só consulta o CNPJ, sem o Motor).
    const prio = fila.filter(x => !x.soCep), soCepFila = fila.filter(x => x.soCep);
    r.filaPrioritaria = prio.length; r.filaCep = soCepFila.length;
    const ordem = [...girar(prio, rodizioInicio(prio.length, MAX_VENDIDOS_POR_RODADA)), ...girar(soCepFila, rodizioInicio(soCepFila.length, MAX_CEP_POR_RODADA))];
    let cepsFeitos = 0;
    for (const it of ordem) {
        const { raw, cnpj, base, lac0, cepVazio, cls, acess, pciK, semPci, pciRealEmAcessorio, precisaCoerencia, precisaRR, vendaAcessorioNova } = it;
        const c = { id: String(raw.id), titulo: raw.title || "" };
        const link = `https://app.pipefy.com/open-cards/${c.id}`;
        if (it.soCep) {   // legado/fora do funil/12A vendido: só o CEP, pelo cadastro do CNPJ
            if (cepsFeitos >= MAX_CEP_POR_RODADA) continue;
            cepsFeitos++;
            let info = null;
            try { info = await d.motor.consultarCnpj(cnpj, (d._ctxCnpj = d._ctxCnpj || { cache: { cnpj: new Map() } })); } catch (e) { info = null; }
            const cep = info && /^\d{8}$/.test(String(info.cep || "")) ? String(info.cep) : null;
            if (!cep) continue;   // venda antiga sem CEP achado: não vira alerta (só ruído); tenta de novo no próximo rodízio
            if (!aplicar) { feito(c, `preencheria CEP do card vendido: ${cep} (cadastro do CNPJ, ${info.fonte || "Receita"})`); continue; }
            const vivo = (await d.pipefyFetch(`query($id: ID!) { card(id: $id) { fields { value field { id } } } }`, { id: c.id })).card;
            if (vivo && String(campoDoCard(vivo, "cep") || "").trim()) continue;
            await d.updateCardField(c.id, "cep", cep);
            await registrar(c, "campo", "cep", null, cep, `CEP do cadastro do CNPJ (${info.fonte || "Receita"})`);
            await d.createComment(c.id, `🤖 Auditor: CEP preenchido: ${cep} (cadastro do CNPJ na ${info.fonte || "Receita"}).`);
            feito(c, `preencheu CEP do card vendido: ${cep} (cadastro do CNPJ, ${info.fonte || "Receita"})`); r.corrigidos++;
            continue;
        }
        if (tratados >= MAX_VENDIDOS_POR_RODADA) {
            // passou do orçamento de leituras desta rodada: ainda assim avisa (só com o que já está no card), senão estes cards nunca seriam alcançados
            for (const l of lac0 || []) r.porCampo[l.campo] = (r.porCampo[l.campo] || 0) + 1;
            if (lac0 && lac0.length) r.alertas.push({ card: c.id, titulo: c.titulo, link, tipo: "vendido_incompleto", motivo: `card vendido com campo obrigatório vazio: ${lac0.map(l => l.campo).join(", ")}. O auditor ainda não analisou este card (fila de ${prio.length} vendas com pendência, ${MAX_VENDIDOS_POR_RODADA} por rodada, em rodízio): na próxima vez ele tenta preencher e diz o motivo do que não conseguir` });
            continue;
        }
        const dt = await dataDoVendido(raw, d);
        const podeGravar = !!(dt && dt >= MARCO_VENDIDOS);   // TROCAR valor existente: só venda desde o marco; antes disso só propõe (comissão em jogo)
        const podeGravarVazio = true;   // campo VAZIO é preenchido em toda venda da janela do projeto (09/12/2026); o que já tem valor nunca é trocado aqui
        tratados++; podeGravar ? r.recentes++ : (r.historicos = (r.historicos || 0) + 1);
        let an; const obterAn = async () => (an === undefined ? (an = await analisarSeguro(raw, d)) : an);
        const textos = [campoDoCard(raw, "notas"), campoDoCard(raw, "aplica_o"), campoDoCard(raw, "hist_rico_da_conversa"), campoDoCard(raw, "produtos"), Pistas.textoDosComentarios(await comentariosDe(c.id, d))];
        const pistas = Pistas.extrairPistas(textos);
        const planos = [];
        const motivoAcess = `a máquina de interesse "${cls.item || ""}" é ${cls.tipo === "consumivel" ? "consumível" : "acessório/ferramenta"} (${cls.fonte === "tabela_de_precos" ? `tabela de preços Boxer${cls.modelo ? ": " + cls.modelo : ""}` : "lista do escopo BMax"}): não tem PCI de máquina`;
        if (!base.pci.trim()) {
            if (acess) {
                planos.push({ campo: "perfil_pci", rotulo: "PCI", lacuna: "PCI", para: "Sem PCI", origem: motivoAcess });
                const seg = campoDoCard(raw, "segmento_de_produto");
                if (A.produtoKey(seg)) planos.push({ campo: "segmento_de_produto", rotulo: "Segmento de produto", lacuna: null, para: "Não se aplica", origem: motivoAcess });
            } else { const a1 = await obterAn(); const plano = a1 && planejarPci({ pciCard: "", analise: a1 }); if (plano) planos.push({ campo: "perfil_pci", rotulo: "PCI", lacuna: "PCI", para: plano.para, origem: "Motor PCI com confiança alta (máquina, localização pelo CEP/CNPJ e conversa)" }); }
        }
        if (!acess && (!base.revenda.trim() || !base.representante.trim())) {
            const a5 = await obterAn(), r5 = a5 && a5.resultado;
            if (r5 && r5.estado === "definido" && r5.confianca === "alta" && a5.origem && a5.origem.origem === "boxer") {
                const opc = await opcoesRevendaRep(d).catch(() => ({}));
                const Ag = require("./motorPciAgente.service");
                const why = "Motor PCI com confiança alta (localização pelo CEP/CNPJ e cobertura do município)";
                if (!base.revenda.trim()) { const nome = Ag.opcaoDoPipefy(opc.revenda, r5.revenda ? r5.revenda.nome : "Sem revenda"); if (nome) planos.push({ campo: "revenda_loja", rotulo: "Revenda/Loja", lacuna: "Revenda/Loja", para: nome, origem: why + (r5.revenda ? `: revenda ${r5.revenda.nome} a ${r5.revenda.km} km` : ": nenhuma revenda no raio") }); }
                if (!base.representante.trim()) { const nome = Ag.opcaoDoPipefy(opc.representante, r5.representante || "Sem representante"); if (nome) planos.push({ campo: "representante", rotulo: "Representante", lacuna: "Representante", para: nome, origem: why + (r5.representante ? `: representante ${r5.representante}` : ": cobertura sem representante") }); }
            }
        }
        // CLASSE DE PREÇO VAZIA (André, 10/12/2026): sai do preço da nota do ZEN ligada ao card (classePrecoNota.service.js); sem nota ou preço fora da tabela, diz o motivo
        let motivoClasse = null;
        // Só vendas fechadas a partir de 01/12/2026 (a tabela 2 atual); nota do ZEN primeiro, sem nota o Valor total do card (só a máquina listada).
        const fechouDesde = !!(dt && dt >= new Date(`${require("./classePrecoNota.service").CLASSE_DESDE}T00:00:00-03:00`));   // data de fechamento ou entrada na fase vendida
        if (!campoDoCard(raw, "classe_de_pre_o").trim() && d.classeDaNota && !fechouDesde) motivoClasse = "venda fechada antes de 01/12/2026: a classe automática só vale da tabela atual em diante (preencher pelo pedido)";
        else if (!campoDoCard(raw, "classe_de_pre_o").trim() && d.classeDaNota) {
            try {
                const uf = (/\(([A-Z]{2})\)/.exec(campoDoCard(raw, "estado")) || [])[1] || null;
                let cn = await d.classeDaNota(c.id, uf);
                if (cn && cn.semNota && d.classeDoValor) {
                    let maqs = []; try { maqs = JSON.parse(campoDoCard(raw, "m_quina_de_interesse") || "[]"); } catch (e) { maqs = [campoDoCard(raw, "m_quina_de_interesse")].filter(Boolean); }
                    const { qtd } = require("./motorPci.service").quantidadeDe([campoDoCard(raw, "produtos"), campoDoCard(raw, "notas")].join(" "));
                    cn = await d.classeDoValor({ valor: campoDoCard(raw, "valor_total"), maquinas: maqs, qtd, uf });
                }
                if (cn && cn.classe) planos.push({ campo: "classe_de_pre_o", rotulo: "Classe de preço", lacuna: "Classe de preço", para: `Classe ${cn.classe}`, origem: cn.origem });
                else motivoClasse = cn ? cn.motivo : null;
            } catch (e) { motivoClasse = "não consegui ler a nota do ZEN nesta rodada"; }
        }
        const maqAtual = campoDoCard(raw, "m_quina_de_interesse").replace(/[\[\]"\s]/g, "");
        if (!maqAtual) {
            const opcM = (await opcoesRevendaRep(d).catch(() => ({}))).maquina;
            const maq = maquinaDosTextos(opcM, [campoDoCard(raw, "aplica_o"), campoDoCard(raw, "notas"), campoDoCard(raw, "produtos"), campoDoCard(raw, "produto_recomendado"), campoDoCard(raw, "hist_rico_da_conversa"), textos[4]]);
            if (maq) planos.push({ campo: "m_quina_de_interesse", rotulo: "Máquina de interesse", lacuna: null, para: [maq], origem: `o modelo ${maq} está escrito no card (aplicação/notas/produtos/comentários)` });
        }
        if (cnpj.length !== 14 && pistas.cnpjs.length === 1) planos.push({ campo: "cnpj", rotulo: "CNPJ", lacuna: "CNPJ", para: pistas.cnpjs[0], origem: "único CNPJ válido escrito nas notas/comentários" });
        const vt = !base.valorTotal.trim() && valorDosProdutos(campoDoCard(raw, "produtos"));
        if (vt) planos.push({ campo: "valor_total", rotulo: "Valor total", lacuna: "Valor total", para: vt, origem: "campo Produtos tem uma única linha 1x" });
        // coerência de um "Sem PCI" já preenchido: o Motor define PCI com confiança alta? Venda fechada: só PROPÕE.
        if (precisaCoerencia) {
            const a2 = await obterAn(); const plano = a2 && planejarPci({ pciCard: "", analise: a2 });
            if (plano) {
                feito(c, `PROPÕE trocar "Sem PCI" por ${plano.para} no card vendido (o Motor PCI definiu com confiança alta; venda fechada, só com aprovação)`);
                r.alertas.push({ card: c.id, titulo: c.titulo, link, tipo: "sem_pci_incoerente", motivo: `card vendido está com "Sem PCI", mas o Motor PCI (produto, CEP/CNPJ e conversa) indica ${plano.para} com confiança alta. Conferir se o produto é mesmo fora de máquina/laser/robô; se não for, trocar o PCI e preencher a classe de preço (a comissão depende disso)` });
            }
        }
        // consumível/acessório com PCI de máquina: corrigido em QUALQUER venda da janela (André, 10/12/2026: antes só desde 03/12, ex. USELIGAS e ATUALDRIVES).
        // Não muda dinheiro: venda fora do escopo BMax já não gera comissão (getLeads a descarta) e crédito antigo é avisado no tema 20.
        if (pciRealEmAcessorio && aplicar) {
            const vivo = (await d.pipefyFetch(`query($id: ID!) { card(id: $id) { fields { value field { id } } } }`, { id: c.id })).card;
            if (vivo && A.pciKey(campoDoCard(vivo, "perfil_pci")) === pciK) {
                await d.updateCardField(c.id, "perfil_pci", "Sem PCI"); await registrar(c, "pci", "perfil_pci", base.pci, "Sem PCI", motivoAcess);
                const seg = campoDoCard(vivo, "segmento_de_produto");
                if (A.produtoKey(seg)) { await d.updateCardField(c.id, "segmento_de_produto", "Não se aplica"); await registrar(c, "campo", "segmento_de_produto", seg, "Não se aplica", motivoAcess); }
                await d.createComment(c.id, `🤖 Auditor: PCI corrigido de ${base.pci} para "Sem PCI" e segmento para "Não se aplica": ${motivoAcess}. A comissão de máquina não vale; conferir crédito já lançado.`);
                feito(c, `corrigiu ${base.pci} para "Sem PCI" no card vendido: ${motivoAcess}`); r.corrigidos++;
            }
            r.alertas.push({ card: c.id, titulo: c.titulo, link, tipo: "pci_em_acessorio", motivo: `card vendido estava com ${base.pci}; o auditor corrigiu para "Sem PCI" porque ${motivoAcess}. Conferir o crédito de comissão/cashback já lançado` });
        } else if (pciRealEmAcessorio) {
            feito(c, `PROPÕE trocar ${base.pci} por "Sem PCI" no card vendido: ${motivoAcess}`);
            r.alertas.push({ card: c.id, titulo: c.titulo, link, tipo: "pci_em_acessorio", motivo: `card vendido com ${base.pci}, mas ${motivoAcess}. Se for isso mesmo, o certo é "Sem PCI" + segmento "Não se aplica" e a comissão de máquina não vale (conferir o crédito já lançado)` });
        }
        if (vendaAcessorioNova) r.alertas.push({ card: c.id, titulo: c.titulo, link, tipo: "venda_consumivel", motivo: `a equipe vendeu ${cls.tipo === "consumivel" ? "consumível" : "acessório/ferramenta"} ("${cls.item || ""}", ${base.valorTotal || "valor não informado"}): peça de reposição não deveria ser vendida pela equipe comercial` });
        if (precisaRR) {
            const a4 = await obterAn();
            const pl = a4 ? planejarRevendaRep({ revenda: base.revenda, representante: base.representante, analise: a4, opcoes: await opcoesRevendaRep(d).catch(() => ({})) }) : { plano: [], avisos: [] };
            const linhas = [...pl.plano.map(x => `${x.rotulo}: "${x.de}" → "${x.para}" (${x.motivo})`), ...pl.avisos];
            if (linhas.length) {
                for (const x of pl.plano) feito(c, `PROPÕE ${x.rotulo} "${x.para}" no card vendido: ${x.motivo}`);
                r.alertas.push({ card: c.id, titulo: c.titulo, link, tipo: "revenda_rep_incoerente", motivo: `card vendido com revenda/representante que não fecham com o Motor PCI: ${linhas.join("; ")}. Venda fechada: conferir antes de alterar (a comissão depende disso)` });
            }
        }
        const feitos = new Set(), notas = [];
        // CEP: sempre preenchido (dado cadastral, não muda comissão). Vem do cadastro do CNPJ na Receita via BrasilAPI.
        if (cepVazio) await preencherCep(c, link, cnpj, raw, obterAn, notas);
        if (aplicar && podeGravarVazio && planos.length) {
            const vivo = (await d.pipefyFetch(`query($id: ID!) { card(id: $id) { fields { value field { id } } } }`, { id: c.id })).card;   // cache pode estar defasado
            for (const p of planos) {
                if (vivo && String(campoDoCard(vivo, p.campo) || "").trim()) continue;
                await d.updateCardField(c.id, p.campo, p.para);
                await registrar(c, "campo", p.campo, null, p.para, "venda nova: " + p.origem);
                notas.push(`${p.rotulo} preenchido: ${p.para} (${p.origem}).`); feito(c, `preencheu ${p.rotulo} do card vendido: ${p.para} (${p.origem})`); if (p.lacuna) feitos.add(p.lacuna); r.corrigidos++;
            }
        } else if (!podeGravarVazio) for (const p of planos) feito(c, `PROPÕE ${p.rotulo} do card vendido: ${p.para} (${p.origem})`);
        else for (const p of planos) { feito(c, `preencheria ${p.rotulo} do card vendido: ${p.para} (${p.origem})`); if (p.lacuna) feitos.add(p.lacuna); }
        if (aplicar && notas.length) await d.createComment(c.id, "🤖 Auditor: " + notas.join(" "));
        // com "Sem PCI" (já preenchido ou aplicado) a classe de preço é opcional
        const basePos = planos.some(p => p.campo === "perfil_pci" && p.para === "Sem PCI" && feitos.has("PCI")) ? { ...base, pci: "Sem PCI" } : base;
        const falta = Pistas.lacunasDoVendido({ ...basePos, textos }).filter(l => !feitos.has(l.campo));
        if (falta.length) {
            for (const l of falta) r.porCampo[l.campo] = (r.porCampo[l.campo] || 0) + 1;
            // POR QUE NÃO PREENCHEU (André, 10/12/2026): cada campo que ficou vazio sai com o motivo, para a equipe saber o que fazer (ex.: TUBOARTE)
            const porque = porqueNaoPreencheu({ maquina: campoDoCard(raw, "m_quina_de_interesse"), acess, analise: an, pistas, motivoClasse });
            r.alertas.push({ card: c.id, titulo: c.titulo, link, tipo: "vendido_incompleto", motivo: `card vendido com campo obrigatório vazio: ${falta.map(l => l.campo + (l.sugestao ? ` (${l.sugestao})` : "") + (porque(l.campo) ? ` [não preenchi: ${porque(l.campo)}]` : "")).join("; ")}` });   // (10/12/2026) campo VAZIO é sempre gravado (podeGravarVazio), então não há mais "proposta só com aprovação" aqui
        }
    }
    for (const a of r.alertas) if (!a.responsavel && respPorCard.get(String(a.card))) a.responsavel = respPorCard.get(String(a.card));
    return r;
}

// Motivo, em linguagem simples, de o auditor não ter preenchido um campo obrigatório da venda. analise = resposta do Motor PCI (undefined = não consultado).
function porqueNaoPreencheu({ maquina, acess, analise, pistas, motivoClasse = null }) {
    const maq = String(maquina || "").replace(/[\[\]"]/g, "").trim();
    const doMotor = () => {
        if (acess) return "o item vendido é consumível/acessório, sem revenda/representante de máquina";
        if (analise === undefined) return "o Motor PCI não foi consultado nesta rodada";
        if (!analise) return "o Motor PCI não respondeu (tento de novo na próxima rodada)";
        const res = analise.resultado || {};
        if (analise.origem && analise.origem.origem && analise.origem.origem !== "boxer") return `o lead é de origem "${analise.origem.origem}"; o auditor só completa lead da Boxer`;
        if (res.estado !== "definido") return (!maq || /^outro$/i.test(maq))
            ? `Máquina de interesse ${maq ? '"Outro"' : "vazia"} e nenhum modelo escrito em Aplicação/Notas/Produtos/comentários: sem o produto o Motor PCI não define PCI, revenda nem representante (preencher a máquina vendida)`
            : `o Motor PCI não conseguiu definir o PCI${res.motivo ? ` (${String(res.motivo).slice(0, 120)})` : ""}`;
        if (res.confianca !== "alta") return `o Motor PCI ficou com confiança ${res.confianca || "baixa"}; o auditor só grava com confiança alta`;
        return "o nome indicado pelo Motor não existe nas opções do Pipefy";
    };
    return campo => {
        if (campo === "PCI" || campo === "Revenda" || campo === "Revenda/Loja" || campo === "Representante") return doMotor();
        if (campo === "Classe de preço") return motivoClasse || "a classe sai do preço da nota do ZEN, e este card ainda não tem nota ligada";
        if (campo === "CNPJ") return pistas && pistas.cnpjs && pistas.cnpjs.length > 1 ? "há mais de um CNPJ nas notas/comentários" : "nenhum CNPJ escrito nas notas/comentários";
        if (campo === "Valor total") return "o campo Produtos não tem uma única linha \"1x\" com o valor";
        if (campo === "Responsável") return "sem responsável no topo nem no formulário";
        return null;
    };
}

async function rodar({ modo = modoAtual(), deps = {} } = {}) {
    const sequelize = (deps.sequelize || require("../database").sequelize);
    const P = require("./pipefy.service");
    const d = {
        pipefyFetch: P.pipefyFetch, updateCardField: P.updateCardField, updateCardAssignees: P.updateCardAssignees, createComment: P.createComment, comentarios: id => P.getCardComments(id),
        motor: require("./motorPciDados.service"), blindagem: (cnpj, id) => require("./motorPciBlindagem.service").verificar(sequelize, cnpj, id), ...deps,
    };
    const res = { modo, aplicadas: [], simuladas: [], duvidas: [], erros: [], examinados: 0 };
    const aplicar = modo === "ligado";
    if (aplicar) await garantirTabela(sequelize);

    // cards do pipe (cache do Portal, já atualizado pela leitura do próprio auditor) e membros
    try { await require("./rd.leads.service").fetchAllDealsFromRD(); } catch (e) { /* segue com o que há no cache */ }
    const linhas = await sequelize.query(`SELECT card FROM bmax_pipefy_cache_cards WHERE pipe = :p`, { replacements: { p: PIPE_NOME }, type: QueryTypes.SELECT });
    const cards = linhas.map(r => (typeof r.card === "string" ? JSON.parse(r.card) : r.card));
    const membros = indexarMembros(((await d.pipefyFetch(`query($id: ID!) { pipe(id: $id) { members { user { id name email } } } }`, { id: PIPE_ID })).pipe.members || []).map(m => m.user));
    await require("./influenciadores").carregarInfluenciadores({ pipefyFetch: d.pipefyFetch });   // lista automática (opções do Pipefy - cadastro - pessoas da Boxer)
    if (!d.classeDaNota) {
        const CN = require("./classePrecoNota.service");
        d.classeDaNota = async (cardId, uf) => { const it = await CN.itensDoCard(sequelize, cardId); return it.length ? CN.classePelaNota(it, uf, await CN.carregarTabela()) : { classe: null, semNota: true, motivo: "o card não tem nota do ZEN ligada" }; };
        d.classeDoValor = async args => CN.classePeloValor({ ...args, tab: await CN.carregarTabela() });
    }
    let _ctxMotor = null;
    d.contextoMotor = async () => (_ctxMotor = _ctxMotor || await d.motor.carregarContexto());
    d.papeis = new Map();
    try {
        const rows = await sequelize.query(`SELECT DISTINCT ON (regexp_replace(n.cnpj, '\\D', '', 'g')) regexp_replace(n.cnpj, '\\D', '', 'g') AS cnpj, u.role, n.revenda, n."createdAt" AS em FROM "Negociacoes" n JOIN "Users" u ON u.id = n.user_id ORDER BY regexp_replace(n.cnpj, '\\D', '', 'g'), n."createdAt" DESC`, { type: QueryTypes.SELECT });
        d.papeis = new Map(rows.map(r => [r.cnpj, { papel: r.role, revenda: r.revenda, em: r.em }]));
    } catch (e) { /* sem o papel da negociação a origem cai em "boxer", e o motor ainda protege pela blindagem */ }

    let inseridas = new Set();
    if (aplicar) inseridas = new Set((await sequelize.query(`SELECT card_id FROM bmax_auditoria_correcoes WHERE tipo = 'etiqueta_add' AND depois = :e AND desfeito_em IS NULL`, { replacements: { e: ETIQUETA_INDUSTRIA.name }, type: QueryTypes.SELECT })).map(r => String(r.card_id)));
    else try { inseridas = new Set((await sequelize.query(`SELECT card_id FROM bmax_auditoria_correcoes WHERE tipo = 'etiqueta_add' AND depois = :e AND desfeito_em IS NULL`, { replacements: { e: ETIQUETA_INDUSTRIA.name }, type: QueryTypes.SELECT })).map(r => String(r.card_id))); } catch (e) { /* tabela ainda não existe */ }

    const registrar = async (c, tipo, campo, antes, depois, motivo) => {
        if (!aplicar) return;
        await sequelize.query(`INSERT INTO bmax_auditoria_correcoes (card_id, tipo, campo, antes, depois, motivo) VALUES (:c, :t, :campo, :a, :d, :m)`, { replacements: { c: c.id, t: tipo, campo, a: antes == null ? null : String(antes), d: depois == null ? null : String(depois), m: motivo }, type: QueryTypes.INSERT });
    };
    const feito = (c, texto, extra = {}) => (aplicar ? res.aplicadas : res.simuladas).push({ card: c.id, titulo: c.titulo, link: `https://app.pipefy.com/open-cards/${c.id}`, texto, ...extra });
    const duvida = (c, tipo, motivo) => res.duvidas.push({ card: c.id, titulo: c.titulo, link: `https://app.pipefy.com/open-cards/${c.id}`, tipo, motivo });

    let n = 0;
    for (let raw of cards) {
        let c = estadoDoCard(raw, membros);
        if (!FASES_ABERTAS.has(c.fase) && !(inseridas.has(c.id) && deveRemoverEtiquetaInserida(c, true))) continue;
        res.examinados++;
        if (n >= LIMITE_POR_RODADA) {
            // orçamento de ações no Pipefy (etiqueta/responsável/campo) esgotado nesta rodada —
            // mas a gravação em hub_leads_revenda é só Supabase, não consome essa cota. Sem isso,
            // um lead de revenda que caia depois da 40ª ação fica órfão PRA SEMPRE: a ordem dos
            // cards vem de um SELECT estável no cache, então ele nunca seria alcançado em rodada
            // nenhuma (achado em 04/12 com José Maria Nobre, Casa dos Parafusos e Oliveira Epis —
            // os 3 nunca apareceram nem em aplicadas/simuladas nem em dúvidas, em rodada alguma).
            if (c.interesse === "Revenda") {
                try { await require("./revendaLeads.service").rotearLeadRevenda(raw, c, d); }
                catch (e) { res.erros.push({ card: c.id, erro: "upsert hub_leads_revenda (orçamento do Pipefy esgotado): " + String(e.message || e).slice(0, 160) }); }
            }
            continue;
        }
        try {
            const comentarios = [];
            // 1) etiqueta: remover só a que o auditor pôs, se o card virou de outro funil
            if (deveRemoverEtiquetaInserida(c, inseridas.has(c.id))) {
                n++;
                if (aplicar) {
                    const vivo = (await d.pipefyFetch(`query($id: ID!) { card(id: $id) { labels { id name } } }`, { id: c.id })).card;
                    const ids = (vivo.labels || []).filter(l => String(l.id) !== ETIQUETA_INDUSTRIA.id).map(l => String(l.id));
                    await d.pipefyFetch(`mutation($id: ID!, $l: [ID]) { updateCard(input: { id: $id, label_ids: $l }) { card { id } } }`, { id: c.id, l: ids });
                    await sequelize.query(`UPDATE bmax_auditoria_correcoes SET desfeito_em = now() WHERE card_id = :c AND tipo = 'etiqueta_add' AND depois = :e AND desfeito_em IS NULL`, { replacements: { c: c.id, e: ETIQUETA_INDUSTRIA.name }, type: QueryTypes.UPDATE });
                    await d.createComment(c.id, `🤖 Auditor: tirei a etiqueta "${ETIQUETA_INDUSTRIA.name}" que eu mesmo tinha colocado, porque o card passou a ser de outro funil. As demais etiquetas ficaram como estavam.`);
                }
                feito(c, `removeria/removeu a etiqueta "${ETIQUETA_INDUSTRIA.name}" que ele próprio inseriu (card passou a ter outro funil)`);
                continue;
            }
            if (!FASES_ABERTAS.has(c.fase)) continue;

            // 2) etiqueta: acrescentar RD: Indústria (ou RD: Revenda, para quem quer ser revendedor)
            let pe = planejarEtiqueta(c);
            // card sem etiqueta e sem PCI: o Motor lê máquina de interesse + CNPJ/CEP; com confiança alta ele define o PCI e, com ele, a etiqueta da Indústria
            let pciViaMotor = false;
            if (pe.acao === "duvida" && !A.pciKey(c.pci) && !(c.etiquetas || []).length) {
                const an = await analisarSeguro(raw, d);
                const plano = planejarPci({ pciCard: c.pci, analise: an });
                if (plano) { pe = { acao: "adicionar", etiqueta: ETIQUETA_INDUSTRIA, motivo: `o Motor PCI classificou o card como ${plano.para} com confiança alta (máquina de interesse e localização pelo CNPJ/CEP)` }; pciViaMotor = true; }
            }
            if (pe.acao === "duvida") duvida(c, "etiqueta", pe.motivo);
            // c.interesse === "Revenda" cobre as rodadas seguintes à que acrescentou a etiqueta
            // "RD: Revenda" (ali pe.acao já volta "nada" porque a etiqueta está em OUTROS_FUNIS,
            // então sem isso o roteamento por representante só rodava na primeira vez que o
            // auditor via o card, e todo lead de revenda caía na lógica genérica depois — o
            // campo "representante" e o upsert em hub_leads_revenda nunca se repetiam)
            const revendaNova = c.interesse === "Revenda" || (pe.acao === "adicionar" && pe.etiqueta.name === ETIQUETA_REVENDA.name);
            if (pe.acao === "adicionar") {
                let gravou = !aplicar;   // em modo ligado só conta/relata se de fato gravou (o cache pode estar defasado e o card já ter a etiqueta)
                if (aplicar) {
                    const idEtq = pe.etiqueta.id || await idDaEtiqueta(d, pe.etiqueta.name);
                    const vivo = (await d.pipefyFetch(`query($id: ID!) { card(id: $id) { labels { id name } current_phase { name } } }`, { id: c.id })).card;
                    if (vivo && vivo.current_phase && FASES_ABERTAS.has(vivo.current_phase.name) && !(vivo.labels || []).some(l => String(l.id) === idEtq)) {
                        const ids = [...new Set([...(vivo.labels || []).map(l => String(l.id)), idEtq])];   // acrescenta, preservando as demais
                        await d.pipefyFetch(`mutation($id: ID!, $l: [ID]) { updateCard(input: { id: $id, label_ids: $l }) { card { id } } }`, { id: c.id, l: ids });
                        await registrar(c, "etiqueta_add", "etiqueta", null, pe.etiqueta.name, pe.motivo);
                        comentarios.push(`Etiqueta "${pe.etiqueta.name}" acrescentada (${pe.motivo}). As outras etiquetas não foram alteradas.`);
                        gravou = true;
                    }
                }
                if (gravou) { n++; feito(c, `${aplicar ? "acrescentou" : "acrescentaria"} a etiqueta "${pe.etiqueta.name}": ${pe.motivo}`); }
            }

            // 3) responsável nos DOIS campos, validando o PCI com o motor antes
            const consistente = c.header.length === 1 && c.form.length === 1 && c.header[0] === c.form[0];
            const ehPci12 = /^PCI12A?$/.test(A.pciKey(c.pci));
            const ehAndre = consistente && c.header[0] === EMAIL_ANDRE;
            // campos iguais e coerentes: nada a fazer (PCI 12/12A com outra pessoa é a única exceção: regra firme do projeto)
            const pciErrado = r => !!A.pciIncompativelComProduto({ pci: estadoDoCard(r, membros).pci, segmento: estadoDoCard(r, membros).segmento, maquina: campoDoCard(r, "m_quina_de_interesse") });   // PCI de outro produto: o Motor revalida
            // revendaNova sempre reavalia (nunca "ja esta consistente, pode pular"): o card pode
            // estar consistentemente com a pessoa ERRADA (ex.: Cristina travada de uma rodada
            // antiga, quando devia ser o representante externo do mapa IBGE) -- so quem decide
            // se esta certo e planejarResponsavel comparando com v.esperado, nao esse atalho.
            let precisaResp = pciErrado(raw) || pciViaMotor || (revendaNova ? true : !(consistente && !(ehPci12 && !ehAndre)));
            // card de revenda criado pelo Portal antes da correção dos campos: falta Segmento e/ou Estado
            // card que nasceu de uma Nova Negociação do Portal (últimos 60 dias) também deve estar completo, qualquer que seja o PCI
            const _neg = d.papeis.get(String(campoDoCard(raw, "cnpj")).replace(/\D/g, ""));
            const recente = !!(_neg && _neg.em && Date.now() - new Date(_neg.em) <= 60 * 86400000 && Math.abs(new Date(raw.created_at) - new Date(_neg.em)) <= 3 * 86400000);
            const ehDeRevenda = c.etiquetas.includes("RD: BMAX") || /^PCI1[3-6]$/.test(A.pciKey(c.pci)) || recente;
            let precisaCampos = (ehDeRevenda && (!c.segmento || !c.estado)) || !c.cep;
            // o cache do Portal pode estar defasado: antes de gravar, relê o card ao vivo e refaz a conta (evita regravar e comentar em dobro)
            if (aplicar && (precisaResp || precisaCampos)) {
                const vivo = (await d.pipefyFetch(`query($id: ID!) { card(id: $id) { id title created_at current_phase { name } labels { id name } assignees { id name email } fields { name value field { id } } } }`, { id: c.id })).card;
                if (vivo) {
                    raw = vivo; c = estadoDoCard(vivo, membros);
                    precisaResp = pciErrado(vivo) || pciViaMotor || (revendaNova ? true : !(c.header.length === 1 && c.form.length === 1 && c.header[0] === c.form[0] && !(/^PCI12A?$/.test(A.pciKey(c.pci)) && c.header[0] !== EMAIL_ANDRE)));
                    if (pciViaMotor && A.pciKey(c.pci)) pciViaMotor = false, precisaResp = revendaNova ? precisaResp : !(c.header.length === 1 && c.form.length === 1 && c.header[0] === c.form[0]);
                    precisaCampos = (ehDeRevenda && (!c.segmento || !c.estado)) || !c.cep;
                }
            }
            if (!precisaResp && !precisaCampos) { if (comentarios.length && aplicar) await d.createComment(c.id, "🤖 Auditor: " + comentarios.join(" ")); continue; }
            if (precisaResp) {
                const v = revendaNova
                    ? await require("./revendaLeads.service").rotearLeadRevenda(raw, c, d)
                    : await validarComMotor(raw, c, d);
                if (v.erro) { res.erros.push({ card: c.id, erro: "motor: " + v.erro }); }
                if (v.pciPlano) {
                    n++;
                    if (aplicar) { await d.updateCardField(c.id, "perfil_pci", v.pciPlano.para); await registrar(c, "pci", "perfil_pci", v.pciPlano.de, v.pciPlano.para, "motor PCI com confiança alta"); }
                    comentarios.push(`PCI corrigido de ${v.pciPlano.de || "(vazio)"} para ${v.pciPlano.para}: o Motor PCI classificou com confiança alta.`);
                    feito(c, `${aplicar ? "corrigiu" : "corrigiria"} o PCI de ${v.pciPlano.de || "(vazio)"} para ${v.pciPlano.para} (motor, confiança alta)`);
                }
                const pr = planejarResponsavel({ header: c.header, form: c.form, esperado: v.esperado });
                if (pr.acao === "duvida") duvida(c, "responsavel", pr.motivo + (v.motivoSemEsperado ? ` (${v.motivoSemEsperado})` : "") + (v.erro ? ` (motor indisponível: ${v.erro})` : ""));
                if (pr.acao === "definir" || pr.acao === "copiar") {
                    const membro = membros.get(pr.para);
                    if (!membro) { duvida(c, "responsavel", `${pr.para} não é membro do pipe`); }
                    else {
                        n++;
                        if (aplicar) {
                            await d.updateCardAssignees(c.id, [membro.id]);
                            await d.updateCardField(c.id, "respons_vel", [membro.id]);
                            await registrar(c, "responsavel", "cabecalho+formulario", `${c.header.join(",") || "(vazio)"} | ${c.form.join(",") || "(vazio)"}`, membro.email, pr.motivo);
                            comentarios.push(`Responsável gravado nos dois campos: ${membro.name} (${pr.motivo}).`);
                            // Lead de revenda com representante externo: grava o nome no campo "representante" do card
                            if (v.representantePipefy && !campoDoCard(raw, "representante").trim()) {
                                try { await d.updateCardField(c.id, "representante", v.representantePipefy); comentarios.push(`Representante definido: ${v.representantePipefy}.`); } catch {}
                            }
                        }
                        feito(c, `${aplicar ? "gravou" : "gravaria"} o responsável ${membro.name} nos dois campos: ${pr.motivo}`);
                    }
                }
            }

            // 4) Segmento e Estado que faltam em card de revenda (o Motor identifica o produto pela máquina e a UF pelo CNPJ/CEP)
            if (precisaCampos) {
                const analise = await analisarSeguro(raw, d);
                if (!analise) { res.erros.push({ card: c.id, erro: "motor indisponível para completar Segmento/Estado" }); }
                else {
                    if (!d._opcoes) { const r = await d.pipefyFetch(`query($id: ID!) { pipe(id: $id) { start_form_fields { id options } } }`, { id: PIPE_ID }); const f = id => ((r.pipe.start_form_fields.find(x => x.id === id) || {}).options) || []; d._opcoes = { segmento: f("segmento_de_produto"), estado: f("estado") }; }
                    let cepInfo = null;
                    let mc = !c.cep && /\bcep\D{0,3}(\d{5})\D?(\d{3})\b/i.exec(c.cidade || "");
                    // CEP escrito nas Notas, Aplicação, Histórico da conversa ou comentários: só vale se for único (dois CEPs = dúvida, não adivinha)
                    let cepTexto = null;
                    if (!c.cep && !mc) {
                        const ps = Pistas.extrairPistas([campoDoCard(raw, "notas"), campoDoCard(raw, "aplica_o"), campoDoCard(raw, "hist_rico_da_conversa"), Pistas.textoDosComentarios(await comentariosDe(c.id, d))]);
                        if (ps.ceps.length === 1) { cepTexto = ps.ceps[0]; mc = [null, cepTexto.slice(0, 5), cepTexto.slice(5)]; }
                        else if (ps.ceps.length > 1) duvida(c, "cep", `há ${ps.ceps.length} CEPs diferentes nas notas/comentários (${ps.ceps.join(", ")}); defina qual é o do cliente`);
                    }
                    if (mc) { try { d._cacheMotor = d._cacheMotor || { cache: { cep: new Map(), cnpj: new Map() } }; const ri = await d.motor.consultarCep(mc[1] + mc[2], d._cacheMotor); if (ri && ri.existe) cepInfo = { cidade: ri.cidade || ri.localidade || null }; } catch (e) { cepInfo = null; } }
                    const campos = planejarCampos({ c, analise, opcoes: d._opcoes, cepInfo, soCep: !ehDeRevenda, cepTexto });
                    for (const x of campos) {
                        n++;
                        if (aplicar) { await d.updateCardField(c.id, x.campo, x.para); await registrar(c, "campo", x.campo, x.de, x.para, "completado pelo Motor a partir da máquina/CNPJ"); comentarios.push(`${x.rotulo} preenchido: ${x.para} (${x.origem || "identificado pelo Motor a partir da máquina de interesse/CNPJ"}).`); }
                        feito(c, `${aplicar ? "preencheu" : "preencheria"} ${x.rotulo}: ${x.para}`);
                    }
                }
            }
            if (aplicar && comentarios.length) await d.createComment(c.id, "🤖 Auditor: " + comentarios.join(" "));
        } catch (e) {
            res.erros.push({ card: c.id, erro: String(e.message || e).slice(0, 200) });
            logger.warn({ message: "Auditor: correção falhou em um card", cardId: c.id, error: e.message });
        }
    }
    // 5) Cards VENDIDOS a partir de 03/12/2026: corrige o que tem certeza e alerta o resto. O legado não é tocado.
    try { res.acessoriosAbertos = await verificarAcessoriosAbertos(cards, d, { aplicar, registrar, feito }); }
    catch (e) { res.erros.push({ card: "-", erro: "consumível em PCI de máquina (abertos): " + String(e.message || e).slice(0, 160) }); }
    try { res.revendaRep = await verificarRevendaRepAbertos(cards, d, { aplicar, registrar, feito, duvida }); }
    catch (e) { res.erros.push({ card: "-", erro: "coerência revenda/representante dos abertos: " + String(e.message || e).slice(0, 160) }); }
    try { res.vendidos = await verificarVendidos(cards, d, { aplicar, registrar, feito }); for (const x of res.vendidos.alertas) res.duvidas.push(x); }
    catch (e) { res.erros.push({ card: "-", erro: "conferência dos vendidos: " + String(e.message || e).slice(0, 160) }); }

    // 6) Nova Negociação dos últimos 60 dias sem card no CRM: nada a completar sozinho, então avisa
    try {
        const nomeNorm = t => semAcento(String(t || "")).replace(/[^a-z0-9]/g, "");
        const doCard = new Set(cards.map(r => String(campoDoCard(r, "cnpj")).replace(/\D/g, "")).filter(Boolean));
        const nomesCard = new Set(cards.map(r => nomeNorm(r.title)).filter(Boolean));   // card migrado sem CNPJ preenchido: casa pelo nome
        const negs = await sequelize.query(`SELECT regexp_replace(n.cnpj, '\D', '', 'g') AS cnpj, n.nome, n.revenda, n."createdAt" AS em FROM "Negociacoes" n WHERE n."createdAt" >= now() - interval '60 days' AND COALESCE(n.status, 'Ativa') = 'Ativa' ORDER BY n."createdAt" DESC`, { type: QueryTypes.SELECT });
        const vistos = new Set();
        for (const g of negs) {
            if (!g.cnpj || vistos.has(g.cnpj) || doCard.has(g.cnpj) || nomesCard.has(nomeNorm(g.nome))) continue;
            vistos.add(g.cnpj);
            res.duvidas.push({ card: g.cnpj, titulo: g.nome, link: "", tipo: "negociacao_sem_card", motivo: `a Nova Negociação de ${g.nome} (CNPJ ${g.cnpj}${g.revenda ? ", revenda " + g.revenda : ""}, ${new Date(g.em).toLocaleDateString("pt-BR")}) não tem card no CRM` });
        }
    } catch (e) { res.erros.push({ card: "-", erro: "conferência negociação x card: " + String(e.message || e).slice(0, 160) }); }
    // responsável de cada dúvida lido do próprio card (topo ou formulário): o card de consumível/RD: BMAX não está na lista do Portal e saía "sem responsável"
    const respDoRaw = new Map(cards.map(raw => [String(raw.id), (((raw.assignees || [])[0] || {}).name || campoDoCard(raw, "respons_vel")).replace(/^\[\s*"?|"?\s*\]$/g, "").trim()]));
    for (const x of res.duvidas) if (!x.responsavel && respDoRaw.get(String(x.card))) x.responsavel = respDoRaw.get(String(x.card));
    res.limitado = n >= LIMITE_POR_RODADA;
    return res;
}

module.exports = {
    planejarRevendaRep, verificarAcessoriosAbertos, rodizioInicio, girar, porqueNaoPreencheu, maquinaDosTextos,
    rodar, responsavelDosComentarios, caminhoDosComentarios, planejarCampos, ETIQUETA_REVENDA, modoAtual, planejarEtiqueta, planejarPci, planejarResponsavel, deveRemoverEtiquetaInserida, nomesDoCampoResponsavel, indexarMembros, estadoDoCard,
    ETIQUETA_INDUSTRIA, FASES_ABERTAS, dentroDaJanelaPortal, LIMITE_POR_RODADA, verificarVendidos, ehFaseVendida, valorDosProdutos,
};
