# Deploy sem queda (Blue-Green e Canary)

Como publicar uma versão nova de um serviço sem tirar o sistema do ar, mandando primeiro uma parte do tráfego para ela. A decisão e as alternativas estão no [ADR-009](../adr/0009-DEPLOY-BLUE-GREEN-CANARY.md); o script em [`scripts/deploy.sh`](../../scripts/deploy.sh).

## Uso

Da pasta principal do repositório, com o código da versão nova já na pasta (por exemplo, depois do `git pull`):

```bash
scripts/deploy.sh stats canary 10   # sobe a versão nova (verde) e manda 10% do tráfego para ela
scripts/deploy.sh stats canary 50   # aumenta a fatia
scripts/deploy.sh stats switch      # 100% para a versão nova
scripts/deploy.sh stats finish      # o azul passa a rodar a versão nova e o verde para
scripts/deploy.sh stats rollback    # em qualquer passo: 100% de volta para a versão antiga, na hora
scripts/deploy.sh stats status
```

Entre um passo e outro, olhar o painel **Entrada** do Grafana: requisições e códigos por serviço, com o azul aparecendo como `stats@docker` e o verde como `stats-green@docker`. Se o verde tiver erros que o azul não tem, `rollback`.

## Como funciona

```
                              sem arquivo de deploy
Comprador ──► Traefik ── router "stats" (labels) ─────────────────► stats (azul)

                              com infra/traefik/deploy-stats.yml
Comprador ──► Traefik ── router "stats-deploy" (prioridade 1000) ─┬─► stats (azul)        peso 90
                                                                  └─► stats-green (verde) peso 10
```

- O azul é o serviço de sempre no `compose.yaml`. O verde é o bloco `stats-green`, no perfil `deploy`, com a mesma configuração e outra imagem (`ticket-rush/stats:green`).
- O script escreve `infra/traefik/deploy-stats.yml` (fora do Git, pelo `.gitignore`). O Traefik lê a pasta `infra/traefik/` com `watch`, então a mudança vale em segundos.
- A regra e os middlewares do router de deploy são lidos das labels do serviço azul: a rota durante o deploy passa pelo mesmo Guard e pelo mesmo controle de admissão.
- Apagar o arquivo devolve 100% ao azul. É isso que o `rollback` e o fim do `finish` fazem.

## Resultado

Em 02/12/2026, numa cópia isolada do sistema, com um cliente consultando as estatísticas de um evento 8 vezes por segundo durante o ciclo inteiro:

| Passo | Requisições no azul | Requisições no verde |
|---|---|---|
| `canary 10` | 206 | 19 (8%) |
| `canary 50` | 109 | 80 (42%) |
| `switch` | 17 (fim do passo anterior) | 171 |
| `finish` | 151, já com a versão nova | 145, até o verde parar |

**975 requisições, todas com `200`.** Nenhuma falhou durante as trocas, inclusive na recriação do azul no `finish`.

## Incluir outro serviço

1. Um bloco `<serviço>-green` no `compose.yaml`, copiando o do serviço com `profiles: ["deploy"]`, a imagem `ticket-rush/<serviço>:green` e só a label do *service* do Traefik (`traefik.http.services.<serviço>-green.loadbalancer.server.port=8080`), sem router.
2. O nome `<serviço>-green` no job do serviço em `infra/prometheus/prometheus.yml`.
3. O router do serviço nas labels precisa se chamar como o serviço (`traefik.http.routers.<serviço>...`), que é onde o script procura a regra.

O serviço não pode guardar estado em memória que o outro slot precise, e uma mudança de schema precisa funcionar com a versão antiga e a nova ao mesmo tempo.
