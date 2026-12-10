---
name: project-bmax-pendencias-atuais
description: Lista ÚNICA das pendências ABERTAS do Portal BMax (limpa em 10/12/2026, noite): só o que ainda não foi resolvido. O histórico do que foi feito está nos Registros de mudança e no DOCUMENTACAO_TECNICA.md.
metadata:
  type: project
---

# Pendências abertas do Portal BMax (limpa em 10/12/2026, noite; atualizada às 23h)

Só entra aqui o que AINDA NÃO foi resolvido. O que já foi feito está em `Documentação/Registro_Mudancas_Portal_BMax_<data>.md` (o mais recente: `..._10-12-2026.md`) e no `DOCUMENTACAO_TECNICA.md`. Ao resolver um item, apagar daqui e registrar no Registro do dia. `project_bmax_pendencias.md` é só histórico de novembro.

## 1. Conferir em 11/12/2026 (e-mail do Auditor das 06h) — começar por aqui

1. **Primeira troca real do 12A vendido** (`PCI12A_TROCA_ETIQUETA=ligado` desde 10/12 à noite): log "Rastreio 12a" sem "SIMULAÇÃO", card com "RD: BMAX" + "12A – Vendido (revenda)" e o número Indústria do BAV sem queda.
2. **Botões "Está certa" / "Voltar para X"** nos avisos de mudança: aparecem e funcionam no primeiro uso real.
3. **Tema 22** (`rep_sem_cadastro`): só "Outro" e nome fora das opções do Pipefy; nenhum representante/funcionário Boxer de fora do BMax.
4. **Classe de preço preenchida sozinha** (vendas desde 01/12/2026): conferir os primeiros comentários do auditor (origem "nota do ZEN" ou "Valor total do card").
5. **TUBOARTE (1484064375):** CEP 63475000, "Sem revenda", "Sem representante", Máquina "Hardcut 82".
6. **Regras novas do vínculo card x nota (no ar 10/12 noite):** MACOL de maio (1479801319) passa a ser o avisado (card R$ 9.775,36 x nota 125801 R$ 7.879,28) e o de junho some; Rosman (1479803474) no tema 26 (brinde no card, valor certo R$ 40.120); Viviane (1485028622) no tema 25 (CNPJ da Tekweld); Jjcorp (1479801314) deixa de casar com a nota de brinde; 2 vínculos desfeitos por data (1479793581 e 1479800581, nota a mais de 30 dias do fechamento); ~8 casos no tema 24 (nota de outro mês); fila "N vendas com pendência" e CEP em lote de 25.

7a. **Painel e extrato (no ar 10/12 noite, cab68a2):** conferir logado como representante (card de comissão e contagem de PCI mudam com a revenda escolhida; "Todas" = saldo total do extrato), como funcionário Boxer (card com o saldo das revendas, igual ao admin, sem abrir extrato) e o Extrato de Comissões do admin listando as 39 revendas cadastradas (Ultra Maquinas com R$ 0).

## 1b. Revenda inadimplente (WST, 10/12/2026) — decidir e construir

7b. **Bloqueio por inadimplência (WST)** (Política BMax cap. 4). NO AR desde 10/12 noite (9fd2e31 + 8d66563): **Desativar em Gestão → Revendas BMax** tira a revenda do Motor e **bloqueia pedir/aprovar saque** (saldo congelado; WST R$ 7.995,75); ao desativar/ativar loja de grupo, a tela pergunta "só esta loja" ou "o grupo todo". **Conferir:** o André desativar o grupo WST (2 lojas ativas) e a janela aparecer; tentar um saque da WST dá a mensagem de bloqueio. Blindagem por CNPJ ignora revenda inativa (10/12, Agente PCI/auditor: o lead volta a ser lead normal, com aviso no comentário). Em 10/12 não havia card aberto "RD: BMAX" com revenda inativa. **Falta decidir/construir:** login da revenda, novos créditos de vendas que fecharem, cards abertos com ela (PCI 12/12A); a tela do Motor (bmax-motor, "Consulta de Lead") ainda não ignora revenda inativa na blindagem.

## 2. Ação do time no Pipefy (o auditor só aponta)

7. **Classe de preço:** André decide a classe certa dos 6 cards da planilha `Projeto BMax/Classe_de_preco_card_x_nota_ZEN_10-12-2026.xlsx` (Autolife, Biosafe, Jsp Glass, Flavio Alves, Paulo Zortaka, Amilton). O auditor nunca altera classe preenchida.
8. **Valores de card a acertar (casos de 10/12):** MACOL de maio (valor do card); Rosman → R$ 40.120; Truck Ceg (1479802366): card R$ 18.300 x notas 132.980 + 133.371 = R$ 18.502,14 (1,1%, fora da margem); Viviane: trocar o CNPJ pelo da cliente e explicar R$ 52.000 x pedido 60059 de R$ 28.900; Jjcorp: a "venda" casava com uma nota de brinde de R$ 18.523,80 (entender com o financeiro); Agavi (1479803421): comentar "Divergência justificada: venda complementar de R$ 24.500".
9. **Achados contínuos do auditor** (planilhas anexas de todo e-mail: cards x NF do ZEN e leads sem CNPJ válido): o time corrige no Pipefy.
10. **Casos citados em 09/12** (conferir se ainda aparecem): RELTECH 1483406030 (sem classe), CAT TRON 1485034700, João Evangelista (responsável), NEXT 1479805961 e BR INDUSTRIA 1479805970 (máquina "Outro"), ALBERFLEX 1479806840 (Sem PCI com revenda/rep), Laércio Alves 1479806881 (sem CNPJ/rep), KURA 1479804297 (Sem revenda, mas Ultra Máquinas SP a 0 km).
11. **Os 3 robôs PCI 13** (Thibra, Novoletto, Unidral): trocar o Segmento de Máquinas para Robô.
12. **Cards duplicados de verdade** (TECNOSERVICE/TECNOSERVISE etc.): juntar ou encerrar.

## 3. Auditor e robôs

13. **Crons da Vercel perdem disparos:** medir quantos o despachante recupera; criar o segredo `CRON_TRIGGER_KEY` no GitHub e a mesma variável na Vercel (André; segredo não passa pelo chat) para a 2ª linha `.github/workflows/despachante.yml`; incluir `auditor` em `ESPERADOS` (`roboMonitor.service.js`) quando as rodadas automáticas estiverem confirmadas.
14. **Ideia (política 8.1):** conferir a observação do pedido no ZEN (nomes e comissões de Vendedor, Representante e Revenda, obrigatória pela Política BMax) contra o card (PCI, revenda, representante).
15. **Ampliar checagens** (uma a uma, só aviso): cards duplicados, ids órfãos, status x etapa, etiqueta ausente, prazos parados, revenda sem login, representante sem e-mail.
16. **Fase B (corrigir o valor do card sozinho):** não construída; só com aprovação do André (crédito já lançado exige recálculo/estorno).
17. **Mecanismo das 48 h do PCI 12 → 12B** (`PIPEFY_EMAIL_POR_DONO_RD`, commit 6964d61): nunca testado de ponta a ponta com card real (ex.: Arcode).
18. **Login do ZEN no `.env` local** devolve "auth 400" (credencial antiga): atualizar para conseguir conferir notas localmente (o André, sem passar senha pelo chat).

## 4. Agente PCI e blindagem

19. Decidir se o resumo do Agente PCI também sai às 13h (hoje só 06h).
20. Decidir se o agente atribui responsável também nos cards antigos da fase Lead (hoje só sugere).
21. Blindagem: como responder o cliente que falava com a IA (`id_conversa`) — hoje só a mensagem pronta no comentário; etiqueta de blindado opcional (`AGENTE_PCI_ETIQUETA_BLINDADO_ID`).
22. Melhoria: o agente forçar a atualização incremental do cache do Pipefy antes de cada ciclo (ação manual pode demorar até 30 min para ser vista).
23. **Módulo PCI X:** pronto e DESLIGADO (`PCIX_ATIVO`); ligar só quando o preenchimento dos cards for confiável; falta definir a regra de origem do lead (Boxer x revenda) e a etiqueta "Produto Não Bmax".

## 5. Pipefy, cadastro e infraestrutura

24. Rotina para refazer o cache do Pipefy no banco sem improviso (script exige `PIPEFY_TOKEN` + mapa, que só existem na Vercel; ver `feedback_bmax_cache_pipefy_preaquecer.md`).
25. Gap: negociações novas da revenda (BOX>REV) vão para o pipe BMAX antigo do Pipefy, que o Portal não lê.
26. Conectar o "Motivo de perda" do Portal ao campo do Pipefy (36 opções).
27. Campo "Faixa de valor" (faixa_de_valor) sobrando no Pipefy: só o admin do pipe apaga.
28. Etapa 6 do código único (aposentar `bmax_grupos` e o casamento por nome).
29. Auditoria de PCI e classe das comissões em produção (valor de cada comissão x política).
30. Mapa RD x Pipefy: 1 id sem card (`6ad0cc79b374480028df20fb`, representante, PCI 15, R$ 2.100).
31. Cobertura: ~3,5 mil municípios "Interno - Cris" sem representante; DDD diferente em ~103 municípios entre cobertura e planilha; 29 cidades de fronteira do DDD 35 (`Documentação/MG_cidades_de_fronteira_DDD35_30-11-2026.xlsx`) para revisão.
32. Telas nunca testadas logado: PCI 12A como admin/representante/revenda; saque em nome da revenda (exige 2 admins ativos). O Claude não entra com senha: o André loga no navegador do app. Decidir se o representante pode marcar Vendido/Perdido no 12A.

## 6. Negócio e futuro

33. **PCI 12 só para revenda cujo grupo comprou o modelo** (meta ~mar/2027): regras fechadas em 07/12/2026; ver `project_bmax_pci12_historico_compra_2027.md`.
34. Ler a "Política Comercial de Revendas" (V2, 29/07/2026) e o "Boxer HUB - Guia rápido" (V1, 10/12/2026) no site da política, se forem úteis ao auditor (a Industrial BMax V9 já está em `reference_bmax_politica_comercial.md`).
35. Ideias para reavaliar: agente único (auditor + Agente PCI + roteamento + ZEN); tag `bmax` + Observações no ZEN; data do PCI X; tabela própria de log do agente (DDL só com autorização).

Fora daqui por decisão do André: margem de contribuição (10/12: não vamos trabalhar agora); Stegia gravando "Responsável" vazio (ele resolve por fora; o auditor repõe).

**Why:** o André quer uma lista única e enxuta, sempre atualizada no repositório e na memória, para retomar o trabalho sem reconstruir o contexto.
**How to apply:** ao concluir um item, APAGAR daqui e registrar no Registro do dia; ao descobrir um novo, incluir na seção certa com a data. Não duplicar a lista em outros arquivos: apontar para este.
