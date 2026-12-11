# Observabilidade

Prometheus guarda as métricas, Jaeger guarda os traces e Grafana mostra os painéis. A decisão e as alternativas estão no [ADR-010](../adr/0010-OBSERVABILIDADE.md). Como um serviço passa a aparecer aqui está no [guia de instrumentação](../guides/INSTRUMENTACAO.md).

```
                  métricas (pull, a cada 5 s)
Prometheus ◄──────────────────────────────── Traefik :8082, Guard :8080/metrics, cada serviço /metrics
    │
    ▼                       traces (OTLP HTTP, porta 4318)
 Grafana ◄──── Jaeger ◄──────────────────────── Traefik, Guard, cada serviço
```

Todos ficam na rede `observability`. Um serviço que exporta métricas ou traces entra nessa rede além das suas.

## Endereços

Os três só abrem da própria máquina (`127.0.0.1`). Para ver do seu computador, use um túnel SSH: `ssh -L 8182:127.0.0.1:8182 -L 8184:127.0.0.1:8184 <vps>`.

| Endereço | O quê |
|---|---|
| `http://127.0.0.1:8182/` | Grafana. Login com `GRAFANA_ADMIN_USER` e `GRAFANA_ADMIN_PASSWORD` do `.env`. Painéis na pasta **Ticket Rush** |
| `http://127.0.0.1:8183/targets` | Prometheus, com o estado de cada alvo coletado |
| `http://127.0.0.1:8184/` | Jaeger, para procurar traces por serviço |

## O que já é coletado

| Origem | Métricas principais | Traces |
|---|---|---|
| Traefik | `traefik_router_requests_total` e `traefik_router_request_duration_seconds` por rota, método e código | Começa o trace de cada requisição; trechos `AuthRequest` (consulta ao Guard) e `ReverseProxy` (encaminhamento ao serviço) |
| Guard | `guard_decisions_total{result}` (liberado ou o motivo da recusa, incluindo `rate_limited`), `guard_verify_duration_seconds` e `guard_rate_limit_errors_total` (liberadas sem contar, com o Redis fora) | Trecho `GET /verify`, dentro do trace aberto pelo Traefik |

Os rótulos de `result` no Guard são os mesmos motivos dos logs ([GUARD.md](GUARD.md#rotas)): `allowed`, `rate_limited`, `missing_token`, `malformed_token`, `bad_algorithm`, `bad_signature`, `unknown_key`, `wrong_issuer`, `wrong_audience`, `token_expired` e `invalid_token`.

O Traefik também manda traces das próprias consultas à API do Docker (o que ele faz para descobrir os containers). Para procurar compras no Jaeger, filtre pela operação `GET` ou `POST` ou pelo serviço de destino.

## Painéis

Ficam em [`infra/grafana/dashboards/`](../../infra/grafana/dashboards/), como JSON. O Grafana carrega os arquivos na subida e não deixa editar pela interface, para o repositório continuar sendo a fonte. Para mudar um painel: editar no Grafana, exportar o JSON (*Share → Export*), substituir o arquivo e abrir o PR.

| Painel | Mostra |
|---|---|
| Entrada (Traefik e Guard) | Requisições por rota e código, decisões do Guard, latência do Guard e das rotas |
| Venda (reservas, latência e erros) | Assentos segurados e recusados, tentativas de segurar por segundo (ganhou × indisponível), recusas na entrada (limite por conta, admissão, Guard indisponível), latência p95 por serviço, p50/p95/p99 do Inventário, erros 5xx por serviço, acerto do cache do mapa e requisições por rota do Inventário |
| Pós-compra (pagamento e eventos) | Cobranças e estornos por resultado, `TicketIssued` processados por consumidor e resultado, mensagens na DLQ e atraso dos consumidores (p95, da compra até o processamento) |

Os números grandes no topo dos painéis contam o intervalo escolhido no Grafana (`$__range`); os gráficos mostram a taxa por segundo na janela de 1 minuto.

Pedidos por estado e o alerta de pedido aguardando estorno há mais de 10 minutos (ADR-001) dependem das métricas do Checkout (#39), que ainda não existe; o painel Pós-compra deixa isso escrito no lugar.

## Alertas

Também versionados, em [`infra/grafana/provisioning/alerting/alerts.yml`](../../infra/grafana/provisioning/alerting/alerts.yml), na pasta Ticket Rush do Grafana (*Alerting → Alert rules*).

| Alerta | Dispara quando | O que fazer |
|---|---|---|
| Mensagem na DLQ | Algum `TicketIssued` foi para `tickets.issued.dead` nos últimos 10 minutos, na Notificação ou nas Estatísticas | Ver o pedido e o erro no log do consumidor e com `XRANGE tickets.issued.dead - +` ([NOTIFICACAO.md](../services/NOTIFICACAO.md), [ESTATISTICAS.md](../services/ESTATISTICAS.md)) |

Conferido em 10/12/2026 numa cópia isolada: com mensagens inválidas publicadas em `tickets.issued`, o alerta passou a `Alerting` em cerca de um minuto.

**Limite conhecido.** Os contadores por resultado da Notificação, das Estatísticas e do Pagamento só aparecem no `/metrics` na primeira vez que acontecem. O Prometheus não sabe que eles valiam zero antes, então o `increase()` não conta essa primeira ocorrência: a primeira mensagem na DLQ depois de o serviço subir não dispara o alerta, a segunda dispara. A correção é iniciar as séries em zero ao subir o serviço, como o Inventário faz com `inventory_holds_total`.

## Primeiro resultado (19/11/2026)

Numa requisição autenticada a `/api/whoami`, o Jaeger mostrou um trace com quatro trechos: a requisição no Traefik (2,4 ms no total), a autenticação (1,3 ms), dentro dela a decisão do Guard (0,7 ms) e o encaminhamento ao serviço (0,6 ms). O p95 da decisão no Guard, medido no Prometheus, ficou em 0,5 ms. É o custo do salto extra que o ADR-002 aceitou e prometeu medir.

## Rodar uma segunda cópia na mesma máquina

O Traefik descobre containers de **todos** os projetos Docker da máquina. Se uma segunda cópia do Ticket Rush subir com outro nome de projeto (`docker compose -p outro ...`), as rotas com o mesmo nome (`whoami`, `keycloak`) ficam com servidores dos dois projetos, e metade das requisições vai para uma rede que o Traefik não alcança (504). Para testar em paralelo, a cópia precisa de um `--providers.docker.constraints` com o nome do próprio projeto e da rede `<projeto>_edge` no lugar de `ticket-rush_edge`, num arquivo de override fora do repositório.
