// INFLUENCIADORES DE DEMANDA (André, 10/12/2026): pessoas que indicam negócios à Boxer e aparecem no campo "Representante" do card, ganhando a comissão
// que seria do representante da área. Não é erro: o auditor não cobra a diferença com a cobertura e nenhum robô (auditor, Agente PCI) troca esse nome.
// Hoje são só "SANTOS" e "RPC - Robertinho". Para mudar: variável AUDITOR_INFLUENCIADORES na Vercel (nomes separados por vírgula; substitui a lista).
//
// REGRA DOS NOMES DO CAMPO REPRESENTANTE (André, 10/12/2026): cada nome é
//   - influenciador (a lista acima); ou
//   - funcionário da Boxer (pessoa com e-mail @boxersoldas.com.br: membro do pipe ou usuário do Portal); ou
//   - representante, e então PRECISA estar cadastrado no Portal (comercial_representantes_bmax: nome, rd_alias ou e-mail).
// O auditor confere sozinho (checagem "rep_sem_cadastro"): nome usado em card que não é nenhum dos três vira aviso para cadastrar.
const PADRAO = "SANTOS,RPC - Robertinho";
const norm = s => String(s == null ? "" : s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const tokens = s => String(s == null ? "" : s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 1);

const lista = () => String(process.env.AUDITOR_INFLUENCIADORES || PADRAO).split(",").map(s => s.trim()).filter(Boolean);
const ehInfluenciador = nome => { const n = norm(nome); return !!n && lista().some(x => norm(x) === n); };
const influenciadoresAtuais = () => lista();
const GENERICOS = new Set(["semrepresentante", "outro", "naoseaplica"]);
const DOMINIO_BOXER = /@boxersoldas\.com\.br$/i;

// Nome do Pipefy bate com uma pessoa? Todas as palavras do nome curto aparecem no nome completo ("Cristina Perez" x "Cristina Perez da Silva").
function mesmaPessoa(nomeOpcao, nomePessoa) {
    const a = tokens(nomeOpcao), b = tokens(nomePessoa);
    return a.length > 0 && b.length > 0 && a.every(t => b.includes(t));
}

// Regra pura. usados: Map(nome -> qtd de cards). cadastro: [{nome, rd_alias, email}]. pessoasBoxer: [{nome, email}] (só as @boxersoldas contam).
// -> [{ nome, cards }] dos nomes que não são influenciador, nem funcionário, nem representante cadastrado.
function nomesSemCadastro({ usados = new Map(), cadastro = [], pessoasBoxer = [] } = {}) {
    const cad = new Set(cadastro.flatMap(r => [r.nome, r.rd_alias, r.email]).map(norm).filter(Boolean));
    const boxer = pessoasBoxer.filter(p => DOMINIO_BOXER.test(String(p.email || "")) && p.nome);
    const out = [];
    for (const [nome, cards] of usados) {
        const k = norm(nome);
        if (!k || GENERICOS.has(k) || cad.has(k) || ehInfluenciador(nome)) continue;
        if (boxer.some(p => mesmaPessoa(nome, p.nome))) continue;
        out.push({ nome, cards });
    }
    return out.sort((a, b) => b.cards - a.cards);
}

// Mantida por compatibilidade com quem já chama no começo da rodada (lista fixa: nada a carregar).
async function carregarInfluenciadores() { return new Set(lista().map(norm)); }

module.exports = { ehInfluenciador, influenciadoresAtuais, nomesSemCadastro, carregarInfluenciadores, mesmaPessoa, PADRAO };
