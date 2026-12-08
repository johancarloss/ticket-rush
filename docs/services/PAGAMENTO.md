# Pagamento

O Pagamento é o gateway de cartão simulado do Ticket Rush ([ADR-001](../adr/0001-SAGA-HIBRIDA.md)). Ele cobra e estorna pedidos durante o checkout, com idempotência por chave e simulação de falhas e latência para os testes de resiliência. Quem chama são o Checkout e o Evaluation, só pela rede interna do Compose (`http://payment:8080`).

Código em [`services/payment/`](../../services/payment/), escrito em Go. Contrato HTTP em [`payment.openapi.yaml`](../contracts/payment.openapi.yaml).

## Estado atual

| Versão | O que faz |
|---|---|
| **Esqueleto (atual)** | Sobe no Compose, responde `GET /health` e `GET /metrics`, e tem usuário `payment_svc` e schema `payment` no PostgreSQL |
| [#29](https://github.com/johancarloss/ticket-rush/issues/29) | Rotas de cobrança e estorno (`/charges`, `/refunds`) com persistência no schema `payment` e idempotência por `Idempotency-Key` |
| [#30](https://github.com/johancarloss/ticket-rush/issues/30) | Simulação de falhas, latência e erro após cobrança (`/internal/simulation`) |
| [#43](https://github.com/johancarloss/ticket-rush/issues/43) | Métricas de negócio e traces distribuídos |

## Rotas

Nenhuma rota no Traefik e nenhuma porta publicada na máquina: o Pagamento só é alcançável pela rede interna do Compose. As duas rotas atuais existem para operação e observabilidade:

| Rota | Quem chama | Resposta |
|---|---|---|
| `GET /health` | Healthcheck do Docker (o binário chama a si mesmo com `-healthcheck`, porque a imagem não tem shell) | `200 {"status":"ok"}` |
| `GET /metrics` | Prometheus (job `payment`) | Métricas do runtime Go e do processo |

## Variáveis de ambiente

| Variável | Padrão | Valor no Compose |
|---|---|---|
| `PORT` | `8080` | (padrão) |
| `DATABASE_URL` | - | `postgres://payment_svc:${PAYMENT_DB_PASSWORD}@postgres:5432/ticketrush` |

A senha `PAYMENT_DB_PASSWORD` fica no `.env` (modelo no `.env.example`) e é passada tanto ao container `postgres` (para o `init.sh` criar o usuário `payment_svc`) quanto ao `payment` via `DATABASE_URL`. O esqueleto ainda não abre conexão com o banco; as tabelas e consultas entram na [#29](https://github.com/johancarloss/ticket-rush/issues/29).

## Logs

Uma linha JSON por evento na saída padrão:

```json
{"time":"2026-12-08T14:00:00Z","level":"INFO","msg":"payment listening","port":"8080"}
{"time":"2026-12-08T14:00:10Z","level":"INFO","msg":"payment stopped"}
```

## Como testar

Testes unitários (cobrem `/health`, `/metrics` e o healthcheck interno):

```bash
cd services/payment && go test -race ./...
```

No Compose, recrie o volume do Postgres se ele já existia antes da adição do schema `payment` ([COMO-EXECUTAR.md](../infra/COMO-EXECUTAR.md#recomeçar-do-zero)):

```bash
docker compose down -v
docker compose up -d --build
docker compose ps payment                 # (healthy)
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
CREATE TABLE charges_check (id int);
SELECT * FROM checkout.orders;    -- ERROR: permission denied for schema checkout
CREATE TABLE public.x (id int);   -- ERROR: permission denied for schema public
DROP TABLE charges_check;
```
