# Inventário

O Inventário é o serviço TypeScript dono dos eventos, locais, setores e assentos. O PostgreSQL no schema
`inventory` é a fonte da verdade do estado dos assentos. O Redis guarda só o cache de leitura do mapa de assentos.

Código em [`services/inventory/`](../../services/inventory/) e contrato em
[`inventory.openapi.yaml`](../contracts/inventory.openapi.yaml).

## Modelo de dados

A migração `1733740000000_create-events-and-seats.js` cria:

| Tabela | Colunas e integridade |
|---|---|
| `venues` | `venue_id TEXT PRIMARY KEY`, `name TEXT NOT NULL`; na criação de evento, o payload não traz nome do local, então `name` recebe o próprio `venue_id` |
| `sectors` | `venue_id TEXT`, `sector TEXT`, `price_cents BIGINT NOT NULL CHECK (price_cents >= 0)`. PK `(venue_id, sector)` e FK para `venues` |
| `events` | `event_id TEXT PRIMARY KEY`, `name TEXT NOT NULL`, `venue_id TEXT NOT NULL`, `starts_at TIMESTAMPTZ NOT NULL`. FK para `venues`; `UNIQUE (event_id, venue_id)` para a FK composta de assentos |
| `seats` | `event_id`, `venue_id`, `seat_id`, `sector`, `row_label`, `seat_number INTEGER`, `price_cents BIGINT`, `status`, `held_by`, `hold_until TIMESTAMPTZ`, `sold_to`. PK `(event_id, seat_id)`; FKs compostas para `(event_id, venue_id)` em `events` e `(venue_id, sector)` em `sectors`; assento, fila e preço não podem ser negativos |

O status aceita `available`, `held` ou `sold`. Um `CHECK` exige que `held` tenha `held_by` e `hold_until`, que
`sold` tenha `sold_to`, e que os demais campos de titularidade estejam vazios nos estados incompatíveis. O preço
do setor é copiado para cada assento no momento da criação; assim, o preço do assento naquele evento não muda
quando o preço cadastrado do setor for atualizado.

O índice `seats_event_sector_map_idx (event_id, sector, row_label, seat_number)` atende ao mapa por evento e
setor, já ordenado por fila e número. A PK `(event_id, seat_id)` atende ao acesso do `UPDATE` condicional da #24;
não há índice redundante de reserva.

## Holds: segurar, renovar, vender e liberar

As quatro rotas internas seguem o [ADR-004](../adr/0004-CONTROLE-DO-HOLD.md): o Postgres decide, numa única instrução SQL, quem fica com cada assento. O código está em [`src/holds.ts`](../../services/inventory/src/holds.ts). Todas recebem `{ "event_id", "buyer_id", "seat_ids" }`; IDs repetidos na lista contam uma vez.

| Operação | Muda o assento quando | Repetir a chamada que já deu certo |
|---|---|---|
| Segurar | `available`, ou `held` com o hold vencido (`hold_until <= now()`) | `200` sem mudar nada, nem o `hold_until`, e com o cabeçalho `Idempotent-Replayed: true` |
| Renovar | `held` pelo mesmo comprador; o `hold_until` vai para agora + TTL | `200`, renova de novo |
| Vender | `held` pelo mesmo comprador | `200` sem mudar nada (assento já `sold` para ele) |
| Liberar | `held` pelo mesmo comprador | `200`; o que já não está com ele conta como liberado |

Segurar, renovar e vender valem para todos os assentos do pedido ou para nenhum: se um assento falhar, nada muda.

**Como uma instrução só faz isso.** Cada operação é um `WITH` com três partes. A primeira trava as linhas pedidas com `FOR UPDATE`, sempre em ordem de `seat_id`. A segunda verifica se **todas** estão no estado esperado. A terceira faz o `UPDATE` só se a verificação passou. É uma ida ao banco, sem transação aberta entre chamadas. A ordem fixa das travas impede deadlock entre dois pedidos de vários assentos que se cruzam (ex.: um pede 1-2-3-4 e outro 4-3-2-1). A instrução devolve o estado das linhas **antes** da mudança, e é com ele que o serviço explica uma recusa ou reconhece uma repetição.

**Hold vencido sem job.** Um `held` com `hold_until <= now()` conta como livre para o próximo que tentar segurar. Enquanto ninguém o pegar, o dono ainda pode renovar ou vender, o que cobre um pagamento que termina logo depois do fim do hold.

**Respostas de recusa (`409`).** O `seat_ids` lista os assentos que causaram a recusa:

| `error` | Quando |
|---|---|
| `seat_unavailable` | Segurar: assento com hold vigente de outro comprador, ou inexistente. Renovar ou vender: assento que não está mais com o comprador (liberado) |
| `hold_owned_by_other` | Renovar ou vender: o hold é de outro comprador (o do pedido venceu e alguém pegou) |
| `seat_already_sold` | Qualquer operação sobre assento vendido, exceto vender de novo para o mesmo comprador |

O TTL vem de `HOLD_TTL_SECONDS` (padrão 300) e é trocado pela carga do kit (`hold_ttl_seconds`, 20 no kit), que o grava em `inventory.hold_settings` para todas as réplicas. Cada pedido de segurar soma em `inventory_holds_total`, por assento: `won` se ganhou, `unavailable` se foi recusado.

**Testes.** O [`test/holds.test.mjs`](../../services/inventory/test/holds.test.mjs) roda contra um Postgres real (precisa de `DATABASE_URL`; no CI, sem Postgres, é pulado). Cobre cada linha da tabela acima, o hold vencido sendo pego por outro comprador, e três disputas:

| Disputa | Resultado esperado |
|---|---|
| 1.000 compradores pelo mesmo assento | exatamente 1 ganha, 999 recebem `409` |
| Cenário `corrida` do kit: 500 compradores, 50 assentos | os 50 vendidos, nenhum duas vezes |
| 200 pedidos de 4 assentos em ordens opostas | nenhum `500` (sem deadlock), exatamente 1 ganha |

Os arquivos de teste rodam um de cada vez (`--test-concurrency=1`), porque a carga do kit, testada no `app.test.mjs`, apaga todos os eventos do schema.

## Cache do mapa de assentos

Na abertura das vendas, milhares de pessoas atualizam o mapa ao mesmo tempo. O `GET /api/events/{event_id}/seats` usa Cache-Aside no Redis ([`src/seat-map-cache.ts`](../../services/inventory/src/seat-map-cache.ts)):

1. Procura a chave `inventory:seatmap:<evento>:<setor>` no Redis. Achou: responde com ela, sem ir ao Postgres.
2. Não achou: lê do Postgres e grava a lista com validade de 2 s (`SET ... PX 2000`).

Só mapas encontrados entram no cache; um `404` de evento ou setor digitado errado não fica guardado. Não há invalidação quando um assento muda: o mapa pode mostrar um assento já segurado como livre por até 2 s, e quem tenta segurá-lo recebe `409`, porque quem decide é o Postgres (ADR-004).

**Redis fora.** O cliente roda com `enableOfflineQueue: false` e `commandTimeout: 200`, então, com o Redis parado, o comando falha na hora, em vez de esperar numa fila, e o mapa é lido do Postgres: mais lento, mas de pé. O serviço também sobe sem o Redis (só registra o erro) e o cliente se reconecta sozinho quando ele volta.

A métrica `inventory_seat_map_cache_total{result}` conta cada leitura do mapa como `hit`, `miss` ou `error` (Redis falhou e o Postgres respondeu). As três séries começam em zero.

Conferido no Compose: duas leituras seguidas deram 1 `miss` e 1 `hit`; com `docker compose stop redis`, as leituras seguintes responderam `200` com os 500 assentos do seed e contaram como `error`; com o Redis de volta, o cache voltou a funcionar sem reiniciar o serviço. Os testes em [`test/seat-map-cache.test.mjs`](../../services/inventory/test/seat-map-cache.test.mjs) precisam de `DATABASE_URL` e `REDIS_URL` e são pulados no CI.

## Formato do ID do assento

O serviço extrai os componentes da direita, no padrão `LOCAL-SETOR-FILA-NÚMERO`. Por exemplo,
`ARENA-A-01-001` resulta em local `ARENA`, setor `A`, fila `01` e número `1`. Isso também funciona com nomes de
local que contenham hífens: os três últimos trechos continuam sendo setor, fila e número. Fila e número devem
ser numéricos; IDs que não permitem a extração, ou cujo local/setor não correspondem ao payload, recebem `400`.

O `carga.json` do kit, no commit fixado pelo projeto, usa esse formato: 4 locais, 13 setores e 21.450 IDs. Os
setores Arena têm 25 filas de 100; os do Teatro, Clube e VIP também codificam fila e assento nos dois trechos
numéricos finais.

## Rotas

| Rota | Comportamento |
|---|---|
| `GET /health` | `200 {"status":"ok"}` |
| `GET /api/events` | Lista os eventos do PostgreSQL |
| `GET /api/events/{id}` | Consulta evento; `404 event_not_found` se não existir |
| `GET /api/events/{event_id}/seats?sector={setor}` | Lista `seat_id` e `status`; `404` para evento ou setor inexistente |
| `POST /api/events` | Exige papel `organizer` em `X-User-Roles`; cria local/setores, evento e assentos numa transação |
| `POST /internal/holds` | Segura todos os assentos pedidos para o comprador, ou nenhum. `200` com o preço de cada assento; `409` se algum estiver indisponível |
| `POST /internal/holds/renew` | Renova o hold de todos os assentos, ou de nenhum, se continuam com o mesmo comprador |
| `POST /internal/holds/sell` | Vende todos os assentos, ou nenhum, se continuam com o mesmo comprador |
| `POST /internal/holds/release` | Libera os assentos que ainda estão com o comprador (compensação da SAGA) |
| `POST /internal/evaluation/reset` | Devolve todos os assentos a `available`, apagando holds e vendas; só com `EVALUATION_MODE=true`, caso contrário `404` |
| `POST /internal/evaluation/load` | Em uma transação, substitui todos os locais, setores, eventos e assentos pelo corpo da carga e configura `hold_ttl_seconds`; somente com `EVALUATION_MODE=true`, caso contrário responde `404` |

O `POST /api/events` espera o formato de `CreateEventRequest` no contrato. O Guard/Traefik autentica a chamada;
o serviço confere os papéis separando `X-User-Roles` por vírgula, removendo espaços e comparando exatamente com
`organizer`. Um comprador ou uma chamada sem o papel recebe `403`.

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
| `inventory_seat_map_cache_total` | Counter | `result` | Leituras do mapa por resultado do cache (`hit`, `miss` ou `error`). As três séries começam em zero |
| `inventory_holds_total` | Counter | `result` | Assentos que se tentou segurar, por resultado (`won` ou `unavailable`). As duas séries começam em zero |
| `inventory_db_pool_acquire_seconds` | Histogram | | Quanto cada consulta esperou por uma conexão livre do pool do Postgres |
| `inventory_db_pool_waiting`, `inventory_db_pool_connections`, `inventory_db_pool_idle` | Gauge | | Pedidos esperando conexão agora, conexões abertas e conexões paradas |

O rótulo `route` vem do padrão que o roteador devolve em `handle()`, então uma rota nova já entra nas métricas com o nome certo. A própria rota `/metrics` não é contada.

A rota de segurar registra o resultado com `recordHold("won" | "unavailable", seats)`, uma vez por pedido, com o número de assentos pedidos.

### Traces

O processo sobe com `node --import ./dist/tracing.js dist/main.js`, para o OpenTelemetry instrumentar `http`, `pg` e `ioredis` antes de o código os importar. O span HTTP de entrada continua o `traceparent` que o Traefik (ou o Checkout) envia, então o trecho do Inventário aparece dentro do mesmo trace, com o nome `MÉTODO rota` (ex.: `GET /api/events/{event_id}/seats`) e as consultas ao Postgres e ao Redis como filhos. `/health` e `/metrics` não geram trace. Sem `OTEL_EXPORTER_OTLP_ENDPOINT` o tracing fica desligado, como nos testes.

Entram só as três instrumentações que o serviço usa, e não o pacote `auto-instrumentations-node`: ele traz cerca de 40 instrumentações e os detectores de nuvem do Google, e com eles cinco vulnerabilidades no `npm audit` (uma crítica, no `cross-spawn`). Com as três, o audit de produção fica zerado.

O mapa não altera o estado persistido: um assento `held` com `hold_until <= now()` é retornado como `available`;
um hold ainda vigente continua `held`. Não há job de expiração, e a corretude da reserva da #24 não depende de
essa leitura.

O carregamento interno usa inserts multi-row em lotes de 500 assentos, dentro de uma transação. Não faz um
insert por assento e não usa `COPY`. Cada carga substitui o inventário anterior por completo, inclusive
removendo eventos e assentos que não constem no corpo, e reinicializa os assentos para `available`. A carga do
kit corresponde a 21.450 IDs e 5 eventos; como os eventos materializam os assentos do seu local, o total de
linhas na tabela pode exceder os IDs físicos únicos da carga.

O `hold_ttl_seconds` da carga é gravado, na mesma transação, na tabela `inventory.hold_settings` (uma linha só). As rotas de hold leem esse valor dentro da própria instrução SQL, então ele vale para todas as réplicas e sobrevive a reinícios, sem precisar mandar a carga de novo. Sem a linha, cada processo usa `HOLD_TTL_SECONDS`.

As labels do Compose encaminham somente `GET /api/events*` e `POST /api/events` pelo Traefik. A rota
`/internal/evaluation/load` não tem router público. O Inventário não publica sua porta no host; a rota é chamada
pela rede interna do Compose. O `compose.yaml` passa `EVALUATION_MODE` ao serviço `inventory`, com padrão
`false`; para ligar o modo, defina `EVALUATION_MODE=true` no `.env`, somente durante o uso do kit de avaliação.

| Variável no processo | Origem | Uso |
|---|---|---|
| `PORT` | `8080` no Compose | Porta HTTP interna |
| `DATABASE_URL` | Compose + `INVENTORY_DB_PASSWORD` | Conexão como `inventory_svc` |
| `REDIS_URL` | `INVENTORY_REDIS_URL` | Conexão ao Redis interno |
| `OTEL_SERVICE_NAME` | `inventory` no Compose | Nome do serviço nos traces |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://jaeger:4318` no Compose | Para onde os traces vão; vazio desliga o tracing |
| `EVALUATION_MODE` | `false` no Compose | Ative (`true`) somente para o kit de avaliação; registra a rota interna de carga |

## Seed dos bots

O README de `bots/` não fixa um ID de evento. O seed usa o ID legível e fixo `BOTS-TEST-500`, no local `BOTS`,
setor `A`, com 500 assentos. Ele é idempotente e não sobrescreve o estado de assentos já existentes.

Com o serviço `inventory` rodando no Compose, execute o seed dentro do container:

```bash
docker compose exec inventory node dist/seed.js
```

Alternativamente, na pasta do serviço, com `DATABASE_URL` acessível:

```bash
npm run build
node dist/seed.js
```

## Inicialização e testes

O processo usa `PORT` (padrão `8080`), `DATABASE_URL` e `REDIS_URL`. Antes de abrir a porta, verifica Postgres e
Redis e aplica migrações pendentes com `node-pg-migrate`. O histórico é `inventory.pgmigrations`; o usuário
`inventory_svc` usa o schema `inventory`.

Os testes de integração precisam de um `DATABASE_URL` acessível pelo processo de teste e usam o PostgreSQL real
do Compose. A carga interna substitui o conteúdo inteiro do schema; rode o seed depois dos testes se quiser
restaurar o evento de 500 assentos. A carga volumétrica mede e valida o tempo de inserção dos 21.450 IDs do kit.

```bash
cd services/inventory
npm ci
npm run build
DATABASE_URL=<URL acessível ao PostgreSQL do Compose como inventory_svc> npm test
```

O Compose não publica a porta do PostgreSQL na máquina; execute o teste num processo conectado à rede `data` do
Compose ou disponibilize a conexão localmente sem alterar a configuração do Compose.
