// CLASSE DE PREÇO PELA NOTA DO ZEN (André, 10/12/2026: "conseguimos automatizar essa decisão para o auditor preencher?").
// A classe sai da TABELA 2 ("Automação", página tabela-de-precos.html?t=2). Preço da classe =
//     pv_sp x mult_4_icms(UF) ÷ (1 − mult_total(UF)/100) x multiplicador(segmento, classe, grupo da categoria)
// (mesma fórmula de motorPci.precoFinalClasse6). Então o caminho inverso é exato: pega o preço unitário LÍQUIDO de cada máquina na nota do ZEN
// (valor_produto ÷ quantidade, já com desconto), divide pela base do estado e vê qual multiplicador de classe bate.
// Medição em 10/12/2026 (104 itens de notas ligadas a cards): metade dos preços bate com uma classe com erro ≤ 0,15% (ex.: LQ1550 a 0,996 = Classe 3,
// HARDMIG555MV a 0,915 = Classe 5, TUBOARTE Hardcut 82 a 0,893 = Classe 4). A outra metade é negociação fora da tabela (abaixo da classe 1 ou acima da 6)
// ou preço de tabela antiga: ali o auditor NÃO adivinha e diz o motivo.
// Regras de segurança: só máquina/laser/robô da tabela 2; tolerância 0,15% (as classes do laser ficam a ~0,3% uma da outra); se o preço bater com
// classes diferentes nos segmentos Boxer e Revenda, ou se dois itens da nota apontarem classes diferentes, não preenche.
const { sbSistemasService } = require("../config/supabaseSistemas");

const TOLERANCIA = 0.0015;
const GRUPOS = new Set(["Máquinas", "Laser", "Robô"]);
const SEGMENTOS = ["Boxer", "Revenda"];
let _tab = null;

async function carregarTabela(forcar = false) {
    if (_tab && !forcar && Date.now() - _tab.ts < 3600000) return _tab;
    const [prods, cats, ests, mults] = await Promise.all([
        sbSistemasService("/produtos?tabela_id=eq.2&select=codigo,modelo,pv_sp,categoria_id&limit=1000"),
        sbSistemasService("/categorias?select=id,categoria_grupo&limit=500"),
        sbSistemasService("/estados?select=uf,mult_4_icms,mult_total&limit=60"),
        sbSistemasService("/multiplicadores?tabela_id=eq.2&select=segmento,classe,valor,categoria_grupo&limit=1000"),
    ]);
    if (![prods, cats, ests, mults].every(Array.isArray)) throw new Error("tabela de preços 2 ilegível");
    _tab = montarTabela({ prods, cats, ests, mults });
    return _tab;
}

function montarTabela({ prods, cats, ests, mults }) {
    const grupo = new Map(cats.map(c => [c.id, c.categoria_grupo]));
    const mult = new Map();   // "segmento|grupo" -> [{classe, valor}]
    for (const m of mults) if (m.categoria_grupo && SEGMENTOS.includes(m.segmento)) { const k = `${m.segmento}|${m.categoria_grupo}`; (mult.get(k) || mult.set(k, []).get(k)).push({ classe: Number(m.classe), valor: Number(m.valor) }); }
    return { ts: Date.now(), produtos: new Map(prods.map(p => [String(p.codigo), { ...p, grupo: grupo.get(p.categoria_id) }])), estados: new Map(ests.map(e => [e.uf, e])), mult };
}

const base = (pv, e) => Number(pv) * Number(e.mult_4_icms) / (1 - Number(e.mult_total) / 100);

// itens: linhas de bmax_venda_nf_item (produto_codigo, quantidade, valor_produto, valor_unitario). uf: "SP" (estado do card).
// -> { classe: 1..6 | null, origem | motivo, detalhes: [...] }
function classePelaNota(itens, uf, tab) {
    const e = tab.estados.get(uf) || tab.estados.get("SP") || { mult_4_icms: 1, mult_total: 1.5 };
    const det = [], classes = new Set();
    for (const it of itens || []) {
        const p = tab.produtos.get(String(it.produto_codigo));
        if (!p || !GRUPOS.has(p.grupo) || !(Number(p.pv_sp) > 0)) continue;
        const q = Number(it.quantidade) || 0;
        const liq = q > 0 && Number(it.valor_produto) > 0 ? Number(it.valor_produto) / q : Number(it.valor_unitario);
        if (!(liq > 0)) continue;
        const razao = liq / base(p.pv_sp, e);
        const bate = [];
        for (const s of SEGMENTOS) for (const m of tab.mult.get(`${s}|${p.grupo}`) || []) if (Math.abs(razao - m.valor) / m.valor <= TOLERANCIA) bate.push({ segmento: s, classe: m.classe });
        const cls = [...new Set(bate.map(b => b.classe))];
        const todos = SEGMENTOS.flatMap(s => (tab.mult.get(`${s}|${p.grupo}`) || []).map(m => m.valor));
        det.push({ modelo: p.modelo, preco: Number(liq.toFixed(2)), razao: Number(razao.toFixed(4)), classes: cls, abaixo: razao < Math.min(...todos) * (1 - TOLERANCIA), acima: razao > Math.max(...todos) * (1 + TOLERANCIA) });
        if (cls.length === 1) classes.add(cls[0]);
        else if (cls.length > 1) return { classe: null, motivo: `o preço de ${p.modelo} na nota bate com mais de uma classe (${cls.map(c => "Classe " + c).join(" ou ")}, segmentos Boxer/Revenda)`, detalhes: det };
    }
    if (!det.length) return { classe: null, motivo: "a nota do ZEN não tem máquina/laser/robô da tabela de preços 2", detalhes: det };
    if (classes.size > 1) return { classe: null, motivo: `os itens da nota apontam classes diferentes (${[...classes].map(c => "Classe " + c).join(", ")})`, detalhes: det };
    const semClasse = det.filter(x => !x.classes.length);
    if (!classes.size || semClasse.length) {
        const x = semClasse[0];
        const pq = x.abaixo ? "abaixo do preço da Classe 1 (desconto especial)" : x.acima ? "acima do preço da maior classe" : "entre duas classes (negociado fora da tabela ou preço de tabela antiga)";
        return { classe: null, motivo: `o preço de ${x.modelo} na nota (R$ ${x.preco.toLocaleString("pt-BR")}) ficou ${pq}`, detalhes: det };
    }
    const c = [...classes][0];
    return { classe: c, origem: `preço da nota do ZEN = Classe ${c} da tabela de preços 2 (${det.map(x => `${x.modelo} R$ ${x.preco.toLocaleString("pt-BR")}`).join("; ")}, ${uf || "SP"})`, detalhes: det };
}

// SEM NOTA: VALOR DO CARD (André, 10/12/2026). Considera que o "Valor total" do card é SÓ a máquina listada em Máquina de interesse (sem frete, juros
// ou outros produtos). Se o valor (÷ quantidade escrita no card, senão 1) bater com UMA classe da tabela 2 com o mesmo erro ≤ 0,15%, marca. Se o valor
// tiver frete/outros itens, ele não bate com nenhuma classe e nada é marcado (a chance de bater por acaso, com 0,15%, é pequena).
// maquinas: opções marcadas em Máquina de interesse (precisa ser UM modelo). -> mesmo formato de classePelaNota.
const comp = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
function produtosDaMaquina(opcao, tab) {
    const chaves = [comp(opcao)];
    const pal = String(opcao || "").trim().split(/\s+/);
    if (pal.length >= 2) chaves.push(comp(pal.slice(1).join(" ")));   // "Laser LQ1250" -> "lq1250"
    const out = [];
    for (const p of tab.produtos.values()) {
        if (!GRUPOS.has(p.grupo) || !(Number(p.pv_sp) > 0)) continue;
        const k = comp(String(p.modelo).split(/\s+-\s+|\s/)[0]);
        if (chaves.some(c => c.length >= 4 && k === c)) out.push(p);
    }
    return out;
}
function lerValorCard(v) {
    const s = String(v == null ? "" : v).replace(/[^\d,.-]/g, "");
    if (!s) return null;
    const n = s.includes(",") ? Number(s.replace(/\./g, "").replace(",", ".")) : Number(s);
    return n > 0 ? n : null;
}
function classePeloValor({ valor, maquinas = [], qtd = 1, uf, tab }) {
    const v = lerValorCard(valor);
    if (!v) return { classe: null, motivo: "o card não tem Valor total" };
    const modelos = maquinas.filter(m => !/^(outro|nao sabe|consumiveis|laser \(modelo nao informado\)|robo \/ braco robotico)$/i.test(String(m).normalize("NFD").replace(/[̀-ͯ]/g, "").trim()));
    if (modelos.length !== 1) return { classe: null, motivo: modelos.length ? "o card tem mais de uma Máquina de interesse" : "o card não tem uma máquina da tabela em Máquina de interesse" };
    const prods = produtosDaMaquina(modelos[0], tab);
    if (!prods.length) return { classe: null, motivo: `a máquina "${modelos[0]}" não foi achada na tabela de preços 2` };
    const achados = new Map();
    for (const p of prods) {
        const r = classePelaNota([{ produto_codigo: p.codigo, quantidade: qtd, valor_produto: v }], uf, tab);
        if (r.classe) achados.set(r.classe, p);
    }
    if (achados.size !== 1) return { classe: null, motivo: `o Valor total do card (R$ ${v.toLocaleString("pt-BR")}${qtd > 1 ? ` ÷ ${qtd}` : ""}) não bate com uma classe da tabela 2 para ${modelos[0]} (pode ter frete, outros itens ou preço negociado)` };
    const [c, p] = [...achados][0];
    return { classe: c, origem: `Valor total do card (R$ ${v.toLocaleString("pt-BR")}${qtd > 1 ? ` ÷ ${qtd} máquinas` : ""}) = Classe ${c} da tabela de preços 2 para ${p.modelo} (${uf || "SP"}); o card não tem nota do ZEN ligada` };
}

// Itens das notas ligadas ao card (bmax_venda_card_nf, gravado pela checagem vendas_zen do auditor)
async function itensDoCard(sequelize, cardId) {
    const { QueryTypes } = require("sequelize");
    return sequelize.query(`SELECT i.produto_codigo, i.quantidade, i.valor_produto, i.valor_unitario FROM bmax_venda_card_nf cn JOIN bmax_venda_nf n ON n.nf_id = cn.nf_id AND NOT COALESCE(n.devolvida, false)
        JOIN bmax_venda_nf_item i ON i.nf_id = n.nf_id WHERE cn.card_id::text = :c`, { replacements: { c: String(cardId) }, type: QueryTypes.SELECT });
}

const CLASSE_DESDE = "2026-12-01";   // André, 10/12/2026: só vendas fechadas a partir de dezembro/2026 (tabela atual)

module.exports = { classePelaNota, classePeloValor, produtosDaMaquina, lerValorCard, montarTabela, carregarTabela, itensDoCard, TOLERANCIA, CLASSE_DESDE };
