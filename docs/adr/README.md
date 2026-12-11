# Architecture Decision Records

Cada arquivo registra uma decisão de arquitetura: o contexto, o que foi decidido, as alternativas e as consequências. Uma decisão aceita não é editada para mudar de ideia; uma decisão nova que a substitui ganha um ADR próprio.

| ADR | Decisão | Status |
|---|---|---|
| [001](0001-SAGA-HIBRIDA.md) | SAGA híbrida para a compra de ingressos | aceita |
| [002](0002-TRAEFIK-GUARD.md) | Entrada pelo Traefik com um Guard próprio em Go | aceita |
| [003](0003-STACK.md) | Stack tecnológica | aceita |
| [004](0004-CONTROLE-DO-HOLD.md) | Controle do hold com UPDATE condicional no Postgres | aceita |
| [005](0005-SCHEMA-POR-SERVICO.md) | Um Postgres com um schema por serviço | aceita |
| [006](0006-REDIS-STREAMS.md) | Redis Streams para os eventos e Redis com três papéis | aceita |
| [007](0007-KEYCLOAK.md) | Keycloak como servidor de identidade | aceita |
| [009](0009-DEPLOY-BLUE-GREEN-CANARY.md) | Deploy Blue-Green e Canary pelos pesos do Traefik | aceita |
| [010](0010-OBSERVABILIDADE.md) | Observabilidade com Prometheus, Jaeger e Grafana, instrumentados por OpenTelemetry | aceita |
| [011](0011-KIT-DE-AVALIACAO.md) | Compatibilidade com o kit de avaliação da disciplina | aceita |
| [012](0012-GUARD-INDISPONIVEL-503.md) | Guard fora do ar responde 503, e não 500 | aceita |
| [013](0013-REDIS-FORA-NAO-BLOQUEIA-A-COMPRA.md) | Com o Redis fora, a compra continua | aceita |

O número 008 (Circuit Breaker, issue #38) está reservado para a decisão que entra com essa issue.
