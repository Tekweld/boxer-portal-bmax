// BOTÕES NO E-MAIL DO AUDITOR para o aviso de mudança de PCI/produto/classe feita por pessoa (André, 10/12/2026: "algo clicável que execute").
// Cada aviso traz dois links assinados:
//   ✅ "Está certa"      -> encerra o aviso (apaga a mudança registrada e resolve o achado);
//   ↩️ "Voltar para X"   -> grava de volta no Pipefy o valor anterior, comenta no card e encerra o aviso.
// O link abre uma página do Portal com UM botão de confirmação (POST): o antivírus/pré-visualizador do e-mail que "abre" links sozinho não executa nada.
// O link é assinado (HMAC com JWT_SECRET), vale 14 dias e só serve para aquela mudança e aquela ação. Fica no AuditLogs quem/como foi feito.
// O comentário "Mudança confirmada" no card continua valendo.
const crypto = require("crypto");
const { QueryTypes } = require("sequelize");

const PORTAL_URL = process.env.PORTAL_URL || "https://bmax.boxersoldas.com.br";
const VALIDADE_DIAS = 14;
const ACOES = ["certa", "voltar"];
const CAMPO_PIPEFY = { pci: "perfil_pci", produto: "segmento_de_produto", classe: "classe_de_pre_o" };
const PRODUTO_OPCAO = { maquinas: "Máquinas", laser: "Laser", robo: "Robo" };

const segredo = () => {
    const s = process.env.AUDITOR_LINK_SECRET || process.env.JWT_SECRET;
    if (!s) throw new Error("sem segredo para assinar o link");
    return s;
};
const assinar = (id, acao, exp) => crypto.createHmac("sha256", segredo()).update(`mudanca:${id}:${acao}:${exp}`).digest("base64url").slice(0, 32);

// Valor guardado na mudança ("PCI10", "6", "maquinas") -> opção do Pipefy ("PCI 10", "Classe 6", "Máquinas"). Vazio -> null (não oferece "voltar").
function opcaoPipefy(campo, valor) {
    const v = String(valor || "").trim();
    if (!v) return null;
    if (campo === "pci") { const m = /^PCI\s*(\d{1,2}[AB]?|X)$/i.exec(v); return m ? `PCI ${m[1].toUpperCase()}` : null; }
    if (campo === "classe") return /^\d$/.test(v) ? `Classe ${v}` : null;
    if (campo === "produto") return PRODUTO_OPCAO[v] || null;
    return null;
}

function link(id, acao, agora = Date.now()) {
    const exp = Math.floor(agora / 1000) + VALIDADE_DIAS * 86400;
    return `${PORTAL_URL}/api/auditor/mudanca/${encodeURIComponent(id)}/${acao}?e=${exp}&t=${assinar(id, acao, exp)}`;
}

// Links de um achado de mudança: { certa, voltar|null, voltarPara|null }
function linksDaMudanca(m) {
    if (!m || m.id == null || /^novo:/.test(String(m.id))) return null;   // simulação: a mudança ainda não tem id gravado
    try {
        const para = opcaoPipefy(m.campo, m.antes);
        return { certa: link(m.id, "certa"), voltar: para ? link(m.id, "voltar") : null, voltarPara: para };
    } catch (e) { return null; }
}

function validar(id, acao, e, t, agora = Date.now()) {
    if (!/^\d+$/.test(String(id)) || !ACOES.includes(acao)) return "link inválido";
    if (!/^\d+$/.test(String(e)) || Number(e) * 1000 < agora) return "link vencido (vale 14 dias); confira no card e, se precisar, comente \"Mudança confirmada\"";
    const esperado = assinar(id, acao, e);
    if (typeof t !== "string" || t.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(esperado))) return "link inválido";
    return null;
}

async function buscar(sequelize, id) {
    const [m] = await sequelize.query(`SELECT id, card_id, campo, valor_antes, valor_depois, nome FROM bmax_auditoria_card_mudancas WHERE id = :id`, { replacements: { id: Number(id) }, type: QueryTypes.SELECT });
    return m || null;
}

async function encerrar(sequelize, id) {
    await sequelize.query(`DELETE FROM bmax_auditoria_card_mudancas WHERE id = :id`, { replacements: { id: Number(id) } });
    await sequelize.query(`UPDATE bmax_auditoria_achados SET resolvido_em = now() WHERE chave = :c AND resolvido_em IS NULL`, { replacements: { c: `mudanca:${id}` } });
}

// Executa a ação. deps: { sequelize, updateCardField, createComment, registrar }. Devolve { ok, texto }.
async function executar(id, acao, deps = {}) {
    const sequelize = deps.sequelize || require("../database").sequelize;
    const m = await buscar(sequelize, id);
    if (!m) return { ok: true, texto: "Este aviso já tinha sido encerrado. Nada a fazer." };
    const A = require("./auditorCards.service");
    const desc = `"${m.nome}": ${A.ROTULO_CAMPO[m.campo]} ${A.mostrarValor(m.campo, m.valor_antes)} → ${A.mostrarValor(m.campo, m.valor_depois)}`;
    const registrar = deps.registrar || require("./audit.service").registrarAgente;
    if (acao === "certa") {
        await encerrar(sequelize, id);
        try { await registrar({ action: "auditor_mudanca_confirmada", entityType: "card", entityId: String(m.card_id), metadata: { mudanca: m.id, campo: m.campo, de: m.valor_antes, para: m.valor_depois, via: "link do e-mail" }, username: "link-email-auditor" }); } catch (e) { /* log complementar */ }
        return { ok: true, texto: `Mudança confirmada: ${desc}. O aviso foi encerrado.` };
    }
    const para = opcaoPipefy(m.campo, m.valor_antes), campo = CAMPO_PIPEFY[m.campo];
    if (!para || !campo) return { ok: false, texto: "Não dá para voltar automaticamente este valor (o anterior estava vazio). Ajuste direto no card." };
    const P = require("./pipefy.service");
    await (deps.updateCardField || P.updateCardField)(String(m.card_id), campo, para);
    // registra como correção de robô: a volta não vira um novo aviso de mudança
    await sequelize.query(`INSERT INTO bmax_auditoria_correcoes (card_id, tipo, campo, antes, depois, motivo) VALUES (:c, 'campo', :campo, :a, :d, :m)`,
        { replacements: { c: m.card_id, campo, a: m.valor_depois, d: para, m: "voltou ao valor anterior pelo botão do e-mail do auditor" }, type: QueryTypes.INSERT });
    try { await (deps.createComment || P.createComment)(String(m.card_id), `🤖 Auditor: ${A.ROTULO_CAMPO[m.campo]} voltou para ${para} (era ${A.mostrarValor(m.campo, m.valor_depois)}), a pedido pelo botão "Voltar" do e-mail do auditor.`); } catch (e) { /* o campo já voltou */ }
    await encerrar(sequelize, id);
    try { await registrar({ action: "auditor_mudanca_desfeita", entityType: "card", entityId: String(m.card_id), metadata: { mudanca: m.id, campo: m.campo, de: m.valor_depois, para, via: "link do e-mail" }, username: "link-email-auditor" }); } catch (e) { /* log complementar */ }
    return { ok: true, texto: `Feito: ${A.ROTULO_CAMPO[m.campo]} de "${m.nome}" voltou para ${para} no Pipefy, com comentário no card. O aviso foi encerrado.` };
}

const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pagina = (titulo, corpo) => `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Auditor BMax</title></head>
<body style="font-family:Arial,sans-serif;background:#f4f5f7;margin:0;padding:24px"><div style="max-width:520px;margin:0 auto;background:#fff;border-radius:10px;padding:24px;box-shadow:0 1px 4px rgba(0,0,0,.1)">
<h2 style="color:#1d327b;margin-top:0">${esc(titulo)}</h2>${corpo}</div></body></html>`;

module.exports = { linksDaMudanca, link, validar, executar, opcaoPipefy, pagina, esc, buscar, VALIDADE_DIAS };
