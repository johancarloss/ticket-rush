# ADR-009: Deploy Blue-Green e Canary pelos pesos do Traefik

- **Status:** aceita
- **Data:** 02/12/2026
- **Responsável pela implementação:** Johan

## Contexto

O Ticket Rush precisa receber versões novas durante uma venda, com compradores no meio da compra. Um deploy que para o serviço, troca a imagem e sobe de novo deixa o serviço fora do ar por alguns segundos, e as compras nesse intervalo falham. Também não há como testar a versão nova com tráfego de verdade antes de entregar tudo a ela: se ela tiver um defeito, todos os compradores o encontram ao mesmo tempo.

O sexto critério de sucesso da [proposta](../PROPOSTA.md#critérios-de-sucesso) é exatamente esse: "uma versão nova publicada durante o teste de carga com taxa de erro abaixo de 1%". O ADR-002 já escolheu o Traefik em parte porque ele divide tráfego por peso.

## Decisão

Cada serviço que recebe tráfego tem dois *slots*: o **azul**, que é o serviço de sempre no Compose, com a rota nas labels; e o **verde**, um segundo container do mesmo serviço, no perfil `deploy` do Compose, que só sobe durante um deploy. O script [`scripts/deploy.sh`](../../scripts/deploy.sh) conduz o deploy em passos:

| Passo | O que faz | Tráfego |
|---|---|---|
| (sem deploy) | Só a rota das labels existe | 100% azul |
| `canary <n>` | Sobe o verde com o código atual e escreve o arquivo de deploy com a divisão por peso | n% verde, o resto azul |
| `switch` | Aponta a rota só para o verde (Blue-Green) | 100% verde |
| `finish` | Recria o azul com a imagem do verde, devolve o tráfego a ele e para o verde | 100% azul, já na versão nova |
| `rollback` | Apaga o arquivo de deploy e para o verde | 100% azul, na versão antiga, na hora |

O arquivo de deploy (`infra/traefik/deploy-<serviço>.yml`, fora do Git) cria um router com a mesma regra da rota das labels e prioridade maior, apontando para um serviço `weighted` do Traefik. Como a pasta `infra/traefik/` é lida com `watch`, a mudança vale em segundos, sem reiniciar nada. **Sem o arquivo, tudo vai para o azul**: num clone novo nada precisa ser configurado, e apagar o arquivo é sempre um rollback.

No `switch`, o arquivo aponta direto para o verde, sem citar o azul. É nesse estado que o `finish` recria o azul: se o serviço com peso ainda citasse o azul, o Traefik o daria como inexistente durante a recriação e a rota inteira falharia.

O estado do deploy fica num arquivo fora do Git, e não num arquivo versionado, porque é estado de execução: muda a cada deploy e não deve aparecer como alteração no repositório.

## Alternativas consideradas

- **Recriar o container no lugar** (`docker compose up -d --build`). Simples, mas o serviço fica fora do ar enquanto o container novo sobe, e a versão nova recebe 100% do tráfego de uma vez.
- **Duas réplicas e atualização uma por vez** (*rolling update*). Evita a queda, mas não deixa escolher quanto tráfego a versão nova recebe, nem voltar atrás de uma vez.
- **Kubernetes ou Docker Swarm**, que fazem isso nativamente. Trocariam o Docker Compose da VPS inteira por uma plataforma que o grupo não usa em mais nada; o Traefik já está no lugar e faz a divisão por peso.
- **Pesos nas labels do Compose.** Mudar uma label exige recriar o container, o que é justamente o que o deploy quer evitar.
- **Estado do deploy versionado no Git.** Deixaria o repositório alterado depois de cada deploy, com o risco de alguém commitar um estado de meio de deploy.

## Consequências

**Positivas**
- Deploy sem queda: no teste, 975 requisições durante um ciclo inteiro (canary 10%, canary 50%, troca total e finalização) e todas responderam 200.
- A versão nova recebe só uma fração do tráfego primeiro; o painel Entrada do Grafana mostra as requisições e os erros por serviço (`stats@docker` e `stats-green@docker`).
- Rollback em um comando, sem reconstruir nada.

**Negativas e riscos aceitos**
- **Dois containers do serviço durante o deploy**, disputando memória com o resto da VPS.
- **Só serviços sem estado próprio em memória.** Os dois slots usam o mesmo banco e o mesmo Redis: uma versão nova que mude o schema precisa ser compatível com a antiga enquanto as duas recebem tráfego (migração em dois passos).
- **Hoje aplicado às Estatísticas**, o primeiro serviço com rota pública. Checkout e Inventário entram com um bloco `<serviço>-green` no Compose, quando existirem; o script lê a regra e os middlewares das labels do próprio serviço.
- **O verde do `canary` e do `switch` é o mesmo build**: o script só constrói a imagem quando o verde não está rodando, para um passo seguinte não pegar código mais novo sem querer.

## Como validar

- Ciclo completo com tráfego contínuo: nenhuma requisição com erro (feito em 02/12/2026, [DEPLOY.md](../infra/DEPLOY.md#resultado)).
- Deploy durante o cenário `carga` do kit de avaliação, com taxa de erro abaixo de 1% (critério 6, cenário C5 do [plano de testes](../TESTES.md)).
