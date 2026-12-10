// Somente leitura (10/12/2026) — achado do caso FERRABRAZ: o robô de 48h do
// PCI12 (aplicarCaminhoVenda -> updateLeadPipefy) gravava "PCI 12b" cru no
// campo PCI do pipe CRM BOXER SOLDAS, que só aceita "PCI 12A"/"PCI 12B"
// maiúsculo — o Pipefy recusava em silêncio, o card ficava preso em "PCI 12"
// pra sempre (fase/responsável mudavam, só o campo PCI não). Corrigido em
// src/services/pipefyLeads.service.js (updateLeadPipefy agora traduz via
// pciParaPipefy antes de gravar).
//
// Este script LISTA (não grava nada) todo deal que o robô já marcou como
// "auto_12b aplicado" (bmax_pci12_tracking.auto_12b_em) mas cujo PCI atual no
// Pipefy ainda está em "PCI 12" — ou seja, ficou preso pelo mesmo bug.
//
//   node scripts/diag-pci12-preso-apos-48h-10-12-2026.js
//
// Precisa de DATABASE_URL/DB_DIALECT (tabela de rastreio) e
// PIPEFY_TOKEN/PIPEFY_MAPA_JSON (ou mapa_pipefy.json local) + CRM_PROVIDER=pipefy
// (leitura do card atual) no ambiente — mesmo padrão já usado nos outros
// scripts de diagnóstico desta pasta.
require("dotenv").config({ quiet: true });
if (!process.env.CRM_PROVIDER) process.env.CRM_PROVIDER = "pipefy";

const { sequelize } = require("../src/database");
const { QueryTypes } = require("sequelize");

(async () => {
    try {
        const pendentesAuto12b = await sequelize.query(
            `SELECT deal_id, auto_12b_em, owner_original_nome
             FROM bmax_pci12_tracking
             WHERE auto_12b_em IS NOT NULL
             ORDER BY auto_12b_em`,
            { type: QueryTypes.SELECT }
        );

        console.log(`Rastreados com 12b automático aplicado: ${pendentesAuto12b.length}`);
        if (!pendentesAuto12b.length) { process.exit(0); }

        const { getDealById, getCustomField } = require("../src/services/rd.leads.service");

        const presos = [];
        const ok = [];
        const erros = [];

        for (const row of pendentesAuto12b) {
            try {
                const deal = await getDealById(row.deal_id);
                if (!deal) { erros.push({ dealId: row.deal_id, motivo: "card não encontrado" }); continue; }
                const pciAtual = (getCustomField(deal, "PERFIL PCI") || "").trim();
                const pciNorm = pciAtual.replace(/\s/g, "").toUpperCase();
                const info = {
                    dealId: row.deal_id,
                    nome: deal.name,
                    pciAtual,
                    etapa: deal.deal_stage && deal.deal_stage.name,
                    autoAplicadoEm: row.auto_12b_em,
                    ownerOriginal: row.owner_original_nome || ""
                };
                if (pciNorm === "PCI12") presos.push(info);
                else ok.push(info);
            } catch (e) {
                erros.push({ dealId: row.deal_id, motivo: e.message });
            }
        }

        console.log(`\nPRESOS em "PCI 12" mesmo após o 12b automático (${presos.length}):`);
        console.log(JSON.stringify(presos, null, 2));

        console.log(`\nOK (já com PCI correto, ${ok.length})`);
        console.log(`Erros ao consultar (${erros.length}):`);
        if (erros.length) console.log(JSON.stringify(erros, null, 2));

        process.exit(0);
    } catch (e) {
        console.error("ERRO", e.message);
        process.exit(1);
    }
})();
