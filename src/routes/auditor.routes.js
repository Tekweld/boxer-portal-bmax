const express = require("express");
const { QueryTypes } = require("sequelize");
const { sequelize } = require("../database");
const { authenticate, authorize } = require("../middlewares/auth");
const { sensitiveActionRateLimit } = require("../middlewares/rateLimit");
const { rodarAuditoria, TEMAS } = require("../services/auditor.service");
const R = require("../services/auditorRelatorio.service");

// Aba "Auditor diário" (Gestão). Só leitura dos achados/execuções + uma simulação sob demanda. Nada aqui corrige dado de negócio.
const router = express.Router();
const soAdmin = [authenticate, authorize(["adm"])];

router.get("/achados", ...soAdmin, async (req, res) => {
    try {
        const resolvidos = req.query.estado === "resolvidos";
        const rows = await sequelize.query(
            `SELECT id, chave, grupo, checagem, severidade, titulo, detalhe, link, acao_sugerida, primeira_vez, ultima_vez, resolvido_em, ultimo_aviso_em
               FROM bmax_auditoria_achados
              WHERE ${resolvidos ? "resolvido_em IS NOT NULL" : "resolvido_em IS NULL"}
              ORDER BY ${resolvidos ? "resolvido_em DESC LIMIT 100" : "CASE severidade WHEN 'alta' THEN 1 WHEN 'media' THEN 2 ELSE 3 END, primeira_vez DESC"}`,
            { type: QueryTypes.SELECT }
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Botões do e-mail do auditor ("Está certa" / "Voltar para X") para o aviso de mudança de PCI/produto/classe. Sem login: o link é assinado e vale 14 dias.
// GET só mostra a página com o botão (pré-visualizador de e-mail não executa nada); POST executa. Ver auditorMudancaLink.service.js.
const ML = require("../services/auditorMudancaLink.service");
router.get("/mudanca/:id/:acao", async (req, res) => {
    const erro = ML.validar(req.params.id, req.params.acao, req.query.e, req.query.t);
    if (erro) return res.status(400).send(ML.pagina("Link do auditor", `<p>${ML.esc(erro)}</p>`));
    try {
        const m = await ML.buscar(sequelize, req.params.id);
        if (!m) return res.send(ML.pagina("Aviso já encerrado", "<p>Este aviso de mudança já foi encerrado. Nada a fazer.</p>"));
        const A = require("../services/auditorCards.service");
        const voltar = req.params.acao === "voltar", para = ML.opcaoPipefy(m.campo, m.valor_antes);
        const pergunta = voltar ? `Voltar ${A.ROTULO_CAMPO[m.campo]} de <b>${ML.esc(m.nome)}</b> para <b>${ML.esc(para || "?")}</b> no Pipefy?` : `Confirmar que a mudança em <b>${ML.esc(m.nome)}</b> está certa e encerrar o aviso?`;
        res.send(ML.pagina(voltar ? "Voltar ao valor anterior" : "Mudança está certa", `<p>${A.ROTULO_CAMPO[m.campo]}: ${ML.esc(A.mostrarValor(m.campo, m.valor_antes))} → ${ML.esc(A.mostrarValor(m.campo, m.valor_depois))}</p><p>${pergunta}</p>
            <form method="post" action="${ML.esc(req.originalUrl)}"><button type="submit" style="background:${voltar ? "#e8890c" : "#1d7b3a"};color:#fff;border:0;border-radius:6px;padding:12px 22px;font-size:16px;cursor:pointer">${voltar ? "↩️ Sim, voltar" : "✅ Sim, está certa"}</button></form>
            <p style="margin-top:16px"><a href="https://app.pipefy.com/open-cards/${ML.esc(m.card_id)}">abrir o card no Pipefy</a></p>`));
    } catch (err) { res.status(500).send(ML.pagina("Erro", `<p>${ML.esc(err.message)}</p>`)); }
});
router.post("/mudanca/:id/:acao", sensitiveActionRateLimit, async (req, res) => {
    const erro = ML.validar(req.params.id, req.params.acao, req.query.e, req.query.t);
    if (erro) return res.status(400).send(ML.pagina("Link do auditor", `<p>${ML.esc(erro)}</p>`));
    try {
        const r = await ML.executar(req.params.id, req.params.acao, { sequelize });
        res.status(r.ok ? 200 : 400).send(ML.pagina(r.ok ? "Pronto" : "Não foi possível", `<p>${ML.esc(r.texto)}</p>`));
    } catch (err) { res.status(500).send(ML.pagina("Erro", `<p>${ML.esc(err.message)}</p>`)); }
});

router.get("/execucoes", ...soAdmin, async (req, res) => {
    try {
        res.json(await sequelize.query(
            `SELECT id, iniciado_em, rodada, duracao_ms, total_achados, novos, resolvidos, avisados, email_enviado, erro
               FROM bmax_auditoria_execucoes ORDER BY iniciado_em DESC LIMIT 30`,
            { type: QueryTypes.SELECT }
        ));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Ações abertas por responsável, montadas só com o que o auditor já gravou (nenhuma consulta ao Pipefy ou ao ZEN). "Novo" = achado criado nas últimas 26 horas.
async function linhasAbertas() {
    const rows = await sequelize.query(
        `SELECT chave, checagem, severidade, titulo, detalhe, link, acao_sugerida, primeira_vez FROM bmax_auditoria_achados WHERE resolvido_em IS NULL`, { type: QueryTypes.SELECT });
    const novos = new Set(rows.filter(r => Date.now() - new Date(r.primeira_vez).getTime() < 26 * 3600000).map(r => r.chave));
    return R.linhasDeAcao(rows, { novos, temas: new Map(TEMAS), agora: new Date() });
}

router.get("/responsaveis", ...soAdmin, async (req, res) => {
    try { res.json(R.resumoPorResponsavel(await linhasAbertas())); } catch (err) { res.status(500).json({ error: err.message }); }
});

// Planilha das ações abertas: sem parâmetro = todas, com uma aba por responsável; com ?responsavel=Nome = só as ações dessa pessoa, para repassar a ela.
router.get("/planilha", ...soAdmin, async (req, res) => {
    try {
        const linhas = await linhasAbertas();
        const resp = req.query.responsavel ? String(req.query.responsavel) : null;
        const buf = await R.gerarPlanilha(linhas, { apenasResponsavel: resp });
        const nome = `Auditor_BMAX_acoes${resp ? "_" + resp.replace(/[^\w\-]+/g, "_").slice(0, 40) : "_por_responsavel"}_${new Date().toISOString().slice(0, 10)}.xlsx`;
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.setHeader("Content-Disposition", `attachment; filename="${nome}"`);
        res.send(buf);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Roda as checagens agora, sem gravar nada e sem enviar e-mail.
router.post("/simular", ...soAdmin, sensitiveActionRateLimit, async (req, res) => {
    try {
        res.json(await rodarAuditoria({ rodada: "manual", dryRun: true }));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Resumo para o auditor diário do BAV (09/12/2026). Só contagens e títulos de tema: NENHUM nome de cliente, revenda, card ou valor.
// Autenticado por chave própria de leitura (BAV_LEITURA_KEY), separada do CRON_SECRET; sem a variável configurada a rota responde 503.
const crypto = require("crypto");
function chaveBav(req, res, next) {
    const esperada = process.env.BAV_LEITURA_KEY;
    if (!esperada) return res.status(503).json({ error: "indisponivel" });
    const enviada = String(req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
    const a = Buffer.from(enviada), b = Buffer.from(esperada);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "unauthorized" });
    next();
}

router.get("/resumo-bav", chaveBav, async (req, res) => {
    try {
        const temas = new Map(TEMAS);
        const abertos = await sequelize.query(
            `SELECT checagem, severidade, COUNT(*)::int AS qtd, MIN(primeira_vez) AS mais_antigo,
                    COUNT(*) FILTER (WHERE primeira_vez > now() - interval '26 hours')::int AS novos
               FROM bmax_auditoria_achados WHERE resolvido_em IS NULL GROUP BY checagem, severidade`, { type: QueryTypes.SELECT });
        const resolvidos7d = (await sequelize.query(
            `SELECT COUNT(*)::int AS n FROM bmax_auditoria_achados WHERE resolvido_em > now() - interval '7 days'`, { type: QueryTypes.SELECT }))[0].n;
        const ultimas = await sequelize.query(
            `SELECT iniciado_em, rodada, duracao_ms, total_achados, novos, resolvidos, email_enviado, (erro IS NOT NULL AND erro <> '') AS com_erro
               FROM bmax_auditoria_execucoes ORDER BY iniciado_em DESC LIMIT 4`, { type: QueryTypes.SELECT });
        const dias = d => Math.max(0, Math.floor((Date.now() - new Date(d).getTime()) / 86400000));
        res.json({
            gerado_em: new Date().toISOString(),
            ultimas_execucoes: ultimas,
            abertos: abertos.map(a => ({ tema: temas.get(a.checagem) || a.checagem, severidade: a.severidade, qtd: a.qtd, novos: a.novos, mais_antigo_dias: dias(a.mais_antigo) }))
                .sort((x, y) => ({ alta: 0, media: 1, baixa: 2 }[x.severidade] ?? 3) - ({ alta: 0, media: 1, baixa: 2 }[y.severidade] ?? 3) || y.qtd - x.qtd),
            total_abertos: abertos.reduce((t, a) => t + a.qtd, 0),
            resolvidos_7d: resolvidos7d,
        });
    } catch (err) {
        res.status(500).json({ error: "falha ao ler" });
    }
});

module.exports = router;
