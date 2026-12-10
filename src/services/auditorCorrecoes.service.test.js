jest.mock("../database", () => ({ sequelize: { query: jest.fn() } }));

const C = require("./auditorCorrecoes.service");
const ANDRE = "andre.coelho@boxersoldas.com.br", CARLOS = "vendas.2@boxersoldas.com.br", MAX = "max.santos@boxersoldas.com.br";
const card = (o = {}) => ({ id: "1", titulo: "Card", fase: "Lead", etiquetas: [], pci: "", header: [], form: [], ...o });

describe("modo", () => {
    test("padrão é simulação; só 'ligado' grava", () => {
        expect(C.modoAtual({})).toBe("simulacao");
        expect(C.modoAtual({ AUDITOR_CORRECOES: "ligado" })).toBe("ligado");
        expect(C.modoAtual({ AUDITOR_CORRECOES: "qualquer" })).toBe("simulacao");
    });
});

describe("planejarEtiqueta (só acrescenta, só em card aberto)", () => {
    test('"Qualificado" e "Via IA" sem funil recebem RD: Indústria', () => {
        expect(C.planejarEtiqueta(card({ etiquetas: ["Qualificado"] })).acao).toBe("adicionar");
        expect(C.planejarEtiqueta(card({ etiquetas: ["Qualificado", "Via IA (WhatsApp)", "⚠ Incompleto"] })).acao).toBe("adicionar");
        expect(C.planejarEtiqueta(card({ etiquetas: ["Meta Ads", "Qualificado"] })).acao).toBe("adicionar");
    });
    test("já tem Indústria ou outro funil: não mexe", () => {
        expect(C.planejarEtiqueta(card({ etiquetas: ["RD: Indústria", "Qualificado"] })).acao).toBe("nada");
        for (const f of ["RD: BMAX", "RD: SDR", "RD: Revenda"]) expect(C.planejarEtiqueta(card({ etiquetas: [f, "Qualificado"] })).acao).toBe("nada");
    });
    test("card vendido ou perdido nunca recebe a etiqueta (entraria na comissão)", () => {
        expect(C.planejarEtiqueta(card({ fase: "Venda Efetiva", etiquetas: ["Qualificado"] })).acao).toBe("nada");
        expect(C.planejarEtiqueta(card({ fase: "Perdidos | Sem Perfil", etiquetas: ["Qualificado"] })).acao).toBe("nada");
    });
    test("sem etiqueta: PCI da Indústria acrescenta; PCI de revenda ou vazio é dúvida", () => {
        expect(C.planejarEtiqueta(card({ pci: "PCI 6" })).acao).toBe("adicionar");
        expect(C.planejarEtiqueta(card({ pci: "PCI 12A" })).acao).toBe("adicionar");
        expect(C.planejarEtiqueta(card({ pci: "PCI 14" })).acao).toBe("duvida");
        expect(C.planejarEtiqueta(card({ pci: "" })).acao).toBe("duvida");
    });
    test("etiqueta de campanha sozinha, sem PCI: o auditor não decide; com PCI da Indústria, acrescenta", () => {
        expect(C.planejarEtiqueta(card({ etiquetas: ["Meta Ads"] })).acao).toBe("nada");
        expect(C.planejarEtiqueta(card({ etiquetas: ["Meta Ads"], pci: "PCI 6" })).acao).toBe("adicionar");
    });
    test('card só com "12A – Revenda atende" e PCI 12A (caso Terraplenagem Três Irmãos) recebe a etiqueta', () => {
        expect(C.planejarEtiqueta(card({ etiquetas: ["12A – Revenda atende"], pci: "PCI 12A" })).acao).toBe("adicionar");
    });
});

describe("remoção só do que o auditor inseriu", () => {
    test("remove a Indústria que ele pôs quando o card passou a ser BMAX", () => {
        expect(C.deveRemoverEtiquetaInserida(card({ etiquetas: ["RD: Indústria", "RD: BMAX"] }), true)).toBe(true);
    });
    test("nunca remove etiqueta que já estava (não inserida por ele)", () => {
        expect(C.deveRemoverEtiquetaInserida(card({ etiquetas: ["RD: Indústria", "RD: BMAX"] }), false)).toBe(false);
    });
    test("não remove se o card continua só da Indústria", () => {
        expect(C.deveRemoverEtiquetaInserida(card({ etiquetas: ["RD: Indústria", "Qualificado"] }), true)).toBe(false);
    });
});

describe("planejarPci (motor com confiança alta)", () => {
    const analise = (codigo, confianca = "alta", origem = "boxer", estado = "definido") => ({ resultado: { estado, codigo, confianca }, origem: { origem } });
    test("corrige PCI 1 a 11 e preenche vazio quando o motor tem confiança alta", () => {
        expect(C.planejarPci({ pciCard: "PCI 4", analise: analise(6) })).toEqual({ de: "PCI 4", para: "PCI 6", codigo: 6 });
        expect(C.planejarPci({ pciCard: "", analise: analise(6) }).para).toBe("PCI 6");
    });
    test("não mexe com confiança menor, dúvida, origem revenda ou PCI igual", () => {
        expect(C.planejarPci({ pciCard: "PCI 4", analise: analise(6, "media") })).toBeNull();
        expect(C.planejarPci({ pciCard: "PCI 4", analise: analise(6, "alta", "revenda") })).toBeNull();
        expect(C.planejarPci({ pciCard: "PCI 4", analise: analise(null, "alta", "boxer", "duvida") })).toBeNull();
        expect(C.planejarPci({ pciCard: "PCI 6", analise: analise(6) })).toBeNull();
    });
    test("nunca sobrescreve 12/12A/12B, 13 a 16 e X, nem grava PCI 12", () => {
        for (const p of ["PCI 12", "PCI 12A", "PCI 12B", "PCI 13", "PCI 15", "PCI X"]) expect(C.planejarPci({ pciCard: p, analise: analise(6) })).toBeNull();
        expect(C.planejarPci({ pciCard: "PCI 4", analise: analise(12) })).toBeNull();
    });
});

describe("planejarResponsavel (os dois campos)", () => {
    const esp = (email, nome, firme) => ({ email, nome, firme, motivo: "regra" });
    test("PCI 12/12A (regra firme): grava André nos dois, mesmo com os campos iguais em outra pessoa", () => {
        expect(C.planejarResponsavel({ header: [CARLOS], form: [CARLOS], esperado: esp(ANDRE, "André Coelho", true) })).toMatchObject({ acao: "definir", para: ANDRE });
        expect(C.planejarResponsavel({ header: [ANDRE], form: [ANDRE], esperado: esp(ANDRE, "André Coelho", true) }).acao).toBe("nada");
    });
    test("PCI 1 a 11 (motor): campos incoerentes recebem o vendedor do município; campos iguais em outra pessoa são respeitados", () => {
        expect(C.planejarResponsavel({ header: [CARLOS], form: [], esperado: esp(MAX, "Max", false) })).toMatchObject({ acao: "definir", para: MAX });
        expect(C.planejarResponsavel({ header: [], form: [], esperado: esp(MAX, "Max", false) })).toMatchObject({ acao: "definir", para: MAX });
        expect(C.planejarResponsavel({ header: [CARLOS], form: [CARLOS], esperado: esp(MAX, "Max", false) }).acao).toBe("nada");   // campos iguais em outra pessoa: troca deliberada, respeita (caso Edvaldo/Lucas, 03/12)
    });
    test("sem regra do PCI: copia o campo preenchido para o vazio; divergência ou vazio nos dois é dúvida", () => {
        expect(C.planejarResponsavel({ header: [CARLOS], form: [], esperado: null })).toMatchObject({ acao: "copiar", para: CARLOS });
        expect(C.planejarResponsavel({ header: [], form: [MAX], esperado: null })).toMatchObject({ acao: "copiar", para: MAX });
        expect(C.planejarResponsavel({ header: [CARLOS], form: [MAX], esperado: null }).acao).toBe("duvida");
        expect(C.planejarResponsavel({ header: [], form: [], esperado: null }).acao).toBe("duvida");
        expect(C.planejarResponsavel({ header: [ANDRE, CARLOS], form: [ANDRE], esperado: null }).acao).toBe("duvida");
        expect(C.planejarResponsavel({ header: [], form: ["?fulano"], esperado: null }).acao).toBe("duvida");
    });
});

describe("leitura do card", () => {
    test("campo Responsável do formulário é lista JSON de nomes; casa com o membro pelo nome (sem espaço sobrando)", () => {
        const m = C.indexarMembros([{ id: "308413442", name: "Carlos Alberto Fernandes ", email: "VENDAS.2@boxersoldas.com.br" }]);
        const e = C.estadoDoCard({ id: "9", title: "T", current_phase: { name: "Lead" }, labels: [{ name: "Qualificado" }], assignees: [{ email: "vendas.2@boxersoldas.com.br" }],
            fields: [{ field: { id: "respons_vel" }, value: '["Carlos Alberto Fernandes "]' }, { field: { id: "perfil_pci" }, value: "PCI 6" }] }, m);
        expect(e).toMatchObject({ header: [CARLOS], form: [CARLOS], pci: "PCI 6", etiquetas: ["Qualificado"], fase: "Lead" });
        expect(C.nomesDoCampoResponsavel("[]")).toEqual([]);
        expect(C.nomesDoCampoResponsavel(null)).toEqual([]);
    });
});

describe("lead que quer ser revendedor (caso Nelson Ferramentas)", () => {
    test('interesse "Revenda" sem etiqueta de funil recebe RD: Revenda, mesmo com PCI vazio', () => {
        const r = C.planejarEtiqueta(card({ interesse: "Revenda" }));
        expect(r.acao).toBe("adicionar");
        expect(r.etiqueta.name).toBe("RD: Revenda");
    });
    test("com etiqueta de funil já definida, não mexe", () => {
        expect(C.planejarEtiqueta(card({ interesse: "Revenda", etiquetas: ["RD: Revenda"] })).acao).toBe("nada");
        expect(C.planejarEtiqueta(card({ interesse: "Revenda", etiquetas: ["RD: Indústria"] })).acao).toBe("nada");
    });
});

describe("responsável escrito pelo Portal no comentário do card", () => {
    const com = (text, created_at = "2026-12-02T20:19:32Z") => ({ text, created_at });
    test('"responsável Revenda" é lido; "não informado" é ignorado; vale o mais antigo com nome', () => {
        const lista = [
            com("[Tarefa · task · prazo sem prazo · responsável não informado]\nLead BMAX", "2026-12-02T20:19:31Z"),
            com("[Tarefa · task · prazo sem prazo · responsável Revenda]\nRevenda conduz o atendimento", "2026-12-02T20:19:32Z"),
            com("ORCAMENTO anexado no Portal BMAX", "2026-12-02T20:19:32Z"),
        ];
        expect(C.responsavelDosComentarios(lista)).toBe("Revenda");
        expect(C.responsavelDosComentarios([com("sem nada")])).toBeNull();
        expect(C.responsavelDosComentarios([])).toBeNull();
    });
});

describe("completar Segmento e Estado de card de revenda", () => {
    const opcoes = { segmento: ["Máquinas", "Laser", "Robo"], estado: ["São Paulo (SP)", "Minas Gerais (MG)"] };
    const analise = (seg, uf, fraca = false, confianca = "alta") => ({ resultado: { segmentoSugerido: seg }, produto: { fraca, confianca }, geo: { uf } });
    test("preenche o que falta, com o texto exato das opções do Pipefy", () => {
        const r = C.planejarCampos({ c: card({ segmento: "", estado: "" }), analise: analise("Laser", "SP"), opcoes });
        expect(r.map(x => [x.campo, x.para])).toEqual([["segmento_de_produto", "Laser"], ["estado", "São Paulo (SP)"]]);
    });
    test("não sobrescreve o que já existe nem usa produto deduzido de dica fraca", () => {
        expect(C.planejarCampos({ c: card({ segmento: "Laser", estado: "São Paulo (SP)" }), analise: analise("Máquinas", "MG"), opcoes })).toEqual([]);
        expect(C.planejarCampos({ c: card({ segmento: "", estado: "" }), analise: analise("Máquinas", null, true), opcoes })).toEqual([]);
        expect(C.planejarCampos({ c: card({ segmento: "", estado: "" }), analise: analise("Máquinas", null, false, "media"), opcoes })).toEqual([]);   // só com certeza
    });
});

describe("caminho dos comentários (regra 'Boxer vende' de 03/12/2026)", () => {
    const { caminhoDosComentarios } = require("./auditorCorrecoes.service");
    it("lê 'Boxer vende' e 'Revenda vende'", () => {
        expect(caminhoDosComentarios([{ created_at: "1", text: "[Tarefa] Lead trazido pela revenda (PCI 14). Caminho: Boxer vende e a revenda ganha comissao." }])).toBe("BOX+REV>IND");
        expect(caminhoDosComentarios([{ created_at: "1", text: "Caminho: Revenda vende." }])).toBe("BOX>REV");
        expect(caminhoDosComentarios([{ created_at: "1", text: "sem nada" }])).toBeNull();
        expect(caminhoDosComentarios(null)).toBeNull();
    });
});

describe("CEP vazio (03/12/2026)", () => {
    const opcoes = { segmento: [], estado: [] };
    it("CEP digitado no campo Cidade vai para o CEP e a cidade vem do CEP", () => {
        const r = C.planejarCampos({ c: { cep: "", cidade: "CEP 18730-000", segmento: "x", estado: "y" }, analise: null, opcoes, cepInfo: { cidade: "Itaí" }, soCep: true });
        expect(r).toEqual([expect.objectContaining({ campo: "cep", para: "18730000" }), expect.objectContaining({ campo: "cidade", para: "Itaí" })]);
    });
    it("sem CEP em lugar nenhum: usa o CEP do cadastro do CNPJ", () => {
        const r = C.planejarCampos({ c: { cep: "", cidade: "Itaí" }, analise: { geo: { cep: "18734280", fonteCnpj: "BrasilAPI" } }, opcoes, soCep: true });
        expect(r).toEqual([expect.objectContaining({ campo: "cep", para: "18734280" })]);
    });
    it("CEP já preenchido: não mexe", () => {
        expect(C.planejarCampos({ c: { cep: "13015000", cidade: "CEP 1" }, analise: null, opcoes, soCep: true })).toEqual([]);
    });
});

describe("CEP digitado na Cidade de outra região do CNPJ (03/12/2026)", () => {
    it("CEP digitado que não bate com a região do CNPJ e não é consultável: usa o cadastro do CNPJ", () => {
        const r = C.planejarCampos({ c: { cep: "", cidade: "CEP 99999-000" }, analise: { geo: { cep: "18734280", cidade: "ITAI", fonteCnpj: "BrasilAPI" } }, opcoes: {}, cepInfo: null, soCep: true });
        expect(r).toEqual([expect.objectContaining({ campo: "cep", para: "18734280" }), expect.objectContaining({ campo: "cidade", para: "Itai" })]);
    });
});

describe("CEP geral de município pequeno digitado na Cidade (caso Edvaldo)", () => {
    it("CEP não consultável mas da mesma região do CNPJ: usa o digitado", () => {
        const r = C.planejarCampos({ c: { cep: "", cidade: "CEP 18730-000" }, analise: { geo: { cep: "18734280", cidade: "ITAI", fonteCnpj: "BrasilAPI" } }, opcoes: {}, cepInfo: null, soCep: true });
        expect(r).toEqual([expect.objectContaining({ campo: "cep", para: "18730000" }), expect.objectContaining({ campo: "cidade", para: "Itai" })]);
    });
});

describe("CEP escrito nas notas/comentários e cards vendidos (03/12/2026)", () => {
    test("CEP das notas vai para o campo CEP; cidade só se estiver vazia", () => {
        const geo = { geo: { cep: "13015999", cidade: "CAMPINAS", fonteCnpj: "BrasilAPI" } };
        expect(C.planejarCampos({ c: { cep: "", cidade: "" }, analise: geo, opcoes: {}, cepInfo: { cidade: "Campinas" }, soCep: true, cepTexto: "13015000" }))
            .toEqual([expect.objectContaining({ campo: "cep", para: "13015000", origem: expect.stringMatching(/notas/) }), expect.objectContaining({ campo: "cidade", para: "Campinas" })]);
        const r = C.planejarCampos({ c: { cep: "", cidade: "Sorocaba" }, analise: geo, opcoes: {}, cepInfo: { cidade: "Campinas" }, soCep: true, cepTexto: "13015000" });
        expect(r.map(x => x.campo)).toEqual(["cep"]);
    });
    test("CEP das notas de outra região do CNPJ e não consultável: não usa, cai no CEP do CNPJ", () => {
        const r = C.planejarCampos({ c: { cep: "", cidade: "" }, analise: { geo: { cep: "13015999", cidade: "CAMPINAS", fonteCnpj: "BrasilAPI" } }, opcoes: {}, cepInfo: null, soCep: true, cepTexto: "99999000" });
        expect(r[0]).toEqual(expect.objectContaining({ campo: "cep", para: "13015999" }));
    });
    const vend = (nome, campos) => ({ id: nome, title: nome, updated_at: new Date().toISOString(), current_phase: { name: "Venda Efetiva" }, fields: Object.entries(campos).map(([id, value]) => ({ field: { id }, value })) });
    const deps = (extra = {}) => ({ papeis: new Map(), comentarios: async () => [], contextoMotor: async () => ({}), motor: {}, pipefyFetch: async () => ({ card: { fields: [], phases_history: [] } }), updateCardField: jest.fn(), createComment: jest.fn(), ...extra });
    test("vendido antigo (legado) não é tocado nem gera alerta; só conta", async () => {
        const d = deps();
        const r = await C.verificarVendidos([vend("Antigo", { cnpj: "", data_de_cria_o_rd: "10/01/2026", data_de_fechamento: "10/01/2026" })], d, { aplicar: true });
        expect(r).toMatchObject({ total: 1, incompletos: 1, antigos: 1, recentes: 0, alertas: [] });
        expect(d.updateCardField).not.toHaveBeenCalled();
    });
    test("venda nova: grava CNPJ único das notas e Valor de produto único; o que não tem certeza vira alerta", async () => {
        const d = deps();
        const novo = vend("Novo", { cep: "13015000", cnpj: "", perfil_pci: "PCI 5", valor_total: "", data_de_fechamento: "03/12/2026", notas: "cnpj 11.222.333/0001-81", produtos: "1x LQ 1250 — R$ 40.000,00", revenda_loja: "Suprimig", classe_de_pre_o: "Classe 6", respons_vel: "Ana" });
        const feitos = [];
        const r = await C.verificarVendidos([novo, vend("Ok", { cep: "13015000", cnpj: "11222333000181", perfil_pci: "PCI 5", valor_total: "9,00", data_de_fechamento: "03/12/2026", revenda_loja: "Sem revenda", representante: "Sem representante", classe_de_pre_o: "Classe 6", respons_vel: "Ana" })], d, { aplicar: true, feito: (c, t) => feitos.push(t) });
        expect(d.updateCardField).toHaveBeenCalledWith("Novo", "cnpj", "11222333000181");
        expect(d.updateCardField).toHaveBeenCalledWith("Novo", "valor_total", "40.000,00");
        expect(d.createComment).toHaveBeenCalledTimes(1);
        expect(r.corrigidos).toBe(2);
        expect(r.alertas).toHaveLength(1);
        expect(r.alertas[0].motivo).toMatch(/Representante/);
        expect(feitos).toHaveLength(2);
    });
    test("janela do Portal: criado desde 01/05/2026 ou vendido com fechamento desde 01/09/2026", () => {
        const f = (campos, created_at) => ({ created_at, fields: Object.entries(campos).map(([id, value]) => ({ field: { id }, value })) });
        expect(C.dentroDaJanelaPortal(f({ data_de_cria_o_rd: "02/05/2026" }))).toBe(true);
        expect(C.dentroDaJanelaPortal(f({}, "2026-11-30T10:00:00Z"))).toBe(true);                       // card nativo do Pipefy: usa a data do Pipefy
        expect(C.dentroDaJanelaPortal(f({ data_de_cria_o_rd: "10/01/2026", data_de_fechamento: "25/09/2026" }))).toBe(true);
        expect(C.dentroDaJanelaPortal(f({ data_de_cria_o_rd: "10/01/2026", data_de_fechamento: "31/08/2026" }))).toBe(false);
        expect(C.dentroDaJanelaPortal(f({ data_de_cria_o_rd: "30/04/2026" }))).toBe(false);
    });
    test("venda dentro da janela mas anterior a 03/12: campo VAZIO é preenchido (janela do projeto); nada com valor é trocado", async () => {
        const d = deps();
        const hist = vend("Historico", { cnpj: "", perfil_pci: "PCI 5", valor_total: "1,00", data_de_cria_o_rd: "10/06/2026", data_de_fechamento: "22/06/2026", notas: "cnpj 11.222.333/0001-81", revenda_loja: "Sem revenda", representante: "Sem representante", classe_de_pre_o: "Classe 6", respons_vel: "Ana" });
        const r = await C.verificarVendidos([hist], d, { aplicar: true });
        expect(d.updateCardField).toHaveBeenCalledWith("Historico", "cnpj", "11222333000181");
        expect(d.updateCardField).toHaveBeenCalledTimes(1);
        expect(r.historicos).toBe(1); expect(r.corrigidos).toBe(1);
        
    });
    test("classe de preço vazia é alerta (nunca preenchida pelo auditor)", async () => {
        const d = deps();
        const v = vend("SemClasse", { cep: "13015000", cnpj: "11222333000181", perfil_pci: "PCI 5", valor_total: "9,00", data_de_fechamento: "04/12/2026", revenda_loja: "Sem revenda", representante: "Sem representante", respons_vel: "Ana" });
        const r = await C.verificarVendidos([v], d, { aplicar: true });
        expect(d.updateCardField).not.toHaveBeenCalled();
        expect(r.alertas[0].motivo).toMatch(/Classe de preço/);
    });
    test("modo simulação: não grava nada", async () => {
        const d = deps();
        await C.verificarVendidos([vend("Novo", { cnpj: "", perfil_pci: "PCI 5", valor_total: "1,00", data_de_fechamento: "03/12/2026", notas: "cnpj 11.222.333/0001-81" })], d, { aplicar: false });
        expect(d.updateCardField).not.toHaveBeenCalled();
    });
    test("valorDosProdutos só aceita uma linha 1x", () => {
        expect(C.valorDosProdutos("1x LQ 1550 — R$ 56.500,00")).toBe("56.500,00");
        expect(C.valorDosProdutos("2x LQ — R$ 10,00")).toBeNull();
        expect(C.valorDosProdutos("1x A — R$ 1,00\n1x B — R$ 2,00")).toBeNull();
    });
});

describe("planejarPci com confiança média quando o PCI atual é de outro produto (03/12/2026)", () => {
    const an = (conf, produto, cod = 6) => ({ origem: { origem: "boxer" }, produto: { produto }, resultado: { estado: "definido", confianca: conf, codigo: cod } });
    test("PCI de robô num lead de laser (confiança média): corrige", () => {
        expect(C.planejarPci({ pciCard: "PCI 1", analise: an("media", "laser") })).toEqual({ de: "PCI 1", para: "PCI 6", codigo: 6 });
    });
    test("confiança média com PCI do mesmo produto, ou PCI vazio: não mexe", () => {
        expect(C.planejarPci({ pciCard: "PCI 5", analise: an("media", "laser") })).toBeNull();
        expect(C.planejarPci({ pciCard: "", analise: an("media", "laser") })).toBeNull();
    });
    test("confiança baixa nunca corrige", () => {
        expect(C.planejarPci({ pciCard: "PCI 1", analise: an("baixa", "laser") })).toBeNull();
    });
});

describe("coerência de revenda e representante com o Motor (09/12/2026)", () => {
    const an = (extra = {}, origem = "boxer", conf = "alta") => ({ origem: { origem }, resultado: { estado: "definido", confianca: conf, revenda: { nome: "Suprimig", km: 12 }, revendasNoRaio: [{ nome: "Suprimig", km: 12 }], representante: "Caio P Mancini", ...extra } });
    const opcoes = { revenda: ["Sem revenda", "Suprimig"], representante: ["Sem representante", "Caio P Mancini"] };
    test("'Sem revenda' com revenda no raio e 'Sem representante' com cobertura: corrige os dois", () => {
        const r = C.planejarRevendaRep({ revenda: "Sem revenda", representante: "Sem representante", analise: an(), opcoes });
        expect(r.plano.map(x => [x.campo, x.para])).toEqual([["revenda_loja", "Suprimig"], ["representante", "Caio P Mancini"]]);
    });
    test("Sem revenda e sem revenda no raio / Sem representante e sem cobertura: coerente, nada a fazer", () => {
        const r = C.planejarRevendaRep({ revenda: "Sem revenda", representante: "Sem representante", analise: an({ revenda: null, revendasNoRaio: [], representante: null }), opcoes });
        expect(r).toEqual({ plano: [], avisos: [] });
    });
    test("revenda e representante reais diferentes do Motor: só avisa, não corrige", () => {
        require("./influenciadores")._definirCadastro(["Fulano"]);   // representante BMax: a diferença com a cobertura é avisada
        const r = C.planejarRevendaRep({ revenda: "Outra", representante: "Fulano", analise: an(), opcoes });
        expect(r.plano).toEqual([]); expect(r.avisos).toHaveLength(2);
        require("./influenciadores")._definirCadastro(["Outro BMax"]);   // representante de fora do BMax: mantido, sem aviso
        expect(C.planejarRevendaRep({ revenda: "Outra", representante: "Fulano", analise: an(), opcoes }).avisos).toHaveLength(1);
        require("./influenciadores")._definirCadastro(null);
    });
    test("confiança média, lead de revenda ou item acessório: não julga", () => {
        expect(C.planejarRevendaRep({ revenda: "Sem revenda", representante: "Sem representante", analise: an({}, "boxer", "media"), opcoes })).toEqual({ plano: [], avisos: [] });
        expect(C.planejarRevendaRep({ revenda: "Sem revenda", representante: "x", analise: an({}, "revenda"), opcoes }).plano).toEqual([]);
        expect(C.planejarRevendaRep({ revenda: "Sem revenda", representante: "x", analise: { ...an(), catalogo: { tipo: "acessorio" } }, opcoes }).plano).toEqual([]);
    });
});

describe("rodízio dos casos por rodada (09/12/2026)", () => {
    test("até o limite não gira; acima, avança `max` por janela de 6 h e dá a volta sem deixar ninguém para trás", () => {
        expect(C.rodizioInicio(10, 15, 0)).toBe(0);
        const seis = 6 * 3600 * 1000, n = 40, max = 15, vistos = new Set();
        for (let i = 0; i < 3; i++) { const ini = C.rodizioInicio(n, max, i * seis); C.girar([...Array(n).keys()], ini).slice(0, max).forEach(x => vistos.add(x)); }
        expect(vistos.size).toBe(n);
    });
});

describe("consumível/acessório em card aberto e aviso de venda (09/12/2026)", () => {
    const aberto = (pci, maq) => ({ id: "9", title: "Lead", created_at: new Date().toISOString(), current_phase: { name: "Negociação" }, fields: [["perfil_pci", pci], ["segmento_de_produto", "Máquinas"], ["m_quina_de_interesse", JSON.stringify([maq])], ["data_de_cria_o_rd", "01/12/2026"]].map(([id, value]) => ({ field: { id }, value })) });
    const mk = () => ({ pipefyFetch: async () => ({ card: { fields: [{ field: { id: "perfil_pci" }, value: "PCI 12A" }, { field: { id: "segmento_de_produto" }, value: "Máquinas" }] } }), updateCardField: jest.fn(), createComment: jest.fn() });
    test("consumível em PCI 12A volta para Sem PCI + Não se aplica", async () => {
        const d = mk();
        const r = await C.verificarAcessoriosAbertos([aberto("PCI 12A", "Consumíveis")], d, { aplicar: true });
        expect(r.corrigidos).toBe(1);
        expect(d.updateCardField).toHaveBeenCalledWith("9", "perfil_pci", "Sem PCI");
        expect(d.updateCardField).toHaveBeenCalledWith("9", "segmento_de_produto", "Não se aplica");
    });
    test("máquina de verdade em PCI 12A não é tocada", async () => {
        const d = mk();
        const r = await C.verificarAcessoriosAbertos([aberto("PCI 12A", "Hardmig 325 Flex")], d, { aplicar: true });
        expect(r.corrigidos).toBe(0); expect(d.updateCardField).not.toHaveBeenCalled();
    });
});
