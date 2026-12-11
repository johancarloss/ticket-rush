# ADR-013: Com o Redis fora, a compra continua

- **Status:** aceita
- **Data:** 10/12/2026
- **Substitui em parte:** [ADR-006](0006-REDIS-STREAMS.md), no trecho "com o Redis fora, a compra é bloqueada"

## Contexto

O ADR-006 previa que, sem o Redis, a compra seria bloqueada. Depois dele, três decisões mudaram o que o Redis faz em cada caminho:

- O rate limit do Guard ficou fail-open: sem o Redis, ele deixa a requisição passar em vez de recusar ([GUARD.md](../infra/GUARD.md#se-o-redis-cair-deixa-passar-fail-open)).
- O Inventário guarda reserva e venda só no Postgres (ADR-004) e usa o Redis apenas como cache do mapa.
- O evento `TicketIssued` é gravado na outbox do Checkout, na mesma transação do pedido (ADR-001), e publicado depois.

## Decisão

Com o Redis fora, a compra **continua**. O que se perde é temporário e não afeta a corretude:

| Peça | Sem o Redis |
|---|---|
| Mapa de assentos | Lido direto do Postgres, mais lento |
| Limite por conta do Guard | Desligado no intervalo; o limite de 4 assentos por comprador no Checkout continua segurando o cambista |
| Eventos pós-compra | Esperam na outbox e saem quando o Redis volta |

## Consequências

- Uma falha de cache ou de contador não derruba a venda, que é o que importa na abertura.
- Durante a queda, um cambista consegue mais requisições por segundo do que o limite; não consegue mais assentos do que o limite do Checkout.
- Verificado: com o Redis parado, o Guard deixou passar 5 de 5 requisições (19/11/2026) e o mapa respondeu `200` com os 500 assentos do seed, voltando a usar o cache sozinho quando o Redis subiu (10/12/2026). O teste R7 completo, com a carga do C2, depende do Checkout.
