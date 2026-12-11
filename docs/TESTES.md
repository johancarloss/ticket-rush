# Plano de testes

O que vamos testar no Ticket Rush, como, com qual métrica e qual resultado conta como sucesso. Cada teste vem de uma promessa feita na proposta ou num ADR, e a origem aparece na tabela. Os resultados entram neste mesmo arquivo, na seção [Resultados](#resultados), à medida que cada teste roda.

## Kit de avaliação da disciplina

**É o teste oficial da avaliação.** O professor roda o [kit de avaliação comparativa](https://github.com/rkulesza/esd-carga-tickets) contra os cinco projetos de ingressos da turma, com a mesma massa de dados e os mesmos cenários, e compara os resultados. O Ticket Rush se liga ao kit pelo adaptador em [`kit-avaliacao/`](../kit-avaliacao/README.md), sem mudar o código do kit. O que o sistema precisou mudar está no [ADR-011](adr/0011-KIT-DE-AVALIACAO.md).

| Cenário do kit | O que faz | Critério de sucesso que cobre |
|---|---|---|
| `carga` | Rampa até 120 compras/s por cerca de 6,5 min (perfil `padrao`) | 1, e os números de vazão e p95 |
| `pico` | De 10 para 300 compras/s em 5 s | 5 (degradação controlada com 429/503, e não 5xx) |
| `corrida` | 5.000 clientes disputando os 50 assentos do E4 | 1 (nenhum assento duas vezes; os 50 vendidos) |
| `idempotencia` | Cada reserva e cada pagamento enviados 5 vezes em paralelo | Uma reserva e uma cobrança por compra (ADR-001) |
| `expiracao` | 400 reservas nunca pagas, com reserva de 20 s | 2 (assentos liberados sem job, ADR-004) |
| `compensacao` | 400 pagamentos recusados | 2 (compensação da SAGA, nenhuma cobrança) |

As sete invariantes do kit, conferidas no estado final do sistema: nenhum assento vendido duas vezes; só assentos que existem, dentro da capacidade; nenhuma cobrança duplicada; toda cobrança aprovada tem ingresso e todo ingresso foi pago; valor cobrado igual à soma dos preços; uma reserva por chave de idempotência; nenhuma venda confirmada ao cliente desaparece.

**Meta:** zero invariantes violadas nos seis cenários, no perfil `padrao`. A ordem das rodadas: perfil `leve` assim que a compra ponta a ponta existir (#53), depois `padrao`, e o teste de caos derrubando o `checkout` no meio da carga.

**O que a nossa regra muda nos números:** o limite de 4 assentos por comprador (ADR-002) recusa com `422` parte das compras da massa de carga (1.395 combinações de usuário e evento passam de 4 assentos). O adaptador conta essas recusas como conflito, e não como erro; elas aparecem como menos vendas que um grupo sem a regra, e o relatório explica.

### Rodada final (11/12/2026)

Perfil `leve` (o kit multiplica as taxas por 0,2), das 07:22 às 07:34 (horário de Brasília), com o Checkout de `develop`. Números do `comparativo.csv` que o kit gera em `kit-avaliacao/kit/resultados/`, ao lado do servidor de referência do professor na mesma rodada.

| Cenário | Invariantes | Violações | Pedidos/s | Fluxo de compra p95 (referência) | Reservas | Conflitos | Pagamentos aprovados / recusados | Assentos vendidos | Duração |
|---|---|---|---|---|---|---|---|---|---|
| `carga` | 25 de 25 | 0 | 29,4 | 96 ms (123 ms) | 3.501 | 3.203 | 3.276 / 225 | 5.810 | 393 s |
| `pico` | 25 de 25 | 0 | 55,9 | 705 ms (130 ms) | 2.567 | 1.687 | 2.406 / 161 | 4.346 | 137 s |
| `corrida` | 10 de 10 | 0 | 192,5 | 1.262 ms (96 ms) | 42 | 4.958 | 42 / 0 | 50 de 50 | 26 s |
| `idempotencia` | 14 de 14 | 0 | 127,8 | não medido | 400 | 0 | 400 / 0 | 400 | 47 s |
| `expiracao` | 12 de 12 | 0 | 10,7 | não medido | 400 | 0 | 0 / 0 | 0 (todos liberados) | 38 s |
| `compensacao` | 13 de 13 | 0 | 49,9 | não medido | 400 | 0 | 0 / 400 | 0 (todos liberados) | 16 s |

Nenhuma invariante violada e taxa de erro zero nos seis cenários. Na `corrida`, os 50 assentos foram vendidos e 42 compradores viram a confirmação dentro do tempo do kit; a referência fica no mesmo padrão (50 vendidos, 43 confirmados). O fluxo de compra é mais lento que o da referência no `pico` e na `corrida`, onde muitos pedidos chegam juntos: o Checkout roda numa cópia só, com 10 conexões ao banco ([#138](https://github.com/johancarloss/ticket-rush/issues/138), [#142](https://github.com/johancarloss/ticket-rush/issues/142)). Nenhum pedido foi recusado pelo controle de admissão do Traefik nesse perfil. A rodada no perfil `padrao` continua pendente.

Os cenários das próximas seções continuam valendo como complemento: medem o que o kit não mede (queda do Pagamento com estornos pendentes, Redis fora, rate limit por conta, custo do Guard no Jaeger, segurança).

## Critérios de sucesso

São os da [proposta](PROPOSTA.md#critérios-de-sucesso), com a métrica que decide cada um. Os testes das próximas seções existem para medir estes seis números.

| # | Critério | Como é medido | Teste |
|---|---|---|---|
| 1 | **Zero assentos vendidos duas vezes** com 2.000 bots disputando 500 assentos | Consulta no banco depois da carga: nenhum assento com dois pedidos CONFIRMED | [C2](#carga) |
| 2 | **Nenhum assento preso:** com o Pagamento caindo durante a carga, toda reserva termina vendida ou liberada | Consulta no banco depois do teste e do tempo de expiração: nenhum pedido em RESERVED, PAYING ou AWAITING_REFUND | [R2](#resiliência), [R3](#resiliência) |
| 3 | **Nenhuma mensagem perdida:** toda mensagem é processada ou termina na DLQ | Compras confirmadas = e-mails enviados + mensagens em `tickets.issued.dead`; o mesmo para as Estatísticas | [R5](#resiliência), [R6](#resiliência) |
| 4 | **p95 abaixo de 200 ms** na consulta ao mapa de assentos com 1.000 usuários simultâneos | `http_req_duration` p(95) no k6 e `traefik_router_request_duration_seconds` no Prometheus | [C4](#carga) |
| 5 | **Bots contidos:** pelo menos 95% das requisições acima do limite recusadas, e menos de 1% de erro para os fãs | Respostas 429 dos cambistas sobre o excesso, e erros (5xx, timeout) dos fãs sobre o total deles | [C3](#carga) |
| 6 | **Deploy sem queda:** versão nova publicada durante a carga com taxa de erro abaixo de 1% | Taxa de 5xx no Traefik durante a troca de versão | [C5](#carga) |

## Ambiente

| Item | Como é |
|---|---|
| Sistema medido | A VPS do projeto: 4 vCPUs ARM (aarch64) e 24 GB de RAM, com o Compose completo. A VPS também roda outros projetos; antes de cada teste de carga, anotar o uso de CPU e memória da máquina (`docker stats --no-stream`) para saber o ruído de fundo |
| Origem da carga | Uma máquina separada da VPS, para a CPU dos bots não competir com o sistema medido (proposta e ADR-003). A máquina usada e a rede entre as duas são anotadas em cada resultado, porque a latência da rede entra nos números do k6 |
| Versão testada | O commit da `develop` (ou a tag) anotado em cada resultado |
| Dados | Um evento com 500 assentos criado pelo seed do Inventário (#23) e as contas de carga `loadbuyer0001`–`loadbuyer2000` e `loadscalper01`–`05` ([bots/README.md](../bots/README.md#contas-de-carga-testusers)) |
| Antes de cada rodada | Banco do Inventário e do Checkout zerados (evento novo), contadores do Prometheus anotados, tokens gerados de novo (eles duram 5 minutos e os bots renovam) |
| Ferramentas | O kit de avaliação (k6 e o verificador de invariantes do professor) para os cenários oficiais; bots em Go (#51) para os cenários próprios; Prometheus, Grafana e Jaeger para o que acontece por dentro ([OBSERVABILIDADE.md](infra/OBSERVABILIDADE.md)) |

## Níveis de teste

| Nível | O que cobre | Onde roda | Responsável |
|---|---|---|---|
| Unidade | Regras de cada serviço sem rede: transições da SAGA, validação de token, contagem do rate limit, cálculo do limite de 4 assentos | `go test` / `npm test` em cada PR, pelo CI ([CI.md](infra/CI.md)) | Dono de cada serviço |
| Integração | Cada serviço contra o Postgres e o Redis de verdade, sem mock do banco: o `UPDATE` condicional, a outbox, o consumer group, a idempotência do Pagamento | Testes do serviço com os containers de pé | Dono de cada serviço |
| Contrato | Cada lado de uma chamada HTTP ou de um evento segue o arquivo em `docs/contracts/` | Revisão obrigatória de quem consome no PR do contrato; testes do consumidor contra exemplos do contrato | Quem publica e quem consome |
| Ponta a ponta | Uma compra inteira pelo Traefik: login, reserva, pagamento, evento, e-mail e estatística | Script da #53, contra o Compose | Bruno |
| Carga | Os cenários C1 a C5 abaixo | Máquina de carga contra a VPS | Johan, com o dono do serviço envolvido |
| Resiliência | Os cenários R1 a R10 abaixo, com falha injetada durante a carga | VPS, com `docker kill`/`stop` e a simulação do Pagamento | Dono do serviço que cai |
| Segurança | Os cenários S1 a S7 abaixo | VPS e CI | Johan |

### Testes que todo serviço precisa ter

Além dos testes da própria lógica, cada serviço cobre os casos que a arquitetura promete, porque são eles que viram critério de sucesso:

| Serviço | Casos obrigatórios | Issue |
|---|---|---|
| Inventário | Cada linha da tabela de operações do ADR-004 contra um Postgres real; hold vencido conta como livre; pedido com vários assentos segura todos ou nenhum; repetir uma chamada que deu certo não muda nada | #24 |
| Checkout | Todas as transições do diagrama do ADR-001 e as proibidas; dois `pay` simultâneos no mesmo pedido, só um passa; 5º assento recusado; CONFIRMED sem linha na outbox é impossível | #33, #34, #35, #36 |
| Pagamento | 10 cobranças simultâneas com a mesma `Idempotency-Key` geram 1 transação; estorno repetido devolve uma vez | #29 |
| Notificação e Estatísticas | Evento repetido não gera segundo e-mail nem segunda contagem; 3 falhas mandam para a DLQ sem travar as outras | #41, #42 |
| Guard | Os 14 tokens inválidos, a contagem por conta e o fail-open sem Redis ([GUARD.md](infra/GUARD.md#testes)) | feito |

## Carga

| # | Cenário | Como | Métrica | Sucesso | Origem | Issue |
|---|---|---|---|---|---|---|
| C1 | 1.000 bots no mesmo assento ao mesmo tempo | Bots disparam a reserva do mesmo assento juntos | Reservas com sucesso; consulta no banco | Exatamente 1 | ADR-004 | #54 |
| C2 | 2.000 bots disputando 500 assentos | Cada fã escolhe assentos livres do mapa, reserva e paga | Assentos vendidos, pedidos por estado final, assentos com dois donos (banco); p95 da reserva | Zero assentos com dois donos; todo pedido em estado final | Proposta (1), ADR-004 | #54 |
| C3 | Cambistas misturados aos fãs | 5 contas de cambista a 50 req/s cada, junto com os fãs do C2 | 429 sobre o excesso dos cambistas; erros dos fãs; assentos por conta de cambista | ≥ 95% do excesso recusado; < 1% de erro para os fãs; nenhum cambista com mais de 4 assentos no evento | Proposta (5), ADR-002 | #54 |
| C4 | 1.000 usuários consultando o mapa de assentos | k6 com 1.000 usuários virtuais lendo o mapa, sem login | p95 da consulta; acertos do cache | p95 < 200 ms | Proposta (4), ADR-004 | #54 |
| C5 | Deploy durante a carga | Canary 90/10 e depois troca total de uma versão nova do Checkout ou do Inventário com o C2 rodando | Taxa de 5xx no Traefik durante a troca | < 1% | Proposta (6) | #49 |

O C2 também é a carga de fundo dos testes de resiliência: as falhas da próxima seção são injetadas com ele rodando.

### Compra ponta a ponta (#53)

Use uma instância local do Compose para testes. Na raiz do repositório, com o `.env` de desenvolvimento configurado:

```bash
EVALUATION_MODE=true docker compose up -d --build --wait traefik keycloak guard inventory checkout payment notification stats mailpit jaeger
node --env-file=.env scripts/checkout/purchase-e2e.mjs
```

O script obtém tokens reais do Keycloak e cria um evento novo pelo Traefik. Confere as quatro vendas no mapa, o pedido `CONFIRMED`, o e-mail no Mailpit e o contador do evento. Depois simula uma recusa, confere o cancelamento e a liberação, e exige `422 seat_limit` para uma quinta reserva pelo comprador original. Todos os cenários usam recursos novos, sem resetar dados anteriores. O workflow **Checkout integration** executa a compra em seu próprio Compose.

## Resiliência

| # | Falha injetada | Como | Resultado esperado | Métrica | Origem | Responsável | Issue |
|---|---|---|---|---|---|---|---|
| R1 | Checkout cai no meio da carga | `docker kill` numa réplica e subir de novo | Todo pedido termina CONFIRMED ou CANCELLED; nenhuma cobrança dupla no Pagamento | Pedidos por estado depois do job de recuperação; cobranças por pedido | ADR-001 | Bruno | #55 |
| R2 | Pagamento recusando 20% | Simulação do Pagamento (#30) | Nenhum assento preso; recusados liberados na hora | Assentos em hold sem pedido ativo | ADR-001 | Diego | #56 |
| R3 | Pagamento fora com estornos pendentes | Pagamento no modo "cobra e responde erro", depois `docker stop` e `start` | Todo pedido em AWAITING_REFUND termina CANCELLED, com um estorno só | Tempo até zerar AWAITING_REFUND; alerta do Grafana disparando | ADR-001, Proposta (2) | Diego | #56 |
| R4 | Pagamento lento | Latência de 5 s na simulação | O Circuit Breaker abre e o Checkout responde rápido; pedidos ficam em PAYING e o job termina depois | p95 do Checkout com o circuito aberto | C4 nível 2, ADR-008 (#38) | Bruno | #38 |
| R5 | Notificação fora durante as compras | `docker stop` na Notificação, 100 compras, `start` | Os 100 e-mails saem quando ela volta; a compra não é afetada | E-mails enviados; atraso entre `occurred_at` e o envio | ADR-006, Proposta (3) | Diego | #56 |
| R6 | Mensagem que sempre falha | Fazer a Notificação falhar sempre para um pedido | Vai para `tickets.issued.dead` depois de 3 tentativas; as outras seguem | Tamanho da DLQ; mensagens processadas | ADR-006, Proposta (3) | Diego | #41 |
| R7 | Redis fora durante a carga | `docker stop redis` com o C2 rodando, depois `start` | Ver a [divergência abaixo](#divergência-com-o-adr-006). Mapa continua respondendo direto do Postgres; nenhum evento se perde depois que ele volta | p95 do mapa sem cache; eventos na outbox antes e depois | ADR-006, C4 nível 2 | Luís | #57 |
| R8 | Uma réplica do Guard cai | `docker kill` numa réplica com carga | Sem erro perceptível | Taxa de 5xx no Traefik | ADR-002 | Johan | #58 |
| R9 | As duas réplicas do Guard caem | `docker kill` nas duas | Compra bloqueada (fail-closed); mapa de assentos continua funcionando | Códigos por rota no Traefik | ADR-002 | Johan | #58 |
| R10 | Keycloak cai | `docker stop keycloak` com carga | Compradores já logados continuam comprando (o Guard tem as chaves em memória); novos logins falham | Decisões do Guard; erros no login | ADR-007 | Johan | #58 |

### R1 automatizado (#55)

Em um Compose local descartável, inicie os mesmos serviços da compra ponta a ponta com `EVALUATION_MODE=true` e `GUARD_RATE_LIMIT_PER_SECOND=10000`. Esse limite permite dirigir a carga de teste pelo Traefik com um token de laboratório. O Checkout recebe uma identidade de avaliação por comprador, independentemente do token compartilhado.

```bash
EVALUATION_MODE=true CHECKOUT_CRASH_CONFIRM=local node --env-file=.env scripts/checkout/crash-under-load.mjs
```

Por padrão, 2.000 compradores de avaliação disputam os 500 assentos de um evento novo com 32 workers. Para uma rodada menor, ajuste `CHECKOUT_CRASH_BUYERS` e `CHECKOUT_CRASH_PARALLELISM`. A automação de R1 força uma cobrança aprovada cujo resultado chega como erro ao Checkout e verifica no banco que o pedido permanece em `PAYING`. Com a carga ativa, derruba um contêiner do Checkout com `docker kill` e reinicia o mesmo contêiner. As tentativas de compra reutilizam suas chaves de idempotência durante a interrupção.

A [consulta de invariantes](../scripts/checkout/crash-invariants.sql) restringe a leitura ao evento do teste. Ela usa o estado efetivo para reservas expiradas, conforme a API, e verifica estados finais, cobranças duplicadas e correspondência entre pedidos confirmados e vendas no Inventário. A saída JSON mede o tempo do kill à confirmação do pedido já cobrado e o tempo até todos os pedidos chegarem a um estado final. O workflow **Checkout integration** guarda esse resultado no resumo da execução.

Essa rodada de R1 mede recuperação sob carga em ambiente isolado. C2 (#54) mede o pico com contas reais de carga e coleta latência e vazão do sistema.

### Divergência com o ADR-006

O ADR-006 diz que, com o Redis fora, "a compra é bloqueada". Isso deixou de ser verdade com o rate limit (#71): o Guard passou a deixar a requisição passar quando não consegue contar (fail-open, justificativa no [GUARD.md](infra/GUARD.md#se-o-redis-cair-deixa-passar-fail-open)), e o Inventário e o Checkout guardam o que importa no Postgres. Com o Redis fora, então, a compra deve **continuar**: o mapa fica mais lento sem o cache, o `TicketIssued` espera na outbox e sai quando o Redis voltar, e o limite por conta fica desligado nesse intervalo, com o limite de 4 assentos do Checkout segurando o cambista.

A decisão foi registrada no [ADR-013](adr/0013-REDIS-FORA-NAO-BLOQUEIA-A-COMPRA.md), que substitui esse trecho do ADR-006 (a regra do repositório é não editar ADR aceito).

## Segurança

| # | Cenário | Resultado esperado | Origem | Situação |
|---|---|---|---|---|
| S1 | Tokens inválidos: sem token, malformado, vencido, adulterado, `alg: none`, HS256 com a chave pública, outro realm, outra audiência | 401 em todos | ADR-002, ADR-007 | Coberto pelos testes do Guard e verificado na v0.3 ([GUARD.md](infra/GUARD.md#resultados-verificados-v03)) |
| S2 | `X-User-Id` e `X-User-Roles` forjados pelo cliente | O serviço recebe só os valores do Guard | ADR-002 | Verificado na v0.3 |
| S3 | Console de administração e realm `master` pela entrada pública, incluindo variações de caminho | 403 | Issue #3 | Verificado em 19/11 ([KEYCLOAK.md](infra/KEYCLOAK.md#console-de-administração-fechado-na-entrada-pública)) |
| S4 | Um serviço lendo o schema de outro (`checkout_svc` fazendo `SELECT` em `inventory.seats`) | Negado pelo Postgres | ADR-005 | Verificado no setup ([POSTGRES.md](infra/POSTGRES.md)); repetir com os serviços reais |
| S5 | Cambista acima do limite por conta | 429 | ADR-002 | Verificado em 19/11 sem carga ([GUARD.md](infra/GUARD.md#resultados-verificados-v04)); repetir no C3 |
| S6 | Segredos no histórico e dependências vulneráveis | CI reprova | DevSecOps | `gitleaks`, `govulncheck` e `npm audit` em todo PR; análise de código e de imagens na #48 |
| S7 | Rotas internas (`/internal/...` do Inventário, Pagamento) pela entrada pública | 404 (sem rota no Traefik) | C4 nível 2 | Verificar quando os serviços existirem |

## Como registrar um resultado

Cada teste que roda ganha uma entrada na seção abaixo, com:

1. Data, commit testado e máquina de carga.
2. Configuração usada (número de bots, ritmo, duração, limite do Guard, taxa de falha do Pagamento).
3. Os números da métrica da tabela, com a consulta usada (PromQL ou SQL) para alguém conseguir repetir.
4. Print do painel do Grafana durante o teste, em `docs/resultados/` (criada no primeiro resultado com imagem).
5. Passou ou não passou no critério e, se não passou, o que mudou depois (calibragem, correção, novo ADR).

Resultado que não passou fica registrado também. Ele conta como lição aprendida, e o professor avalia "insights e lições aprendidas" (seção 4 do enunciado).

## Lições aprendidas

O que planejamos, o que mudou e por quê, por parte do sistema. Os aprendizados de cada versão, com mais detalhe, estão na [evolução da arquitetura](architecture/EVOLUCAO.md).

| Parte | Planejado | O que mudou e por quê |
|---|---|---|
| Entrada (Traefik e Guard) | Guard fail-closed e rate limit por conta com o Redis | O rate limit ficou fail-open quando o Redis cai, para não parar a venda por causa de um contador ([GUARD.md](infra/GUARD.md#se-o-redis-cair-deixa-passar-fail-open)). O fail-closed do Guard respondia `500`, que o kit conta como erro; passou a `503` ([ADR-012](adr/0012-GUARD-INDISPONIVEL-503.md)). Entrou um controle de admissão no Traefik para o pico de abertura, que não estava no plano |
| Inventário | `UPDATE` condicional por assento (ADR-004) e cache de 2 s | O `UPDATE` virou uma instrução só para o pedido inteiro, com as linhas travadas em ordem, para valer "tudo ou nada" sem deadlock. O tempo do hold do kit saiu da memória para o Postgres por causa das réplicas. O cache precisou falhar na hora com o Redis fora, ou o mapa travaria |
| Pagamento | Sistema externo simulado, sem dado no nosso banco | Ganhou schema próprio para a idempotência sobreviver a reinícios ([PAGAMENTO.md](services/PAGAMENTO.md)) |
| Notificação e Estatísticas | Consumidores com retry e DLQ (ADR-006) | Um consumidor com o nome da máquina perdia as mensagens pendentes quando o container era recriado; a Notificação passou a reivindicar mensagens pendentes de qualquer consumidor do grupo (`XPENDING` + `XCLAIM`), então outra réplica as termina. Com o Postgres parado, as Estatísticas não mandam a mensagem para a DLQ e gravam quando ele volta |
| Checkout | SAGA orquestrada, Outbox, Circuit Breaker e job de recuperação (ADR-001, ADR-008) | Não entrou no repositório até 10/12. Por isso a compra de ponta a ponta e os testes C2 e R1 a R4 não foram medidos; os serviços em volta dele foram testados isoladamente |
| Testes | Teste de carga com 2.000 bots como medida principal | Sem o Checkout, as garantias centrais foram medidas no nível de cada serviço: a disputa de assentos direto no Inventário e a contenção de cambistas direto na entrada |

## Resultados

| Data | Teste | Resultado | Detalhe |
|---|---|---|---|
| 13/10/2026 | S1, S2, R8, R9 (sem carga) | Passou | 14 tokens inválidos recusados; identidade forjada substituída; 10 de 10 com uma réplica do Guard fora; compra bloqueada com as duas fora ([GUARD.md](infra/GUARD.md#resultados-verificados-v03)) |
| 19/11/2026 | S3 | Passou | Console e realm `master` com 403 na entrada pública, inclusive 7 variações de caminho ([KEYCLOAK.md](infra/KEYCLOAK.md#console-de-administração-fechado-na-entrada-pública)) |
| 19/11/2026 | S5, prévia do C3 (uma conta, sem carga de fundo) | Passou | Bot a 49 req/s por 6 s: 11,4 liberadas por segundo, 230 de 240 excedentes recusadas (95,8%). Pico de 2× na virada do segundo, preço da janela fixa ([GUARD.md](infra/GUARD.md#resultados-verificados-v04)) |
| 19/11/2026 | Prévia do R7 no Guard | Comportamento esperado | Com o Redis parado, 5 de 5 requisições passaram, cerca de 60 ms mais lentas |
| 19/11/2026 | Custo do Guard (ADR-002) | Medido | Decisão do Guard em 0,7 ms dentro de 1,3 ms de autenticação no Traefik; p95 de 0,5 ms ([OBSERVABILIDADE.md](infra/OBSERVABILIDADE.md#primeiro-resultado-19112026)) |
| 19/11/2026 | Preparação da carga | Pronto | 2.005 contas de carga criadas e logadas na VPS ([bots/README.md](../bots/README.md#resultados-na-vps-19112026)) |
| 02/12/2026 | Controle de admissão (prévia do pico do kit) | Passou | Limite de teste em 5 e rota de 2 s: 30 requisições simultâneas, 5 atendidas e 25 recusadas com `429` em até 29 ms, sem chegar ao Guard ([TRAEFIK.md](infra/TRAEFIK.md#controle-de-admissão)) |
| 02/12/2026 | S7 para as rotas de teste do kit | Passou | Sem o perfil `evaluation`, `/api/_teste/reset` responde `404`; com o perfil e sem a chave, `403` ([kit-avaliacao/README.md](../kit-avaliacao/README.md#rotas-de-teste)) |
| 02/12/2026 | Kit de avaliação contra o servidor de referência do professor, cenário `corrida`, perfil `leve` | Passou | Valida o ambiente (k6 em container, kit no commit fixado, verificador): 10 de 10 invariantes, 50 de 50 assentos vendidos, 5.000 clientes, 627 requisições/s. Ainda não é o Ticket Rush ([kit-avaliacao/README.md](../kit-avaliacao/README.md#como-rodar)) |
| 02/12/2026 | Atualização de Postgres, Redis e Keycloak sobre dados existentes | Passou | Volumes lidos, Keycloak migrado de 26.1.4 para 26.8.2 sem erro, login, Guard, console, contas de carga e client do kit funcionando; críticas de 22 para 1 (o `gosu` da imagem do Postgres) ([CI.md](infra/CI.md#imagens-de-terceiros)) |
| 02/12/2026 | Prévia do C5: deploy das Estatísticas com tráfego contínuo (8 requisições/s) | Passou | Canary 10% e 50%, troca total e finalização: 975 requisições, todas `200`; divisão medida 8% e 42% no verde ([DEPLOY.md](infra/DEPLOY.md#resultado)). O C5 completo é durante a carga do kit |
| 02/12/2026 | S5 com carga: 5 cambistas a 50 req/s cada, junto com fãs a 100 req/s em 500 contas, 60 s | Passou | Cambistas: 15.001 tentativas, 3.029 liberadas (o limite de 10/s por conta) e 99,8% do excesso recusado com `429` (meta ≥ 95%). Fãs: 6.000 requisições, 0% de erro (meta < 1%). Identidade forjada que chegou ao serviço: 0 de 21.001. p95 de 3,5 ms do lado do cliente ([bots/k6](../bots/k6/README.md)) |
| 02/12/2026 | R8: uma réplica do Guard morta no meio da carga (fãs a 100 req/s, 90 s) | Passou | 9.001 requisições, todas `200`, incluindo as 3.000 do intervalo com a réplica fora |
| 02/12/2026 | R9: as duas réplicas do Guard mortas por 20 s (fãs a 50 req/s) | Passou, com ressalva | Compra bloqueada (fail-closed): 96,8% das requisições do intervalo recusadas, nenhuma passou sem verificação; Keycloak respondendo; recuperação imediata ao religar (749 de 749 com `200`). Ressalva: o Traefik responde `500`, que o kit de avaliação conta como erro, e não `503` (recusa controlada) |
| 02/12/2026 | R10: Keycloak parado por 20 s (fãs a 50 req/s) | Passou | Compradores com token continuaram: 900 de 900 com `200` durante a queda (o Guard guarda as chaves públicas em memória). Login novo falhou durante a queda e voltou depois |
| 02/12/2026 | Custo do Guard sob carga (cerca de 350 req/s, 34.649 decisões) | Medido | Decisão em 0,7 ms (p50), 1,0 ms (p95) e 2,2 ms (p99). O histograma do Traefik não serve para isso: as faixas padrão começam em 100 ms |
| 03/12/2026 | R9 de novo, com o Guard atrás da rota interna do Traefik (ADR-012) | Passou | Durante a queda, 900 de 903 recusadas com `503` e 3 sem resposta. No teste inteiro, a fatia contada como erro pelo critério do kit caiu de 34,7% para 0,7%: 17 `502` e 3 sem resposta no segundo exato da queda. R8 de novo: 9.001 de 9.001 com `200`. Custo da volta interna: cerca de 0,4 ms (p50 de 2,06 para 2,45 ms, p95 de 3,53 para 3,94 ms, com a carga do S5) |
| 09/12/2026 | Observabilidade do Inventário | Passou | Alvo `inventory` `up` no Prometheus; o span `GET /api/events/{event_id}/seats` aparece dentro do trace do Traefik, com o mesmo `trace_id`, e as consultas ao Postgres e ao Redis como filhas ([INVENTARIO.md](services/INVENTARIO.md#observabilidade)) |
| 10/12/2026 | C1 no nível do serviço: 1.000 compradores no mesmo assento, chamando o Inventário direto (sem Traefik e Guard), Postgres 17 | Passou | Exatamente 1 `200` e 999 `409 seat_unavailable` ([INVENTARIO.md](services/INVENTARIO.md#holds-segurar-renovar-vender-e-liberar)). O C1 completo, pela entrada e com os bots, depende do Checkout |
| 10/12/2026 | Cenário `corrida` do kit no nível do serviço: 500 compradores, 50 assentos, cada um tentando assentos em ordem aleatória até conseguir e vender | Passou | 50 vendidos, nenhum duas vezes (conferido no banco) |
| 10/12/2026 | Pedidos de vários assentos cruzados: 200 pedidos de 4 assentos, metade em ordem inversa | Passou | Nenhum `500` (sem deadlock), exatamente 1 vencedor |
| 10/12/2026 | Hold vencido sem job | Passou | Com o tempo do hold em 1 s, outro comprador segura o assento depois do vencimento, e a venda pelo comprador antigo é recusada com `hold_owned_by_other` |
| 10/12/2026 | Prévia do R7 no Inventário: `docker compose stop redis` e leitura do mapa | Passou | 500 assentos com `200` direto do Postgres, contados como `error` em `inventory_seat_map_cache_total`; com o Redis de volta, `hit` de novo sem reiniciar o serviço. O Inventário também subiu com o Redis parado. O R7 completo, com o C2 rodando, depende do Checkout |
| 10/12/2026 | Tempo do hold do kit em mais de uma réplica | Passou | Uma réplica que não recebeu a carga segura o assento por 20 s (o valor do kit), e não pelos 300 s do padrão |
| 11/12/2026 | Compra ponta a ponta (#53) no Compose do GitHub Actions | Passou | Pedido confirmado, quatro assentos vendidos, e-mail recebido, estatísticas atualizadas, pagamento recusado com assento liberado e quinto assento rejeitado. [Execução do CI](https://github.com/johancarloss/ticket-rush/actions/runs/48725117296) |
| 11/12/2026 | Rodada final do kit de avaliação, seis cenários, perfil `leve` | Passou | 0 invariantes violadas e taxa de erro zero nos seis; fluxo de compra p95 de 96 ms na carga, 705 ms no pico e 1.262 ms na corrida ([rodada final](#rodada-final-11122026)) |
| 11/12/2026 | R1 (#55) no Compose do GitHub Actions, com 2.000 compradores de avaliação e 500 assentos | Passou | 32 compradores ativos ao disparar o kill. O pedido já cobrado confirmou em 11,426 s. Todos chegaram ao estado final em 21,226 s: 498 confirmados e 1.503 cancelados (incluindo o pedido de controle na contagem total). Zero pedidos pendentes, cobranças duplicadas ou assentos com dois donos. [Execução do CI](https://github.com/johancarloss/ticket-rush/actions/runs/48725945904) |
