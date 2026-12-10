// Ajustes de conhecimento do auditor pedidos pelo André em 10/12/2026
const { ehInfluenciador, nomesSemCadastro, mantemRepresentante, _definirCadastro } = require("./influenciadores");
const { planejarRevendaRep, porqueNaoPreencheu, maquinaDosTextos } = require("./auditorCorrecoes.service");
const { acharConfirmacaoMudanca, ehConfirmacaoMudanca } = require("./justificativaDivergencia.service");

describe("influenciador de demanda no campo Representante", () => {
    afterEach(() => { delete process.env.AUDITOR_INFLUENCIADORES; });
    beforeEach(() => _definirCadastro(["Caio P Mancini", "Victor VLM"]));
    afterAll(() => _definirCadastro(null));
    test("checagem 22: só cobra \"Outro\" e nome fora das opções do Pipefy", () => {
        const usados = new Map([["Caio P Mancini", 40], ["Joyce Florencio", 6], ["SANTOS", 2], ["Outro", 12], ["Sem representante", 90], ["Nome Antigo", 1]]);
        const r = nomesSemCadastro({ usados, opcoes: ["Sem representante", "Caio P Mancini", "Joyce Florencio", "SANTOS", "Outro"] });
        expect(r.map(x => x.nome)).toEqual(["Outro", "Nome Antigo"]);
    });
    test("robô mantém representante/funcionário Boxer de fora do BMax e influenciador; pode trocar vazio, Outro e representante BMax", () => {
        expect(mantemRepresentante("Joyce Florencio")).toBe(true);
        expect(mantemRepresentante("SANTOS")).toBe(true);
        expect(mantemRepresentante("Victor VLM")).toBe(false);
        expect(mantemRepresentante("Outro")).toBe(false);
        expect(mantemRepresentante("")).toBe(false);
        _definirCadastro(null);
        expect(mantemRepresentante("Victor VLM")).toBe(true);   // sem cadastro carregado: lado seguro
    });
    test("SANTOS e RPC - Robertinho são influenciadores por padrão; lista configurável", () => {
        expect(ehInfluenciador("SANTOS")).toBe(true);
        expect(ehInfluenciador("rpc robertinho")).toBe(true);
        expect(ehInfluenciador(" Santos ")).toBe(true);
        expect(ehInfluenciador("Caio P Mancini")).toBe(false);
        process.env.AUDITOR_INFLUENCIADORES = "Fulano de Tal, SANTOS";
        expect(ehInfluenciador("fulano de tal")).toBe(true);
    });
    test("auditor não avisa diferença com a cobertura quando o representante é influenciador (CASA DE CALHAS)", () => {
        const analise = { resultado: { estado: "definido", confianca: "alta", representante: "Caio P Mancini", revendasNoRaio: [{ nome: "Ultra Maquinas São Paulo 0002", km: 25 }] }, origem: { origem: "boxer" } };
        const comSantos = planejarRevendaRep({ revenda: "Ultra Maquinas São Paulo 0002", representante: "SANTOS", analise });
        expect(comSantos.avisos).toEqual([]);
        const comOutro = planejarRevendaRep({ revenda: "Ultra Maquinas São Paulo 0002", representante: "Victor VLM", analise });
        expect(comOutro.avisos.join(" ")).toMatch(/difere do da cobertura/);
    });
});

describe("motivo de não preencher (TUBOARTE)", () => {
    test("máquina de interesse vazia (e o Motor sem produto) explica revenda/representante/PCI", () => {
        const p = porqueNaoPreencheu({ maquina: "", acess: false, analise: { resultado: { estado: "indefinido" }, origem: { origem: "boxer" } }, pistas: { cnpjs: [] } });
        expect(p("Revenda/Loja")).toMatch(/Máquina de interesse vazia/);
        expect(p("Representante")).toMatch(/Máquina de interesse vazia/);
        expect(p("Classe de preço")).toMatch(/nota do ZEN/);
    });
    test("Motor com confiança média e lead de outra origem", () => {
        expect(porqueNaoPreencheu({ maquina: '["Hardmig 325"]', acess: false, analise: { resultado: { estado: "definido", confianca: "media" }, origem: { origem: "boxer" } } })("PCI")).toMatch(/confiança media/);
        expect(porqueNaoPreencheu({ maquina: '["Hardmig 325"]', acess: false, analise: { resultado: { estado: "definido", confianca: "alta" }, origem: { origem: "revenda" } } })("Representante")).toMatch(/origem "revenda"/);
    });
});

describe("Mudança confirmada por comentário (Ilton)", () => {
    const com = (nome, texto, em) => ({ author: { name: nome }, text: texto, created_at: em });
    test("reconhece as formas comuns", () => {
        expect(ehConfirmacaoMudanca("Mudança confirmada")).toBe(true);
        expect(ehConfirmacaoMudanca("mudanca de PCI correta, cliente comprou robô")).toBe(true);
        expect(ehConfirmacaoMudanca("mudou o PCI")).toBe(false);
    });
    test("só pessoa autorizada e só depois da mudança", () => {
        const desde = "2026-12-10T00:00:00Z";
        expect(acharConfirmacaoMudanca([com("André Coelho", "Mudança confirmada", "2026-12-10T15:00:00Z")], desde)).toMatchObject({ por: "André Coelho" });
        expect(acharConfirmacaoMudanca([com("Fulano", "Mudança confirmada", "2026-12-10T15:00:00Z")], desde)).toBeNull();
        expect(acharConfirmacaoMudanca([com("André Coelho", "Mudança confirmada", "2026-12-01T15:00:00Z")], desde)).toBeNull();
    });
});

describe("Máquina de interesse pelos textos do card (TUBOARTE)", () => {
    const OPC = ["Laser LQ1250", "Laser LQ1550", "Hardmig 555 MV", "Hardcut 82", "Hardcut 105X", "Migflex 250", "Consumíveis", "Outro", "Laser (modelo não informado)"];
    test("acha o modelo único em Aplicação/Notas", () => {
        expect(maquinaDosTextos(OPC, ["Plasma HARDCUT 82 CNC, 380 V.", "Comprou cut 82 + consumiveis"])).toBe("Hardcut 82");
        expect(maquinaDosTextos(OPC, ["quer a laser lq1550 para inox"])).toBe("Laser LQ1550");
    });
    test("dois modelos diferentes ou só genéricos: não adivinha", () => {
        expect(maquinaDosTextos(OPC, ["orçou Hardcut 82 e Hardmig 555 MV"])).toBeNull();
        expect(maquinaDosTextos(OPC, ["comprou consumíveis", "outro"])).toBeNull();
        expect(maquinaDosTextos(OPC, [""])).toBeNull();
    });
});

describe("Classe de preço pela nota do ZEN (tabela 2)", () => {
    const { montarTabela, classePelaNota } = require("./classePrecoNota.service");
    const mults = [];
    const boxerMaq = [0.82143, 0.85714, 0.87857, 0.89286, 0.91429, 0.928571], revMaq = [0.857143, 0.928571, 0.95, 0.964286, 0.978571, 1];
    const boxerLaser = [0.9814, 0.9906, 0.9969, 1.0032, 1.0063, 1.0095], revLaser = [0.9814, 1, 1.0226, 1.0462, 1.0673, 1.0893];
    boxerMaq.forEach((v, i) => mults.push({ segmento: "Boxer", categoria_grupo: "Máquinas", classe: i + 1, valor: v }));
    revMaq.forEach((v, i) => mults.push({ segmento: "Revenda", categoria_grupo: "Máquinas", classe: i + 1, valor: v }));
    boxerLaser.forEach((v, i) => mults.push({ segmento: "Boxer", categoria_grupo: "Laser", classe: i + 1, valor: v }));
    revLaser.forEach((v, i) => mults.push({ segmento: "Revenda", categoria_grupo: "Laser", classe: i + 1, valor: v }));
    const tab = montarTabela({
        prods: [{ codigo: "HC82", modelo: "HARDCUT82", pv_sp: 11750.44, categoria_id: 1 }, { codigo: "LQ1550", modelo: "LQ1550", pv_sp: 53382.99, categoria_id: 2 }, { codigo: "CONS", modelo: "Bico", pv_sp: 10, categoria_id: 3 }],
        cats: [{ id: 1, categoria_grupo: "Máquinas" }, { id: 2, categoria_grupo: "Laser" }, { id: 3, categoria_grupo: "Outros" }],
        ests: [{ uf: "SP", mult_4_icms: 1, mult_total: 1.5 }, { uf: "CE", mult_4_icms: 0.955, mult_total: 1.5 }],
        mults,
    });
    const preco = (pv, uf, m) => pv * tab.estados.get(uf).mult_4_icms / (1 - 1.5 / 100) * m;
    test("preço exato da Classe 4 (Boxer) vira Classe 4", () => {
        const v = preco(11750.44, "CE", 0.89286);
        const r = classePelaNota([{ produto_codigo: "HC82", quantidade: 1, valor_produto: v }], "CE", tab);
        expect(r.classe).toBe(4);
    });
    test("laser Classe 3 Boxer, por unidade com quantidade 2", () => {
        const v = preco(53382.99, "SP", 0.9969);
        expect(classePelaNota([{ produto_codigo: "LQ1550", quantidade: 2, valor_produto: 2 * v }], "SP", tab).classe).toBe(3);
    });
    test("preço que bate com Boxer C2 e Revenda C1 ao mesmo tempo: não preenche", () => {
        const v = preco(11750.44, "SP", 0.85714);
        const r = classePelaNota([{ produto_codigo: "HC82", quantidade: 1, valor_produto: v }], "SP", tab);
        expect(r.classe).toBeNull();
        expect(r.motivo).toMatch(/mais de uma classe/);
    });
    test("desconto especial abaixo da Classe 1 e nota sem máquina: não preenche e explica", () => {
        const v = preco(11750.44, "SP", 0.75);
        expect(classePelaNota([{ produto_codigo: "HC82", quantidade: 1, valor_produto: v }], "SP", tab).motivo).toMatch(/abaixo do preço da Classe 1/);
        expect(classePelaNota([{ produto_codigo: "CONS", quantidade: 5, valor_produto: 50 }], "SP", tab).motivo).toMatch(/não tem máquina/);
    });
});

describe("botões do e-mail para aviso de mudança", () => {
    const ML = require("./auditorMudancaLink.service");
    beforeAll(() => { process.env.AUDITOR_LINK_SECRET = "teste"; });
    test("link assinado valida; adulterado, de outra ação ou vencido não", () => {
        const u = new URL(ML.link(42, "certa"));
        const e = u.searchParams.get("e"), t = u.searchParams.get("t");
        expect(ML.validar("42", "certa", e, t)).toBeNull();
        expect(ML.validar("43", "certa", e, t)).toMatch(/inválido/);
        expect(ML.validar("42", "voltar", e, t)).toMatch(/inválido/);
        expect(ML.validar("42", "certa", e, t, (Number(e) + 1) * 1000)).toMatch(/vencido/);
    });
    test("valor anterior vira a opção do Pipefy; anterior vazio não oferece voltar", () => {
        expect(ML.opcaoPipefy("pci", "PCI12A")).toBe("PCI 12A");
        expect(ML.opcaoPipefy("classe", "6")).toBe("Classe 6");
        expect(ML.opcaoPipefy("produto", "maquinas")).toBe("Máquinas");
        const b = ML.linksDaMudanca({ id: 7, campo: "pci", antes: "", depois: "PCI10" });
        expect(b.certa).toMatch(/\/api\/auditor\/mudanca\/7\/certa/);
        expect(b.voltar).toBeNull();
    });
});

describe("Classe de preço pelo Valor total do card (sem nota)", () => {
    const { montarTabela, classePeloValor } = require("./classePrecoNota.service");
    const mults = [0.82143, 0.85714, 0.87857, 0.89286, 0.91429, 0.928571].map((v, i) => ({ segmento: "Boxer", categoria_grupo: "Máquinas", classe: i + 1, valor: v }));
    const tab = montarTabela({ prods: [{ codigo: "HC82", modelo: "HARDCUT82 - Corte plasma", pv_sp: 11750.44, categoria_id: 1 }], cats: [{ id: 1, categoria_grupo: "Máquinas" }], ests: [{ uf: "SP", mult_4_icms: 1, mult_total: 1.5 }], mults });
    const v4 = 11750.44 / 0.985 * 0.89286;
    test("valor = só a máquina, Classe 4; com 2 máquinas divide", () => {
        expect(classePeloValor({ valor: v4.toFixed(2), maquinas: ["Hardcut 82"], uf: "SP", tab }).classe).toBe(4);
        expect(classePeloValor({ valor: (2 * v4).toFixed(2), maquinas: ["Hardcut 82"], qtd: 2, uf: "SP", tab }).classe).toBe(4);
    });
    test("valor com frete, duas máquinas ou sem máquina: não marca", () => {
        expect(classePeloValor({ valor: (v4 + 350).toFixed(2), maquinas: ["Hardcut 82"], uf: "SP", tab }).classe).toBeNull();
        expect(classePeloValor({ valor: v4.toFixed(2), maquinas: ["Hardcut 82", "Hardmig 555 MV"], uf: "SP", tab }).classe).toBeNull();
        expect(classePeloValor({ valor: v4.toFixed(2), maquinas: ["Outro"], uf: "SP", tab }).classe).toBeNull();
    });
});

describe("classe do card x nota do ZEN: só informa", () => {
    const { achadosClasseXNota } = require("./auditor.service");
    const CN = require("./classePrecoNota.service");
    const mults = [0.82143, 0.85714, 0.87857, 0.89286, 0.91429, 0.928571].map((v, i) => ({ segmento: "Boxer", categoria_grupo: "Máquinas", classe: i + 1, valor: v }));
    const tab = CN.montarTabela({ prods: [{ codigo: "HC82", modelo: "HARDCUT82", pv_sp: 11750.44, categoria_id: 1 }], cats: [{ id: 1, categoria_grupo: "Máquinas" }], ests: [{ uf: "SP", mult_4_icms: 1, mult_total: 1.5 }], mults });
    const itens = [{ produto_codigo: "HC82", quantidade: 1, valor_produto: 11750.44 / 0.985 * 0.89286 }];
    const card = cls => ({ id: "9", title: "Cliente X", assignees: [{ name: "Carlos" }], fields: [{ field: { id: "classe_de_pre_o" }, value: cls }, { field: { id: "estado" }, value: "São Paulo (SP)" }] });
    test("classe 6 no card e nota da Classe 4: informa, com responsável", () => {
        const a = achadosClasseXNota([{ card: card("Classe 6"), itens }], tab, CN);
        expect(a).toHaveLength(1);
        expect(a[0].titulo).toMatch(/Classe 6.*Classe 4.*Carlos/);
    });
    test("classe igual, vazia ou sem nota: nada", () => {
        expect(achadosClasseXNota([{ card: card("Classe 4"), itens }, { card: card(""), itens }, { card: card("Classe 6"), itens: [] }], tab, CN)).toEqual([]);
    });
});
