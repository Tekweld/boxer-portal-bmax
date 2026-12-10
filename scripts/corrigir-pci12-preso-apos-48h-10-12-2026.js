// Correção pontual (10/12/2026) dos cards achados presos em "PCI 12" pelo
// script de diagnóstico (scripts/diag-pci12-preso-apos-48h-10-12-2026.js),
// vítimas do bug já corrigido em updateLeadPipefy (pipefyLeads.service.js):
// o robô de 48h gravava "PCI 12b" cru, que o campo PCI do CRM BOXER SOLDAS
// recusava em silêncio por exigir "PCI 12A"/"PCI 12B" maiúsculo.
//
// Só regrava o campo PCI (via updateLead -> updateLeadPipefy, já corrigido,
// que agora traduz pra maiúsculo sozinho) — NÃO mexe em fase nem em
// responsável, que já estavam certos (só o campo PCI ficou para trás).
//
// Por padrão roda em modo SIMULAÇÃO (só mostra o que faria). Pra gravar de
// verdade: APLICAR=sim node scripts/corrigir-pci12-preso-apos-48h-10-12-2026.js
//
// Precisa de DATABASE_URL/DB_DIALECT + PIPEFY_TOKEN (ou mapa_pipefy.json
// local) no ambiente, mesmo padrão dos outros scripts desta pasta.
require("dotenv").config({ quiet: true });
if (!process.env.CRM_PROVIDER) process.env.CRM_PROVIDER = "pipefy";

const APLICAR = String(process.env.APLICAR || "").toLowerCase() === "sim";

// Ids achados pelo diagnóstico de 10/12/2026 (6 presos). Lista fixa de
// propósito — o diagnóstico já foi revisado manualmente antes desta correção;
// rodar o diagnóstico de novo primeiro se quiser confirmar a lista atual.
const DEAL_IDS = [
    "1483406131", // FERRABRAZ
    "1477668089", // Dawn Equipamentos
    "1480338601", // Arxo
    "1480453932", // Bianca Trevizan (etapa "Perdidos | Sem Perfil" — só corrige o campo PCI, não mexe na etapa)
    "1487545212", // Davi de Almeida 36597729846
    "1487715144"  // Cosma do Brasil Produtos e Servicos Automotivos Ltda.
];

(async () => {
    const { getDealById, getCustomField, updateLead } = require("../src/services/rd.leads.service");

    console.log(`Modo: ${APLICAR ? "APLICANDO DE VERDADE" : "SIMULAÇÃO (nada será gravado)"}`);
    console.log(`Cards a corrigir: ${DEAL_IDS.length}\n`);

    const resultado = [];
    for (const dealId of DEAL_IDS) {
        try {
            const antes = await getDealById(dealId);
            const pciAntes = (getCustomField(antes, "PERFIL PCI") || "").trim();
            if (pciAntes.replace(/\s/g, "").toUpperCase() !== "PCI12") {
                resultado.push({ dealId, nome: antes.name, acao: "PULADO — PCI já não está mais em 'PCI 12'", pciAntes });
                continue;
            }

            if (!APLICAR) {
                resultado.push({ dealId, nome: antes.name, acao: "SIMULARIA gravar perfil-pci = 'PCI 12b'", pciAntes });
                continue;
            }

            await updateLead(dealId, { data: { custom_fields: { "perfil-pci": "PCI 12b" } } });
            const depois = await getDealById(dealId);
            const pciDepois = (getCustomField(depois, "PERFIL PCI") || "").trim();
            resultado.push({ dealId, nome: antes.name, acao: "GRAVADO", pciAntes, pciDepois });
        } catch (e) {
            resultado.push({ dealId, acao: "ERRO", erro: e.message });
        }
    }

    console.log(JSON.stringify(resultado, null, 2));
    process.exit(0);
})().catch(e => { console.error("ERRO", e.message); process.exit(1); });
