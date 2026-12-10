// INFLUENCIADORES DE DEMANDA (André, 10/12/2026): pessoas que indicam negócios à Boxer e, quando isso acontece, aparecem no campo "Representante" do card,
// ganhando a comissão que seria do representante da área. Não é erro: o auditor não cobra a diferença com a cobertura e nenhum robô troca esse nome pelo
// representante da cobertura. Ex.: "SANTOS" (card CASA DE CALHAS TP LTDA).
//
// A LISTA É AUTOMÁTICA (pedido do André: fácil de manter no dia a dia, valendo para todos os robôs): influenciador = nome que está nas opções do campo
// "Representante" do Pipefy e NÃO é
//   - representante cadastrado no Portal (Supabase boxer-sistemas, comercial_representantes_bmax: nome, rd_alias ou e-mail);
//   - pessoa da Boxer (membro do pipe CRM BOXER SOLDAS no Pipefy, ex.: Cristina Perez);
//   - "Sem representante" ou "Outro".
// No dia a dia: para registrar um influenciador novo basta criar a opção com o nome dele no campo Representante do Pipefy. Quando ele virar representante
// de verdade, basta cadastrá-lo no Portal (aba Representantes) e ele sai da lista sozinho.
// Ajustes finos pela Vercel: AUDITOR_INFLUENCIADORES (acrescenta nomes) e AUDITOR_NAO_INFLUENCIADORES (tira nomes, ex.: ex-representante).
const PADRAO = "SANTOS";   // vale enquanto a lista automática não foi carregada (ex.: Pipefy fora do ar)
const PIPE_ID = "307242360";
const VALIDADE_MS = 30 * 60 * 1000;
const norm = s => String(s == null ? "" : s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const tokens = s => String(s == null ? "" : s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 1);
const listaEnv = v => String(process.env[v] || "").split(",").map(norm).filter(Boolean);

let _cache = { nomes: null, ts: 0 };

// Regra pura (testável): opções do Pipefy menos cadastro, pessoas da Boxer e respostas genéricas
function calcularInfluenciadores({ opcoes = [], cadastro = [], membros = [], extras = [], excluir = [] } = {}) {
    const cad = new Set(cadastro.map(norm).filter(Boolean));
    const membrosTok = membros.map(tokens).filter(t => t.length);
    const ehMembro = nome => { const t = tokens(nome); return t.length > 0 && membrosTok.some(m => t.every(x => m.includes(x))); };
    const exc = new Set([...excluir.map(norm), "semrepresentante", "outro", "naoseaplica"]);
    const out = new Set();
    for (const o of opcoes) {
        const k = norm(o);
        if (!k || exc.has(k) || cad.has(k) || ehMembro(o)) continue;
        out.add(k);
    }
    for (const e of extras.map(norm)) if (e && !exc.has(e)) out.add(e);
    return out;
}

// Carrega (com cache de 30 min) a partir do Pipefy e do cadastro. deps: { pipefyFetch, sbSistemasService }. Nunca lança: em falha mantém o que havia.
async function carregarInfluenciadores(deps = {}) {
    if (_cache.nomes && Date.now() - _cache.ts < VALIDADE_MS) return _cache.nomes;
    try {
        const pipefyFetch = deps.pipefyFetch || require("./pipefy.service").pipefyFetch;
        const sb = deps.sbSistemasService || require("../config/supabaseSistemas").sbSistemasService;
        const r = await pipefyFetch(`query($id: ID!) { pipe(id: $id) { start_form_fields { id options } members { user { name } } } }`, { id: PIPE_ID });
        const campo = ((r.pipe && r.pipe.start_form_fields) || []).find(f => f.id === "representante");
        const opcoes = (campo && campo.options) || [];
        const membros = ((r.pipe && r.pipe.members) || []).map(m => m.user && m.user.name).filter(Boolean);
        const reps = await sb("/comercial_representantes_bmax?select=nome,email,rd_alias");
        if (!opcoes.length || !Array.isArray(reps)) throw new Error("opções ou cadastro vazios");
        const cadastro = reps.flatMap(x => [x.nome, x.rd_alias, x.email]).filter(Boolean);
        _cache = { nomes: calcularInfluenciadores({ opcoes, cadastro, membros, extras: listaEnv("AUDITOR_INFLUENCIADORES"), excluir: listaEnv("AUDITOR_NAO_INFLUENCIADORES") }), ts: Date.now() };
    } catch (e) { /* segue com a lista anterior ou o padrão */ }
    return _cache.nomes;
}

function ehInfluenciador(nome) {
    const n = norm(nome);
    if (!n) return false;
    if (listaEnv("AUDITOR_NAO_INFLUENCIADORES").includes(n)) return false;
    if (_cache.nomes) return _cache.nomes.has(n);
    return [...PADRAO.split(",").map(norm), ...listaEnv("AUDITOR_INFLUENCIADORES")].includes(n);
}

// Nomes como estão na lista (para mostrar no e-mail do auditor)
const influenciadoresAtuais = () => (_cache.nomes ? [..._cache.nomes] : PADRAO.split(",").map(norm));
const _limparCache = () => { _cache = { nomes: null, ts: 0 }; };

module.exports = { ehInfluenciador, carregarInfluenciadores, calcularInfluenciadores, influenciadoresAtuais, PADRAO, _limparCache };
