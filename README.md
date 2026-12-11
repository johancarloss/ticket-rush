# Ticket Rush

Projeto final de Engenharia de Sistemas Distribuídos (UFPB, 2026.2), Prof. Raoni Kulesza.

Sistema de venda de ingressos com reserva de assentos para aberturas de venda de alta demanda. Milhares de compradores disputam poucos assentos ao mesmo tempo, a compra passa por vários serviços que podem falhar no meio do caminho, e bots de cambistas tentam reservar em massa. O objetivo é que nenhum assento seja vendido duas vezes, que nenhuma reserva fique presa quando um serviço cai, e que os bots sejam contidos sem prejudicar os compradores reais.

A proposta enviada no Projeto 01 está em [`docs/PROPOSTA.md`](docs/PROPOSTA.md).

## Status

| Entrega | Data | Situação |
|---|---|---|
| Projeto 01: definição do grupo e tema | 09/10/2026 | Proposta enviada |
| Projeto 02: documentação inicial (C4, ADRs, stack, setup) | 06/11/2026 | Documentação e infraestrutura prontas (v0.3.0); esqueleto dos serviços em andamento |
| Projeto 03: documentação final, código e testes | 11/12/2026 | Entrada, Inventário, Pagamento, Notificação, Estatísticas, observabilidade, deploy e CI prontos e testados; Checkout (orquestração da compra) não entregue ([evolução](docs/architecture/EVOLUCAO.md#v05-serviços-de-domínio-e-entrega-do-projeto-03-10122026)). Depois do prazo, em 11/12, o Checkout foi concluído em `develop` e a rodada final do kit passou nos seis cenários sem violação ([resultado](docs/TESTES.md#rodada-final-11122026)) |

## Equipe

| Nome | Matrícula | E-mail |
|---|---|---|
| Bruno Almeida dos Santos | 20230013099 | almeidabruno1506@gmail.com |
| Diego de Carvalho Dias | 20230089696 | diegoddias007@gmail.com |
| Johan Carlos Pereira Fernandes | 20230126771 | johancarlos62@gmail.com |
| Luis Antonio Feliciano da Silva | 20230012752 | luis.feliciano@academico.ufpb.br |

## Arquitetura

Seis serviços atrás de um proxy reverso. A compra é coordenada por uma SAGA no Checkout; depois dela, Notificação e Estatísticas reagem a um evento publicado no Redis Streams.

```mermaid
flowchart TB
  buyer["<b>Comprador</b><br/>[Pessoa]"]
  organizer["<b>Organizador</b><br/>[Pessoa]"]
  scalper["<b>Cambista</b><br/>[Pessoa externa]"]

  subgraph tr ["Ticket Rush"]
    traefik["<b>Edge</b><br/>[Traefik]<br/>TLS, roteamento e divisão de tráfego<br/>(Blue-Green / Canary)"]
    guard["<b>Guard</b><br/>[Go]<br/>Valida o token e limita<br/>requisições por conta"]
    keycloak["<b>Identidade</b><br/>[Keycloak]<br/>Login e emissão de tokens<br/>(OAuth2 / OIDC)"]
    inventory["<b>Inventário</b><br/>[TypeScript / Node]<br/>Eventos, mapa de assentos,<br/>reserva temporária e venda"]
    checkout["<b>Checkout</b><br/>[TypeScript / Node]<br/>Orquestra a compra (SAGA):<br/>reservar, pagar, confirmar ou compensar"]
    notification["<b>Notificação</b><br/>[Go]<br/>Envia o e-mail de confirmação"]
    stats["<b>Estatísticas</b><br/>[Go]<br/>Contadores de vendas por evento"]
    postgres[("<b>PostgreSQL</b><br/>Um schema por serviço:<br/>inventory, checkout, payment,<br/>notification, stats")]
    redis[("<b>Redis</b><br/>Cache do mapa de assentos<br/>e streams de eventos")]
  end

  payment["<b>Provedor de pagamento</b><br/>[Sistema externo, Go]<br/>Simulado, com atrasos e falhas"]
  email["<b>Provedor de e-mail</b><br/>[Sistema externo]<br/>Mailpit no ambiente local"]

  buyer -- "HTTPS" --> traefik
  organizer -- "HTTPS" --> traefik
  scalper -- "HTTPS" --> traefik
  buyer -. "login [OIDC]" .-> keycloak

  traefik -- "pode passar? [forwardAuth]" --> guard
  guard -- "valida token [JWKS]" --> keycloak
  guard -- "contadores por conta" --> redis
  traefik -- "HTTP" --> inventory
  traefik -- "HTTP" --> checkout

  checkout -- "reservar, liberar, vender [HTTP]" --> inventory
  checkout -- "cobrar, estornar [HTTP]" --> payment
  checkout -- "publica TicketIssued" --> redis

  inventory -- "SQL" --> postgres
  inventory -- "cache do mapa" --> redis
  checkout -- "SQL" --> postgres

  redis -- "consome TicketIssued" --> notification
  redis -- "consome TicketIssued" --> stats
  stats -- "SQL" --> postgres
  notification -- "SQL" --> postgres
  notification -- "SMTP" --> email
  payment -- "SQL (schema payment)" --> postgres

  classDef person fill:#08427b,stroke:#052e56,color:#fff
  classDef adversary fill:#8b1e1e,stroke:#5c1414,color:#fff
  classDef ts fill:#1168bd,stroke:#0b4884,color:#fff
  classDef go fill:#00758f,stroke:#004f61,color:#fff
  classDef infra fill:#438dd5,stroke:#2e6295,color:#fff
  classDef external fill:#999,stroke:#6b6b6b,color:#fff
  class buyer,organizer person
  class scalper adversary
  class inventory,checkout ts
  class guard,notification,stats go
  class traefik,keycloak,postgres,redis infra
  class payment,email external
  style tr fill:#f4f8fc,stroke:#0b4884,stroke-dasharray: 6 4
```

Mais detalhes:
- [C4 nível 1: contexto](docs/architecture/C4-1-CONTEXTO.md)
- [C4 nível 2: containers](docs/architecture/C4-2-CONTAINERS.md), com as decisões e trade-offs deste nível
- [Decisões de arquitetura (ADRs)](docs/adr/README.md)
- [Padrões arquiteturais](docs/PADROES.md)

## Responsabilidades

| Integrante | Linguagem | Responsável por |
|---|---|---|
| Johan Carlos | Go | Plataforma: Traefik, Guard, Keycloak, CI/CD, Blue-Green/Canary, observabilidade; bots de carga |
| Diego de Carvalho Dias | Go | Pagamento (simulado), Notificação, Estatísticas |
| Bruno Almeida dos Santos | TypeScript | Checkout |
| Luis Antonio Feliciano da Silva | TypeScript | Inventário |

## Tecnologias

TypeScript (Node.js) e Go, PostgreSQL, Redis, Traefik, Keycloak, Docker Compose, GitHub Actions, Prometheus, Grafana, Jaeger e k6. A justificativa de cada uma está no [ADR-003](docs/adr/0003-STACK.md).

## Documentação

| Documento | Conteúdo |
|---|---|
| [docs/PROPOSTA.md](docs/PROPOSTA.md) | Proposta do Projeto 01 |
| [docs/architecture/](docs/architecture/) | Diagramas C4 e [evolução da arquitetura](docs/architecture/EVOLUCAO.md) |
| [docs/infra/](docs/infra/COMO-EXECUTAR.md) | Como executar, como funciona cada peça de infraestrutura e o [CI](docs/infra/CI.md) |
| [docs/adr/](docs/adr/README.md) | Decisões de arquitetura |
| [docs/PADROES.md](docs/PADROES.md) | Padrões aplicados e onde |
| [docs/TESTES.md](docs/TESTES.md) | Plano de testes: critérios de sucesso, cenários de carga, resiliência e segurança, e os resultados |
| [docs/infra/DEPLOY.md](docs/infra/DEPLOY.md) | Deploy sem queda: Blue-Green e Canary com o script `scripts/deploy.sh` |
| [kit-avaliacao/](kit-avaliacao/README.md) | Adaptador do Ticket Rush para o kit de avaliação da disciplina |
| [docs/contracts/](docs/contracts/EVENTOS.md) | Contratos entre serviços: [eventos](docs/contracts/EVENTOS.md) e HTTP do [Checkout](docs/contracts/checkout.openapi.yaml), do [Inventário](docs/contracts/inventory.openapi.yaml), do [Pagamento](docs/contracts/payment.openapi.yaml), das [Estatísticas](docs/contracts/stats.openapi.yaml) e do [kit de avaliação](docs/contracts/EVALUATION.md) |
| [docs/services/](docs/services/ESTATISTICAS.md) | Como funciona cada serviço da aplicação: rotas, variáveis, tabelas e como testar |
| [docs/guides/NOVO-SERVICO.md](docs/guides/NOVO-SERVICO.md) | Passo a passo para criar um serviço |
| [docs/guides/INSTRUMENTACAO.md](docs/guides/INSTRUMENTACAO.md) | Como um serviço passa a aparecer no Prometheus e no Jaeger |
| [bots/README.md](bots/README.md) | Bots de carga e contas de teste em lote |
| [bots/k6/README.md](bots/k6/README.md) | Testes de carga e de falha da entrada (Traefik e Guard) |
| [docs/tarefas/README.md](docs/tarefas/README.md) | Tarefas do Projeto 03: quem faz o quê, dependências e ciclo de trabalho |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Branches, commits e pull requests |
| [CHANGELOG.md](CHANGELOG.md) | Mudanças por versão |

## Como executar

Requisitos: Docker 25 ou mais recente, com o plugin Compose, e as portas `8180` a `8186` livres.

```bash
git clone https://github.com/johancarloss/ticket-rush.git && cd ticket-rush
cp .env.example .env      # depois troque todos os valores change-me
docker compose up -d --build
docker compose ps         # espere todos ficarem (healthy); o Keycloak leva cerca de 30 s
```

Criar um evento de teste com 500 assentos e ler o mapa pela entrada pública:

```bash
docker compose exec inventory node dist/seed.js
curl "http://localhost:8180/api/events/BOTS-TEST-500/seats?sector=A"
```

Painéis, só da própria máquina: Grafana em `http://127.0.0.1:8182/`, Prometheus em `http://127.0.0.1:8183/targets`, Jaeger em `http://127.0.0.1:8184/` e os e-mails da Notificação no Mailpit em `http://127.0.0.1:8186/`.

Instruções completas, endereços, como obter um token e comandos do dia a dia em [docs/infra/COMO-EXECUTAR.md](docs/infra/COMO-EXECUTAR.md). Os testes de carga da entrada estão em [bots/k6](bots/k6/README.md), e o kit de avaliação da disciplina em [kit-avaliacao](kit-avaliacao/README.md).

## Estado da entrega

O que foi construído e testado, o que mudou em relação ao planejado e o que ficou de fora estão na [evolução da arquitetura](docs/architecture/EVOLUCAO.md#v05-serviços-de-domínio-e-entrega-do-projeto-03-10122026), nos [resultados dos testes](docs/TESTES.md#resultados) e nas [lições aprendidas](docs/TESTES.md#lições-aprendidas). As tarefas e o andamento estão em [docs/tarefas/README.md](docs/tarefas/README.md) e no [quadro do projeto](https://github.com/users/johancarloss/projects/1).

## Ferramentas de IA utilizadas

Esta seção é atualizada ao longo do projeto.

| Ferramenta | Onde atuou | Como foi orientada | Avaliação |
|---|---|---|---|
| Claude (Claude Code) | Leitura do enunciado, discussão do tema e redação da proposta do Projeto 01 | O grupo forneceu o PDF do enunciado e discutiu as opções de tema, padrões e tecnologias; as decisões foram tomadas pelo grupo a partir das alternativas apresentadas | A comparação entre temas e a lista de padrões foram úteis. Detalhes técnicos que ele trouxe cedo demais (como o mecanismo de bloqueio do assento) foram adiados para os ADRs do Projeto 02 |
| Claude (Claude Code) | Projeto 02: diagramas C4, redação dos ADRs 001 a 007, lista de padrões, guia de contribuição | As decisões foram discutidas uma por vez, em sessões de perguntas em que a ferramenta apresentava alternativas com prós e contras e uma recomendação; o grupo escolheu cada opção e revisou os textos antes do commit | Ajudou a comparar alternativas e a escrever os trade-offs. Precisou de correção em dois pontos: no ADR-001 propôs mecanismos demais para casos de canto (estados e alertas extras), e o grupo pediu uma versão mais simples que cobrisse os mesmos casos com menos peças; no C4 colocou o limite de assentos por comprador no Guard, que não é dono dos pedidos, e a regra foi movida para o Checkout. O primeiro desenho do C4 nível 1 saiu com rótulos sobrepostos e foi refeito em outro formato |
| Claude (Claude Code) | Projeto 03, parte da plataforma (Johan): divisão das tarefas em issues com dependências e o quadro do projeto; modelos de CI por linguagem; observabilidade (Prometheus, Jaeger, Grafana) e instrumentação do Guard; rate limit por conta no Guard; console do Keycloak fechado na entrada pública; contas de carga em lote para os bots; plano de testes; DevSecOps no CI (CodeQL, Trivy e SBOM); compatibilidade com o kit de avaliação (ADR-011); controle de admissão no Traefik; serviço das rotas de teste do kit e script que roda o kit; atualização das imagens de terceiros; deploy Blue-Green e Canary (ADR-009); testes de carga e de falha da entrada | O Johan passou o enunciado, os ADRs e a divisão do grupo e definiu o formato das tarefas (issue detalhada, mapa no repositório, grafo do que depende de quê). Cada parte da plataforma sai num PR que ele revisa e mergeia | As issues foram geradas por um script a partir de uma lista única, o que manteve o grafo, as issues e o mapa coerentes. Nos workflows, a validação foi feita rodando o CI de verdade, inclusive com um serviço TypeScript de teste num PR descartado. Na observabilidade, o trace foi conferido de ponta a ponta numa cópia isolada do sistema; o primeiro teste deu 504 em metade das requisições porque o Traefik da cópia via os containers da stack principal, o que virou uma nota no OBSERVABILIDADE.md. As versões das bibliotecas novas foram escolhidas pela data de publicação, e o `govulncheck` pegou uma dependência indireta vulnerável, que foi atualizada. No rate limit, a ferramenta propôs deixar passar com o Redis fora, com a justificativa no GUARD.md para o grupo revisar no PR, e o teste com um bot de verdade mostrou o pico de 2× na virada do segundo, que ficou documentado como preço da janela fixa. Nas contas de carga, o primeiro uso na VPS mostrou dois erros que os testes com servidor falso não pegaram (o token de administrador vencendo no meio da importação e as contas importadas sem o papel `buyer`); os dois foram corrigidos e viraram teste ou nota no `bots/README.md`. O plano de testes foi montado a partir dos "Como validar" dos ADRs e dos critérios da proposta; ao juntar tudo, apareceu uma contradição entre o ADR-006 e o rate limit com o Redis fora, que ficou registrada no plano para o grupo decidir. No DevSecOps, a escolha do Trivy pelo binário em vez da action veio da consulta ao aviso de segurança do próprio projeto (o ataque de março de 2026); a primeira varredura pegou uma dependência que o `govulncheck` não acusava e mostrou as imagens de terceiros defasadas, que viraram a issue #75 em vez de serem atualizadas no mesmo PR. No kit de avaliação, a ferramenta leu o código do kit (verificador e biblioteca do k6), e não só o README, e por isso achou três pontos que o README não diz: o pagamento repetido em paralelo contaria como erro se respondesse 409, os valores da simulação não passam pelo tradutor do adaptador, e a massa de carga esbarra no limite de 4 assentos |
| Claude (Claude Code) | Projeto 03, Pagamento (Diego): contrato OpenAPI | O Diego pediu as tarefas liberadas da parte dele a partir das issues; a ferramenta leu o ADR-001, o plano de testes e as issues seguintes (#28 a #30, #37) para o contrato já cobrir o que o Checkout e o job de recuperação vão chamar, e o Diego revisa no PR | O contrato foi validado com o Redocly CLI. A primeira versão tinha um código de erro (`unsupported_currency`) que o próprio schema já tornava impossível, e foi retirado. A decisão de responder `201` também para cobrança recusada, em vez de `402`, ficou explicada no contrato para o Bruno avaliar na revisão |
| Claude (Claude Code) | Projeto 03, Estatísticas (Diego): consumidor do `TicketIssued` com retry e DLQ, contadores por evento e rota do organizador | O Diego pediu as tarefas liberadas da parte dele a partir das issues; a ferramenta seguiu o ADR-006 (contagem de entregas do Redis, DLQ, `processed_orders` na mesma transação), o guia de novo serviço e o plano de testes, e deixou as métricas do consumidor e o trace para a #43 | Conferido no Compose: pedido repetido não conta duas vezes, comprador recebe `403` mesmo forjando `X-User-Roles`, evento quebrado vai para a DLQ depois de 3 tentativas. Os testes do Postgres rodam contra o banco do Compose, e não com banco falso, porque o que eles conferem (a chave primária barrando a repetição) só existe no banco. A ferramenta propôs não ler mensagens com o Postgres fora, depois de notar que a regra das 3 falhas mandaria tudo para a DLQ numa queda do banco; com o Postgres parado por 25 s, nada foi para a DLQ. Na revisão do próprio código, achou que a espera entre tentativas nunca voltava ao mínimo depois de uma recuperação, e corrigiu |
| Claude (Claude Code) | Projeto 03, Notificação (Diego): esqueleto e consumidor do `TicketIssued` | O Diego pediu as tarefas liberadas da parte dele a partir das issues; a ferramenta seguiu o guia de novo serviço, o ADR-006 e o contrato de eventos, e deixou de fora o que é da #41 (e-mail, `XAUTOCLAIM`, DLQ) e da #43 (métricas do consumidor, trace) | O serviço foi conferido no Compose: evento do EVENTOS.md publicado com `XADD` aparece no log e sai da lista de pendentes, evento quebrado fica pendente e o `SIGTERM` encerra sem cortar mensagens. Um teste de queda do Redis falhou no começo porque o miniredis reiniciado no mesmo objeto não acordava a leitura bloqueante; o teste passou a subir uma instância nova no mesmo endereço |
| Antigravity (Gemini) | Projeto 03, Pagamento (Diego): esqueleto no Compose, schema `payment`, cobrança e estorno idempotentes, consulta por pedido, simulação de falhas/lentidão e rotas internas do kit de avaliação (#28, #29, #30) | O Diego pediu para seguir as tarefas liberadas da parte dele; a ferramenta seguiu o guia de novo serviço, o contrato OpenAPI do Pagamento e o ADR-011, mantendo o isolamento no schema `payment`, as rotas de avaliação atrás de `EVALUATION_MODE=true` e deixando métricas/traces de negócio para a #43 | Conferido com `go test -race` (unitários, amostra de 1.000 cobranças a 20% de recusa, `error_after_charge_rate` com replay `201` e testes concorrentes no PostgreSQL), `docker compose up -d --build`, scrape do Prometheus (`up`) e `psql` como `payment_svc`; na revisão da #29, corrigiu um campo `simulation` indevido nos schemas de resposta do OpenAPI, o nome da rede no guia e os alertas `go/log-injection` do CodeQL |
| Antigravity (Gemini) | Projeto 03, Notificação (Diego): envio SMTP com Mailpit, idempotência no Postgres (`notified_orders`), retry via `XCLAIM` e DLQ `tickets.issued.dead` (#41) | O Diego pediu para seguir com as próximas tarefas liberadas; a ferramenta seguiu o padrão de retry e DLQ das Estatísticas (ADR-006), adicionou o Mailpit no Compose e manteve o cliente SMTP na biblioteca padrão do Go | Conferido com `go test -race`, testes concorrentes no PostgreSQL (`NOTIFICATION_TEST_DATABASE_URL`) e teste ponta a ponta no Compose publicando evento duplicado (1 e-mail no Mailpit) e parando o Mailpit para confirmar o envio à DLQ após 3 tentativas |
| Antigravity (Gemini) | Projeto 03, Observabilidade dos serviços Go (Diego): métricas Prometheus e traces OpenTelemetry/Jaeger em Pagamento, Notificação e Estatísticas (#43) | O Diego pediu para finalizar as tarefas liberadas da parte dele; a ferramenta seguiu o guia de instrumentação e replicou as versões exatas do OpenTelemetry e o padrão `setupTracing`/`traced` do Guard nos três serviços, com propagação de `traceparent` via HTTP e Redis Streams | Conferido com `go test -race` nos três serviços (incluindo testes de exposição de `/metrics` e continuação de `traceparent` com `tracetest`) e validação no Compose com os três alvos `up` no Prometheus e spans de `notification` e `stats` no Jaeger sob o mesmo `trace_id` |
| Copilot (SDK no VS Code) | Projeto 03, Inventário (Luís): contrato OpenAPI 3.1 das rotas públicas, da criação por organizador, dos holds internos e das rotas de avaliação | A solicitação orientou a leitura dos ADR-001, 002, 004, 007, 011 e 012, dos contratos existentes de Pagamento e Estatísticas e do formato de carga do kit; foi pedido seguir o estilo já usado, não inventar regras contraditórias e registrar dúvidas no fim | O contrato ficou completo em [inventory.openapi.yaml](docs/contracts/inventory.openapi.yaml), com `$ref`, `operationId`, exemplos e formato único de erro. A sintaxe YAML foi validada com PyYAML; três pontos foram explicitados como dúvidas, porque os caminhos internos dos holds e a rota interna de assentos vendidos não tinham uma definição fechada nos documentos |
| Copilot (SDK no VS Code) | Projeto 03, Inventário (Luís): esqueleto TypeScript (#22), conexões PostgreSQL/Redis, migrações, integração Compose/CI e correção do CI | Luís anexou o guia de novo serviço, o Compose, os docs de infra e o contrato do Inventário, e pediu primeiro um plano e depois a implementação, limitada ao esqueleto: seguiu o guia e o isolamento por schema, sem tabelas ou regras de negócio (#23) nem métricas/traces (#26) | Conferido com `npm test`, `npm audit --audit-level=high`, build da imagem e configuração do Compose; em Postgres isolado, o ledger foi criado em `inventory`, sem permissão de `CREATE` em `public`, e health/SIGTERM foram verificados. O Copilot apresentou três opções de ferramenta de migração e Luís escolheu o node-pg-migrate, porque o Prisma exigiria schema auxiliar, incompatível com as permissões do `inventory_svc`. Diante da incompatibilidade do script de deploy com os dois routers do contrato, Luís escolheu manter só o slot azul e deixar o verde como pendência. O CI (Trivy) pegou CVEs no `undici` do npm embutido na imagem, corrigidas removendo o npm do estágio final depois de o Copilot confirmar que o container só usa `node`; depois pegou CVEs em pacotes Alpine, corrigidas subindo a tag para `node:24.23.0-alpine` em vez de usar `apk upgrade`. O Copilot avisou do CRLF do `init.sh` e não o alterou |
| Copilot (SDK no VS Code) | Projeto 03, Inventário (Luís), issue #23: migração de eventos e assentos, rotas públicas, carga interna do kit, seed e testes de integração | Luís primeiro pediu uma proposta sem alterações; depois definiu o schema, o formato dos IDs, as respostas das rotas e exigiu substituição transacional da carga, sem `COPY` ou dependências novas. Também limitou os arquivos, pediu validação no PostgreSQL do Compose com Node 22, comandos com timeout, commits separados e nenhum push | A revisão identificou que o primeiro desenho da carga era upsert não destrutivo, divergente do contrato; foi corrigido para substituir venues, sectors, events e seats e configurar o TTL após o commit. Os testes passaram no Compose (1 pass, 0 skipped): 21.450 IDs carregados em 1,7 s, totalizando 22.650 assentos nos cinco eventos. O seed foi executado duas vezes e o mapa confirmou 500 assentos; as tabelas ficaram em `inventory`, sem tabelas de negócio em `public`. A mudança foi entregue em cinco commits locais |
| Claude (Claude Code) | Projeto 03, Inventário, issue #24: segurar, renovar, vender e liberar assentos | O Luís passou a #24 para o Johan, que pediu a implementação seguindo o ADR-004, o contrato do Inventário e a issue (tudo ou nada, hold vencido sem job, repetição segura para a SAGA, TTL do kit) | A ferramenta propôs fazer cada operação numa instrução SQL só, travando as linhas em ordem de `seat_id`; o teste com 200 pedidos de 4 assentos em ordens opostas confirmou que não há deadlock. Conferido em Postgres 17 isolado: 1.000 compradores no mesmo assento deram exatamente 1 vencedor, e a corrida do kit (500 compradores, 50 assentos) vendeu os 50 sem repetir. A primeira rodada misturou os arquivos de teste em paralelo e o teste da #23, que apaga todos os eventos na carga do kit, falhou de forma intermitente; os arquivos passaram a rodar um de cada vez. A ferramenta também notou que o Avaliação já chamava `/internal/evaluation/reset`, que ainda não existia, e a rota entrou junto |
| Claude (Claude Code) | Projeto 03, Inventário, issue #25: cache do mapa de assentos no Redis | O Johan pediu a implementação seguindo a issue, o ADR-004 e a convenção de chaves do `REDIS.md` (`inventory:seatmap:<evento>`) | A chave ganhou o setor, porque o mapa é lido por setor. A ferramenta notou que, com as opções que o serviço usava, o ioredis enfileira os comandos enquanto o Redis está fora e o mapa ficaria travado em vez de cair para o Postgres; passou a falhar na hora (`enableOfflineQueue: false`, `commandTimeout: 200`), e o serviço deixou de exigir o Redis para subir. Conferido em Postgres e Redis isolados e no Compose, parando e religando o Redis. Um teste falhou na primeira rodada porque contava como leitura do mapa a consulta de segurar, que também lê `inventory.seats`; o contador passou a olhar só a consulta do mapa |
| Claude (Claude Code) | Projeto 03, Inventário, issue #26: métricas Prometheus e traces OpenTelemetry/Jaeger | O Johan pediu a #26 seguindo o guia de instrumentação e o padrão dos serviços Go, com rota rotulada pelo padrão e não pelo ID | A ferramenta trocou o pacote `auto-instrumentations-node`, que trazia cinco vulnerabilidades no `npm audit` (uma crítica), pelas três instrumentações que o serviço usa, zerando o audit. Conferido numa cópia isolada do Compose: alvo `up` no Prometheus e o span do Inventário dentro do trace do Traefik no Jaeger |
| Claude (Claude Code) | Projeto 03, plataforma (Johan): painéis Venda e Pós-compra do Grafana e alerta de DLQ (#47) | O Johan pediu os painéis da issue com as métricas que já existiam, provisionados pelo repositório | Cada consulta foi conferida contra o Prometheus com tráfego real; três delas voltavam vazias quando a série ainda não existia e ganharam `or vector(0)`. O alerta disparou com mensagens inválidas publicadas no stream. O teste mostrou que a primeira mensagem na DLQ depois de o serviço subir não dispara, porque o contador só nasce na primeira ocorrência; ficou registrado como limite conhecido |
| Claude (Claude Code) | Projeto 03, entrega (Johan): documentação final (#60 a #62), ADR-013 e release | O Johan pediu atualizar C4, evolução, padrões, resultados, lições aprendidas e README com o que existia de fato, sem esconder o que não foi entregue | O passo a passo do README foi testado numa cópia limpa até o mapa de assentos pela entrada pública. Uma afirmação sobre a Notificação (nome fixo por réplica) estava errada e foi corrigida para o que o código faz (`XPENDING` + `XCLAIM`) antes do merge |
| Antigravity (Gemini) | Projeto 03, Checkout (Bruno): contrato OpenAPI 3.1 das rotas de compra, pagamento idempotente e rotas internas do kit de avaliação (#31) | O Bruno pediu para levantar suas issues atribuídas, sincronizar a `develop` e implementar a #31 seguindo o ciclo do repositório; a ferramenta cruzou os ADR-001, 002, 004, 011 e 012, os contratos de Inventário, Pagamento, Estatísticas e Avaliação, o código de `services/evaluation` e o adaptador `kit-avaliacao/grupo_09.json` | Validado com o Redocly CLI e com a verificação de links do CI. Ao cruzar o contrato com o `grupo_09.json` e o `services/evaluation`, evitou dois problemas de integração com o kit: não limitar `seat_ids` a `maxItems: 4` no schema (para que pedidos com mais de 4 assentos numa única requisição respondam `422` de conflito de domínio, e não `400` contado como erro pelo kit) e explicitar que em `EVALUATION_MODE=true` a posse do pedido não bloqueia `GET /api/orders/{id}` nem `POST /api/orders/{id}/pay`, já que o kit envia `user_id` apenas na reserva e usa o token fixo da conta `evaluation-kit` nas chamadas seguintes |
| Antigravity (Gemini) | Projeto 03, Checkout (Bruno): esqueleto TypeScript no Compose atrás do Guard, conexão Postgres/Redis, clientes HTTP configuráveis e CI (#32) | O Bruno pediu para avançar para a #32 seguindo o checklist de `NOVO-SERVICO.md` e o padrão já aprovado no Inventário; a ferramenta estruturou `services/checkout/` sem tabelas de negócio (#33), isolado no schema `checkout` (`checkout_svc`), com `INVENTORY_URL` e `PAYMENT_URL` configuráveis para mocks e slot `checkout-green` para deploy Blue-Green/Canary | Conferido com `npm ci`, `npm test` (7 cenários cobrindo `/health`, exigência de `X-User-Id` com `401`, logs JSON higienizados contra log injection, rotas de avaliação atrás de `EVALUATION_MODE=true` e troca de `INVENTORY_URL`/`PAYMENT_URL` para servidores mock locais), `npm audit --audit-level=high` (0 vulnerabilidades), `docker compose config -q` (incluindo perfis `deploy` e `evaluation`) e verificação de links; reutilizou a imagem `node:24.23.0-alpine` sem `npm` no estágio final para evitar CVEs no Trivy e configurou `enableOfflineQueue: false` no `ioredis` para o serviço continuar operando pelo Postgres caso o Redis caia |
| Antigravity (Gemini) | Projeto 03, Checkout (Bruno): migração de `orders` e `order_seats` no schema `checkout`, máquina de estados da SAGA (ADR-001) e transições com `UPDATE` condicional (#33) | O Bruno pediu para implementar a #33 separando o módulo de transições do HTTP; a ferramenta modelou `checkout.orders` e `checkout.order_seats` já contemplando as chaves de idempotência, `held`, `buyer_email` e índices parciais de recuperação das issues #34 a #37, e implementou `validateTransition` e `OrderRepository.transitionStatus` com `UPDATE ... WHERE order_id = $1 AND status = $2` | Conferido com testes unitários das 25 combinações possíveis entre os 5 estados do ADR-001 (6 setas válidas, 19 proibidas e validação de `cancel_reason` por estado de origem), projeção de expiração sem timer (`RESERVED` vencido exposto como `CANCELLED`/`expired`), teste concorrente disparando múltiplos `pay` simultâneos no mesmo pedido em `RESERVED` (apenas 1 vence a transição para `PAYING`) e teste de integração para PostgreSQL real (`DATABASE_URL`) |
| Antigravity (Gemini) | Projeto 03, Checkout (Bruno): reserva de assentos (`POST /api/orders`), idempotência e trava concorrente do limite de 4 assentos por comprador (#34) | O Bruno pediu para seguir com o par #34 e #35; a ferramenta aplicou `pg_advisory_xact_lock` por comprador/evento e comprador/chave de idempotência antes da chamada HTTP ao Inventário (ADR-001 e ADR-011), somando `total_cents` a partir dos preços devolvidos no hold e ajustando o TTL padrão para 20 s quando `EVALUATION_MODE=true` | Conferido com testes automatizados cobrindo reserva de até 4 assentos, recusa do 5º assento com `422` (`seat_limit`), corrida simultânea `3 + 2` assentos do mesmo comprador (apenas um pedido passa), 5 requisições paralelas com a mesma `Idempotency-Key` (1 chamada ao Inventário, 1 `201` e 4 replays `200`), conflito `409` (`seat_unavailable` com `held: false`) e liberação de cota após expiração sem timer |
| Antigravity (Gemini) | Projeto 03, Checkout (Bruno): pagamento, confirmação e compensação da SAGA (`POST /api/orders/{id}/pay`, #35) | O Bruno pediu o fechamento da #35 junto com a #34; a ferramenta implementou `PaymentSagaService` seguindo o ADR-001 e o ADR-011 (transição condicional `RESERVED → PAYING`, renovação do hold, cobrança com `charge-<order_id>`, venda → `CONFIRMED`, recusa → liberação no Inventário + `402`, falha na venda após cobrança → `AWAITING_REFUND`, e desfecho incerto no Pagamento permanecendo em `PAYING` com `202`) | Conferido com 20 testes automatizados e `npm audit` zerado, validando aprovação com replay `200`, recusa traduzindo `simulation: recusar → decline` e liberando imediatamente o assento para outro comprador, transição para `AWAITING_REFUND` quando `sellSeats` falha, 5 cliques paralelos gerando apenas 1 cobrança, bloqueio `403` para outro comprador e `409` para hold expirado |
| OpenAI Codex | Projeto 03, CI (Bruno): correções nas dependências Go | O Bruno autorizou um PR separado para os alertas preexistentes encontrados nos checks de Go | Atualizados o toolchain, as imagens de build e a dependência indireta conforme os alertas do govulncheck |
| OpenAI Codex | Projeto 03, Checkout (Bruno): outbox transacional (#36) | O Bruno pediu para retomar a implementação existente e conferir o contrato do evento | Os testes cobrem rollback da confirmação e recuperação após indisponibilidade simulada do Redis. O publicador foi ajustado para retentar falhas de conexão com o PostgreSQL |
| OpenAI Codex | Projeto 03, Checkout (Bruno): recuperação de pagamentos e estornos (#37) | O Bruno pediu para concluir a recuperação conforme as issues e os contratos de Pagamento e Inventário | Os testes cobrem confirmação e cancelamento de pedidos parados, recuperação após falhas de dependências e exclusão entre réplicas. Uma falha de comunicação durante a venda mantém o pedido em recuperação para repetir a operação idempotente |
| OpenAI Codex | Projeto 03, Checkout (Bruno): Circuit Breaker (#38) | O Bruno pediu a implementação conforme a issue, os contratos e a recuperação da SAGA | Testes exercitam timeout, abertura, recuperação, isolamento por destino e conflitos de domínio. A decisão foi registrada no ADR-008 |
| OpenAI Codex | Projeto 03, Checkout (Bruno): métricas e traces (#39) | O Bruno pediu a implementação conforme o guia de instrumentação e o contrato do TicketIssued | O teste de compra verifica métricas HTTP, duração da SAGA, pedidos aguardando estorno, propagação nas chamadas HTTP e exportação OTLP com o mesmo trace no evento |
| OpenAI Codex | Projeto 03, testes (Bruno): compra ponta a ponta (#53) | O Bruno pediu teste conforme o plano e execução no Compose | O cenário cria um evento isolado, verifica a compra real e cobre recusa de pagamento e o limite de quatro assentos. O workflow fornece um Compose limpo para a validação |
| OpenAI Codex | Projeto 03, testes (Bruno): recuperação durante carga (#55) | O Bruno pediu o cenário R1, a consulta de invariantes e o relatório final | O cenário cria uma cobrança com resposta incerta, derruba o Checkout durante a carga, verifica a recuperação no PostgreSQL e registra os tempos e as violações no CI |
