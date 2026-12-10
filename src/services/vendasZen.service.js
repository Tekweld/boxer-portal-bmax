// AUDITORIA DAS VENDAS DO CRM x ZEN (Fase A, 27/11/2026). SOMENTE LEITURA e SÓ AVISA: nada é gravado no Pipefy nem no ZEN.
// Desenho: Documentação/Desenho_Auditoria_Vendas_CRM_x_ZEN_26-11-2026.md. Regra do André: card vendido = nota fiscal no ZEN (valor do card =
// total da NF, sem frete, só impostos). Divergência de até 4% vira "valor sugerido" (candidata ao ajuste automático da Fase B); acima disso
// é alerta. A conferência de produto fica para uma próxima fase.

// REGRA OBRIGATÓRIA DO VÍNCULO CARD x NOTA (André, 10/12/2026, depois do caso MACOL): a nota só é ligada ao card se bater nos TRÊS critérios:
//   1) mesmo CNPJ; 2) data aproximada: emitida até 30 dias antes ou depois da data de fechamento do card; 3) valor igual, com margem de até 1%
//      (também vale a soma de 2 a 6 notas). Acima de 1% NÃO liga: o aviso mostra a nota mais parecida só como pista.
// E avisa quando a nota ligada é de OUTRO MÊS que o fechamento do card (o mês influi no cálculo da comissão).
const LIMITE_PCT = 0.01;            // diferença de valor aceita
const TOLERANCIA_PCT = LIMITE_PCT;  // (compatibilidade) não existe mais faixa de "valor sugerido" entre 1% e 4%
const DIAS_ESPERA_SEM_NOTA = 3;     // a nota pode sair alguns dias depois do card concluir: só alerta "sem nota" depois disso
const JANELA_DIAS = 30;
// Medição de 10/12/2026 nos 108 vínculos certos: mediana 0 dia, 90% entre −14 e +4 dias, só 2 fora de ±30 (um com data de fechamento errada no card).

const so = s => String(s || "").replace(/\D/g, "");
const dia = s => String(s || "").slice(0, 10);
const addDias = (d, n) => new Date(new Date(d).getTime() + n * 86400000).toISOString().slice(0, 10);
const difDias = (a, b) => Math.round((new Date(a) - new Date(b)) / 86400000);

// SÓ NOTA DE VENDA (André, 10/12/2026, casos Viviane e Jjcorp): remessa de demonstração, saída de brinde etc. não são venda e não podem ser
// ligadas a card. Vale "Venda..." (inclui "Venda não contribuinte") e "Remessa venda futura" (entrega de venda faturada antes). Sem a operação: aceita.
// BRINDE (André, 10/12/2026): nota de brinde NUNCA é ligada nem somada (não há comissão sobre brinde). Ela só é lida para avisar quando o valor do
// card inclui um brinde (caso Rosman: card R$ 40.359 = venda R$ 40.120 + brinde R$ 239 -> o card deve ficar com R$ 40.120).
const opDe = n => String((n && n.cab && n.cab.operacao_fiscal) || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
const ehBrinde = n => /brinde/.test(opDe(n));
const ehNotaDeVenda = n => { const op = opDe(n); return !op || /^venda/.test(op) || /venda\s+futura/.test(op); };
// nota que pode entrar na conferência (venda, ou brinde como complemento); marca o brinde
const paraConferir = nfs => (nfs || []).filter(n => ehNotaDeVenda(n) || ehBrinde(n)).map(n => (ehBrinde(n) ? { ...n, soComplemento: true } : n));
// CNPJ DA PRÓPRIA EMPRESA no card (caso Viviane: card com o CNPJ da Tekweld, ligado a uma remessa de demonstração em nome da Tekweld).
const CNPJ_GRUPO = new Set(["13881630000164"]);   // Tekweld Importação e Comércio de Máquinas Industriais
const ehCnpjDoGrupo = (cnpj, nfs) => CNPJ_GRUPO.has(so(cnpj)) || (nfs || []).some(n => /tekweld|boxer\s+soldas/i.test(String((n.cab && n.cab.cliente && n.cab.cliente.nome) || "")));

// Card de teste não entra em nada.
const ehTeste = c => /teste/i.test(c && c.nome || "");

const mes = d => String(d || "").slice(0, 7);
const mesBr = d => { const m = mes(d); return m ? `${m.slice(5, 7)}/${m.slice(0, 4)}` : "?"; };
const naJanela = (n, fechado) => Math.abs(difDias(n.data, fechado)) <= JANELA_DIAS;
const bateValor = (total, valor) => Math.abs(total - valor) <= Math.max(0.05, valor * LIMITE_PCT);
// nota(s) ligada(s) de outro mês que o fechamento do card -> { mesCard, mesNota } ou null
function outroMes(usadas, fechado) {
    const meses = [...new Set((usadas || []).map(n => mes(n.data)))].filter(m => m && m !== mes(fechado));
    return meses.length ? { mesCard: mesBr(fechado), mesNota: meses.map(m => mesBr(m + "-01")).join(", ") } : null;
}

// Avalia UM card contra as notas do CNPJ dele. card: { valor, fechadoEm, criadoEm }; nfs: [{ numero, data, total }] (sem canceladas).
// preferida (opcional): a nota que a distribuição por CNPJ (avaliarVendas) reservou para este card; ela vale antes das outras.
// -> { estado: "ok"|"ok_soma"|"valor_diverge"|"sem_nota", nota, usadas, outroMes, ... }. "valor_diverge" = há nota do CNPJ na janela de data, mas
// nenhuma (nem soma) com valor até 1%: NÃO liga (usadas vazio); pista = a mais parecida em data e valor.
function avaliarVenda(card, nfs, preferida = null) {
    const valor = Number(card.valor) || 0;
    const fechado = dia(card.fechadoEm) || dia(card.criadoEm) || "0000-00-00";
    const cand = nfs.filter(n => naJanela(n, fechado));
    if (!cand.length) return { estado: "sem_nota", janela: { de: addDias(fechado, -JANELA_DIAS), ate: addDias(fechado, JANELA_DIAS) } };
    const fim = r => {
        const soma = (r.usadas || []).reduce((t, n) => t + n.total, 0), sobra = valor - soma;
        const brinde = sobra > 0.05 ? cand.find(n => n.soComplemento && Math.abs(n.total - sobra) <= 0.05) : null;
        return { ...r, outroMes: outroMes(r.usadas, fechado), brindeNoCard: brinde ? { nota: brinde.numero, total: brinde.total, valorCerto: soma } : null };
    };
    if (preferida && cand.includes(preferida) && bateValor(preferida.total, valor)) return fim({ estado: "ok", nota: preferida.numero, usadas: [preferida] });
    // 1) uma nota de valor igual (até 1%), a mais perto do fechamento
    const venda = cand.filter(n => !n.soComplemento);
    if (!venda.length) return { estado: "sem_nota", janela: { de: addDias(fechado, -JANELA_DIAS), ate: addDias(fechado, JANELA_DIAS) } };   // só brinde na janela
    const iguais = venda.filter(n => bateValor(n.total, valor)).sort((a, b) => Math.abs(difDias(a.data, fechado)) - Math.abs(difDias(b.data, fechado)));
    const exata = iguais.length && Math.abs(iguais[0].total - valor) <= 0.05;
    if (iguais.length && exata) return fim({ estado: "ok", nota: iguais[0].numero, usadas: [iguais[0]] });
    // 2) pedido faturado em várias notas de venda: soma de 2 a 6 notas = valor do card (até 1%). Se já há uma nota sozinha até 1% mas não exata,
    //    a soma só ganha se chegar MAIS perto do valor do card.
    const livres = venda.slice().sort((a, b) => Math.abs(difDias(a.data, fechado)) - Math.abs(difDias(b.data, fechado))).slice(0, 14);
    let melhor = null;
    for (let m = 1; m < (1 << livres.length); m++) {
        const sub = livres.filter((_, i) => m & (1 << i));
        if (sub.length < 2 || sub.length > 6) continue;
        const soma = sub.reduce((s, n) => s + n.total, 0);
        if (!bateValor(soma, valor)) continue;
        const d = Math.abs(soma - valor);
        if (!melhor || d < melhor.d - 0.005 || (Math.abs(d - melhor.d) <= 0.005 && sub.length < melhor.sub.length)) melhor = { sub, soma, d };
    }
    if (iguais.length && (!melhor || melhor.d >= Math.abs(iguais[0].total - valor))) return fim({ estado: "ok", nota: iguais[0].numero, usadas: [iguais[0]] });
    if (melhor) return fim({ estado: "ok_soma", nota: melhor.sub.map(n => n.numero).join(" + "), soma: melhor.soma, usadas: melhor.sub });
    // 3) nenhuma bate: NÃO liga. Pista = a mais parecida (data + valor), só para quem for conferir.
    const pct = n => (valor ? Math.abs(n.total - valor) / valor : 1);
    const prox = venda.slice().sort((a, b) => (Math.abs(difDias(a.data, fechado)) + pct(a) * 100) - (Math.abs(difDias(b.data, fechado)) + pct(b) * 100))[0];
    return { estado: "valor_diverge", nota: prox.numero, nid: prox.id, pedidoId: (prox.cab && prox.cab.pedido_id) || null, notaData: prox.data, notaTotal: prox.total, diff: prox.total - valor, pct: pct(prox), sugerido: null, usadas: [],
        janela: { de: addDias(fechado, -JANELA_DIAS), ate: addDias(fechado, JANELA_DIAS) } };
}

// DISTRIBUIÇÃO DAS NOTAS ENTRE CARDS DO MESMO CNPJ (André, 10/12/2026, caso MACOL): antes cada card escolhia por VALOR, em ordem de fechamento, e o
// card de maio (R$ 9.775,36) pegou a nota de junho de mesmo valor, deixando para o card de junho a nota de maio (falso "valor diverge"). Agora as notas
// são distribuídas de uma vez, só entre pares que podem ser ligados (data ±30 dias e valor até 1%), pelo menor total de dias entre nota e fechamento;
// card sem nota custa 60 (sempre mais que qualquer par válido), então o máximo de cards fica com nota e cada um com a mais próxima em data.
const CUSTO_SEM_NOTA = 60;
function custoPar(c, n) {
    const valor = Number(c.valor) || 0;
    const fechado = dia(c.fechadoEm) || dia(c.criadoEm) || "0000-00-00";
    if (n.soComplemento || !naJanela(n, fechado) || !bateValor(n.total, valor)) return null;   // só par que pode ser ligado (data ±30 dias e valor até 1%)
    return Math.abs(difDias(n.data, fechado));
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
            if (r.estado === "ok" || r.estado === "ok_soma") (r.usadas || []).forEach(n => usadas.add(cnpj + ":" + n.numero));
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

module.exports = { ehNotaDeVenda, ehBrinde, paraConferir, ehCnpjDoGrupo, distribuirNotas, outroMes, JANELA_DIAS, produtoCompativel, LIMITE_PCT, avaliarVenda, avaliarVendas, ehTeste, TOLERANCIA_PCT, DIAS_ESPERA_SEM_NOTA };
