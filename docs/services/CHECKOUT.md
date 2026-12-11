# Checkout

O Checkout é o serviço TypeScript que orquestra a compra de ingressos via SAGA híbrida ([ADR-001](../adr/0001-SAGA-HIBRIDA.md)) e responde como dono dos pedidos e do limite de 4 assentos por comprador por evento ([ADR-002](../adr/0002-TRAEFIK-GUARD.md)). Este primeiro esqueleto entrega o processo HTTP atrás do Guard, a conectividade com PostgreSQL e Redis, a execução de migrações no schema isolado `checkout` e os clientes HTTP configuráveis do Inventário e do Pagamento; as tabelas de negócio e os passos da SAGA entram nas issues seguintes (#33 a #38).

Código em [`services/checkout/`](../../services/checkout/) e contrato em [`checkout.openapi.yaml`](../contracts/checkout.openapi.yaml).

## Inicialização e dependências

Antes de abrir a porta HTTP (`PORT`, padrão `8080`), o processo valida `SELECT 1` no PostgreSQL, conecta e executa `PING` no Redis e aplica as migrações pendentes com `node-pg-migrate`. Ao receber `SIGTERM` ou `SIGINT`, para de aceitar conexões novas, aguarda as requisições em andamento terminarem e encerra o pool do Postgres e a conexão do Redis.

O serviço conecta ao banco exclusivamente como `checkout_svc` (`CHECKOUT_DB_PASSWORD`), cujo `search_path` já aponta para o schema `checkout` ([POSTGRES.md](../infra/POSTGRES.md), ADR-005). O `node-pg-migrate` grava o histórico em `checkout.pgmigrations` com `schema: "checkout"`, `migrationsSchema: "checkout"`, criação de schema desativada e `advisoryLockMode: "wait"`, permitindo que múltiplas réplicas (ou o slot verde durante um deploy) subam ao mesmo tempo sem corrida.

## Clientes HTTP de saída

Os clientes [`InventoryClient`](../../services/checkout/src/clients/inventory.ts) e [`PaymentClient`](../../services/checkout/src/clients/payment.ts) encapsulam as chamadas síncronas da SAGA aos contratos [`inventory.openapi.yaml`](../contracts/inventory.openapi.yaml) e [`payment.openapi.yaml`](../contracts/payment.openapi.yaml), com timeout por requisição (`HTTP_CLIENT_TIMEOUT_MS`, padrão `5000` ms) e propagação de `Idempotency-Key` para cobranças e estornos. Ambos leem o endereço base de variáveis de ambiente (`INVENTORY_URL` e `PAYMENT_URL`), permitindo apontá-los para servidores mock nos testes automatizados sem alterar código.

## Rotas

| Rota | Resposta neste esqueleto |
|---|---|
| `GET /health` | `200 {"status":"ok"}` (rede interna, usada pelo healthcheck do Docker) |
| `GET /api/orders` | `200 {"orders":[]}` para comprador autenticado (`X-User-Id`); `401` sem cabeçalho |
| `GET /api/orders/{id}` | `404 order_not_found` até a criação das tabelas (#33) |
| `POST /api/orders` | `501 not_implemented` até a issue #34 |
| `POST /api/orders/{id}/pay` | `501 not_implemented` até a issue #35 |
| `GET /internal/evaluation/orders?event_id=` | `200 {"orders":[]}` somente com `EVALUATION_MODE=true`; `404` fora dele |
| `POST /internal/evaluation/reset` | `204` somente com `EVALUATION_MODE=true`; `404` fora dele |

No Compose, o Traefik publica apenas `PathPrefix(/api/orders)` com o middleware `buyer-auth@file`: o comprador sem token válido recebe `401` do Guard antes de chegar ao Checkout, e requisições válidas chegam com `X-User-Id` e `X-User-Roles` já conferidos. Nenhuma rota `/internal/...` ou `/health` tem label no Traefik (cenário S7 de [`TESTES.md`](../TESTES.md)).

## Deploy sem queda (Blue-Green e Canary)

Como todas as rotas públicas do Checkout compartilham o router único `traefik.http.routers.checkout`, o `compose.yaml` já inclui o segundo slot `checkout-green` no perfil `deploy`, compatível com `scripts/deploy.sh checkout canary <percent>|switch|finish|rollback|status` ([DEPLOY.md](../infra/DEPLOY.md), ADR-009).

## Variáveis de ambiente

| Variável no processo | Origem no Compose | Uso |
|---|---|---|
| `PORT` | `8080` | Porta HTTP interna do container |
| `DATABASE_URL` | `checkout_svc` + `CHECKOUT_DB_PASSWORD` | Conexão ao PostgreSQL restrita ao schema `checkout` |
| `REDIS_URL` | `CHECKOUT_REDIS_URL` (`redis://redis:6379`) | Conexão ao Redis interno |
| `INVENTORY_URL` | `CHECKOUT_INVENTORY_URL` (`http://inventory:8080`) | Endereço base do Inventário (substituível por mock nos testes) |
| `PAYMENT_URL` | `CHECKOUT_PAYMENT_URL` (`http://payment:8080`) | Endereço base do Pagamento (substituível por mock nos testes) |
| `HTTP_CLIENT_TIMEOUT_MS` | Padrão `5000` | Timeout em milissegundos das chamadas HTTP de saída |
| `EVALUATION_MODE` | `${EVALUATION_MODE:-false}` | Habilita as rotas internas `/internal/evaluation/*` e regras do ADR-011 |
| `OTEL_SERVICE_NAME` | `checkout` | Nome do serviço para instrumentação na issue #39 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://jaeger:4318` | Coletor OTLP usado a partir da issue #39 |

## Como testar

Testes unitários e de clientes HTTP com mocks locais (sem precisar do Compose):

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

# Com token do buyer1: 200 {"orders":[]}, registrando o X-User-Id nos logs JSON do Checkout
set -a; . ./.env; set +a
TOKEN=$(curl -s \
  -d grant_type=password -d client_id=ticket-rush-web \
  -d username=buyer1 -d "password=$KC_TEST_USERS_PASSWORD" \
  http://localhost:8180/auth/realms/ticket-rush/protocol/openid-connect/token \
  | python3 -c "import sys, json; print(json.load(sys.stdin)['access_token'])")

curl -i -H "Authorization: Bearer $TOKEN" http://localhost:8180/api/orders
docker compose logs --tail=5 checkout
```
