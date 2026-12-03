# Traefik

O Traefik é a única entrada do sistema: recebe as requisições de fora e encaminha para o serviço certo. O que ele é e por que foi escolhido está no [ADR-002](../adr/0002-TRAEFIK-GUARD.md).

## Como ele descobre as rotas

O Traefik lê os containers do Docker pelo socket (`/var/run/docker.sock`, montado só para leitura). Um container só recebe tráfego se declarar, nas labels do `compose.yaml`, que quer ser exposto e em qual caminho:

```yaml
labels:
  - traefik.enable=true
  - traefik.http.routers.keycloak.rule=PathPrefix(`/auth`)
  - traefik.http.routers.keycloak.entrypoints=web
  - traefik.http.services.keycloak.loadbalancer.server.port=8080
```

| Label | Significado |
|---|---|
| `traefik.enable=true` | Este container pode receber tráfego. Sem ela, o Traefik ignora o container (`exposedbydefault=false`) |
| `routers.<nome>.rule` | Quais requisições vão para ele, aqui as que começam com `/auth` |
| `routers.<nome>.entrypoints` | Por qual porta de entrada (`web`, a porta 80 do container) |
| `services.<nome>.loadbalancer.server.port` | Em que porta o container escuta |

Um container novo com essas labels entra na rota assim que sobe, sem reiniciar o Traefik.

## Rotas atuais

| Caminho | Destino | Middleware |
|---|---|---|
| `/auth` | Keycloak | nenhum (login e chaves públicas precisam ser acessíveis) |
| `/auth/admin`, `/auth/realms/master` | Keycloak, com prioridade maior que a rota acima | `deny-all`: 403 para todos ([KEYCLOAK.md](KEYCLOAK.md#console-de-administração-fechado-na-entrada-pública)) |
| `/api/whoami` | `traefik/whoami`, rota temporária de teste | `buyer-auth` |
| `/api/stats` | Estatísticas ([ESTATISTICAS.md](../services/ESTATISTICAS.md)); o serviço exige o papel `organizer` | `buyer-auth` |

As rotas dos serviços (`/api/...`) entram com cada serviço. A rota `/api/whoami` existe só para testar o Guard de ponta a ponta: o container devolve a requisição que recebeu, com os cabeçalhos, e sai quando os serviços reais existirem.

## Middlewares

Além das labels dos containers, o Traefik lê um arquivo fixo, [`infra/traefik/dynamic.yml`](../../infra/traefik/dynamic.yml) (a pasta `infra/traefik/` é montada no container e lida com `--providers.file.directory`, com `watch` ligado). Nele ficam os middlewares que não pertencem a um container específico:

| Middleware | O que faz |
|---|---|
| `strip-identity` | Apaga os cabeçalhos `X-User-Id` e `X-User-Roles` que vierem do cliente |
| `guard-auth` | `forwardAuth`: pergunta ao Guard se a requisição pode passar e repassa o `X-User-Id` e o `X-User-Roles` que ele devolver. A pergunta vai para a porta interna `127.0.0.1:8090` (entrypoint `guard`), onde a rota `guard-pool` só usa réplicas que respondem ao `/health`; sem nenhuma, `503` ([ADR-012](../adr/0012-GUARD-INDISPONIVEL-503.md)) |
| `purchase-admission` | Controle de admissão: no máximo 200 requisições de compra em andamento ao mesmo tempo, no sistema inteiro; acima disso, `429` na hora ([abaixo](#controle-de-admissão)) |
| `buyer-auth` | Corrente com `purchase-admission`, `strip-identity` e `guard-auth`, nessa ordem. É o que as rotas de compra usam |
| `deny-all` | `ipAllowList` que só aceita o `127.0.0.1` do próprio Traefik. Nenhuma requisição vinda de fora tem essa origem, então todas recebem 403 |

Detalhes do fluxo em [GUARD.md](GUARD.md).

Mudanças nesse arquivo valem sem reiniciar o Traefik. A pasta é montada, e não o arquivo, de propósito: o `git pull` troca o arquivo por um novo, e uma montagem do arquivo sozinho continuaria apontando para o antigo. Foi o que aconteceu com o controle de admissão em 02/12/2026: o arquivo novo estava no disco e o Traefik seguia com a corrente antiga até ser reiniciado.

## Controle de admissão

Na abertura de uma venda, a demanda pode passar do que o sistema atende. Sem limite, as requisições se acumulam: cada uma espera mais, as conexões com o banco se esgotam e o comprador recebe timeout ou 5xx depois de esperar muito. Com o limite, o excesso recebe `429 Too Many Requests` na hora, e quem entrou é atendido no tempo normal. O kit de avaliação da disciplina conta exatamente isso no cenário `pico`: recusa controlada (`429`/`503`) é aceitável, erro e timeout não são ([ADR-011](../adr/0011-KIT-DE-AVALIACAO.md)).

| Escolha | Por quê |
|---|---|
| `inFlightReq` (requisições em andamento) em vez de requisições por segundo | Mede a ocupação real: uma rota lenta ocupa vaga por mais tempo e reduz a vazão sozinha, sem precisar adivinhar quantas por segundo o sistema aguenta |
| Agrupado pelo cabeçalho `Host` | O padrão do Traefik é um limite por IP de cliente; um teste de carga ou uma multidão atrás de um NAT vem de poucos IPs, e cada um teria o próprio limite. Pelo `Host`, todas as compras dividem a mesma cota |
| Antes do Guard na corrente | Uma requisição recusada não custa a validação do token |
| Junto do rate limit do Guard | São duas proteções diferentes: o Guard limita cada conta (o cambista), e este limite protege o sistema inteiro da soma de todas as contas |

O valor (200) é o ponto de partida; ele é calibrado rodando o kit nos perfis `leve` e `padrao` (#84). As recusas aparecem no painel Entrada do Grafana como código `429` por rota.

Verificado em 02/12/2026, numa cópia isolada com o limite em 5 e a rota de teste respondendo em 2 s:

| Situação | Resultado |
|---|---|
| 30 requisições simultâneas | 5 atendidas (2,06 s, o tempo da rota) e 25 recusadas com `429` em no máximo 29 ms |
| Requisição depois do pico | `200` |
| Decisões do Guard | Só as requisições que passaram pelo limite chegaram a ele (11 de 39 no teste inteiro) |

## Deploy sem queda

Durante um deploy, o script [`scripts/deploy.sh`](../../scripts/deploy.sh) escreve `infra/traefik/deploy-<serviço>.yml` (fora do Git) com um router de prioridade maior que divide o tráfego por peso entre a versão atual e a nova. Detalhes em [DEPLOY.md](DEPLOY.md) e no [ADR-009](../adr/0009-DEPLOY-BLUE-GREEN-CANARY.md).

## Redes

O Traefik está nas redes `edge` e `observability` (esta para o Prometheus coletar as métricas dele e para ele mandar os traces ao Jaeger). Bancos e Redis estão só na rede `data`. Assim, mesmo com uma rota configurada errada, o Traefik não consegue alcançar o Postgres nem o Redis. O Keycloak está em `edge` e `data`, porque recebe tráfego do Traefik e usa o Postgres.

A opção `--providers.docker.network=ticket-rush_edge` diz ao Traefik por qual rede falar com containers que estão em mais de uma.

## Entradas

| Entrada | Porta no container | Publicada em | Para quê |
|---|---|---|---|
| `web` | 80 | `8180`, em todas as interfaces | Todo o tráfego dos compradores |
| `admin` | 8085 | `127.0.0.1:8185` | Console de administração do Keycloak |
| `metrics` | 8082 | não publicada | Métricas para o Prometheus, pela rede `observability` |

## Painel

`http://127.0.0.1:8181/dashboard/` mostra as rotas, os serviços e os middlewares ativos. A porta é publicada só no `127.0.0.1`, porque o painel não tem autenticação (`--api.insecure=true`).

## Problema encontrado: versão da API do Docker

Na primeira versão do Compose, com `traefik:v3.3.4`, nenhuma rota aparecia e o log repetia:

```
Error response from daemon: client version 1.24 is too old.
Minimum supported API version is 1.40
```

O Traefik antigo conversa com o Docker usando uma versão da API que o Docker 29 não aceita mais, então ele nunca recebia a lista de containers. A correção foi fixar a imagem em `traefik:v3.7.13`. A versão escolhida tinha mais de duas semanas de publicação, para não pegar uma versão recém-lançada que ainda não teve tempo de ser avaliada pela comunidade.
