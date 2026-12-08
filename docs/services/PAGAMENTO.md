# Pagamento

O Pagamento é o gateway de cartão simulado do Ticket Rush ([ADR-001](../adr/0001-SAGA-HIBRIDA.md)). Ele cobra e estorna pedidos durante o checkout, com idempotência por chave e simulação de falhas e latência para os testes de resiliência. Quem chama são o Checkout e o Evaluation, só pela rede interna do Compose (`http://payment:8080`).

Código em [`services/payment/`](../../services/payment/), escrito em Go. Contrato HTTP em [`payment.openapi.yaml`](../contracts/payment.openapi.yaml).

## Estado atual

| Versão | O que faz |
|---|---|
| Esqueleto | Sobe no Compose, responde `GET /health` e `GET /metrics`, e tem usuário `payment_svc` e schema `payment` no PostgreSQL |
| **[#29](https://github.com/johancarloss/ticket-rush/issues/29) (atual)** | Rotas de cobrança e estorno (`/charges`, `/refunds`) com persistência no schema `payment`, idempotência por `Idempotency-Key` e campo `simulation` por requisição |
| [#30](https://github.com/johancarloss/ticket-rush/issues/30) | Simulação global de falhas, latência e erro após cobrança (`/internal/simulation`) |
| [#43](https://github.com/johancarloss/ticket-rush/issues/43) | Métricas de negócio e traces distribuídos |

## Tabelas

No schema `payment`, criadas pelo próprio serviço ao subir com `pg_advisory_xact_lock` ([POSTGRES.md](../infra/POSTGRES.md)):

| Tabela | Chave | Conteúdo |
|---|---|---|
| `charges` | `id` (UUID), `idempotency_key` única | Cobranças (`order_id`, `amount_cents`, `currency`, `status`, `decline_reason`, `created_at`, `refunded_at`) e índice em `(order_id, created_at, id)` |
| `refunds` | `id` (UUID), `idempotency_key` única, `charge_id` única | Estornos ligados à cobrança (`charge_id`, `order_id`, `amount_cents`, `currency`, `created_at`) |
| `idempotency_keys` | `(scope, key)` | Reserva da chave (`in_progress` ou `completed`), hash SHA-256 do corpo e resposta gravada (`response_code`, `response_body`) |

**Idempotência em duas fases.** Ao receber `POST /charges` ou `POST /refunds`, o serviço tenta reservar `(scope, key)` em `idempotency_keys` com `status = 'in_progress'`. Se a chave já existir com outro corpo, responde `409 idempotency_key_reused`; se estiver em andamento, responde `409 request_in_progress` com `Retry-After: 1`; se já terminou, devolve a resposta gravada com `Idempotent-Replayed: true`. Ao concluir, a cobrança (ou o estorno e a atualização da cobrança para `refunded`) e a marcação da chave como `completed` acontecem na mesma transação.

## Rotas

Nenhuma rota no Traefik e nenhuma porta publicada na máquina: o Pagamento só é alcançável pela rede interna do Compose.

| Rota | Quem chama | Resposta |
|---|---|---|
| `POST /charges` | Checkout | `201` com a cobrança (`approved` ou `declined`); `400` (`missing_idempotency_key` ou `invalid_request`); `409` (`idempotency_key_reused` ou `request_in_progress`) |
| `GET /charges?order_id=` | Job de recuperação do Checkout | `200` com `{"items": [...]}` em ordem cronológica (lista vazia se não houver cobrança); `400` sem `order_id` válido |
| `GET /charges/{charge_id}` | Checkout / inspeção | `200` com a cobrança atual; `404` (`charge_not_found`) |
| `POST /refunds` | Checkout / job de recuperação | `201` com o estorno; `400`; `404` (`charge_not_found`); `409` (`charge_already_refunded`, `idempotency_key_reused` ou `request_in_progress`); `422` (`charge_not_refundable`) |
| `GET /health` | Healthcheck do Docker (o binário chama a si mesmo com `-healthcheck`, porque a imagem não tem shell) | `200 {"status":"ok"}` |
| `GET /metrics` | Prometheus (job `payment`) | Métricas do runtime Go e do processo |

### Simulação por requisição

O corpo de `POST /charges` aceita o campo opcional `simulation` ([ADR-011](../adr/0011-KIT-DE-AVALIACAO.md)):

| Valor | Efeito |
|---|---|
| omitido ou `approve` | Aprova a cobrança (`status: approved`) |
| `decline` | Recusa a cobrança (`status: declined`, `decline_reason: card_declined`, HTTP `201`) |
| `delay` | Aguarda 3 s antes de aprovar (se o cliente cancelar a requisição no meio, a chave `in_progress` é liberada) |

## Variáveis de ambiente

| Variável | Padrão | Valor no Compose |
|---|---|---|
| `PORT` | `8080` | (padrão) |
| `DATABASE_URL` | obrigatória | `postgres://payment_svc:${PAYMENT_DB_PASSWORD}@postgres:5432/ticketrush` |

A senha `PAYMENT_DB_PASSWORD` fica no `.env` (modelo no `.env.example`) e é passada tanto ao container `postgres` (para o `init.sh` criar o usuário `payment_svc`) quanto ao `payment` via `DATABASE_URL`. Ao subir, o serviço abre o pool de conexões e cria as tabelas no schema `payment` se ainda não existirem.

## Logs

Uma linha JSON por evento na saída padrão:

```json
{"time":"2026-12-08T14:00:00Z","level":"INFO","msg":"payment listening","port":"8080"}
{"time":"2026-12-08T14:00:10Z","level":"INFO","msg":"payment stopped"}
```

## Como testar

Testes unitários (cobrem `/charges`, `/refunds`, idempotência, `simulation`, `/health` e `/metrics` com armazenamento em memória):

```bash
cd services/payment && go test -race ./...
```

Os testes de concorrência no PostgreSQL (10 chamadas paralelas com a mesma `Idempotency-Key` criando uma única cobrança, estornos repetidos e concorrentes criando um único estorno, reuso de chave com corpo diferente e ordenação de `GET /charges?order_id=`) rodam contra o banco do Compose e são pulados sem `PAYMENT_TEST_DATABASE_URL`:

```bash
set -a; . ./.env; set +a
docker compose up -d postgres
docker run --rm --network ticket-rush_data -v "$PWD/services/payment:/src" -w /src \
  -e PAYMENT_TEST_DATABASE_URL="postgres://payment_svc:${PAYMENT_DB_PASSWORD}@postgres:5432/ticketrush" \
  golang:1.27.4-alpine go test -v -run '^TestPG' ./...
```

Cada teste usa IDs próprios, então pode rodar num banco que já tem dados.

No Compose, testar as rotas pela rede interna (a imagem do `payment` não tem shell, então um container temporário na rede `edge` chama `http://payment:8080`):

```bash
docker compose up -d --build payment
docker compose ps payment                 # (healthy)

docker run --rm --network ticket-rush_edge curlimages/curl:8.11.1 \
  -sS -i -X POST http://payment:8080/charges \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: charge-7' \
  -d '{"order_id":"7","amount_cents":40000,"currency":"BRL"}'

docker run --rm --network ticket-rush_edge curlimages/curl:8.11.1 \
  -sS 'http://payment:8080/charges?order_id=7'
```

Conferir o isolamento do schema `payment` no PostgreSQL ([POSTGRES.md](../infra/POSTGRES.md)):

```bash
set -a; . ./.env; set +a
docker compose exec -e PGPASSWORD=$PAYMENT_DB_PASSWORD postgres \
  psql -h localhost -U payment_svc -d ticketrush
```

No `psql`:

```sql
SELECT current_schema();          -- payment
\dt
SELECT * FROM checkout.orders;    -- ERROR: permission denied for schema checkout
CREATE TABLE public.x (id int);   -- ERROR: permission denied for schema public
```
