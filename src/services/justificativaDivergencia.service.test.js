const J = require("./justificativaDivergencia.service");
const com = (nome, text, created_at = "2026-12-09T12:25:00Z") => ({ text, created_at, author: { name: nome } });
describe("justificativa de divergência Pipefy x ZEN", () => {
    test("caso Viviane: André explica a diferença entre ZEN e Pipefy", () => {
        const r = J.acharJustificativa([com("Ayrton Oliveira", "Agente PCI: não consegui classificar este lead"), com("André Coelho", "Diferença do valor ZEN com Pipefy devido a negociação com Julio. Pagamento extra direto para ele.")]);
        expect(r).toMatchObject({ por: "André Coelho", em: "2026-12-09" });
    });
    test("formato recomendado vale", () => { expect(J.acharJustificativa([com("André Coelho", "Divergência justificada: desconto de R$ 500 negociado")])).not.toBeNull(); });
    test("pessoa não autorizada não cala o alerta", () => { expect(J.acharJustificativa([com("Fulano", "Divergência justificada: qualquer coisa")])).toBeNull(); });
    test("autorizados ampliáveis por variável de ambiente", () => {
        process.env.AUDITOR_JUSTIFICADORES = "Maria Gestora";
        expect(J.acharJustificativa([com("Maria Gestora", "Divergência justificada: bonificação")])).not.toBeNull();
        delete process.env.AUDITOR_JUSTIFICADORES;
    });
    test("Julio e Bruno (primeiro nome) também são autorizados; outro nome não", () => {
        expect(J.acharJustificativa([com("Julio Silva", "Divergência justificada: bonificação")])).not.toBeNull();
        expect(J.acharJustificativa([com("Bruno Barichelo", "Divergência justificada: bonificação")])).not.toBeNull();
        expect(J.acharJustificativa([com("Brunella Souza", "Divergência justificada: bonificação")])).toBeNull();
    });
    test("comentário comum do autorizado não é justificativa", () => { expect(J.acharJustificativa([com("André Coelho", "Cliente confirmou o pedido")])).toBeNull(); });
});

test("valor da venda complementar no comentário", () => {
    expect(J.valorComplementar("Divergência justificada: venda complementar de R$ 24.500")).toBe(24500);
    expect(J.valorComplementar("divergencia justificada - venda complementar R$24.500,50")).toBe(24500.5);
    expect(J.valorComplementar("Divergência justificada: complementar de 3000")).toBe(3000);
    expect(J.valorComplementar("Divergência justificada: negociação extra")).toBeNull();
});
