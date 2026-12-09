# Inventário

O Inventário é o serviço TypeScript que será dono dos eventos e do estado dos assentos. Este primeiro esqueleto
fornece o processo HTTP, a conectividade com PostgreSQL e Redis e a aplicação de migrações; a criação de eventos,
assentos e a lógica de holds ficam para as issues seguintes.

Código em [`services/inventory/`](../../services/inventory/) e contrato em
[`inventory.openapi.yaml`](../contracts/inventory.openapi.yaml).

## Inicialização e dependências

O processo usa `PORT` (padrão `8080`), `DATABASE_URL` e `REDIS_URL`. Antes de abrir a porta, verifica o Postgres
e o Redis e aplica as migrações pendentes com `node-pg-migrate`. Isso segue os serviços existentes, que preparam
suas tabelas antes de aceitar requisições.

O usuário da conexão é `inventory_svc`; sua senha vem de `INVENTORY_DB_PASSWORD`. A instância Postgres já define
`search_path=inventory`. O histórico de migrações é `inventory.pgmigrations`: a configuração usa explicitamente
`schema` e `migrationsSchema` iguais a `inventory`, desativa a criação de ambos os schemas e espera o advisory
lock do migrador quando outra réplica estiver inicializando. O diretório `migrations/` está pronto para as
próximas mudanças; este esqueleto não cria tabelas de negócio.

## Rotas

| Rota | Resposta neste esqueleto |
|---|---|
| `GET /health` | `200 {"status":"ok"}` |
| `GET /api/events` | `200 {"events":[]}` |
| `GET /api/events/{id}` | `404 event_not_found` até a criação de eventos |
| `GET /api/events/{event_id}/seats` | `200 {"seats":[]}` |
| `POST /api/events` | `501` até a issue #23 |
| `/internal/...` | Não implementadas neste esqueleto |

O Compose publica pelo Traefik somente as rotas públicas/externas do contrato. A consulta pública não usa Guard;
`POST /api/events` passa por `buyer-auth@file`. Nenhuma rota `/internal/...`, `/health` ou `/metrics` recebe
label do Traefik; `/metrics` só é alcançado pela rede interna, pelo Prometheus.

## Observabilidade

O serviço segue o guia de instrumentação ([INSTRUMENTACAO.md](../guides/INSTRUMENTACAO.md)). As métricas ficam em [`src/metrics.ts`](../../services/inventory/src/metrics.ts) e o tracing em [`src/tracing.ts`](../../services/inventory/src/tracing.ts).

### Métricas (`GET /metrics`)

Além das métricas padrão do Node.js e do processo (`nodejs_*`, `process_*`), o serviço expõe:

| Métrica | Tipo | Rótulos | O que mede |
|---|---|---|---|
| `inventory_http_requests_total` | Counter | `route`, `method`, `status` | Requisições HTTP por padrão de rota (ex.: `/api/events/{event_id}/seats`, nunca o ID), método e código |
| `inventory_http_request_duration_seconds` | Histogram | `route`, `method`, `status` | Duração das requisições HTTP, com os mesmos rótulos |
| `inventory_holds_total` | Counter | `result` | Assentos que se tentou segurar, por resultado (`won` ou `unavailable`). As duas séries começam em zero |

O rótulo `route` vem do padrão que o roteador devolve em `handle()`, então uma rota nova já entra nas métricas com o nome certo. A própria rota `/metrics` não é contada.

A lógica de hold registra o resultado com `recordHold("won" | "unavailable", seats)`, uma vez por pedido, com o número de assentos envolvidos.

### Traces

O processo sobe com `node --import ./dist/tracing.js dist/main.js`, para o OpenTelemetry instrumentar `http`, `pg` e `ioredis` antes de o código os importar. O span HTTP de entrada continua o `traceparent` que o Traefik (ou o Checkout) envia, então o trecho do Inventário aparece dentro do mesmo trace, com o nome `MÉTODO rota` (ex.: `GET /api/events/{event_id}/seats`) e as consultas ao Postgres e ao Redis como filhos. `/health` e `/metrics` não geram trace. Sem `OTEL_EXPORTER_OTLP_ENDPOINT` o tracing fica desligado, como nos testes.

Entram só as três instrumentações que o serviço usa, e não o pacote `auto-instrumentations-node`: ele traz cerca de 40 instrumentações e os detectores de nuvem do Google, e com eles cinco vulnerabilidades no `npm audit` (uma crítica, no `cross-spawn`). Com as três, o audit de produção fica zerado.

## Deploy

Esta issue inclui somente o slot azul. O slot verde fica pendente: `scripts/deploy.sh` ainda espera um router
único chamado `inventory`, enquanto o contrato exige routers separados para consulta pública e criação autenticada.
O script de deploy não foi alterado.

## Variáveis de ambiente

| Variável no processo | Origem | Uso |
|---|---|---|
| `PORT` | `8080` no Compose | Porta HTTP interna |
| `DATABASE_URL` | Compose + `INVENTORY_DB_PASSWORD` | Conexão como `inventory_svc` |
| `REDIS_URL` | `INVENTORY_REDIS_URL` | Conexão ao Redis interno |
| `OTEL_SERVICE_NAME` | `inventory` no Compose | Nome do serviço nos traces |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://jaeger:4318` no Compose | Para onde os traces vão; vazio desliga o tracing |

## Testes

Na pasta do serviço:

```bash
npm ci
npm test
```

O teste de integração com os serviços do Compose pode ser feito com:

```bash
docker compose up -d --build inventory
docker compose ps inventory
curl http://localhost:8180/api/events
```
