# Notificação

A Notificação envia ao comprador o e-mail de confirmação da compra. Ela não recebe chamadas de ninguém: lê o evento `TicketIssued` que o Checkout publica no Redis Streams quando um pedido chega a `CONFIRMED` ([ADR-001](../adr/0001-SAGA-HIBRIDA.md), [ADR-006](../adr/0006-REDIS-STREAMS.md)). Assim, o comprador vê a compra confirmada sem esperar pelo e-mail, e a Notificação pode cair sem afetar nenhuma compra.

Código em [`services/notification/`](../../services/notification/), escrito em Go.

## Estado atual

| Versão | O que faz |
|---|---|
| [#41](https://github.com/johancarloss/ticket-rush/issues/41) | Envia o e-mail de confirmação por SMTP (Mailpit no Compose), ignora pedido já notificado via Postgres, reprocessa pendentes de réplicas que caíram (`XCLAIM`) e move para a DLQ depois de 3 falhas |
| **Atual ([#43](https://github.com/johancarloss/ticket-rush/issues/43))** | Métricas do consumidor no Prometheus (`/metrics`) e continuação do trace da compra via `traceparent` do evento `TicketIssued` |

## Como lê os eventos

| | |
|---|---|
| Stream | `tickets.issued` ([EVENTOS.md](../contracts/EVENTOS.md)) |
| Consumer group | `notification` |
| Nome do consumidor | O hostname do container, diferente em cada réplica |
| DLQ | `tickets.issued.dead` |

1. Ao subir, cria o grupo com `XGROUP CREATE tickets.issued notification 0 MKSTREAM`. O `0` faz o grupo começar do início do stream, então eventos publicados antes de a Notificação existir também são processados. Se o grupo já existe (o caso normal), segue em frente.
2. Lê as mensagens novas com `XREADGROUP ... BLOCK 2000 STREAMS tickets.issued >`, até 10 por vez.
3. Para cada uma, reserva o `order_id` no Postgres, envia o e-mail por SMTP e só então confirma com `XACK`.
4. A cada volta do laço, procura no grupo inteiro mensagens pendentes há pelo menos 5 segundos (`XPENDING ... IDLE 5000`) e as pega para si (`XCLAIM`). Assim uma mensagem que falhou é tentada de novo, e as mensagens de uma réplica que caiu ou foi recriada com outro hostname são terminadas por outra.

### Tentativas e DLQ

O número da tentativa é a contagem de entregas que o próprio Redis guarda: a leitura com `>` é a primeira, e cada `XCLAIM` soma uma. O `XPENDING` devolve essa contagem, que o `XAUTOCLAIM` não devolve; por isso o serviço usa os dois comandos separados. O `XCLAIM` repete o tempo mínimo de espera, então duas réplicas nunca pegam a mesma mensagem.

| Situação | O que acontece |
|---|---|
| Falhou na 1ª ou na 2ª tentativa (SMTP fora ou evento inválido) | Fica pendente e volta depois de 5 s |
| Falhou na 3ª tentativa | Vai para `tickets.issued.dead` e a original recebe `XACK`, numa só transação (`MULTI`/`EXEC`), para nunca estar nos dois lugares nem em nenhum |
| Já foi entregue 3 vezes sem terminar (o processo caiu ao tratá-la) | Vai para a DLQ sem ser tratada de novo, porque derrubaria o processo outra vez |

Cada mensagem da DLQ tem os campos `payload` (o original), `source_id` (ID no `tickets.issued`), `group` (`notification`, já que as Estatísticas usam a mesma DLQ), `attempts` e `error` (o motivo da última falha).

O evento é recusado quando o JSON é inválido, o `type` não é `TicketIssued`, a `version` não é 1, ou falta `order_id`, `buyer_email`, `event.id` ou a lista de assentos. Campos desconhecidos são ignorados, como o contrato pede.

### Postgres, Redis ou SMTP fora

- **Postgres fora:** antes de cada leitura, o consumidor confere se o Postgres responde (`ping`). Se não responde, ele pausa sem ler nem pegar mensagens e tenta de novo com espera crescente, de 0,5 s até 10 s. Sem isso, uma queda do banco queimaria as 3 tentativas e mandaria eventos válidos para a DLQ.
- **Redis fora:** a espera é a mesma, e as mensagens continuam no stream (com AOF, [REDIS.md](../infra/REDIS.md#persistência)).
- **SMTP fora:** o servidor SMTP não entra na verificação de prontidão. O envio falha, o registro em `notified_orders` é liberado para permitir nova tentativa e, se o SMTP continuar fora nas 3 tentativas, a mensagem vai para `tickets.issued.dead`.

**Desligamento:** no `SIGTERM`, para o servidor HTTP, termina as mensagens que já leu e só então sai.

## Tabela e idempotência

No schema `notification`, criada pelo próprio serviço ao subir ([POSTGRES.md](../infra/POSTGRES.md)):

| Tabela | Chave | Conteúdo |
|---|---|---|
| `notified_orders` | `order_id` | Pedidos já notificados, com `event_id` e `sent_at` |

**Pedido repetido não envia dois e-mails.** O Outbox do Checkout pode publicar o mesmo evento duas vezes (ADR-001, regra 5). Antes de falar com o SMTP, o serviço tenta inserir `order_id` em `notified_orders` com `ON CONFLICT (order_id) DO NOTHING`. Se a linha já existe, o evento é ignorado (`repeated order ignored`) e recebe `XACK`. Duas cópias chegando ao mesmo tempo são serializadas pela chave primária: só uma consegue inserir e envia o e-mail. Se o envio SMTP falhar, a linha é removida de `notified_orders` para que a próxima tentativa possa enviar novamente.

## SMTP e Mailpit

O serviço envia e-mail em texto puro (RFC 5322) via `net/smtp` com timeout de 5 segundos, contendo o evento, o número do pedido, os assentos e o valor total. Cabeçalhos são sanitizados contra `\r` e `\n`.

No Compose, o servidor SMTP local é o **Mailpit** (`mailpit:1025` na rede interna `data`). A interface web fica acessível apenas na própria máquina em `http://127.0.0.1:8186/` (configurável por `MAILPIT_PORT` no `.env`).

## Rotas

Nenhuma rota no Traefik. As duas rotas existem só para a rede interna:

| Rota | Quem chama | Resposta |
|---|---|---|
| `GET /health` | Healthcheck do Docker (o binário chama a si mesmo com `-healthcheck`, porque a imagem não tem shell) | `200 {"status":"ok"}` |
| `GET /metrics` | Prometheus (job `notification`) | Métricas do consumidor, runtime Go e processo |

## Variáveis de ambiente

| Variável | Padrão | Valor no Compose |
|---|---|---|
| `PORT` | `8080` | (padrão) |
| `DATABASE_URL` | obrigatória | `postgres://notification_svc:${NOTIFICATION_DB_PASSWORD}@postgres:5432/ticketrush` |
| `REDIS_ADDR` | `redis:6379` | `redis:6379` |
| `SMTP_ADDR` | `mailpit:1025` | `mailpit:1025` |
| `SMTP_FROM` | `no-reply@ticketrush.local` | `no-reply@ticketrush.local` |
| `OTEL_SERVICE_NAME` | - | `notification` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | vazio (tracing desligado) | `http://jaeger:4318` |

No `.env`, `MAILPIT_PORT=8186` define a porta local da interface web do Mailpit. A senha `NOTIFICATION_DB_PASSWORD` já existe no `.env.example`.

## Observabilidade

O serviço segue o guia de instrumentação ([INSTRUMENTACAO.md](../guides/INSTRUMENTACAO.md)).

### Métricas (`GET /metrics`)

Além das métricas padrão do runtime Go e do processo, o serviço expõe:

| Métrica | Tipo | Rótulos | O que mede |
|---|---|---|---|
| `notification_messages_total` | Counter | `result` | Mensagens do consumidor por resultado (`processed`, `duplicate`, `failed`, `dlq`) |
| `notification_event_lag_seconds` | Histogram | - | Tempo decorrido entre `occurred_at` do evento `TicketIssued` e o início do processamento |

### Traces

Como o Redis Streams não tem cabeçalhos, o campo `traceparent` do evento `TicketIssued` é extraído via propagador W3C (`TraceContext` + `Baggage`) antes de abrir o span `process TicketIssued`. Assim o envio do e-mail aparece no Jaeger dentro do mesmo trace da compra iniciada no Traefik e no Checkout. Erros de banco ou SMTP são registrados no span. Quando `OTEL_EXPORTER_OTLP_ENDPOINT` está vazio, o exportador fica desligado.

## Logs

Uma linha JSON por evento. O e-mail do comprador não vai para o log, porque o ID do pedido basta para achar a compra.

```json
{"level":"INFO","msg":"confirmation email sent","message_id":"1795730181485-0","event_message_id":"0b7c6f0e-5d1a-4c3e-9f2b-8a1d2e3f4a5b","order_id":"7","event_id":"show-2026-12-01","seats":2,"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736"}
{"level":"INFO","msg":"repeated order ignored","message_id":"1795730181510-0","order_id":"7","event_id":"show-2026-12-01"}
{"level":"WARN","msg":"message failed, will retry","message_id":"1795730181563-0","attempt":1,"error":"dial smtp mailpit:1025: ..."}
{"level":"ERROR","msg":"message sent to dead-letter stream","message_id":"1795730181563-0","dead_stream":"tickets.issued.dead","attempts":3,"error":"dial smtp mailpit:1025: ..."}
```

## Como testar

Testes automáticos, com Redis em memória ([miniredis](https://github.com/alicebob/miniredis)) e servidor SMTP local simulado:

```bash
cd services/notification && go test -race ./...
```

Eles cobrem: mensagem processada sai dos pendentes; mesmo `TicketIssued` publicado duas vezes envia 1 e-mail e ignora o segundo; falha passageira de SMTP libera o pedido e conclui na nova tentativa; SMTP fora move a mensagem para `tickets.issued.dead` depois de 3 tentativas; pendente de réplica morta é reclamada via `XCLAIM`; mensagem que derrubou o processo vai direto para a DLQ; Postgres fora pausa a leitura sem mandar para a DLQ; desligamento termina o que já foi lido; formatação, sanitização de cabeçalhos e erro de conexão do `smtpMailer`.

Os testes de integração com Postgres (idempotência de `claimOrder`, 10 execuções concorrentes para o mesmo `order_id` e `releaseOrder` liberando nova tentativa) são pulados sem `NOTIFICATION_TEST_DATABASE_URL`:

```bash
set -a; . ./.env; set +a
docker compose up -d postgres
docker run --rm --network ticket-rush_data -v "$PWD/services/notification:/src" -w /src \
  -e NOTIFICATION_TEST_DATABASE_URL="postgres://notification_svc:${NOTIFICATION_DB_PASSWORD}@postgres:5432/ticketrush" \
  golang:1.27.5-alpine go test -v -run 'RepeatedOrder|ConcurrentClaims|ReleaseOrder' ./...
```

No Compose, de ponta a ponta com o Mailpit:

```bash
docker compose up -d --build mailpit notification
docker compose ps notification            # (healthy)
```

Publicar o mesmo `TicketIssued` duas vezes:

```bash
EVENT='{"message_id":"0b7c6f0e-5d1a-4c3e-9f2b-8a1d2e3f4a5b","type":"TicketIssued","version":1,"occurred_at":"2026-11-20T14:03:12.481Z","trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","traceparent":"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01","order_id":"7","buyer_id":"42","buyer_email":"comprador@exemplo.com","event":{"id":"show-2026-12-01","name":"Show de Abertura"},"seats":[{"seat_id":"A-12","sector":"Pista","row":"A","number":12}],"amount_cents":20000,"currency":"BRL"}'
docker compose exec redis redis-cli XADD tickets.issued '*' payload "$EVENT"
docker compose exec redis redis-cli XADD tickets.issued '*' payload "$EVENT"
```

Abrir `http://127.0.0.1:8186/` para ver apenas 1 e-mail entregue para o pedido `7` e conferir `repeated order ignored` em `docker compose logs notification`.

Para testar a DLQ com SMTP fora, pare o Mailpit, publique um novo pedido e aguarde cerca de 15 segundos:

```bash
docker compose stop mailpit
docker compose exec redis redis-cli XADD tickets.issued '*' payload "$(printf '%s' "$EVENT" | sed 's/"order_id":"7"/"order_id":"8"/')"
# após ~15 s:
docker compose exec redis redis-cli XRANGE tickets.issued.dead - +
docker compose start mailpit
```
