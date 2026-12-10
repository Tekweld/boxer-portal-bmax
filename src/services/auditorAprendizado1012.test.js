// Ajustes de conhecimento do auditor pedidos pelo André em 10/12/2026
const { ehInfluenciador } = require("./influenciadores");
const { planejarRevendaRep, porqueNaoPreencheu } = require("./auditorCorrecoes.service");
const { acharConfirmacaoMudanca, ehConfirmacaoMudanca } = require("./justificativaDivergencia.service");

describe("influenciador de demanda no campo Representante", () => {
    afterEach(() => { delete process.env.AUDITOR_INFLUENCIADORES; });
    test("SANTOS é influenciador por padrão; lista configurável", () => {
        expect(ehInfluenciador("SANTOS")).toBe(true);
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
    test("máquina de interesse vazia explica revenda/representante/PCI", () => {
        const p = porqueNaoPreencheu({ maquina: "", acess: false, analise: null, pistas: { cnpjs: [] } });
        expect(p("Revenda/Loja")).toMatch(/Máquina de interesse vazia/);
        expect(p("Representante")).toMatch(/Máquina de interesse vazia/);
        expect(p("Classe de preço")).toMatch(/preço negociado/);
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
