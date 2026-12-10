// DADOS DO MOTOR PCI (30/11/2026): tudo que o motor precisa saber de fora para decidir (revendas, cobertura por município, vendedores por DDD, parâmetros, CNPJ -> CEP -> coordenadas)
// e a leitura de um card do Pipefy (cache do Portal). SOMENTE LEITURA. Não escreve em nada. A decisão em si fica em motorPci.service.js.

const { sbSistemasService } = require("../config/supabaseSistemas");
const M = require("./motorPci.service");

const UA = { "User-Agent": "BoxerPortalBMax/1.0 (boxersoldas.com.br)" };
const so = s => String(s || "").replace(/\D/g, "");
const semAcento = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

let _ctx = null;
async function paginar(tabela, select, ordem) {
    const out = [];
    for (let off = 0; off < 20000; off += 1000) {
        const r = await sbSistemasService(`/${tabela}?select=${select}&order=${ordem}&limit=1000&offset=${off}`);
        if (!Array.isArray(r) || !r.length) break;
        out.push(...r);
        if (r.length < 1000) break;
    }
    return out;
}

// Contexto compartilhado (cache de 1 hora): revendas, cobertura por IBGE, vendedores por DDD, parâmetros e apelidos de representante.
async function carregarContexto({ forcar = false } = {}) {
    if (_ctx && !forcar && Date.now() - _ctx.ts < 3600000) return _ctx;
    const [revendas, cobertura, vendedores, cfgRows, reps, precos, mults, estados, cats] = await Promise.all([
        paginar("comercial_revendas_bmax", "id,nome,nome_fantasia,nome_rd,cidade,estado,cep,lat,lng,classe,ativo,grupo,cnpj,rep,criado_em", "id"),
        paginar("comercial_bmax_cobertura", "ibge_codigo,cidade,estado,rep_bmax,ddd,ativo", "ibge_codigo"),
        sbSistemasService("/comercial_bmax_vendedores?select=nome,tipo,ddds,fallback,ativo"),
        sbSistemasService("/comercial_bmax_config?chave=in.(raio_km,nf_threshold,vinculo_dias)&select=chave,valor"),
        sbSistemasService("/comercial_representantes_bmax?select=nome,rd_alias,email,ativo"),
        sbSistemasService("/produtos?tabela_id=eq.2&ativo=eq.true&select=codigo,modelo,pv_sp,porte,categoria_id&limit=500"),
        sbSistemasService("/multiplicadores?tabela_id=eq.2&classe=eq.6&select=segmento,categoria_grupo,valor&limit=100"),
        sbSistemasService("/estados?select=uf,mult_4_icms,mult_total&limit=60"),
        sbSistemasService("/categorias?select=id,categoria_grupo&limit=200"),
    ]);
    const cfgMap = Object.fromEntries((cfgRows || []).map(r => [r.chave, Number(r.valor)]));
    const coberturaPorIbge = new Map(cobertura.map(c => [String(c.ibge_codigo), c]));
    const coberturaPorCidade = new Map(cobertura.map(c => [`${semAcento(c.cidade)}|${String(c.estado).toUpperCase()}`, c]));
    const ddds = new Map();
    for (const v of vendedores || []) if (v.ativo) for (const d of (v.ddds || [])) ddds.set(Number(d), v);
    const fallbackVend = (vendedores || []).find(v => v.fallback && v.ativo) || null;
    const aliasRep = new Map();
    for (const r of reps || []) { aliasRep.set(semAcento(r.nome), r.nome); if (r.rd_alias) aliasRep.set(semAcento(r.rd_alias), r.nome); }
    _ctx = { ts: Date.now(), precos: Array.isArray(precos) ? precos : [], multClasse6: new Map((Array.isArray(mults) ? mults : []).filter(m => m.categoria_grupo).map(m => [`${m.segmento}|${m.categoria_grupo}`, Number(m.valor)])),
        estadosImp: new Map((Array.isArray(estados) ? estados : []).map(e => [e.uf, e])), grupoDaCategoria: new Map((Array.isArray(cats) ? cats : []).map(c => [c.id, c.categoria_grupo])), revendas, coberturaPorIbge, coberturaPorCidade, vendedoresPorDdd: ddds, vendedorFallback: fallbackVend, aliasRep, cfg: { raio: cfgMap.raio_km || M.RAIO_KM_PADRAO, nfCorte: cfgMap.nf_threshold || M.NF_CORTE_PADRAO, vinculoDias: cfgMap.vinculo_dias || 60 }, cache: { cnpj: new Map(), cep: new Map() } };
    return _ctx;
}

async function getJson(url, ms = 15000) {
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });
    if (!r.ok) throw new Error(`${r.status}`);
    return r.json();
}

// CNPJ -> { cep, cidade, uf, ibge, razao, situacao }. Várias fontes públicas (a primeira que responder); cache por execução. Exige o cabeçalho User-Agent (sem ele a BrasilAPI recusa).
async function consultarCnpj(cnpj, ctx) {
    const c = so(cnpj);
    if (c.length !== 14) return null;
    if (ctx.cache.cnpj.has(c)) return ctx.cache.cnpj.get(c);
    const fontes = [
        async () => { const j = await getJson(`https://brasilapi.com.br/api/cnpj/v1/${c}`); return { cep: so(j.cep), cidade: j.municipio, uf: j.uf, ibge: j.codigo_municipio_ibge ? String(j.codigo_municipio_ibge) : null, razao: j.razao_social, situacao: j.descricao_situacao_cadastral, fonte: "BrasilAPI" }; },
        async () => { const j = await getJson(`https://minhareceita.org/${c}`); return { cep: so(j.cep), cidade: j.municipio, uf: j.uf, ibge: j.codigo_municipio_ibge ? String(j.codigo_municipio_ibge) : null, razao: j.razao_social, situacao: j.descricao_situacao_cadastral, fonte: "Minha Receita" }; },
        async () => { const j = await getJson(`https://open.cnpja.com/office/${c}`); const e = j.address || {}; return { cep: so(e.zip), cidade: e.city, uf: e.state, ibge: e.municipality ? String(e.municipality) : null, razao: j.company && j.company.name, situacao: j.status && j.status.text, fonte: "CNPJá" }; },
    ];
    let info = null;
    for (const f of fontes) { try { const r = await f(); if (r && (r.cep || r.cidade)) { info = r; break; } } catch { /* tenta a próxima fonte */ } }
    ctx.cache.cnpj.set(c, info);
    return info;
}

// O CEP existe? Cidade/UF dele. BrasilAPI v2 e, se falhar, ViaCEP. null = não deu para verificar (APIs fora do ar); { existe: false } = CEP inexistente.
async function consultarCep(cep, ctx) {
    const k = "v:" + cep; if (ctx.cache.cep.has(k)) return ctx.cache.cep.get(k);
    let res = null;
    try { const j = await getJson(`https://brasilapi.com.br/api/cep/v2/${cep}`, 10000); if (j && j.city) res = { existe: true, cidade: j.city, uf: j.state, rua: j.street || null }; }
    catch (e) { if (/404/.test(String(e.message))) res = { existe: false }; }
    if (!res) { try { const j = await getJson(`https://viacep.com.br/ws/${cep}/json/`, 10000); res = j && j.erro ? { existe: false } : (j && j.localidade ? { existe: true, cidade: j.localidade, uf: j.uf, rua: j.logradouro || null } : null); } catch { /* inconclusivo */ } }
    ctx.cache.cep.set(k, res);
    return res;
}

// Decide qual CEP usar: o do card (se existir e bater com a cidade do CNPJ), senão o do cadastro do CNPJ. status: ok | corrigido | invalido | vazio | diverge | nao_verificado
async function resolverCep({ cepBruto, cnpj }, ctx) {
    const n = M.normalizarCep(cepBruto);
    const info = await consultarCnpj(cnpj, ctx);
    const doCnpj = info && info.cep && info.cep.length === 8 ? info.cep : null;
    const base = { informado: cepBruto == null ? null : String(cepBruto), cepCnpj: doCnpj, motivo: n.motivo || null };
    if (n.cep) {
        const api = await consultarCep(n.cep, ctx);
        if (!api) return { ...base, status: "nao_verificado", usado: n.cep };                                        // APIs fora do ar: usa o que o card tem, sem afirmar
        if (api.existe) {
            const mesmaCidade = !info || !info.cidade || (semAcento(api.cidade) === semAcento(info.cidade) && String(api.uf).toUpperCase() === String(info.uf || api.uf).toUpperCase());
            if (!mesmaCidade) return { ...base, status: "diverge", usado: doCnpj, cepApi: { cidade: api.cidade, uf: api.uf }, cidadeCnpj: info.cidade };
            return { ...base, status: n.status, usado: n.cep, cepApi: { cidade: api.cidade, uf: api.uf } };
        }
        return { ...base, status: "invalido", usado: doCnpj, motivo: `CEP ${n.cep} não existe` };                    // inexistente: cai no CEP do CNPJ
    }
    return { ...base, status: n.status === "vazio" ? "vazio" : "invalido", usado: doCnpj };
}

// CEP -> coordenadas. Precisa (BrasilAPI CEP v2 com coordenadas) ou aproximada (centro da cidade, Nominatim).
async function coordenadasDoCep(cep, cidade, uf, ctx) {
    const k = `${so(cep)}|${semAcento(cidade)}|${uf}`;
    if (ctx.cache.cep.has(k)) return ctx.cache.cep.get(k);
    let res = null;
    if (so(cep).length === 8) {
        try { const j = await getJson(`https://brasilapi.com.br/api/cep/v2/${so(cep)}`, 10000); const c = j.location && j.location.coordinates; if (c && c.latitude && c.longitude) res = { lat: parseFloat(c.latitude), lng: parseFloat(c.longitude), precisao: "cep" }; } catch { /* cai para a cidade */ }
    }
    if (!res && cidade && uf) {
        try {
            const qs = new URLSearchParams({ city: cidade, state: uf, country: "Brazil", format: "json", limit: "1", countrycodes: "br" });
            const j = await getJson(`https://nominatim.openstreetmap.org/search?${qs}`, 10000);
            if (j.length) res = { lat: parseFloat(j[0].lat), lng: parseFloat(j[0].lon), precisao: "cidade" };
        } catch { /* sem coordenadas */ }
    }
    ctx.cache.cep.set(k, res);
    return res;
}

// Onde está o lead: CNPJ -> CEP -> coordenadas, mais município IBGE -> representante e DDD (cobertura). Se o CNPJ não resolver, usa Estado/Cidade do card.
async function localizar({ cnpj, cidadeCard, ufCard, cepUsado = null }, ctx) {
    const info = await consultarCnpj(cnpj, ctx);
    const uf = (info && info.uf) || (String(ufCard || "").match(/\(([A-Z]{2})\)/) || [])[1] || String(ufCard || "").slice(0, 2).toUpperCase();
    const cidade = (info && info.cidade) || cidadeCard || null;
    const cob = (info && info.ibge && ctx.coberturaPorIbge.get(String(info.ibge))) || (cidade && uf ? ctx.coberturaPorCidade.get(`${semAcento(cidade)}|${uf}`) : null) || null;
    const cepFinal = cepUsado || (info && info.cep) || null;
    const coords = (info || cidade) ? await coordenadasDoCep(cepFinal, cidade, uf, ctx) : null;
    return {
        coords: coords ? { lat: coords.lat, lng: coords.lng } : null, precisao: coords ? coords.precisao : null, cep: cepFinal, cidade, uf, ibge: cob ? String(cob.ibge_codigo) : (info && info.ibge) || null,
        ddd: cob ? cob.ddd : null, repBmax: cob ? (cob.rep_bmax || null) : undefined, fonteCnpj: info ? info.fonte : null, cnpjInfo: info,
    };
}

function vendedorPorDdd(ddd, ctx) {
    const v = (ddd && ctx.vendedoresPorDdd.get(Number(ddd))) || ctx.vendedorFallback;
    return v ? { nome: v.nome, tipo: v.tipo, porFallback: !(ddd && ctx.vendedoresPorDdd.get(Number(ddd))) } : null;
}

// Lê o card do cache do Portal (JSON do Pipefy) em fatos simples. Só leitura.
function lerCard(card) {
    const campo = id => { const f = (card.fields || []).find(x => x.field && x.field.id === id); if (!f || f.value == null) return null; const v = String(f.value).trim(); return v ? v.replace(/^\[\s*"?|"?\s*\]$/g, "").replace(/\\"/g, '"') : null; };
    return {
        id: String(card.id), titulo: card.title || "", fase: card.current_phase && card.current_phase.name, faseId: card.current_phase && card.current_phase.id,
        etiquetas: require("./etiquetasEfetivas").etiquetasEfetivasDoCard(card), criadoEm: card.created_at, cnpj: so(campo("cnpj")),
        pci: campo("perfil_pci"), classe: campo("classe_de_pre_o"), revenda: campo("revenda_loja"), representante: campo("representante"), segmento: campo("segmento_de_produto"),
        maquina: campo("m_quina_de_interesse"), cep: campo("cep"), contato: campo("nome_do_contato"), email: campo("e_mail"), telefone: campo("telefone"), valorTxt: campo("valor_total"), estado: campo("estado"), cidade: campo("cidade"), responsavel: campo("respons_vel"),
        faixa: campo("faixa_de_valor"), campanha: campo("campanha"), origemLead: campo("origem"), aplicacao: campo("aplica_o"), historico: campo("hist_rico_da_conversa"), oportunidade: campo("oportunidade_comercial"), notas: campo("notas"), interesse: campo("interesse_compra_ou_revenda"), produtosTxt: campo("produtos"), recomendado: campo("produto_recomendado"), investimento: campo("investimento"), fonte: campo("fonte"),
    };
}

// Regra de origem (CONFIRMADA pelo André em 30/11/2026): revenda = criado pelo Portal por revenda ou representante, ou etiqueta "RD: BMAX"; Boxer = todo o resto
// (SDR-IA, anúncios, prospecção, retorno urgente, criado pelo ADM). negociacao = linha de Negociacoes do mesmo CNPJ com o papel de quem criou ("revenda"|"representante"|"adm"|...).
// O lead veio PELA REVENDA (inclusive revenda não-BMax) quando: tem a etiqueta "RD: BMAX"; foi criado no Portal por revenda ou representante; ou foi criado no Portal pelo ADM EM NOME de
// uma revenda (a negociação do Portal tem revenda informada). Todo o resto é origem Boxer (SDR-IA, anúncios, prospecção, retorno urgente, ADM sem revenda).
const SEM_REVENDA = /^\s*(sem revenda|nenhuma|n\/a|-)?\s*$/i;
function origemDoCard({ etiquetas = [], negociacaoPapel = null, negociacaoRevenda = null }) {
    if (etiquetas.includes("RD: BMAX")) return { origem: "revenda", motivo: 'etiqueta "RD: BMAX"' };
    if (negociacaoPapel === "revenda" || negociacaoPapel === "representante") return { origem: "revenda", motivo: `criado no Portal por ${negociacaoPapel}` };
    if (negociacaoPapel && !SEM_REVENDA.test(String(negociacaoRevenda || ""))) return { origem: "revenda", motivo: `criado no Portal pelo ${negociacaoPapel} em nome da revenda ${negociacaoRevenda}` };
    return { origem: "boxer", motivo: negociacaoPapel ? `criado no Portal pelo ${negociacaoPapel}, sem revenda informada` : "marketing/SDR/prospecção da Boxer" };
}

// Área do município na planilha nova (Vendedor Técnico, Técnico de Aplicação, Responsável Comercial). Arquivo separado do que o robô do PCI12 usa hoje.
let _areas = null;
function areaDoMunicipio(ibge) {
    if (!_areas) { const j = require("../data/ibge_area_vendedores_2026-11-30.json"); _areas = new Map(j.data.map(x => [String(x.ibge), x])); }
    return ibge ? _areas.get(String(ibge)) || null : null;
}

// Análise completa de um card em MODO SOMBRA: o que o motor decidiria e o que o card tem hoje. Não escreve nada.
function precosFinais(ctx, uf, segmentoOrigem = "Revenda") {
    const est = ctx.estadosImp.get(String(uf || "").toUpperCase()) || ctx.estadosImp.get("SP") || null;
    return ctx.precos.map(p => ({ modelo: p.modelo, pv_sp: M.precoFinalClasse6(p.pv_sp, est, ctx.multClasse6.get(`${segmentoOrigem}|${ctx.grupoDaCategoria.get(p.categoria_id) || "Máquinas"}`)) }));
}

async function analisarCard(cardJson, ctx, { negociacaoPapel = null, negociacaoRevenda = null, blindagem = null } = {}) {
    const c = lerCard(cardJson);
    const prod = M.produtoDoCard({ segmento: c.segmento, maquina: c.maquina, titulo: c.titulo, campanha: c.campanha, fonte: c.fonte, origem: c.origemLead, recomendado: c.recomendado, produtos: c.produtosTxt, aplicacao: c.aplicacao, historico: c.historico, oportunidade: c.oportunidade, notas: c.notas, interesse: c.interesse });
    let valor = M.lerValor(c.valorTxt) || M.lerValor(c.investimento) || M.valorDaFaixa(c.faixa, ctx.cfg.nfCorte), valorFonte = valor ? "informado no card (valor ou faixa)" : null, valorConfianca = valor ? "alta" : null;
    if (!valor && prod.produto === "maquina") { const est = M.estimarValor({ texto: [c.maquina, c.produtosTxt, c.aplicacao, c.historico, c.oportunidade, c.notas, c.titulo].filter(Boolean).join(" "), precos: precosFinais(ctx, /^[A-Za-z]{2}$/.test(String(c.estado || "").trim()) ? c.estado.trim() : "SP", "Revenda"), nfCorte: ctx.cfg.nfCorte }); if (est) { valor = est.valor; valorFonte = est.fonte; valorConfianca = est.confianca; } }
    // lead que quer virar REVENDA não é lead industrial: o agente não classifica
    const querRevenda = /revenda/i.test(c.interesse || "");
    let orig = origemDoCard({ etiquetas: c.etiquetas, negociacaoPapel, negociacaoRevenda });
    // BLINDAGEM (01/12/2026): o CNPJ já tem card da revenda no funil BMAX (ver motorPciBlindagem.service) -> não é lead da Boxer
    if (orig.origem === "boxer" && blindagem && blindagem.blindado) {
        orig = { origem: "revenda", motivo: blindagem.motivo, blindado: { ...blindagem } };
        if (orig.blindado.revenda && !orig.blindado.representante) {   // o card BMAX não traz o representante: usa o do cadastro da revenda
            const k = semAcento(orig.blindado.revenda);
            const rv = ctx.revendas.find(r => [r.nome_rd, r.nome, r.nome_fantasia].some(x => semAcento(x) === k));
            if (rv && rv.rep) orig.blindado.representante = ctx.aliasRep.get(semAcento(rv.rep)) || rv.rep;
        }
    }
    const cepRes = c.cnpj.length === 14 ? await resolverCep({ cepBruto: c.cep, cnpj: c.cnpj }, ctx) : null;
    const geo = c.cnpj.length === 14 ? await localizar({ cnpj: c.cnpj, cidadeCard: c.cidade, ufCard: c.estado, cepUsado: cepRes && cepRes.usado }, ctx) : { coords: null, ibge: null, repBmax: undefined };
    const r = M.classificar({ produto: prod, valor, origem: orig.origem, geo, revendas: ctx.revendas, cfg: ctx.cfg });
    if (querRevenda) { r.estado = "nao_se_aplica"; r.pci = null; r.codigo = null; r.motivo = 'interesse "revenda": não é lead industrial'; }
    (prod.alertas || []).forEach(a => r.alertas.push(a));
    const confiancas = [prod.confianca, valorConfianca].filter(Boolean);
    r.confianca = r.estado === "definido" ? (confiancas.includes("fraca") ? "baixa" : confiancas.includes("media") ? "media" : "alta") : null;
    if (r.confianca === "baixa") r.alertas.push("classificado com confiança baixa: conferir produto/valor (dedução pelo texto)");
    const area = areaDoMunicipio(geo.ibge);
    // coordenada aproximada (centro da cidade) + revenda perto da borda do raio = não dá para afirmar a distância
    if (r.estado === "definido" && geo.precisao === "cidade") {
        const kms = M.revendasNoRaio(geo.coords, ctx.revendas, 999).map(x => x.km);
        // Borda do raio (±10 km) continua em dúvida: a revenda pode estar dentro ou fora. A faixa de 3 km só decide quando há MAIS DE UMA revenda no raio
        // (ela escolhe qual vence); com uma só revenda no raio, "0 km" (mesma cidade) já basta (André, 03/12/2026).
        const noRaio = kms.filter(k => k <= ctx.cfg.raio).length;
        if (kms.some(k => Math.abs(k - ctx.cfg.raio) <= 10 || (noRaio > 1 && k <= M.PROXIMIDADE_KM + 5 && k >= M.PROXIMIDADE_KM - 3))) { r.estado = "duvida"; r.faltando = ["CEP exato do lead (a coordenada é só o centro da cidade e há revenda perto do limite do raio)"]; r.pci = null; r.codigo = null; }
    }
    if (cepRes && cepRes.status === "diverge" && r.estado === "definido") { r.estado = "duvida"; r.pci = null; r.codigo = null; r.faltando = [...new Set([...(r.faltando || []), `CEP do card (${cepRes.cepApi.cidade}/${cepRes.cepApi.uf}) não bate com a cidade do CNPJ (${cepRes.cidadeCnpj}): confirmar o CEP do lead`])]; }
    if (!c.cnpj || c.cnpj.length !== 14) { r.estado = "duvida"; r.pci = null; r.codigo = null; r.faltando = [...new Set([...(r.faltando || []), "CNPJ válido no card"])]; }
    return { avisoUnidade: blindagem && [blindagem.avisoUnidade, blindagem.avisoInativa].filter(Boolean).join("; ") || null, card: c, cep: cepRes, produto: prod, valor, valorFonte, origem: orig, geo: { cep: geo.cep, cidade: geo.cidade, uf: geo.uf, ibge: geo.ibge, ddd: geo.ddd, precisao: geo.precisao, fonteCnpj: geo.fonteCnpj }, responsavel: M.responsavelDoCard({ codigo: r.codigo, area }), tecnicoAplicacao: area ? area.tecnicoAplicacao : null, resultado: r };
}

module.exports = { consultarCep, resolverCep, precosFinais, areaDoMunicipio, carregarContexto, consultarCnpj, coordenadasDoCep, localizar, vendedorPorDdd, lerCard, origemDoCard, analisarCard };
