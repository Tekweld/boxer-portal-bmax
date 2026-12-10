// INFLUENCIADORES DE DEMANDA (André, 10/12/2026): pessoas que indicam negócios à Boxer e aparecem no campo "Representante" do card, ganhando a comissão
// que seria do representante da área. Não é erro: o auditor não cobra a diferença com a cobertura e nenhum robô (auditor, Agente PCI) troca esse nome.
// Hoje são só "SANTOS" e "RPC - Robertinho". Para mudar: variável AUDITOR_INFLUENCIADORES na Vercel (nomes separados por vírgula; substitui a lista).
//
// REGRA DOS NOMES DO CAMPO REPRESENTANTE (André, 10/12/2026): todo nome que é OPÇÃO do campo no Pipefy é válido — representante BMax (cadastro do
// Portal), representante/funcionário da Boxer que não é do BMax (ex.: Joyce Florencio, José Maria) ou influenciador. Nenhum robô troca nome que não seja
// representante BMax pelo da cobertura (mantemRepresentante). O auditor só cobra ajuste (checagem 22 "rep_sem_cadastro") de "Outro" e de nome que não é
// opção do Pipefy, nos cards em aberto ou vendidos.
const PADRAO = "SANTOS,RPC - Robertinho";
const norm = s => String(s == null ? "" : s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const tokens = s => String(s == null ? "" : s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 1);

const lista = () => String(process.env.AUDITOR_INFLUENCIADORES || PADRAO).split(",").map(s => s.trim()).filter(Boolean);
const ehInfluenciador = nome => { const n = norm(nome); return !!n && lista().some(x => norm(x) === n); };
const influenciadoresAtuais = () => lista();
const GENERICOS = new Set(["semrepresentante", "outro", "naoseaplica"]);

// Cadastro de representantes BMax (carregado no início da rodada do auditor e do Agente PCI)
let _cadastro = null;   // Set de nomes normalizados (nome, rd_alias, e-mail) ou null se não carregou
async function carregarInfluenciadores(deps = {}) {
    try {
        const sb = deps.sbSistemasService || require("../config/supabaseSistemas").sbSistemasService;
        const reps = await sb("/comercial_representantes_bmax?select=nome,email,rd_alias");
        if (Array.isArray(reps) && reps.length) _cadastro = new Set(reps.flatMap(r => [r.nome, r.rd_alias, r.email]).map(norm).filter(Boolean));
    } catch (e) { /* sem cadastro: mantemRepresentante protege qualquer nome preenchido */ }
    return new Set(lista().map(norm));
}
const ehRepresentanteBmax = nome => !!_cadastro && _cadastro.has(norm(nome));

// O robô deve MANTER o representante do card? Sim para influenciador e para qualquer nome que não seja representante BMax (representante/funcionário
// da Boxer de fora do BMax). Vazio, "Sem representante" e "Outro" podem ser preenchidos. Sem o cadastro carregado, mantém todo nome (lado seguro).
function mantemRepresentante(nome) {
    const k = norm(nome);
    if (!k || GENERICOS.has(k)) return false;
    if (ehInfluenciador(nome)) return true;
    return !_cadastro || !_cadastro.has(k);
}

// Regra pura da checagem 22. usados: Map(nome -> qtd de cards em aberto/vendidos). opcoes: opções atuais do campo no Pipefy.
// -> [{ nome, cards, motivo }]: "Outro" e nomes que não existem mais como opção.
function nomesSemCadastro({ usados = new Map(), opcoes = [] } = {}) {
    const op = new Set(opcoes.map(norm));
    const out = [];
    for (const [nome, cards] of usados) {
        const k = norm(nome);
        if (!k || k === "semrepresentante") continue;
        if (k === "outro") out.push({ nome, cards, motivo: "\"Outro\" não diz quem é o representante" });
        else if (op.size && !op.has(k) && !ehInfluenciador(nome)) out.push({ nome, cards, motivo: "o nome não é opção do campo Representante no Pipefy" });
    }
    return out.sort((a, b) => b.cards - a.cards);
}

const _definirCadastro = nomes => { _cadastro = nomes ? new Set(nomes.map(norm)) : null; };
module.exports = { ehInfluenciador, influenciadoresAtuais, nomesSemCadastro, carregarInfluenciadores, mantemRepresentante, ehRepresentanteBmax, PADRAO, _definirCadastro };
