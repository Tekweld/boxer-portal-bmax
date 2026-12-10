// ANEXOS FIXOS DO E-MAIL DO AUDITOR (André, 09/12/2026): toda vez que o auditor manda o e-mail, vão junto duas planilhas que o André repassa à equipe:
//   1) Cards que não bateram com a NF do ZEN (valor diferente, produto diferente, sem nota, sem CNPJ válido): TODOS os que estão em aberto, não só os novos;
//   2) Leads (fases Lead e Em contato) sem CNPJ válido: vazio, incompleto ou com dígito verificador errado.
// A lista 1 vem da tabela de achados (bmax_auditoria_achados, resolvido_em IS NULL), não da rodada: assim ela está completa mesmo numa rodada que não rodou a conferência com o ZEN.
// Planilha sem nenhum caso sai com a linha "Nenhum caso em aberto", para o André ver que está zerado e não achar que o anexo faltou.

const CHECAGENS_NF = ["venda_valor_zen", "venda_produto_zen", "venda_sem_nota_zen", "venda_sem_cnpj_zen", "venda_mes_zen", "venda_cnpj_grupo", "venda_brinde_no_card"];
const TIPO_NF = { venda_valor_zen: "Valor diferente", venda_mes_zen: "Nota de outro mês", venda_cnpj_grupo: "CNPJ da própria empresa", venda_brinde_no_card: "Card inclui brinde", venda_produto_zen: "Produto diferente", venda_sem_nota_zen: "Sem nota no ZEN", venda_sem_cnpj_zen: "Sem CNPJ válido no card" };
const ORDEM_NF = Object.fromEntries(CHECAGENS_NF.map((c, i) => [c, i]));

const brl = n => (n == null || n === "" || isNaN(Number(n)) ? "" : Number(n).toLocaleString("pt-BR", { style: "currency", currency: "BRL" }));
const diasDesde = (d, agora) => (d ? Math.max(0, Math.floor((agora.getTime() - new Date(d).getTime()) / 86400000)) : 0);

// Achados abertos da conferência com o ZEN -> linhas da planilha
async function carregarNfAbertos(sequelize, { agora = new Date() } = {}) {
    const { QueryTypes } = require("sequelize");
    const rows = await sequelize.query(
        `SELECT chave, checagem, titulo, detalhe, link, acao_sugerida, primeira_vez FROM bmax_auditoria_achados WHERE resolvido_em IS NULL AND checagem IN (:checagens)`,
        { replacements: { checagens: CHECAGENS_NF }, type: QueryTypes.SELECT });
    return linhasNf(rows, { agora });
}

function linhasNf(rows, { agora = new Date() } = {}) {
    const out = rows.map(a => {
        const d = typeof a.detalhe === "string" ? JSON.parse(a.detalhe) : (a.detalhe || {});
        return {
            tipo: TIPO_NF[a.checagem] || a.checagem, ordem: ORDEM_NF[a.checagem] ?? 9, cliente: d.nome || "", cnpj: d.cnpj || "", valorCard: d.valorCard ?? null, fechadoEm: d.fechadoEm || "",
            nota: d.nota || d.pista || "", notaData: d.notaData || "", valorNota: d.notaTotal ?? null, diferenca: d.diferenca ?? null, pct: d.pct != null ? Number((d.pct * 100).toFixed(1)) : null,
            produtoCard: d.maquinaCard || "", produtoNota: Array.isArray(d.itens) ? d.itens.filter(Boolean).slice(0, 4).join("; ") : "", revenda: d.revenda || "", responsavel: d.responsavel || "",
            dias: diasDesde(a.primeira_vez, agora), acao: a.acao_sugerida || "", link: a.link || "",
        };
    });
    return out.sort((x, y) => (x.ordem - y.ordem) || (Number(y.valorCard || 0) - Number(x.valorCard || 0)));
}

function contagemNf(linhas) {
    const por = {};
    for (const l of linhas) por[l.tipo] = (por[l.tipo] || 0) + 1;
    return por;
}

async function montar(nomeAba, colunas, linhas, { rodape = "", vazio = "Nenhum caso em aberto." } = {}) {
    const ExcelJS = require("exceljs");
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(nomeAba);
    ws.columns = colunas.map(([header, key, width]) => ({ header, key, width }));
    for (const l of linhas) {
        const row = ws.addRow(l);
        if (l.link) row.getCell("link").value = { text: "abrir card", hyperlink: l.link };
        row.alignment = { vertical: "top", wrapText: true };
    }
    if (!linhas.length) ws.addRow({ [colunas[0][1]]: vazio });
    ws.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
    ws.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1D327B" } };
    ws.views = [{ state: "frozen", ySplit: 1 }];
    if (linhas.length) ws.autoFilter = { from: "A1", to: ws.getRow(1).getCell(colunas.length).address };
    if (rodape) { ws.addRow({}); ws.addRow({ [colunas[0][1]]: rodape }); }
    return Buffer.from(await wb.xlsx.writeBuffer());
}

function gerarPlanilhaNf(linhas, { geradoEm = new Date() } = {}) {
    const colunas = [["Tipo", "tipo", 22], ["Cliente", "cliente", 36], ["CNPJ", "cnpj", 19], ["Valor do card", "valorCard", 15], ["Fechado em", "fechadoEm", 12], ["Nota (ZEN)", "nota", 11], ["Data da nota", "notaData", 12],
        ["Valor da nota", "valorNota", 15], ["Diferença", "diferenca", 13], ["Diferença %", "pct", 11], ["Produto no card", "produtoCard", 28], ["Produto na nota", "produtoNota", 40], ["Revenda", "revenda", 20],
        ["Responsável", "responsavel", 20], ["Dias em aberto", "dias", 10], ["O que fazer", "acao", 60], ["Abrir no Pipefy", "link", 16]];
    const quando = new Date(geradoEm).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
    return montar("Cards x NF (ZEN)", colunas, linhas, { vazio: "Nenhum card em aberto que não bate com a NF do ZEN.", rodape: `Gerado em ${quando} · Auditor diário do Portal BMAX · todos os casos em aberto da conferência Pipefy x ZEN. O auditor só avisa, não altera nada.` });
}

function gerarPlanilhaSemCnpj(lista, { geradoEm = new Date() } = {}) {
    const colunas = [["Card", "titulo", 40], ["Problema", "problema", 32], ["CNPJ digitado", "cnpj", 22], ["Dias no CRM", "dias", 11], ["Responsável", "responsavel", 22], ["Contato", "contato", 44], ["Origem", "origem", 30], ["Etiquetas", "etiquetas", 30], ["Abrir no Pipefy", "link", 16]];
    const quando = new Date(geradoEm).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
    return montar("Leads sem CNPJ válido", colunas, lista, { vazio: "Nenhum lead sem CNPJ válido.", rodape: `Gerado em ${quando} · cards nas fases Lead e Em contato · ação manual da equipe de cadastro.` });
}

module.exports = { CHECAGENS_NF, linhasNf, carregarNfAbertos, contagemNf, gerarPlanilhaNf, gerarPlanilhaSemCnpj, brl };
