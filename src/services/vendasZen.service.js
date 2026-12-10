// AUDITORIA DAS VENDAS DO CRM x ZEN (Fase A, 27/11/2026). SOMENTE LEITURA e SÓ AVISA: nada é gravado no Pipefy nem no ZEN.
// Desenho: Documentação/Desenho_Auditoria_Vendas_CRM_x_ZEN_26-11-2026.md. Regra do André: card vendido = nota fiscal no ZEN (valor do card =
// total da NF, sem frete, só impostos). Divergência de até 4% vira "valor sugerido" (candidata ao ajuste automático da Fase B); acima disso
// é alerta. A conferência de produto fica para uma próxima fase.

const TOLERANCIA_PCT = 0.04;        // até 4% (e acima de 1%): o alerta traz o valor sugerido
const LIMITE_PCT = 0.01;            // André 27/11/2026: diferença de valor maior que 1% já é erro; até 1% é aceita
const DIAS_ESPERA_SEM_NOTA = 3;     // a nota pode sair alguns dias depois do card concluir: só alerta "sem nota" depois disso
const JANELA_ANTES = 60, JANELA_DEPOIS = 90;

const so = s => String(s || "").replace(/\D/g, "");
const dia = s => String(s || "").slice(0, 10);
const addDias = (d, n) => new Date(new Date(d).getTime() + n * 86400000).toISOString().slice(0, 10);
const difDias = (a, b) => Math.round((new Date(a) - new Date(b)) / 86400000);

// Card de teste não entra em nada.
const ehTeste = c => /teste/i.test(c && c.nome || "");

// Avalia UM card contra as notas do CNPJ dele. card: { valor, criadoEm, fechadoEm }; nfs: [{ numero, data, total }] (sem canceladas).
// Devolve { estado: "ok"|"ok_soma"|"valor_diverge"|"sem_nota", nota, soma, diff, pct, sugerido, usadas }.
// preferida (opcional): a nota que a distribuição por CNPJ (avaliarVendas) reservou para este card; ela vale antes das outras.
function avaliarVenda(card, nfs, preferida = null) {
    const valor = Number(card.valor) || 0;
    const criado = dia(card.criadoEm) || "0000-00-00", fechado = dia(card.fechadoEm) || criado;
    const cand = nfs.filter(n => n.data >= addDias(criado, -JANELA_ANTES) && n.data <= addDias(fechado, JANELA_DEPOIS));
    if (!cand.length) return { estado: "sem_nota" };
    const tol = Math.max(0.05, valor * LIMITE_PCT);
    if (preferida && cand.includes(preferida) && Math.abs(preferida.total - valor) <= tol) return { estado: "ok", nota: preferida.numero, usadas: [preferida] };
    // 1) uma nota de valor igual (até 1% de diferença) (a mais perto do fechamento)
    const iguais = cand.filter(n => Math.abs(n.total - valor) <= tol).sort((a, b) => Math.abs(difDias(a.data, fechado)) - Math.abs(difDias(b.data, fechado)));
    if (iguais.length) return { estado: "ok", nota: iguais[0].numero, usadas: [iguais[0]] };
    // 2) pedido faturado em várias notas: soma de 2 a 6 notas com o valor do card
    const livres = cand.slice(0, 14);
    let melhor = null;
    for (let m = 1; m < (1 << livres.length); m++) {
        const sub = livres.filter((_, i) => m & (1 << i));
        if (sub.length < 2 || sub.length > 6) continue;
        const soma = sub.reduce((s, n) => s + n.total, 0);
        if (Math.abs(soma - valor) > tol) continue;
        if (!melhor || sub.length < melhor.sub.length) melhor = { sub, soma };
    }
    if (melhor) return { estado: "ok_soma", nota: melhor.sub.map(n => n.numero).join(" + "), soma: melhor.soma, usadas: melhor.sub };
    // 3) a nota reservada para o card pela data (vários cards do mesmo CNPJ) ou, sem ela, a mais próxima do valor do card
    const prox = preferida && cand.includes(preferida) ? preferida : cand.slice().sort((a, b) => Math.abs(a.total - valor) - Math.abs(b.total - valor))[0];
    const diff = prox.total - valor, pct = valor ? Math.abs(diff) / valor : 1;
    return { estado: "valor_diverge", nota: prox.numero, nid: prox.id, notaData: prox.data, notaTotal: prox.total, diff, pct, sugerido: pct <= TOLERANCIA_PCT ? prox.total : null, usadas: [prox] };
}

// DISTRIBUIÇÃO DAS NOTAS ENTRE CARDS DO MESMO CNPJ (André, 10/12/2026, caso MACOL): antes cada card escolhia por VALOR, em ordem de fechamento, e o
// card de maio (R$ 9.775,36) pegou a nota de junho de mesmo valor, deixando para o card de junho a nota de maio (falso "valor diverge"). Agora as notas
// são distribuídas de uma vez, pelo menor custo total: custo = dias entre a nota e o fechamento do card + 30 se o valor não bate (até 1%) + a diferença
// em % do valor. Card sem nota custa 60. Assim a data manda quando os valores não decidem, e o valor manda quando as datas são parecidas.
const CUSTO_SEM_NOTA = 60, PENALIDADE_VALOR = 30;
function custoPar(c, n) {
    const valor = Number(c.valor) || 0;
    const criado = dia(c.criadoEm) || "0000-00-00", fechado = dia(c.fechadoEm) || criado;
    if (n.data < addDias(criado, -JANELA_ANTES) || n.data > addDias(fechado, JANELA_DEPOIS)) return null;
    const pct = valor ? Math.abs(n.total - valor) / valor : 1;
    const bate = Math.abs(n.total - valor) <= Math.max(0.05, valor * LIMITE_PCT);
    return Math.abs(difDias(n.data, fechado)) + (bate ? 0 : PENALIDADE_VALOR + Math.min(pct, 1) * 100);
}
// -> Map card.id -> nota reservada (ou null). Exata para até 8 cards e 12 notas; acima disso devolve null (cai na regra antiga, card a card).
function distribuirNotas(cards, nfs) {
    if (cards.length < 2 || cards.length > 8 || nfs.length > 12) return null;
    const custos = cards.map(c => nfs.map(n => custoPar(c, n)));
    let melhor = { custo: Infinity, esc: null };
    const esc = new Array(cards.length).fill(-1), usada = new Array(nfs.length).fill(false);
    (function dfs(i, acum) {
        if (acum >= melhor.custo) return;
        if (i === cards.length) { melhor = { custo: acum, esc: esc.slice() }; return; }
        for (let j = 0; j < nfs.length; j++) {
            const k = custos[i][j];
            if (usada[j] || k == null) continue;
            usada[j] = true; esc[i] = j; dfs(i + 1, acum + k); usada[j] = false; esc[i] = -1;
        }
        dfs(i + 1, acum + CUSTO_SEM_NOTA);
    })(0, 0);
    return new Map(cards.map((c, i) => [c.id, melhor.esc[i] >= 0 ? nfs[melhor.esc[i]] : null]));
}

// Avalia vários cards, uma nota para um card só (cards do mesmo CNPJ não disputam a mesma nota). Retorna Map card.id -> resultado.
function avaliarVendas(cards, nfsPorCnpj) {
    const out = new Map(), usadas = new Set();
    const porCnpj = new Map();
    for (const c of cards) { const k = so(c.cnpj); if (!porCnpj.has(k)) porCnpj.set(k, []); porCnpj.get(k).push(c); }
    for (const [cnpj, lista] of porCnpj) {
        const todas = nfsPorCnpj.get(cnpj) || [];
        const reserva = distribuirNotas(lista, todas);
        const reservadas = new Set(reserva ? [...reserva.values()].filter(Boolean) : []);
        // quem fechou antes escolhe primeiro
        for (const c of lista.slice().sort((a, b) => dia(a.fechadoEm).localeCompare(dia(b.fechadoEm)))) {
            const minha = reserva ? reserva.get(c.id) : null;
            // com a distribuição: o card vê a nota dele e as que ninguém reservou (para soma de notas); nunca a nota reservada para outro card
            const livres = todas.filter(n => !usadas.has(cnpj + ":" + n.numero) && (!reserva || n === minha || !reservadas.has(n)));
            const r = avaliarVenda(c, livres, minha);
            if (r.estado === "ok" || r.estado === "ok_soma" || (r.estado === "valor_diverge" && (r.sugerido != null || reserva))) (r.usadas || []).forEach(n => usadas.add(cnpj + ":" + n.numero));
            out.set(c.id, r);
        }
    }
    return out;
}

// ─── Produto: o que o card diz (máquina de interesse) x o que a nota vendeu (descrição dos itens + modelo na Tabela de Preços BMax) ───
const { compactar } = require("./escopoBmax.service");
const FAMILIAS = [["laser", /laser|lq\d/], ["hardmig", /hardmig|hard\d/], ["duramax", /duramax|dura\d/], ["tigon", /tigon/], ["alutig", /alutig/], ["alumig", /alumig|alud|m500/], ["q25", /q25/], ["hardcut", /hardcut/],
    ["robo", /robo|robot|rm\d|b500|posicionador|troly|cabecote|chiller|rtb/], ["migflex", /migflex/], ["optiarc", /optiarc/], ["flama", /flama/]];
const familias = txt => { const t = compactar(txt); return new Set(FAMILIAS.filter(([, re]) => re.test(t)).map(([f]) => f)); };
const tokens = s => new Set(String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length >= 3));
// itens: [{ codigo, descricao }]; tabela: Map codigo -> modelo. Devolve { ok, motivo } (ok=null: não dá para julgar, ex.: card sem máquina).
function produtoCompativel(maquina, segmento, itens, tabela) {
    if (!String(maquina || "").trim() || !itens.length) return { ok: null };
    const textoNota = itens.map(i => i.descricao + " " + (i.modelo || "") + " " + ((tabela && tabela.get(i.codigo)) || "")).join(" ");
    const fc = familias(maquina), fn = familias(textoNota);
    if (fc.size) return [...fc].some(f => fn.has(f)) ? { ok: true } : { ok: false, familiasCard: [...fc], familiasNota: [...fn] };
    const tc = tokens(maquina + " " + segmento), tn = tokens(textoNota);
    return [...tc].some(t => tn.has(t)) || compactar(textoNota).includes(compactar(maquina).slice(0, 6)) ? { ok: true } : { ok: false, familiasCard: [], familiasNota: [...fn] };
}

module.exports = { distribuirNotas, produtoCompativel, LIMITE_PCT, avaliarVenda, avaliarVendas, ehTeste, TOLERANCIA_PCT, DIAS_ESPERA_SEM_NOTA };
