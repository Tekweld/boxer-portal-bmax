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

// "Mudança correta" (André, 10/12/2026): um clique na aba Auditor diário encerra o aviso de mudança de PCI/produto/classe. Apaga a mudança registrada
// (o retrato do card já está atualizado, então ela não volta) e marca o achado como resolvido. Fica no log de auditoria quem confirmou.
router.post("/achados/:id/confirmar-mudanca", ...soAdmin, sensitiveActionRateLimit, async (req, res) => {
    try {
        const [a] = await sequelize.query(`SELECT id, chave, checagem, titulo FROM bmax_auditoria_achados WHERE id = :id AND resolvido_em IS NULL`, { replacements: { id: Number(req.params.id) }, type: QueryTypes.SELECT });
        if (!a) return res.status(404).json({ error: "Achado não encontrado ou já resolvido." });
        const m = /^mudanca:(\d+)$/.exec(a.chave || "");
        if (a.checagem !== "mudanca_campos" || !m) return res.status(400).json({ error: "Só aviso de mudança de PCI/produto/classe pode ser confirmado aqui." });
        await sequelize.query(`DELETE FROM bmax_auditoria_card_mudancas WHERE id = :m`, { replacements: { m: Number(m[1]) } });
        await sequelize.query(`UPDATE bmax_auditoria_achados SET resolvido_em = now() WHERE id = :id`, { replacements: { id: a.id } });
        const quem = (req.user && (req.user.username || req.user.email || req.user.name)) || "admin";
        try { await require("../services/audit.service").registrarAgente({ action: "auditor_mudanca_confirmada", entityType: "auditoria_achado", entityId: String(a.id), metadata: { chave: a.chave, titulo: a.titulo }, username: quem }); } catch (e) { /* log é complementar */ }
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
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
