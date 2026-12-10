const { erroAprovacaoEmNome } = require("./saque.service");

describe("Aprovação de saque pedido em nome da revenda", () => {
    const sol = { por: "andre.coelho", papel: "adm" };
    test("pedido normal da revenda: os aprovadores de sempre podem", () => { expect(erroAprovacaoEmNome(null, { role: "representante", username: "x" })).toBeNull(); });
    test("quem pediu não aprova o próprio pedido (nem com caixa diferente)", () => {
        expect(erroAprovacaoEmNome(sol, { role: "adm", username: "andre.coelho" })).toMatch(/não pode aprová-lo/);
        expect(erroAprovacaoEmNome(sol, { role: "adm", username: "Andre.Coelho" })).toMatch(/não pode aprová-lo/);
    });
    test("outro administrador pode aprovar", () => { expect(erroAprovacaoEmNome(sol, { role: "adm", username: "outro.admin" })).toBeNull(); });
    test("representante não aprova pedido feito em nome da revenda", () => {
        expect(erroAprovacaoEmNome({ por: "rep1", papel: "representante" }, { role: "representante", username: "rep2" })).toMatch(/outro administrador/);
    });
});

describe("Revenda desativada bloqueia saque (WST, 10/12/2026)", () => {
    const sb = require("../config/supabaseSistemas");
    let espiao;
    afterEach(() => { if (espiao) espiao.mockRestore(); });
    const { revendaBloqueada } = require("./saque.service");
    test("todos os cadastros do nome inativos = bloqueada", async () => {
        espiao = jest.spyOn(sb, "sbSistemasService").mockResolvedValue([{ nome: "WST", ativo: false }]);
        await expect(revendaBloqueada("WST")).resolves.toBe(true);
    });
    test("algum cadastro ativo (grupo com outra loja ativa) = liberada", async () => {
        espiao = jest.spyOn(sb, "sbSistemasService").mockResolvedValue([{ nome: "Ultra 1", ativo: false }, { nome: "Ultra 2", ativo: true }]);
        await expect(revendaBloqueada("Ultra Maquinas")).resolves.toBe(false);
    });
    test("sem cadastro = liberada (contas antigas); falha na consulta = bloqueia por segurança", async () => {
        espiao = jest.spyOn(sb, "sbSistemasService").mockResolvedValue([]);
        await expect(revendaBloqueada("Antiga")).resolves.toBe(false);
        espiao.mockRejectedValue(new Error("rede"));
        await expect(revendaBloqueada("WST")).rejects.toThrow(/não liberado/);
    });
});
