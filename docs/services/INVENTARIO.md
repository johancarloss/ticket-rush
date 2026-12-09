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
label do Traefik. Métricas e traces ficam para a issue #26.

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
