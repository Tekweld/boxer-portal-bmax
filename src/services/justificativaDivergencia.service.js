// Divergência Pipefy x ZEN JUSTIFICADA por comentário no card (André, 09/12/2026). Há vendas em que o valor do ZEN não bate com o do Pipefy por um motivo
// real e conhecido (ex.: negociação extra com o proprietário, pagamento feito direto). Quem tem autoridade deixa um comentário no card e o auditor para de
// cobrar a divergência, mas mantém o registro (quem justificou, quando e o texto) no relatório.
// Vale o comentário de PESSOA AUTORIZADA (padrão: André Coelho; ampliável por AUDITOR_JUSTIFICADORES, nomes separados por vírgula): senão qualquer um calaria o alerta.
// Formato recomendado: "Divergência justificada: <motivo e valor>". Também reconhece a escrita livre que cite a diferença/divergência entre ZEN (ou nota) e Pipefy (ou card/valor).
const semAcento = s => String(s == null ? "" : s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

// Lista de autorizados: nome completo ("Andre Coelho") ou só o primeiro nome ("Julio", "Bruno"; André, Julio e Bruno definidos em 09/12/2026).
const autorizados = () => ["Andre Coelho", "Julio", "Bruno", ...String(process.env.AUDITOR_JUSTIFICADORES || "").split(",")].map(s => semAcento(s).trim()).filter(Boolean);
const autorizado = (nome, lista) => { const n = semAcento(nome).trim(); return !!n && lista.some(a => n === a || (!a.includes(" ") && n.split(/\s+/)[0] === a)); };

function ehJustificativa(texto) {
    const t = semAcento(texto);
    if (/divergencia\s+justificada\s*[:\-]/.test(t)) return true;
    return /(diferenca|divergencia)/.test(t) && /(zen|nota|\bnf\b)/.test(t) && /(pipefy|card|valor)/.test(t);
}

// comentarios: [{ text, created_at, author: { name } }]  ->  { por, em, texto } | null (a mais recente de pessoa autorizada)
function acharJustificativa(comentarios, { lista = autorizados() } = {}) {
    const ok = (comentarios || []).filter(c => c && autorizado(c.author && c.author.name, lista) && ehJustificativa(c.text));
    if (!ok.length) return null;
    const c = ok.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
    return { por: c.author.name, em: String(c.created_at || "").slice(0, 10), texto: String(c.text || "").trim().slice(0, 300), complemento: valorComplementar(c.text) };
}

// VENDA COMPLEMENTAR (André, 10/12/2026, caso Agavi): "Divergência justificada: venda complementar de R$ 24.500". O auditor CONFERE a conta
// (nota + complemento = valor do card, até 1%) antes de aceitar. -> número ou null.
function valorComplementar(texto) {
    const t = semAcento(texto);
    const m = /complementar[^0-9]{0,40}?(?:r\$\s*)?(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?)/.exec(t);
    if (!m) return null;
    const v = Number(m[1].replace(/\./g, "").replace(",", "."));
    return v > 0 ? v : null;
}

// MUDANÇA CONFIRMADA (André, 10/12/2026): para o aviso de mudança de PCI/produto/classe, a pessoa autorizada comenta no card "Mudança confirmada" (pode
// completar com o motivo) e o auditor deixa de mostrar o aviso. Vale o comentário feito DEPOIS da mudança.
const ehConfirmacaoMudanca = texto => /mudanca\s+(de\s+pci\s+|de\s+produto\s+|de\s+classe\s+)?(confirmada|correta|intencional)/.test(semAcento(texto));
function acharConfirmacaoMudanca(comentarios, desde, { lista = autorizados() } = {}) {
    const t0 = desde ? new Date(desde).getTime() : 0;
    const ok = (comentarios || []).filter(c => c && autorizado(c.author && c.author.name, lista) && ehConfirmacaoMudanca(c.text) && new Date(c.created_at).getTime() >= t0);
    if (!ok.length) return null;
    const c = ok.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
    return { por: c.author.name, em: String(c.created_at || "").slice(0, 10), texto: String(c.text || "").trim().slice(0, 300) };
}

module.exports = { valorComplementar, acharJustificativa, ehJustificativa, autorizados, acharConfirmacaoMudanca, ehConfirmacaoMudanca };
