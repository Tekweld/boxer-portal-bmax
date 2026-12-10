// RELATÓRIO DO AUDITOR POR RESPONSÁVEL (30/11/2026). Pedido do André: o e-mail do auditor sai enquanto houver caso aberto, destaca os NOVOS, mostra há quantos dias cada
// pendência está aberta, NÃO reporta o que foi resolvido e indica o RESPONSÁVEL por cada card que precisa de ação, com link do Pipefy e uma planilha para repassar a cada pessoa.
// Aqui só se organiza o que o auditor já achou. Nada é corrigido e nada é calculado de negócio.

const GESTAO = "Gestão (André)";
const SEM_RESPONSAVEL = "(sem responsável no card)";
// Achados que não são de um card de venda: quem age é a gestão (André).
const TEMAS_GESTAO = new Set(["rep_sem_cadastro", "saldo_vs_razao", "creditos_anormais", "auditor_checagem_falhou", "auditor_rodada_perdida", "robo_sem_sucesso", "robo_ultima_falhou",
    "cheque_usado_sem_baixa", "cheque_codigo_desconhecido", "pcix_resumo", "credito_fora_escopo", "cnpj_proprio"]);

const linkPipefy = id => (/^\d+$/.test(String(id)) ? `https://app.pipefy.com/open-cards/${id}` : null);
const limpar = s => String(s == null ? "" : s).trim();
const semNinguem = s => { const t = limpar(s); return !t || /^\(ninguém\)$/i.test(t) ? "" : t; };
// o título de vários achados já termina com " · responsável: Fulano"; no relatório o responsável vai em campo próprio
const semSufixoResp = t => String(t || "").replace(/\s·\sresponsável:\s.*$/i, "");

// Responsável pela ação: a gestão para achados fora de card; senão o responsável do card (no próprio achado ou no Pipefy).
function resolverResponsavel(achado, cardsPorId = new Map()) {
    if (TEMAS_GESTAO.has(achado.checagem)) return GESTAO;
    const d = achado.detalhe || {};
    const doAchado = semNinguem(d.responsavel);
    if (doAchado) return doAchado;
    const card = d.card != null ? cardsPorId.get(String(d.card)) : null;
    return semNinguem(card && card.responsavel) || SEM_RESPONSAVEL;
}

// Grava o responsável dentro do detalhe (assim a tela e a planilha sob demanda funcionam só com o banco). Não mexe nos achados agrupados (PCI12a por revenda):
// o responsável de cada card já está em detalhe.cards.
function enriquecerResponsavel(achados, cardsPorId = new Map()) {
    for (const a of achados) {
        if (a.detalhe && Array.isArray(a.detalhe.cards)) continue;
        a.detalhe = { ...(a.detalhe || {}), responsavel: resolverResponsavel(a, cardsPorId) };
    }
    return achados;
}

const diasEntre = (de, ate) => Math.max(0, Math.floor((ate.getTime() - new Date(de).getTime()) / 86400000));

// Linhas de ação (uma por card/caso). achados: [{ chave, checagem, severidade, titulo, detalhe, link, acao|acao_sugerida, primeira_vez? }]
// novos: Set de chaves novas na rodada. primeiraVez: Map chave -> data. temas: Map checagem -> título do tema.
function linhasDeAcao(achados, { novos = new Set(), primeiraVez = new Map(), temas = new Map(), agora = new Date(), cardsPorId = new Map() } = {}) {
    const linhas = [];
    for (const a of achados) {
        const d = a.detalhe || {};
        const desde = primeiraVez.get(a.chave) || a.primeira_vez || null;
        const base = {
            chave: a.chave, novo: novos.has(a.chave), dias: desde ? diasEntre(desde, agora) : 0, severidade: a.severidade || "media", tema: a.checagem,
            temaTitulo: temas.get(a.checagem) || a.checagem, acao: a.acao || a.acao_sugerida || "",
        };
        if (Array.isArray(d.cards)) {   // PCI12a sem resposta: um achado por revenda, com vários cards
            for (const c of d.cards) {
                linhas.push({ ...base, dias: Math.max(base.dias, Number(c.dias) || 0), responsavel: semNinguem(c.responsavel) || SEM_RESPONSAVEL, cliente: c.nome || "", revenda: d.revenda || "", representante: c.representante || "",
                    o_que: `PCI12a sem resposta da revenda há ${c.dias} dias`, link: linkPipefy(c.id) || a.link || "" });
            }
            continue;
        }
        const cardsAfetados = d.card != null ? cardsPorId.get(String(d.card)) : null;
        linhas.push({ ...base, responsavel: resolverResponsavel(a, cardsPorId), cliente: d.nome || (cardsAfetados && cardsAfetados.nome) || "", revenda: d.revenda || (cardsAfetados && cardsAfetados.revenda) || "",
            representante: d.representante || (cardsAfetados && cardsAfetados.representante) || "", o_que: semSufixoResp(a.titulo), link: a.link || (d.card != null ? linkPipefy(d.card) : "") || "" });
    }
    const peso = { alta: 0, media: 1, baixa: 2 };
    return linhas.sort((x, y) => (y.novo - x.novo) || ((peso[x.severidade] ?? 3) - (peso[y.severidade] ?? 3)) || (y.dias - x.dias));
}

function resumoPorResponsavel(linhas) {
    const m = new Map();
    for (const l of linhas) {
        const r = m.get(l.responsavel) || { responsavel: l.responsavel, total: 0, novos: 0, altas: 0, maisAntigoDias: 0 };
        r.total++; if (l.novo) r.novos++; if (l.severidade === "alta") r.altas++; r.maisAntigoDias = Math.max(r.maisAntigoDias, l.dias);
        m.set(l.responsavel, r);
    }
    return [...m.values()].sort((a, b) => (b.novos - a.novos) || (b.altas - a.altas) || (b.total - a.total));
}

const nomeAba = (nome, usados) => {
    let base = String(nome).replace(/[\\/?*[\]:]/g, " ").replace(/\s+/g, " ").trim().slice(0, 28) || "Sem nome", n = base, i = 2;
    while (usados.has(n.toLowerCase())) n = `${base.slice(0, 25)} ${i++}`;
    usados.add(n.toLowerCase());
    return n;
};

// Planilha: Resumo + Todas as ações + uma aba por responsável (ou só as linhas de um responsável, para repassar a ele).
async function gerarPlanilha(linhas, { geradoEm = new Date(), apenasResponsavel = null } = {}) {
    const ExcelJS = require("exceljs");
    const wb = new ExcelJS.Workbook();
    const dados = apenasResponsavel ? linhas.filter(l => l.responsavel === apenasResponsavel) : linhas;
    const colunas = [["Novo", "novo", 7], ["Dias em aberto", "dias", 9], ["Gravidade", "severidade", 11], ["Tema", "temaTitulo", 34], ["Cliente / card", "cliente", 36], ["Revenda", "revenda", 18], ["Representante", "representante", 18],
        ["O que está errado", "o_que", 70], ["O que fazer", "acao", 60], ["Abrir no Pipefy", "link", 16]];
    const topo = { bold: true, color: { argb: "FFFFFFFF" } }, fundo = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1D327B" } };
    const aba = (nome, lista, comResponsavel) => {
        const ws = wb.addWorksheet(nome);
        const cols = comResponsavel ? [["Responsável", "responsavel", 22], ...colunas] : colunas;
        ws.columns = cols.map(([header, key, width]) => ({ header, key, width }));
        for (const l of lista) {
            const row = ws.addRow({ ...l, novo: l.novo ? "NOVO" : "", severidade: l.severidade });
            if (l.link) row.getCell("link").value = { text: "abrir card", hyperlink: l.link };
            if (l.novo) row.eachCell(c => { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF3C4" } }; });
            row.alignment = { vertical: "top", wrapText: true };
        }
        ws.getRow(1).font = topo; ws.getRow(1).fill = fundo; ws.views = [{ state: "frozen", ySplit: 1 }];
        if (lista.length) ws.autoFilter = { from: "A1", to: ws.getRow(1).getCell(cols.length).address };
        return ws;
    };
    const usados = new Set(["resumo", "todas as ações"]);
    const rs = wb.addWorksheet("Resumo");
    rs.columns = [{ header: "Responsável", key: "responsavel", width: 30 }, { header: "Ações em aberto", key: "total", width: 16 }, { header: "Novas", key: "novos", width: 9 }, { header: "Gravidade alta", key: "altas", width: 15 }, { header: "Mais antiga (dias)", key: "maisAntigoDias", width: 18 }];
    resumoPorResponsavel(dados).forEach(r => rs.addRow(r));
    rs.getRow(1).font = topo; rs.getRow(1).fill = fundo;
    rs.addRow({}); rs.addRow({ responsavel: `Gerado em ${new Date(geradoEm).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })} · Auditor diário do Portal BMAX. O auditor corrige sozinho o que tem certeza; aqui só estão os casos de dúvida ou que ele não consegue resolver.` });
    if (apenasResponsavel) { aba("Minhas ações", dados, false); }
    else {
        aba("Todas as ações", dados, true);
        for (const r of resumoPorResponsavel(dados)) aba(nomeAba(r.responsavel, usados), dados.filter(l => l.responsavel === r.responsavel), false);
    }
    return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = { GESTAO, SEM_RESPONSAVEL, TEMAS_GESTAO, resolverResponsavel, enriquecerResponsavel, linhasDeAcao, resumoPorResponsavel, gerarPlanilha, semSufixoResp, linkPipefy };
