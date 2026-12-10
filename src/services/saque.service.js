const { sequelize } = require("../database");
const { QueryTypes } = require("sequelize");
const { getSaldo, getSaldoGrupo, debitarCashback, debitarCashbackGrupo } = require("./saldo.service");
const { codigoDe, nomeUnico } = require("./codigoUnico.service");

function gerarCodigoCheque() {
    const ano = new Date().getFullYear();
    const rand = String(Math.floor(Math.random() * 99999)).padStart(5, "0");
    return `BMAX-${ano}-${rand}`;
}

// REVENDA DESATIVADA = SAQUE BLOQUEADO (André, 10/12/2026, caso WST inadimplente; Política BMax cap. 4: inadimplência tira a revenda do
// programa). Desativar em Gestão → Revendas BMax tira a revenda do Motor E bloqueia pedir/aprovar saque. O saldo fica congelado (não é apagado)
// e volta a poder ser usado quando a revenda for reativada. Bloqueada = existe cadastro com esse nome (nome, nome no RD ou grupo) e NENHUM ativo.
// Se não der para consultar o cadastro, bloqueia por segurança (dinheiro).
async function revendaBloqueada(nome) {
    const n = String(nome || "").trim();
    if (!n) return false;
    const { sbSistemasService } = require("../config/supabaseSistemas");
    const enc = encodeURIComponent(n.replace(/[(),]/g, " "));
    let rows;
    try { rows = await sbSistemasService(`/comercial_revendas_bmax?select=nome,nome_rd,grupo,ativo&or=(nome.eq.${enc},nome_rd.eq.${enc},grupo.eq.${enc})`); }
    catch (e) { throw new Error("Não foi possível confirmar o cadastro da revenda; saque não liberado. Tente de novo em instantes."); }
    if (!Array.isArray(rows) || !rows.length) return false;
    return !rows.some(r => r.ativo !== false);
}
const MSG_BLOQUEIO = rev => `A revenda ${rev} está desativada no BMax (ex.: inadimplência): o saque está bloqueado e o saldo fica congelado até ela ser reativada em Gestão → Revendas BMax.`;

// Grupo do login da revenda (o saldo que ela vê é a soma das lojas do grupo; o saque precisa usar a mesma base)
async function grupoDoLogin(revenda) {
    const rows = await sequelize.query(`SELECT grupo FROM "Revendas" WHERE name = :revenda AND grupo IS NOT NULL AND grupo <> '' LIMIT 1`, { replacements: { revenda }, type: QueryTypes.SELECT });
    return rows.length ? rows[0].grupo : null;
}

async function solicitarSaque(revenda, representante, valor, tipoUso, grupo = null) {
    grupo = grupo || await grupoDoLogin(revenda);
    revenda = grupo || await nomeUnico(revenda, "revenda");   // o saque é do GRUPO (carteira única)
    if (await revendaBloqueada(revenda)) throw new Error(MSG_BLOQUEIO(revenda));
    const saldo = grupo ? await getSaldoGrupo(revenda, grupo) : await getSaldo(revenda);
    if (valor > saldo) {
        throw new Error(`Saldo insuficiente. Disponivel: R$ ${saldo.toFixed(2)}`);
    }
    if (valor <= 0) {
        throw new Error("Valor deve ser maior que zero");
    }
    if (!["desconto", "bonificacao"].includes(tipoUso)) {
        throw new Error("Tipo de uso deve ser 'desconto' ou 'bonificacao'");
    }

    const codRev = await codigoDe(revenda, "revenda");
    const codRep = await codigoDe(representante, "representante");
    const rows = await sequelize.query(
        `INSERT INTO bmax_saques (revenda, representante, valor, tipo_uso, status, revenda_id, grupo_id, representante_id)
         VALUES (:revenda, :representante, :valor, :tipoUso, 'pendente', :revendaId, :grupoId, :representanteId)
         RETURNING id, criado_em`,
        { replacements: { revenda, representante, valor, tipoUso, revendaId: codRev.revenda_id, grupoId: codRev.grupo_id, representanteId: codRep.representante_id }, type: QueryTypes.INSERT }
    );

    return rows[0] || rows;
}

async function aprovarSaque(saqueId, representante) {
    const rows = await sequelize.query(
        `SELECT * FROM bmax_saques WHERE id = :id LIMIT 1`,
        { replacements: { id: saqueId }, type: QueryTypes.SELECT }
    );
    if (!rows.length) throw new Error("Saque nao encontrado");
    const saque = rows[0];

    if (saque.status !== "pendente") throw new Error(`Saque ja esta ${saque.status}`);

    const grupo = await grupoDoLogin(saque.revenda);
    if (await revendaBloqueada(saque.revenda)) throw new Error(MSG_BLOQUEIO(saque.revenda));
    const saldo = grupo ? await getSaldoGrupo(saque.revenda, grupo) : await getSaldo(saque.revenda);
    if (Number(saque.valor) > saldo + 0.005) throw new Error(`Saldo insuficiente. Disponivel: R$ ${saldo.toFixed(2)}`);

    const codigo = gerarCodigoCheque();
    const expiraEm = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    await sequelize.query(
        `UPDATE bmax_saques SET status = 'aprovado', codigo_cheque = :codigo, aprovado_em = NOW(), expira_em = :expiraEm
         WHERE id = :id`,
        { replacements: { id: saqueId, codigo, expiraEm }, type: QueryTypes.UPDATE }
    );

    const tipoLabel = saque.tipo_uso === "desconto" ? "Desconto 5%" : "Bonificacao 10%";
    if (grupo) await debitarCashbackGrupo(saque.revenda, grupo, Number(saque.valor), `Saque ${codigo} (${tipoLabel})`, saqueId);
    else await debitarCashback(saque.revenda, saque.valor, `Saque ${codigo} (${tipoLabel})`, saqueId);

    return { ...saque, status: "aprovado", codigo_cheque: codigo, expira_em: expiraEm };
}

async function recusarSaque(saqueId, representante, motivo) {
    const rows = await sequelize.query(
        `SELECT * FROM bmax_saques WHERE id = :id LIMIT 1`,
        { replacements: { id: saqueId }, type: QueryTypes.SELECT }
    );
    if (!rows.length) throw new Error("Saque nao encontrado");
    const saque = rows[0];

    if (saque.status !== "pendente") throw new Error(`Saque ja esta ${saque.status}`);

    await sequelize.query(
        `UPDATE bmax_saques SET status = 'recusado', motivo_recusa = :motivo WHERE id = :id`,
        { replacements: { id: saqueId, motivo: motivo || "Sem motivo informado" }, type: QueryTypes.UPDATE }
    );
}

async function marcarUtilizado(saqueId) {
    await sequelize.query(
        `UPDATE bmax_saques SET status = 'utilizado', utilizado_em = NOW() WHERE id = :id AND status = 'aprovado'`,
        { replacements: { id: saqueId }, type: QueryTypes.UPDATE }
    );
}

async function listarSaques(revenda, representante, role, repRevendas) {
    if (role === "revenda") revenda = await nomeUnico(revenda, "revenda");
    if (role === "representante" && repRevendas && repRevendas.length) repRevendas = [...new Set([...repRevendas, ...(await Promise.all(repRevendas.map(n => nomeUnico(n, "revenda"))))])];
    let where = "";
    const replacements = {};

    if (role === "revenda") {
        where = "WHERE s.revenda = :revenda";
        replacements.revenda = revenda;
    } else if (role === "representante") {
        if (repRevendas && repRevendas.length) {
            where = "WHERE s.revenda IN (:revendas)";
            replacements.revendas = repRevendas;
        } else {
            where = "WHERE 1=0";
        }
    }

    return sequelize.query(
        `SELECT s.* FROM bmax_saques s ${where} ORDER BY s.criado_em DESC LIMIT 100`,
        { replacements, type: QueryTypes.SELECT }
    );
}

// Regra (André, 30/11/2026): saque pedido por representante/admin EM NOME da revenda só pode ser aprovado por OUTRO administrador (quem pediu não aprova o próprio pedido).
// solicitante = { por, papel } do registro de auditoria do pedido (null = pedido normal, feito pela própria revenda). Devolve a mensagem de erro, ou null se pode aprovar.
function erroAprovacaoEmNome(solicitante, usuario) {
    if (!solicitante) return null;
    if (!usuario || usuario.role !== "adm") return "Saque solicitado em nome da revenda: apenas outro administrador pode aprovar.";
    if (String(solicitante.por || "").toLowerCase() === String(usuario.username || "").toLowerCase()) return "Quem solicitou o saque em nome da revenda não pode aprová-lo. Peça a outro administrador.";
    return null;
}

module.exports = { revendaBloqueada, erroAprovacaoEmNome, solicitarSaque, aprovarSaque, recusarSaque, marcarUtilizado, listarSaques };
