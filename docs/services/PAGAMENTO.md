# Pagamento

O Pagamento é o gateway de cartão simulado do Ticket Rush ([ADR-001](../adr/0001-SAGA-HIBRIDA.md)). Ele cobra e estorna pedidos durante o checkout, com idempotência por chave e simulação de falhas e latência para os testes de resiliência. Quem chama são o Checkout e o Evaluation, só pela rede interna do Compose (`http://payment:8080`).

Código em [`services/payment/`](../../services/payment/), escrito em Go. Contrato HTTP em [`payment.openapi.yaml`](../contracts/payment.openapi.yaml).

## Estado atual

| Versão | O que faz |
|---|---|
| Esqueleto | Sobe no Compose, responde `GET /health` e `GET /metrics`, e tem usuário `payment_svc` e schema `payment` no PostgreSQL |
| [#29](https://github.com/johancarloss/ticket-rush/issues/29) | Rotas de cobrança e estorno (`/charges`, `/refunds`) com persistência no schema `payment`, idempotência por `Idempotency-Key` e campo `simulation` por requisição |
| [#30](https://github.com/johancarloss/ticket-rush/issues/30) | Simulação global de falhas, latência e erro após cobrança (`/internal/simulation`) e rotas internas do kit de avaliação (`EVALUATION_MODE=true`) |
| **[#43](https://github.com/johancarloss/ticket-rush/issues/43) (atual)** | Métricas de negócio e HTTP no Prometheus (`/metrics`) e traces distribuídos via OpenTelemetry (OTLP HTTP) |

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
| `POST /charges` | Checkout | `201` com a cobrança (`approved` ou `declined`); `400` (`missing_idempotency_key` ou `invalid_request`); `409` (`idempotency_key_reused` ou `request_in_progress`); `500` (`internal_error`, inclusive quando `error_after_charge_rate` dispara após gravar a cobrança) |
| `GET /charges?order_id=` | Job de recuperação do Checkout | `200` com `{"items": [...]}` em ordem cronológica (lista vazia se não houver cobrança); `400` sem `order_id` válido |
| `GET /charges/{charge_id}` | Checkout / inspeção | `200` com a cobrança atual; `404` (`charge_not_found`) |
| `POST /refunds` | Checkout / job de recuperação | `201` com o estorno; `400`; `404` (`charge_not_found`); `409` (`charge_already_refunded`, `idempotency_key_reused` ou `request_in_progress`); `422` (`charge_not_refundable`) |
| `GET /internal/simulation` | Testes de resiliência / Evaluation | `200` com a configuração de simulação em vigor (`fail_rate`, `latency_ms`, `error_after_charge_rate`, `delay_ms`) |
| `PUT /internal/simulation` | Testes de resiliência / Evaluation | `200` com a configuração aplicada imediatamente; `400` (`invalid_request`) |
| `POST /internal/evaluation/reset` | Evaluation (apenas com `EVALUATION_MODE=true`) | `204` após truncar `refunds`, `charges` e `idempotency_keys`; `404` fora do modo de avaliação |
| `GET /internal/evaluation/charges` | Evaluation (apenas com `EVALUATION_MODE=true`) | `200` com `{"charges": [...]}` contendo `id`, `order_id`, `amount_cents` e `status`; `404` fora do modo de avaliação |
| `GET /health` | Healthcheck do Docker (o binário chama a si mesmo com `-healthcheck`, porque a imagem não tem shell) | `200 {"status":"ok"}` |
| `GET /metrics` | Prometheus (job `payment`) | Métricas de cobranças, estornos, requisições HTTP, runtime Go e processo |

### Simulação global e por requisição

A simulação global vale para todas as requisições sem `simulation` explícito e pode ser alterada em tempo de execução via `PUT /internal/simulation`:

| Campo | Intervalo | Efeito |
|---|---|---|
| `fail_rate` | `0` a `1` | Fração das cobranças sem `simulation` recusadas com `status: declined` e `decline_reason: card_declined` (HTTP `201`) |
| `latency_ms` | `0` a `60000` | Atraso médio em milissegundos aplicado a `POST /charges` e `POST /refunds`, com jitter uniforme entre `0.5x` e `1.5x` (`0` desliga). Se o cliente cancelar a requisição durante a espera, a chave `in_progress` é liberada |
| `error_after_charge_rate` | `0` a `1` | Fração das cobranças aprovadas que são gravadas no banco (com `201` salvo na chave de idempotência) e respondidas com `500 internal_error`. A repetição com a mesma `Idempotency-Key` devolve `201` com `Idempotent-Replayed: true` |
| `delay_ms` | `0` a `60000` | Atraso fixo em milissegundos usado por `simulation: delay`. Opcional no `PUT` (quando omitido, mantém o valor atual) |

O corpo de `POST /charges` aceita o campo opcional `simulation` ([ADR-011](../adr/0011-KIT-DE-AVALIACAO.md)), que tem precedência sobre `fail_rate`:

| Valor | Efeito |
|---|---|
| omitido | Segue `fail_rate` e `latency_ms` globais |
| `approve` | Força aprovação (`status: approved`), ignorando `fail_rate` |
| `decline` | Força recusa (`status: declined`, `decline_reason: card_declined`, HTTP `201`), ignorando `fail_rate` |
| `delay` | Aguarda `delay_ms` (padrão 3000 ms) antes de aprovar, ignorando `fail_rate` |

## Variáveis de ambiente

| Variável | Padrão | Valor no Compose |
|---|---|---|
| `PORT` | `8080` | (padrão) |
| `DATABASE_URL` | obrigatória | `postgres://payment_svc:${PAYMENT_DB_PASSWORD}@postgres:5432/ticketrush` |
| `PAYMENT_FAIL_RATE` | `0` | `${PAYMENT_FAIL_RATE:-0}` |
| `PAYMENT_LATENCY_MS` | `0` | `${PAYMENT_LATENCY_MS:-0}` |
| `PAYMENT_ERROR_AFTER_CHARGE_RATE` | `0` | `${PAYMENT_ERROR_AFTER_CHARGE_RATE:-0}` |
| `PAYMENT_DELAY_MS` | `3000` | (padrão) |
| `EVALUATION_MODE` | `false` | `${EVALUATION_MODE:-false}` |
| `OTEL_SERVICE_NAME` | - | `payment` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | vazio (tracing desligado) | `http://jaeger:4318` |

Valores inválidos ou fora do intervalo nas variáveis `PAYMENT_*` impedem o serviço de subir. As rotas `/internal/evaluation/reset` e `/internal/evaluation/charges` só são registradas quando `EVALUATION_MODE=true` ([EVALUATION.md](../contracts/EVALUATION.md)).

A senha `PAYMENT_DB_PASSWORD` fica no `.env` (modelo no `.env.example`) e é passada tanto ao container `postgres` (para o `init.sh` criar o usuário `payment_svc`) quanto ao `payment` via `DATABASE_URL`. Ao subir, o serviço abre o pool de conexões e cria as tabelas no schema `payment` se ainda não existirem.

## Observabilidade

O serviço segue o guia de instrumentação ([INSTRUMENTACAO.md](../guides/INSTRUMENTACAO.md)).

### Métricas (`GET /metrics`)

Além das métricas padrão do runtime Go e do processo, o serviço expõe:

| Métrica | Tipo | Rótulos | O que mede |
|---|---|---|---|
| `payment_http_requests_total` | Counter | `route`, `method`, `status` | Requisições HTTP por padrão de rota (ex.: `/charges/{charge_id}`, nunca o ID), método e código |
| `payment_http_request_duration_seconds` | Histogram | `route`, `method`, `status` | Duração das requisições HTTP por padrão de rota, método e código |
| `payment_charges_total` | Counter | `result` | Tentativas de cobrança por resultado (`approved`, `declined`, `replayed`, `error_after_charge`, `error`) |
| `payment_charge_duration_seconds` | Histogram | - | Duração do processamento de cobranças em segundos |
| `payment_refunds_total` | Counter | `result` | Tentativas de estorno por resultado (`refunded`, `replayed`, `not_found`, `not_refundable`, `already_refunded`, `error`) |

### Traces

O roteador HTTP é envolvido por `otelhttp`, que extrai o cabeçalho W3C `traceparent` recebido do Checkout (ou de outro chamador interno) e cria um span filho dentro do mesmo trace. As rotas `/health` e `/metrics` são filtradas para evitar ruído. Quando `OTEL_EXPORTER_OTLP_ENDPOINT` está vazio, o exportador fica desligado (modo no-op, usado nos testes).

## Logs

Uma linha JSON por evento na saída padrão:

```json
{"time":"2026-12-08T14:00:00Z","level":"INFO","msg":"payment listening","port":"8080"}
{"time":"2026-12-08T14:00:10Z","level":"INFO","msg":"payment stopped"}
```

## Como testar

Testes unitários (cobrem `/charges`, `/refunds`, idempotência, simulação global e por requisição, amostra de 1.000 cobranças com `fail_rate=0.2`, `error_after_charge_rate`, `/internal/simulation`, rotas de avaliação, `/health` e `/metrics` com armazenamento em memória):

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

docker run --rm --network ticket-rush_edge curlimages/curl:8.11.1 \
  -sS -X PUT http://payment:8080/internal/simulation \
  -H 'Content-Type: application/json' \
  -d '{"fail_rate":0.2,"latency_ms":0,"error_after_charge_rate":0}'

docker run --rm --network ticket-rush_edge curlimages/curl:8.11.1 \
  -sS http://payment:8080/internal/simulation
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
