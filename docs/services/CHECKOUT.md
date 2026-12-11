# Checkout

O Checkout é o serviço TypeScript que orquestra a compra de ingressos via SAGA híbrida ([ADR-001](../adr/0001-SAGA-HIBRIDA.md)) e responde como dono dos pedidos e do limite de 4 assentos por comprador por evento ([ADR-002](../adr/0002-TRAEFIK-GUARD.md)).

Código em [`services/checkout/`](../../services/checkout/) e contrato em [`checkout.openapi.yaml`](../contracts/checkout.openapi.yaml).

## Inicialização e dependências

Antes de abrir a porta HTTP (`PORT`, padrão `8080`), o processo valida `SELECT 1` no PostgreSQL, inicia a conexão com o Redis (`enableOfflineQueue: false`, para não bloquear compras caso o Redis caia) e aplica as migrações pendentes com `node-pg-migrate`. Ao receber `SIGTERM` ou `SIGINT`, para de aceitar conexões novas, aguarda as requisições em andamento terminarem e encerra o pool do Postgres e a conexão do Redis.

O serviço conecta ao banco exclusivamente como `checkout_svc` (`CHECKOUT_DB_PASSWORD`), cujo `search_path` já aponta para o schema `checkout` ([POSTGRES.md](../infra/POSTGRES.md), ADR-005). O `node-pg-migrate` grava o histórico em `checkout.pgmigrations` com `schema: "checkout"`, `migrationsSchema: "checkout"`, criação de schema desativada e `advisoryLockMode: "wait"`.

## Modelo de dados (`checkout`)

Criado pela migração [`1733900000000_create-orders-and-seats.js`](../../services/checkout/migrations/1733900000000_create-orders-and-seats.js):

### Tabela `checkout.orders`

| Coluna | Tipo | Regras e finalidade |
|---|---|---|
| `order_id` | `BIGSERIAL PRIMARY KEY` | Identificador único do pedido (exposto como string na API HTTP e nos eventos) |
| `event_id` | `TEXT NOT NULL` | ID do evento no Inventário |
| `event_name` | `TEXT` | Nome do evento (para emissão posterior do `TicketIssued`) |
| `user_id` | `TEXT NOT NULL` | ID do comprador dono do pedido (`X-User-Id`, ou `user_id` do corpo em `EVALUATION_MODE=true`) |
| `buyer_email` | `TEXT` | E-mail do comprador preservado no pedido para uso na outbox e no job de recuperação |
| `idempotency_key` | `TEXT NOT NULL` | Chave `Idempotency-Key` da reserva; `UNIQUE (user_id, idempotency_key)` (ADR-011) |
| `request_fingerprint` | `TEXT NOT NULL` | Resumo canônico do corpo da reserva para detectar reuso indevido da mesma chave |
| `pay_idempotency_key` | `TEXT` | Chave `Idempotency-Key` gravada na transição `RESERVED → PAYING` |
| `payment_charge_id` | `TEXT` | UUID da cobrança aprovada no Pagamento (usada para auditoria e estornos) |
| `status` | `TEXT NOT NULL` | `RESERVED`, `PAYING`, `CONFIRMED`, `CANCELLED` ou `AWAITING_REFUND` (`CHECK`) |
| `cancel_reason` | `TEXT` | Obrigatório quando `status = 'CANCELLED'` e `NULL` nos demais (`CHECK`): `payment_declined`, `expired`, `seat_unavailable`, `seat_limit` ou `sale_failed` |
| `held` | `BOOLEAN NOT NULL` | `true` somente quando o Inventário chegou a segurar os assentos (`EVALUATION.md`) |
| `total_cents` | `BIGINT NOT NULL` | Valor total do pedido em centavos (`>= 0`) |
| `currency` | `TEXT NOT NULL` | Fixo em `BRL` |
| `hold_until` | `TIMESTAMPTZ` | Prazo de expiração da reserva (`expires_at` na API) |
| `created_at`, `updated_at` | `TIMESTAMPTZ NOT NULL` | Datas de criação e da última transição de estado |

Índices: `orders_user_event_idx (user_id, event_id, created_at DESC)` para listagem do comprador e contagem do limite de 4 assentos, `orders_event_idx (event_id, order_id)` para a rota interna do kit de avaliação e o índice parcial `orders_recovery_idx (status, updated_at) WHERE status IN ('PAYING', 'AWAITING_REFUND')` para o job de recuperação (#37).

### Tabela `checkout.order_seats`

| Coluna | Tipo | Regras e finalidade |
|---|---|---|
| `order_id` | `BIGINT NOT NULL` | FK para `checkout.orders (order_id) ON DELETE CASCADE` |
| `seat_id` | `TEXT NOT NULL` | ID do assento no Inventário (`PRIMARY KEY (order_id, seat_id)`) |
| `position` | `SMALLINT NOT NULL` | Ordem original dos assentos no pedido (`UNIQUE (order_id, position)`) |
| `price_cents` | `BIGINT NOT NULL` | Preço unitário do assento devolvido pelo Inventário no hold |

## Máquina de estados (ADR-001)

A lógica de transições fica isolada do HTTP em [`src/state-machine.ts`](../../services/checkout/src/state-machine.ts) e a persistência condicional em [`src/orders-repository.ts`](../../services/checkout/src/orders-repository.ts):

| Origem (`from`) | Destino (`to`) | `cancel_reason` permitido | Condição adicional |
|---|---|---|---|
| `RESERVED` | `PAYING` | `NULL` | `hold_until IS NULL OR hold_until > now` |
| `RESERVED` | `CANCELLED` | `expired`, `seat_unavailable`, `seat_limit` | — |
| `PAYING` | `CONFIRMED` | `NULL` | — |
| `PAYING` | `CANCELLED` | `payment_declined`, `expired` | — |
| `PAYING` | `AWAITING_REFUND` | `NULL` | — |
| `AWAITING_REFUND` | `CANCELLED` | `sale_failed` | — |

Todas as outras 19 combinações entre os 5 estados (incluindo auto-transições como `PAYING → PAYING` e saídas de `CONFIRMED` ou `CANCELLED`) são recusadas por `validateTransition()` com `InvalidOrderTransitionError`.

No banco, cada mudança de estado executa um único `UPDATE checkout.orders SET status = $3, ... WHERE order_id = $1 AND status = $2 AND (...)`: se dois pedidos de pagamento chegarem ao mesmo tempo para um pedido em `RESERVED`, o bloqueio de linha do PostgreSQL garante que exatamente um passe para `PAYING` (`applied: true`) e o segundo receba `applied: false` (`reason: "status_changed"`).

Pedidos em `RESERVED` cujo `hold_until` já venceu são projetados imediatamente como `CANCELLED` (`cancel_reason: "expired"`) nas leituras públicas (`resolveEffectiveStatus`), sem depender de timer ([ADR-004](../adr/0004-CONTROLE-DO-HOLD.md)).

Se o Checkout interromper uma reserva antes de gravar o hold, a mesma chave idempotente continua esperando enquanto o prazo original estiver ativo. Depois desse prazo a repetição responde `409 seat_unavailable`. Uma resposta tardia do Inventário não reativa a reserva vencida.

## Outbox e emissão de ingressos

O Checkout grava `CONFIRMED` e o evento [`TicketIssued`](../contracts/EVENTOS.md#ticketissued) na mesma transação PostgreSQL. A tabela `checkout.outbox` guarda uma linha por pedido, com identificador da mensagem, payload serializado e datas de criação e publicação. O evento usa o `trace_id` de um `traceparent` válido ou gera um novo contexto.

O worker consulta os pendentes a cada `OUTBOX_POLL_INTERVAL_MS` (500 ms por padrão). Ele trava o lote com `FOR UPDATE SKIP LOCKED`, publica no stream `tickets.issued` com o campo `payload` e registra `published_at`. Se o Redis cair, os pendentes ficam no PostgreSQL e são reenviados quando ele volta. Uma queda entre o `XADD` e o commit pode repetir o evento. Os consumidores deduplicam pelo `order_id`.

Após confirmar uma compra, execute `docker compose exec redis redis-cli XRANGE tickets.issued - +` para conferir a publicação.

## Recuperação de pagamentos e estornos

O Checkout inicia o job de recuperação junto do servidor HTTP. A cada ciclo, o job verifica pedidos em `AWAITING_REFUND` e pedidos em `PAYING` que atingiram a idade configurada. A requisição de pagamento e o job usam a mesma trava consultiva no PostgreSQL por `order_id`. Réplicas pulam pedidos com a trava ocupada e conferem novamente o estado após adquiri-la.

Para um pedido em `PAYING`, o job consulta `GET /charges?order_id=...`. Se houver uma cobrança aprovada, vende os assentos de forma idempotente e confirma o pedido pela mesma transação da outbox. Sem cobrança aprovada, libera os assentos e cancela o pedido. Falhas de consulta e resultados incertos da venda preservam o pedido para outra tentativa.

Se o Inventário rejeitar a venda de um pedido pago, o Checkout registra `AWAITING_REFUND`. O job repete o estorno com a chave `refund-<order_id>`, libera os assentos ainda em hold e grava `CANCELLED` com `sale_failed`.

Para testar no Compose, interrompa o Checkout durante um pagamento com `docker kill "$(docker compose ps -q checkout)"`, suba o serviço novamente e consulte o pedido depois do prazo de recuperação. Verifique `CONFIRMED` para cobrança aprovada com assentos disponíveis, ou `CANCELLED` após liberação ou estorno.

## Clientes HTTP de saída

Os clientes [`InventoryClient`](../../services/checkout/src/clients/inventory.ts) e [`PaymentClient`](../../services/checkout/src/clients/payment.ts) encapsulam as chamadas síncronas da SAGA aos contratos [`inventory.openapi.yaml`](../contracts/inventory.openapi.yaml) e [`payment.openapi.yaml`](../contracts/payment.openapi.yaml), com timeout por requisição (`HTTP_CLIENT_TIMEOUT_MS`, padrão `5000` ms) e propagação de `Idempotency-Key` para cobranças e estornos. Ambos leem o endereço base de variáveis de ambiente (`INVENTORY_URL` e `PAYMENT_URL`), permitindo apontá-los para servidores mock nos testes automatizados.

Cada cliente aplica o [Circuit Breaker do Checkout](../adr/0008-CIRCUIT-BREAKER.md) a todas as chamadas ao seu destino. O circuito abre após três falhas de transporte, timeout ou HTTP 5xx consecutivas e permite uma chamada de teste após 5 s. A SAGA preserva pedidos em `PAYING` quando o circuito impede continuar um pagamento.

## Rotas

| Rota | Comportamento atual |
|---|---|
| `GET /health` | `200 {"status":"ok"}` (rede interna, usada pelo healthcheck do Docker) |
| `GET /metrics` | `200` com métricas Prometheus (rede interna) |
| `GET /api/orders` | `200 {"orders":[...]}` com os pedidos do comprador autenticado (`X-User-Id`), aplicando expiração sem timer; `401` sem cabeçalho |
| `GET /api/orders/{id}` | `200` com o pedido; `403` se pertencer a outro comprador (fora de `EVALUATION_MODE`); `404` se não existir |
| `POST /api/orders` | `201` criando pedido em `RESERVED` (ou `200` com `Idempotent-Replayed: true`); `409` (`seat_unavailable` ou `idempotency_key_reused`); `422` (`seat_limit`, máximo de 4 assentos por comprador no evento) |
| `POST /api/orders/{id}/pay` | `200` (`CONFIRMED`); `202` (`PAYING` em processamento ou `AWAITING_REFUND`); `402` (`payment_declined`, já com os assentos liberados); `403` (outro comprador); `409` (`order_expired`, `order_cancelled` ou `order_already_paid`) |
| `GET /internal/evaluation/orders?event_id=` | `200 {"orders":[...]}` no formato de `EVALUATION.md` somente com `EVALUATION_MODE=true`; `404` fora dele |
| `POST /internal/evaluation/reset` | `204` (`TRUNCATE` em `checkout.outbox`, `checkout.order_seats` e `checkout.orders`) somente com `EVALUATION_MODE=true`; `404` fora dele |

No Compose, o Traefik publica apenas `PathPrefix(/api/orders)` com o middleware `buyer-auth@file`. As rotas `/internal/...`, `/health` e `/metrics` estão disponíveis na rede interna (cenário S7 de [`TESTES.md`](../TESTES.md)).

## Observabilidade

O Prometheus coleta `GET /metrics` na porta interna do Checkout, incluindo o slot `checkout-green` quando ativo. O Traefik expõe somente as rotas públicas de pedido.

| Métrica | Uso |
|---|---|
| `checkout_http_requests_total` e `checkout_http_request_duration_seconds` | Volume e duração por padrão de rota, método e código HTTP |
| `checkout_saga_step_duration_seconds` | Duração de reserva, renovação, cobrança, venda, liberação, consulta de cobrança, estorno e confirmação, por etapa e resultado |
| `checkout_orders{status="AWAITING_REFUND"}` | Pedidos aguardando estorno. A métrica também inclui os demais estados persistidos |
| `checkout_oldest_awaiting_refund_age_seconds` | Idade do pedido mais antigo aguardando estorno, ou zero com a fila vazia |
| `checkout_db_pool_acquire_seconds` | Quanto cada consulta esperou por uma conexão livre do pool do Postgres, antes de começar a rodar |
| `checkout_db_pool_waiting`, `checkout_db_pool_connections`, `checkout_db_pool_idle` | Pedidos esperando conexão agora, conexões abertas e conexões paradas (o pool abre no máximo 10) |

Os indicadores de pedidos leem o mesmo banco em todas as réplicas. Use `max by (status) (checkout_orders)` para ver as contagens por estado e `max(checkout_oldest_awaiting_refund_age_seconds) > 600` para detectar espera superior a 10 minutos.

As métricas do pool separam a fila do trabalho: quando a latência sobe e `checkout_db_pool_acquire_seconds` sobe junto, o tempo está indo em esperar uma das 10 conexões, não no banco. Numa rajada de 600 leituras numa réplica, a média foi 370 ms por pedido, 342 ms deles esperando conexão, com até 66 pedidos na fila (#142).

O SDK OpenTelemetry é carregado antes do servidor. Ele continua o trace recebido pelo Checkout, propaga o contexto às chamadas de saída via `fetch` e grava o contexto da confirmação no `TicketIssued`. A recuperação inicia um trace por tentativa de pedido. `/health` e `/metrics` ficam fora do tracing. Sem `OTEL_EXPORTER_OTLP_ENDPOINT`, a exportação fica desligada.

Para conferir no Compose, procure o job `checkout` em `http://127.0.0.1:8183/targets`. Faça uma compra pelo Traefik, procure o serviço `checkout` em `http://127.0.0.1:8184/` e confira os spans de Inventário, Pagamento e dos consumidores após a emissão.

## Deploy sem queda (Blue-Green e Canary)

Como todas as rotas públicas do Checkout compartilham o router único `traefik.http.routers.checkout`, o `compose.yaml` inclui o segundo slot `checkout-green` no perfil `deploy`, compatível com `scripts/deploy.sh checkout canary <percent>|switch|finish|rollback|status` ([DEPLOY.md](../infra/DEPLOY.md), ADR-009).

## Variáveis de ambiente

| Variável no processo | Origem no Compose | Uso |
|---|---|---|
| `PORT` | `8080` | Porta HTTP interna do container |
| `DATABASE_URL` | `checkout_svc` + `CHECKOUT_DB_PASSWORD` | Conexão ao PostgreSQL restrita ao schema `checkout` |
| `DATABASE_POOL_MAX` | `CHECKOUT_DB_POOL_MAX` (`10`) | Conexões com o Postgres por réplica, de 1 a 100 |
| `REDIS_URL` | `CHECKOUT_REDIS_URL` (`redis://redis:6379`) | Conexão ao Redis interno |
| `INVENTORY_URL` | `CHECKOUT_INVENTORY_URL` (`http://inventory:8080`) | Endereço base do Inventário (substituível por mock nos testes) |
| `PAYMENT_URL` | `CHECKOUT_PAYMENT_URL` (`http://payment:8080`) | Endereço base do Pagamento (substituível por mock nos testes) |
| `HTTP_CLIENT_TIMEOUT_MS` | Padrão `5000` | Timeout em milissegundos das chamadas HTTP de saída |
| `HOLD_TTL_SECONDS` | Padrão `300` (`20` quando `EVALUATION_MODE=true`) | Tempo de reserva calculado no `hold_until` |
| `RECOVERY_POLL_INTERVAL_MS` | Padrão `2000` | Intervalo do job de recuperação em milissegundos |
| `RECOVERY_PAYING_AGE_SECONDS` | Padrão `10` ou duas vezes o timeout HTTP arredondado para cima, o que for maior | Idade mínima em `PAYING` para entrar no job |
| `EVALUATION_MODE` | `${EVALUATION_MODE:-false}` | Habilita as rotas internas `/internal/evaluation/*` e regras do ADR-011 |
| `OTEL_SERVICE_NAME` | `checkout` | Nome do serviço nos traces |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://jaeger:4318` | Coletor OTLP HTTP para traces |

## Como testar

Testes unitários da máquina de estados, concorrência e clientes HTTP (sem precisar do Compose), e integração contra PostgreSQL real quando `DATABASE_URL` está definida:

```bash
cd services/checkout
npm ci
npm test
npm audit --audit-level=high
```

Com o Compose de pé, conferindo a passagem pelo Guard com e sem token ([KEYCLOAK.md](../infra/KEYCLOAK.md#obter-um-token)):

```bash
docker compose up -d --build checkout
docker compose ps checkout

# Sem token: 401 pelo Guard
curl -i http://localhost:8180/api/orders

# Com token do buyer1: 200 {"orders":[]}
set -a; . ./.env; set +a
TOKEN=$(curl -s \
  -d grant_type=password -d client_id=ticket-rush-web \
  -d username=buyer1 -d "password=$KC_TEST_USERS_PASSWORD" \
  http://localhost:8180/auth/realms/ticket-rush/protocol/openid-connect/token \
  | python3 -c "import sys, json; print(json.load(sys.stdin)['access_token'])")

curl -i -H "Authorization: Bearer $TOKEN" http://localhost:8180/api/orders
```

## Réplicas

O Compose roda `CHECKOUT_REPLICAS` cópias (padrão 3) atrás do Traefik, e o slot `checkout-green` sobe com o mesmo número durante um deploy, para a troca de 100% não diminuir a capacidade. O Prometheus enxerga cada cópia como um alvo separado.

Várias cópias não processam o mesmo pedido duas vezes: o publicador do outbox usa `FOR UPDATE SKIP LOCKED`, a recuperação pega `pg_try_advisory_lock` por pedido e pula o que outra cópia já trava, e a cota por comprador usa `pg_advisory_xact_lock`.

**Por que mais cópias e não um pool maior.** Rajada de 600 leituras de pedidos ao mesmo tempo, sem tráfego da demo, média de 4 rodadas (#138):

| Configuração | Conexões com o banco | Tempo médio no servidor | Só esperando conexão |
|---|---|---|---|
| 1 cópia, pool 10 | 10 | 231 ms | 219 ms |
| 1 cópia, pool 40 | 40 | 177 ms | 140 ms |
| 3 cópias, pool 10 | 30 | 99 ms | 78 ms |

O Postgres ficou em torno de meia CPU nas três. Aumentar o pool tirou pouco, porque a fila só mudou de lugar: a cópia única tem um event loop do Node, que passou a ser o limite. Três cópias são três event loops em núcleos diferentes.

**Limite de conexões.** O Postgres aceita 100 conexões. Com 3 cópias de 10, o Checkout usa até 30, e 60 durante um deploy com o slot verde ligado; o Keycloak usa cerca de 17 e os demais serviços poucas. Subir `CHECKOUT_REPLICAS` ou `CHECKOUT_DB_POOL_MAX` pede conferir essa soma.

**PgBouncer.** Só passa a valer quando a soma das conexões chegar perto do limite. No modo por transação, que é o que economiza conexões, ele é incompatível com a trava `pg_try_advisory_lock` da recuperação, que é por sessão e precisa da mesma conexão do início ao fim; seria preciso trocar a trava por uma de transação ou usar o modo por sessão, que não economiza nada.
