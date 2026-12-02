# Rotas do kit de avaliação

O serviço `evaluation` atende as rotas de teste que o kit de avaliação da disciplina chama, e para isso chama rotas internas do Inventário, do Checkout e do Pagamento. A decisão está no [ADR-011](../adr/0011-KIT-DE-AVALIACAO.md); o código em [`services/evaluation/`](../../services/evaluation/).

Este arquivo é o contrato das duas pontas:

- **Rotas públicas** (chamadas pelo kit, passando pelo Traefik): o que o serviço `evaluation` responde.
- **Rotas internas** (chamadas pelo `evaluation`, pela rede interna): o que cada serviço precisa expor **só quando `EVALUATION_MODE=true`**. Fora desse modo, todas respondem `404`, como se não existissem.

Valores em centavos, datas em ISO 8601 (UTC), campos em `snake_case`, como no resto dos contratos.

## Rotas públicas

Todas exigem o cabeçalho `X-Chave-Teste` com o valor de `EVALUATION_KEY` do `.env`; sem ele, ou com outro valor, a resposta é `403`. O serviço só sobe com o perfil `evaluation` do Compose (`docker compose --profile evaluation up -d`), então sem o perfil as rotas não existem (`404` do Traefik).

| Rota do kit | Rota no Ticket Rush | O que faz | Resposta |
|---|---|---|---|
| `POST /_teste/reset` | `POST /api/_teste/reset` | Chama o reset dos três serviços, em paralelo | `204`; `502` com o serviço que falhou |
| `POST /_teste/carga` | `POST /api/_teste/carga` | Recebe o `dados/carga.json` do kit, converte e manda ao Inventário; configura o tempo do hold e o atraso do Pagamento | `201`; `400` se o arquivo não tiver o formato do kit; `502` com o serviço que falhou |
| `GET /_teste/vendas?evento_id=` | `GET /api/_teste/vendas?evento_id=E1` | Junta os pedidos do evento (Checkout) e as cobranças aprovadas (Pagamento) no formato do kit | `200`; `400` sem `evento_id`; `502` com o serviço que falhou |

Os 50 mil usuários do `carga.json` não são carregados: no perfil de teste, o comprador vem no corpo do pedido (ADR-011, seção 1).

### Resposta de `/api/_teste/vendas`

```json
{
  "evento_id": "E1",
  "vendas": [{ "reserva_id": "7", "assento_id": "ARENA-A-01-001", "usuario_id": "U000123", "idempotency_key": "I0001-r" }],
  "pagamentos_aprovados": [{ "reserva_id": "7", "valor": 45000, "idempotency_key": "3f2b8c1e-..." }],
  "reservas": [{ "reserva_id": "7", "status": "confirmada", "assento_ids": ["ARENA-A-01-001"], "idempotency_key": "I0001-r" }]
}
```

- `vendas`: uma linha por assento de cada pedido `CONFIRMED`.
- `pagamentos_aprovados`: uma linha por cobrança `approved` de um pedido do evento. Cobrança estornada (`refunded`) não entra: o dinheiro voltou. O `idempotency_key` aqui é o ID da cobrança, porque o verificador do kit não usa esse campo.
- `reservas`: os pedidos do evento que chegaram a segurar assentos. Um pedido recusado antes de segurar (assento indisponível ou limite de 4 assentos) não entra, porque para o kit ele nunca foi uma reserva (recebeu `409`/`422`).

Tradução dos estados (ADR-011):

| Pedido no Checkout | `status` no kit |
|---|---|
| `RESERVED` com `expires_at` no futuro | `reservada` |
| `RESERVED` com `expires_at` no passado | `expirada` |
| `PAYING`, `AWAITING_REFUND` | `pendente` |
| `CONFIRMED` | `confirmada` |
| `CANCELLED` com `cancel_reason: payment_declined` | `recusada` |
| `CANCELLED` com `cancel_reason: expired` | `expirada` |
| `CANCELLED` com outro motivo | `cancelada` |

## Rotas internas

### Inventário (`http://inventory:8080`)

**`POST /internal/evaluation/reset`** → `204`. Apaga holds e vendas de todos os eventos (os assentos voltam a `available`). Os eventos e assentos carregados ficam; a próxima carga os substitui.

**`POST /internal/evaluation/load`** → `204`. Substitui locais, setores, assentos e eventos pelos do corpo, e define o tempo do hold. Precisa ser rápido: são 21.450 assentos (insert em lote ou `COPY`, não um insert por assento).

```json
{
  "hold_ttl_seconds": 20,
  "venues": [
    {
      "venue_id": "ARENA",
      "name": "Arena Multiuso",
      "sectors": [{ "sector": "A", "price_cents": 45000, "seat_ids": ["ARENA-A-01-001", "ARENA-A-01-002"] }]
    }
  ],
  "events": [{ "event_id": "E1", "name": "Festival de Verão", "venue_id": "ARENA", "starts_at": "2026-12-12T23:00:00Z" }]
}
```

Cada evento tem todos os assentos do seu local, com o preço do setor.

### Checkout (`http://checkout:8080`)

**`POST /internal/evaluation/reset`** → `204`. Apaga pedidos, outbox e chaves de idempotência.

**`GET /internal/evaluation/orders?event_id=E1`** → `200`. Todos os pedidos do evento, em qualquer estado:

```json
{
  "orders": [
    {
      "order_id": "7",
      "user_id": "U000123",
      "status": "CONFIRMED",
      "cancel_reason": null,
      "seat_ids": ["ARENA-A-01-001"],
      "total_cents": 45000,
      "idempotency_key": "I0001-r",
      "expires_at": "2026-12-02T15:00:20Z",
      "held": true
    }
  ]
}
```

| Campo | Descrição |
|---|---|
| `status` | `RESERVED`, `PAYING`, `CONFIRMED`, `CANCELLED` ou `AWAITING_REFUND` (ADR-001) |
| `cancel_reason` | Só em `CANCELLED`: `payment_declined`, `expired`, `seat_unavailable`, `seat_limit` ou `sale_failed` |
| `idempotency_key` | A chave da criação do pedido (`Idempotency-Key` de `POST /api/orders`) |
| `expires_at` | Fim do hold; o `evaluation` compara com a hora atual para saber se um `RESERVED` já venceu |
| `held` | `true` se o Inventário chegou a segurar os assentos; `false` para pedidos recusados antes disso (`seat_unavailable`, `seat_limit`) |

### Pagamento (`http://payment:8080`)

**`POST /internal/evaluation/reset`** → `204`. Apaga cobranças, estornos e chaves de idempotência.

**`PUT /internal/simulation`** → `200`. A rota que já existe no [contrato do Pagamento](payment.openapi.yaml), com um campo novo: `delay_ms`, o atraso da cobrança pedida com `simulation: delay`. O `evaluation` manda `{"fail_rate": 0, "latency_ms": 0, "error_after_charge_rate": 0, "delay_ms": 3000}`, com o `atraso_pagamento_ms` do kit: as recusas do kit vêm do campo `simulation` de cada pagamento, e não da taxa global.

**`GET /internal/evaluation/charges`** → `200`. Todas as cobranças, em qualquer estado:

```json
{ "charges": [{ "id": "3f2b8c1e-...", "order_id": "7", "amount_cents": 45000, "status": "approved" }] }
```
