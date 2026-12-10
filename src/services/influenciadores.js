// INFLUENCIADORES DE DEMANDA (André, 10/12/2026): algumas pessoas indicam negócios à Boxer e, quando isso acontece, aparecem no campo "Representante" do
// card e ganham a comissão que seria do representante da área. Não é erro: o auditor não deve cobrar a diferença com a cobertura e nenhum robô deve trocar
// esse nome pelo representante da cobertura. Ex.: "SANTOS" (card CASA DE CALHAS TP LTDA).
// Lista configurável em AUDITOR_INFLUENCIADORES (nomes como aparecem no Pipefy, separados por vírgula). O padrão vale até a lista ser definida na Vercel.
const PADRAO = "SANTOS";
const norm = s => String(s == null ? "" : s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");

function listaInfluenciadores() {
    return String(process.env.AUDITOR_INFLUENCIADORES || PADRAO).split(",").map(norm).filter(Boolean);
}

function ehInfluenciador(nome) {
    const n = norm(nome);
    return !!n && listaInfluenciadores().includes(n);
}

module.exports = { ehInfluenciador, listaInfluenciadores, PADRAO };
