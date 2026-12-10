const { avaliarVenda, avaliarVendas, ehTeste, produtoCompativel } = require("./vendasZen.service");
const C = require("../config/constants");

const card = (o = {}) => ({ id: "1", nome: "Cliente", cnpj: "11222333000181", valor: 10000, criadoEm: "2026-11-01", fechadoEm: "2026-11-10", ...o });
const nf = (numero, total, data = "2026-11-10") => ({ numero, total, data });

describe("avaliarVenda", () => {
    test("nota de valor igual confirma", () => {
        expect(avaliarVenda(card(), [nf("1", 10000)]).estado).toBe("ok");
    });
    test("soma de notas do mesmo pedido confirma", () => {
        const r = avaliarVenda(card(), [nf("1", 6000), nf("2", 4000), nf("3", 999)]);
        expect(r.estado).toBe("ok_soma");
        expect(r.nota).toBe("1 + 2");
    });
    test("até 1% de diferença é aceita", () => {
        expect(avaliarVenda(card(), [nf("1", 10090)]).estado).toBe("ok");
        expect(avaliarVenda(card(), [nf("1", 9910)]).estado).toBe("ok");
    });
    test("acima de 1% NÃO liga a nota: só pista (regra de 10/12/2026)", () => {
        for (const v of [10300, 6000]) {
            const r = avaliarVenda(card(), [nf("1", v)]);
            expect(r.estado).toBe("valor_diverge");
            expect(r.usadas).toEqual([]);
            expect(r.nota).toBe("1");
        }
    });
    test("data: só notas até 30 dias antes ou depois do fechamento", () => {
        expect(avaliarVenda(card(), [nf("1", 10000, "2026-12-10")]).estado).toBe("ok");
        expect(avaliarVenda(card(), [nf("1", 10000, "2026-12-11")]).estado).toBe("sem_nota");
        expect(avaliarVenda(card(), [nf("1", 10000, "2026-10-11")]).estado).toBe("ok");
        expect(avaliarVenda(card(), [nf("1", 10000, "2026-10-10")]).estado).toBe("sem_nota");
    });
    test("nota de outro mês que o fechamento: avisa", () => {
        expect(avaliarVenda(card(), [nf("1", 10000, "2026-12-02")]).outroMes).toEqual({ mesCard: "11/2026", mesNota: "12/2026" });
        expect(avaliarVenda(card(), [nf("1", 10000, "2026-11-28")]).outroMes).toBeNull();
    });
    test("sem nota na janela", () => {
        expect(avaliarVenda(card(), []).estado).toBe("sem_nota");
        expect(avaliarVenda(card(), [nf("1", 10000, "2025-01-01")]).estado).toBe("sem_nota");
    });
});

describe("avaliarVendas", () => {
    test("duas vendas do mesmo cliente não disputam a mesma nota", () => {
        const cards = [card({ id: "a", fechadoEm: "2026-11-05" }), card({ id: "b", fechadoEm: "2026-11-12" })];
        const r = avaliarVendas(cards, new Map([["11222333000181", [nf("1", 10000, "2026-11-05")]]]));
        expect(r.get("a").estado).toBe("ok");
        expect(r.get("b").estado).toBe("sem_nota");
    });
    test("MACOL: dois cards do mesmo cliente ficam com a nota do próprio mês, mesmo que o valor de um bata com a nota do outro", () => {
        const cards = [card({ id: "maio", valor: 9775.36, criadoEm: "2026-05-01", fechadoEm: "2026-05-22" }), card({ id: "junho", valor: 9775, criadoEm: "2026-05-01", fechadoEm: "2026-06-22" })];
        const r = avaliarVendas(cards, new Map([["11222333000181", [nf("125801", 7879.28, "2026-05-13"), nf("130347", 9775.36, "2026-06-12")]]]));
        expect(r.get("junho")).toMatchObject({ estado: "ok", nota: "130347" });
        expect(r.get("maio")).toMatchObject({ estado: "valor_diverge", nota: "125801" });
    });
    test("datas parecidas: o valor decide o par", () => {
        const cards = [card({ id: "a", valor: 1000, fechadoEm: "2026-11-01" }), card({ id: "b", valor: 2000, fechadoEm: "2026-11-05" })];
        const r = avaliarVendas(cards, new Map([["11222333000181", [nf("X", 2000, "2026-11-03"), nf("Y", 1000, "2026-11-04")]]]));
        expect(r.get("a")).toMatchObject({ estado: "ok", nota: "Y" });
        expect(r.get("b")).toMatchObject({ estado: "ok", nota: "X" });
    });
});

test("card de teste é ignorado", () => {
    expect(ehTeste({ nome: "testeSC" })).toBe(true);
    expect(ehTeste({ nome: "Cliente real" })).toBe(false);
});

describe("produtoCompativel", () => {
    const tab = new Map([["999", "LQ1250 Laser 1250W"]]);
    test("laser LQ casa com descrição genérica de laser", () => {
        expect(produtoCompativel("Solda a laser 3000 watts", "Laser", [{ codigo: "1", descricao: "LQ3050 fonte" }], null).ok).toBe(true);
    });
    test("pelo modelo da Tabela BMax quando a descrição não ajuda", () => {
        expect(produtoCompativel("LQ 1250", "", [{ codigo: "999", descricao: "Equipamento" }], tab).ok).toBe(true);
    });
    test("Zimernox: card LQ2000 e nota Tigon320P não bate", () => {
        expect(produtoCompativel("Lq2000", "", [{ codigo: "3005025", descricao: "TIGON320P Inversor Tig 320A" }], null).ok).toBe(false);
    });
    test("card sem máquina não dá para julgar", () => {
        expect(produtoCompativel("", "", [{ codigo: "1", descricao: "X" }], null).ok).toBeNull();
    });
});

describe("checarVendasZen (auditor)", () => {
    const { checarVendasZen } = require("./auditor.service");
    const dias = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const c = (o = {}) => ({ id: "10", nome: "Cliente", pci: "PCI 6", revenda: "Luitex", responsavel: "Carlos", valor: 10000, maquina: "Hardmig 325", segmento: "Máquinas", etapaId: C.RD_STAGE_VENDIDO, cnpj: "11222333000181", criadoEm: dias(20), fechadoEm: dias(10), ...o });
    const itensOk = [{ codigo: "1", descricao: "HARDMIG325FLEX Multi-processo" }];
    const ctx = (cards, notas, cfg = true, itens = itensOk) => ({ dryRun: false, avisos: [], cards: async () => cards, zen: { configurado: () => cfg, notasDoCnpj: async () => notas, itensDaNota: async () => itens, tabelaBmax: async () => new Map() } });

    test("sem nota e valor acima de 1% viram achados de gravidade média", async () => {
        expect((await checarVendasZen(ctx([c()], [])))[0].checagem).toBe("venda_sem_nota_zen");
        const sug = await checarVendasZen(ctx([c()], [{ id: 5, numero: "5", total: 10200, data: dias(10) }]));
        expect(sug[0]).toMatchObject({ checagem: "venda_valor_zen", severidade: "media" });
        expect(sug[0].detalhe.pista).toBe("5");   // acima de 1%: só pista, sem vínculo
        const grande = await checarVendasZen(ctx([c()], [{ id: 5, numero: "5", total: 5000, data: dias(10) }]));
        expect(grande[0].titulo).toMatch(/nenhuma nota do ZEN com o mesmo valor/);
    });
    test("diferença de até 1% e produto compatível não geram achado", async () => {
        expect(await checarVendasZen(ctx([c()], [{ id: 5, numero: "5", total: 10050, data: dias(10) }]))).toHaveLength(0);
    });
    test("produto diferente com valor igual gera achado de produto", async () => {
        const r = await checarVendasZen(ctx([c({ maquina: "Lq2000" })], [{ id: 5, numero: "5", total: 10000, data: dias(10) }], true, [{ codigo: "3005025", descricao: "TIGON320P Inversor Tig" }]));
        expect(r).toHaveLength(1);
        expect(r[0].checagem).toBe("venda_produto_zen");
    });
    test("olha TODAS as vendas, inclusive antigas; ignora teste, aberto, PCI12a e recém-fechada", async () => {
        expect(await checarVendasZen(ctx([c({ fechadoEm: dias(120), criadoEm: dias(130) })], []))).toHaveLength(1);
        expect(await checarVendasZen(ctx([c({ nome: "testePR" }), c({ id: "11", etapaId: "outra" }), c({ id: "12", pci: "PCI 12a" }), c({ id: "14", fechadoEm: dias(1) })], []))).toHaveLength(0);
    });
    test("Viviane/Jjcorp: remessa de demonstração e brinde não são venda; venda futura e não contribuinte valem", async () => {
        const op = o => ({ id: 5, numero: "5", total: 10000, data: dias(10), cab: { operacao_fiscal: o, cliente: { nome: "Cliente" } } });
        expect((await checarVendasZen(ctx([c()], [op("Remessa demonstração")])))[0].checagem).toBe("venda_sem_nota_zen");
        expect((await checarVendasZen(ctx([c()], [op("Saída de brinde")])))[0].checagem).toBe("venda_sem_nota_zen");
        for (const o of ["Venda", "Venda não contribuinte", "Remessa venda futura"]) expect(await checarVendasZen(ctx([c()], [op(o)]))).toHaveLength(0);
    });
    test("Rosman: brinde nunca soma; card com o brinde dentro do valor vira aviso para tirar o brinde", async () => {
        const n = (num, total, o) => ({ id: Number(num), numero: num, total, data: dias(10), cab: { operacao_fiscal: o, cliente: { nome: "Rosman" } } });
        const V = require("./vendasZen.service");
        const notas = [n("136648", 40120, "Venda"), n("136712", 239, "Saída de brinde")];
        const r = V.avaliarVenda(c({ valor: 40359 }), V.paraConferir(notas));
        expect(r).toMatchObject({ estado: "ok", nota: "136648", brindeNoCard: { nota: "136712", total: 239, valorCerto: 40120 } });
        const a = await checarVendasZen(ctx([c({ valor: 40359 })], notas));
        expect(a.map(x => x.checagem)).toEqual(["venda_brinde_no_card"]);
        expect(a[0].acao).toMatch(/40\.120/);
        expect(V.avaliarVenda(c({ valor: 40120 }), V.paraConferir(notas)).brindeNoCard).toBeNull();
        expect(V.avaliarVenda(c({ valor: 239 }), V.paraConferir([n("136712", 239, "Saída de brinde")])).estado).toBe("sem_nota");
        // venda 30.000 + brinde 239 não soma para um card de 30.239,50 fora de 1%? (soma não existe: só a venda conta)
        expect(V.avaliarVenda(c({ valor: 31000 }), V.paraConferir([n("1", 30000, "Venda"), n("2", 1000, "Saída de brinde")])).estado).toBe("valor_diverge");
    });
    test("Scatto: card maior que a nota e pedido parcelado -> dica de juros do parcelamento", async () => {
        const nota = [{ id: 5, numero: "126126", total: 11600, data: dias(10), cab: { operacao_fiscal: "Venda", pedido_id: "32159" } }];
        const cx = ctx([c({ valor: 11898 })], nota);
        cx.zen.pedidoDeVenda = async () => ({ forma_pagamento: "0/30/60/90/120/150" });
        const r = await checarVendasZen(cx);
        expect(r[0].checagem).toBe("venda_valor_zen");
        expect(r[0].acao).toMatch(/parcelado em 6x/);
        cx.zen.pedidoDeVenda = async () => ({ forma_pagamento: "0" });
        expect((await checarVendasZen(cx))[0].acao).not.toMatch(/parcelado/);
    });
    test("card com o CNPJ da própria empresa (Tekweld) vira achado e não liga nota", async () => {
        const n = { id: 5, numero: "5", total: 55000, data: dias(10), cab: { operacao_fiscal: "Venda", cliente: { nome: "Tekweld Importação E Comercio De Maquinas Industriais Ltda" } } };
        const r = await checarVendasZen(ctx([c({ cnpj: "99888777000166" })], [n]));
        expect(r).toHaveLength(1);
        expect(r[0]).toMatchObject({ checagem: "venda_cnpj_grupo", severidade: "alta" });
        expect((await checarVendasZen(ctx([c({ cnpj: "13881630000164" })], [])))[0].checagem).toBe("venda_cnpj_grupo");
    });
    test("Agavi: venda complementar comentada só é aceita se nota + complemento = card", async () => {
        const nota = [{ id: 5, numero: "135921", total: 28000, data: dias(10) }];
        const com = t => async () => [{ text: t, created_at: "2026-12-10T12:00:00Z", author: { name: "André Coelho" } }];
        const certo = { ...ctx([c({ valor: 52500 })], nota), comentariosCard: com("Divergência justificada: venda complementar de R$ 24.500") };
        expect(await checarVendasZen(certo)).toHaveLength(0);
        expect(certo.avisos.join(" ")).toMatch(/Venda complementar/);
        const errado = { ...ctx([c({ valor: 52500 })], nota), comentariosCard: com("Divergência justificada: venda complementar de R$ 20.000,00") };
        const r = await checarVendasZen(errado);
        expect(r[0].checagem).toBe("venda_valor_zen");
        expect(r[0].acao).toMatch(/não fecha a conta/);
    });
    test("sem credenciais do ZEN a checagem falha (não finge que está tudo certo)", async () => {
        await expect(checarVendasZen(ctx([c()], [], false))).rejects.toThrow(/ZEN/);
    });
});
