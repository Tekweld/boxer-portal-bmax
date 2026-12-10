const B = require("./motorPciBlindagem.service");
const A = require("./motorPciAgente.service");

const hoje = new Date("2026-12-01T12:00:00Z");
const dias = n => new Date(hoje.getTime() - n * 86400000).toISOString();
const bmax = (o = {}) => ({ id: "500", fase: "Negociação", etiquetas: ["RD: BMAX"], criadoEm: dias(10), atualizadoEm: dias(2), revenda: "Mil Máquinas", representante: "Victor VLM", titulo: "Cliente", ...o });

describe("decidirBlindagem (prazo de 60 dias)", () => {
    test("card da revenda ATIVO (qualquer idade) blinda", () => {
        const r = B.decidirBlindagem({ outros: [bmax({ criadoEm: dias(200) })], hoje });
        expect(r.blindado).toBe(true); expect(r.tipo).toBe("card"); expect(r.revenda).toBe("Mil Máquinas");
    });
    test("card da revenda ENCERRADO há 30 dias ainda blinda; há 90 dias, não", () => {
        expect(B.decidirBlindagem({ outros: [bmax({ fase: "Perdidos | Sem Perfil", atualizadoEm: dias(30) })], hoje }).blindado).toBe(true);
        expect(B.decidirBlindagem({ outros: [bmax({ fase: "Venda Efetiva", atualizadoEm: dias(90) })], hoje }).blindado).toBe(false);
    });
    test("card sem a etiqueta RD: BMAX não blinda", () => {
        expect(B.decidirBlindagem({ outros: [bmax({ etiquetas: ["RD: Indústria"] })], hoje }).blindado).toBe(false);
    });
    test("negociação do Portal por revenda/representante: blinda só dentro de 60 dias", () => {
        expect(B.decidirBlindagem({ negociacoes: [{ papel: "revenda", revenda: "Luitex", em: dias(20) }], hoje }).blindado).toBe(true);
        expect(B.decidirBlindagem({ negociacoes: [{ papel: "revenda", revenda: "Luitex", em: dias(120) }], hoje }).blindado).toBe(false);
    });
    test("filial (outra unidade) NÃO blinda, só avisa", () => {
        const r = B.decidirBlindagem({ unidades: [{ id: "9", titulo: "Matriz SA" }], hoje });
        expect(r.blindado).toBe(false); expect(r.avisoUnidade).toMatch(/outra unidade/);
    });
    test("card ativo vale mais que encerrado", () => {
        const r = B.decidirBlindagem({ outros: [bmax({ id: "1", fase: "Venda Efetiva", atualizadoEm: dias(1) }), bmax({ id: "2" })], hoje });
        expect(r.cardId).toBe("2");
    });
});

describe("plano do lead blindado (v2: Perdidos + Sem PCI + André)", () => {
    const opcoes = { pci: ["PCI 10", "Sem PCI"], revenda: ["Mil Máquinas", "Sem revenda"], representante: ["Victor VLM", "Sem representante"], estado: [], segmento: [], classe: [], motivo: ["CONSUMIDOR FINAL/ INDICADO A REVENDA", "OUTROS"] };
    const analise = (c = {}) => ({ card: { id: "7", titulo: "Duplicado", fase: "Lead", pci: "PCI 10", revenda: null, representante: null, responsavel: "Carlos Alberto", ...c }, origem: { origem: "revenda", motivo: "x", blindado: { blindado: true, cardId: "500", revenda: "Mil Máquinas", representante: "Victor VLM", motivo: "CNPJ já está no funil BMAX (card 500, fase Negociação, revenda Mil Máquinas)" } }, geo: {}, resultado: { estado: "nao_se_aplica" } });
    test("marca Sem PCI, revenda e representante da dona, responsável André, motivo de perda e move para Perdidos", () => {
        const p = A.montarPlano(analise(), opcoes);
        expect(p.acao).toBe("blindado");
        const por = Object.fromEntries(p.campos.map(c => [c.campo, c.para]));
        expect(por.perfil_pci).toBe("Sem PCI"); expect(por.revenda_loja).toBe("Mil Máquinas"); expect(por.representante).toBe("Victor VLM");
        expect(por.respons_vel).toBe("André Coelho"); expect(por.motivo_de_perda).toBe("CONSUMIDOR FINAL/ INDICADO A REVENDA"); expect(por.observa_o_da_perda).toMatch(/Mil Máquinas/);
        expect(p.moverPara).toMatchObject({ id: "343661000" }); expect(p.faseOrigem.id).toBe("343660995");
        expect(p.comentario).toContain("BLINDADO"); expect(p.comentario).toContain("open-cards/500"); expect(p.mensagemCliente).toMatch(/não vende direto ao consumidor/);
    });
    test("o comentário vem bem preenchido: empresa, CNPJ, contato, máquina, aplicação, link da revenda e mensagem ao cliente", () => {
        const a = analise({ titulo: "Duplicado SA", cnpj: "11222333000181", cidade: "Bauru", estado: "SP", contato: "Maria", telefone: "14999990000", email: "m@x.com", maquina: "TIG 300", aplicacao: "Inox 304 1,5 mm", interesse: "Compra", oportunidade: "Quer orçamento" });
        const p = A.montarPlano(a, opcoes);
        for (const trecho of ["O que o cliente pediu", "Duplicado SA", "11222333000181", "Bauru/SP", "Maria", "TIG 300", "Inox 304", "Quer orçamento", "open-cards/500", "Mensagem sugerida ao cliente"]) expect(p.comentario).toContain(trecho);
        expect(p.lead).toMatchObject({ cnpj: "11222333000181", contato: "Maria", aplicacao: "Inox 304 1,5 mm" });
    });
    test("sobrescreve revenda/PCI errados do card (marcação clara) e guarda o valor anterior para desfazer", () => {
        const p = A.montarPlano(analise({ revenda: "Outra", pci: "PCI 10" }), opcoes);
        expect(p.desfazer.find(d => d.campo === "revenda_loja").valorAnterior).toBe("Outra");
        expect(p.desfazer.find(d => d.campo === "perfil_pci").valorAnterior).toBe("PCI 10");
    });
    test("responsável já é o André: não regrava", () => {
        expect(A.montarPlano(analise({ responsavel: "André Coelho" }), opcoes).campos.some(c => c.campo === "respons_vel")).toBe(false);
    });
    test("etiqueta de blindado só existe se configurada", () => {
        delete process.env.AGENTE_PCI_ETIQUETA_BLINDADO_ID;
        expect(A.montarPlano(analise(), opcoes).etiqueta).toBeNull();
        process.env.AGENTE_PCI_ETIQUETA_BLINDADO_ID = "777";
        expect(A.montarPlano(analise(), opcoes).etiqueta).toMatchObject({ id: "777" });
        delete process.env.AGENTE_PCI_ETIQUETA_BLINDADO_ID;
    });
});

describe("Revenda inativa não blinda (WST inadimplente, 10/12/2026)", () => {
    const { decidirBlindagem } = require("./motorPciBlindagem.service");
    const hoje = new Date("2026-12-10T12:00:00Z");
    const card = { id: "1", fase: "Em negociação", etiquetas: ["RD: BMAX"], criadoEm: "2026-12-01T00:00:00Z", atualizadoEm: "2026-12-05T00:00:00Z", revenda: "WST" };
    test("card aberto de revenda inativa: não blinda e avisa", () => {
        const r = decidirBlindagem({ outros: [card], hoje, inativas: new Set(["wst"]) });
        expect(r.blindado).toBe(false);
        expect(r.avisoInativa).toMatch(/WST/);
    });
    test("revenda ativa continua blindando; sem lista (falha de leitura) também", () => {
        expect(decidirBlindagem({ outros: [card], hoje, inativas: new Set(["outra"]) }).blindado).toBe(true);
        expect(decidirBlindagem({ outros: [card], hoje, inativas: null }).blindado).toBe(true);
    });
    test("inativa ignorada, mas outro vínculo ativo ainda blinda", () => {
        const outro = { ...card, id: "2", revenda: "Aldesoldas" };
        const r = decidirBlindagem({ outros: [card, outro], hoje, inativas: new Set(["wst"]) });
        expect(r.blindado).toBe(true); expect(r.revenda).toBe("Aldesoldas"); expect(r.avisoInativa).toMatch(/WST/);
    });
});
