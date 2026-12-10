# C4 nível 2: containers

Abre a caixa do Ticket Rush e mostra os serviços, bancos e filas que existem dentro dela, quem fala com quem e por qual protocolo.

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

O Pagamento continua fora da fronteira do sistema, porque representa o gateway de cartão de terceiros, mas na implementação ele guarda as cobranças num schema próprio do mesmo Postgres, com usuário `payment_svc`, para que a idempotência sobreviva a reinícios ([PAGAMENTO.md](../services/PAGAMENTO.md)). O provedor de e-mail é o Mailpit no ambiente local.

Fora do diagrama, para não poluir: todos os containers exportam métricas para o **Prometheus** e traces para o **Jaeger**, e os painéis ficam no **Grafana**. Os **bots** de carga também não aparecem, porque do ponto de vista do sistema eles são os atores Comprador e Cambista, rodando de outra máquina (k6 para a entrada, em [`bots/k6`](../../bots/k6/README.md), e 2.005 contas de teste no Keycloak).

Também fora do diagrama: o serviço **Evaluation**, que só sobe no modo de avaliação e traduz as rotas de teste do kit do professor para as rotas internas dos serviços ([ADR-011](../adr/0011-KIT-DE-AVALIACAO.md)); e o segundo slot de cada serviço durante um deploy (`<serviço>-green`, [ADR-009](../adr/0009-DEPLOY-BLUE-GREEN-CANARY.md)). Na entrada, antes do Guard, o Traefik limita quantas compras estão em andamento ao mesmo tempo (controle de admissão, [TRAEFIK.md](../infra/TRAEFIK.md)).

## Containers e donos

| Container | Linguagem | Dado que possui | Responsável |
|---|---|---|---|
| Edge | Traefik (pronto) | nenhum (configuração por labels) | Johan |
| Guard | Go | nenhum (contadores por conta no Redis) | Johan |
| Identidade | Keycloak (pronto) | usuários e credenciais | Johan |
| Inventário | TypeScript | schema `inventory`: eventos, assentos, holds | Luis |
| Checkout | TypeScript | schema `checkout`: pedidos e estado da SAGA | Bruno |
| Pagamento (externo) | Go | schema `payment`: cobranças e estornos simulados, com idempotência | Diego |
| Notificação | Go | schema `notification`: pedidos já notificados | Diego |
| Estatísticas | Go | schema `stats`: contadores de vendas | Diego |
| Evaluation (só no modo de avaliação) | Go | nenhum (traduz as rotas do kit) | Johan |
| Observabilidade | Prometheus, Jaeger e Grafana (prontos) | métricas e traces | Johan |

## Decisões deste nível

Cada decisão com a alternativa considerada e o preço aceito. As que pesam mais viram ADR.

- **Um Postgres, um schema por serviço.** Cada serviço tem o seu schema e o seu usuário, sem permissão nos outros; quando o Checkout precisa de um assento, ele pede ao Inventário por HTTP. Isso torna a queda de um serviço uma falha real e testável. Alternativas: banco compartilhado (acopla os serviços pelo banco) e uma instância por serviço (isolamento físico, mas três bancos para operar na VPS). Preço aceito: se a instância cair, caem todos, e uma query pesada de um serviço pode deixar os outros lentos. Se os testes de carga mostrarem isso, o Inventário ganha uma instância própria, o que é só trocar a string de conexão.
- **Checkout → Inventário síncrono (HTTP).** O comprador precisa saber na hora se conseguiu o assento. Preço aceito: acoplamento temporal, porque se o Inventário estiver lento, o Checkout fica lento junto. Isso é mitigado com timeout, Circuit Breaker no Checkout e o cache no Inventário. Regra usada: síncrono quando alguém espera a resposta para decidir, assíncrono quando é só avisar que algo aconteceu.
- **Pós-compra assíncrono, via Redis Streams.** Ninguém deve esperar o e-mail para ver a compra confirmada. Redis Streams tem consumer groups e ack, e o Redis já está no projeto. Alternativas: RabbitMQ (DLQ e retry nativos, mas mais uma peça) e Kafka (pesado demais para o volume e para a VPS). Preço aceito: a DLQ é implementada pelo grupo (após N falhas, a mensagem vai para outro stream).
- **Redis com três papéis (cache, contadores do Guard e streams).** Uma peça só para operar, e todos os usos combinam com dado em memória com expiração. Preço aceito: o Redis vira ponto único de falha. Sem ele, o mapa de assentos fica mais lento (lê direto do Postgres), o Guard precisa decidir entre deixar passar ou bloquear (fail-open ou fail-closed) e os eventos pós-compra param. Isso vira um teste de resiliência: derrubar o Redis durante a carga e medir.
- **Edge pronto (Traefik) + Guard próprio (Go).** O Traefik faz o trabalho genérico: TLS, roteamento e divisão de tráfego por peso, que é o que o Blue-Green e o Canary precisam. Antes de encaminhar cada requisição de compra, ele consulta o Guard (`forwardAuth`), que valida o token e limita as requisições por conta em vez de por IP, o que pega o cambista que usa muitos IPs. O limite de assentos por comprador fica no Checkout, dono dos pedidos (ver ADR-002). Alternativas: gateway inteiro em Go (reimplementa TLS, roteamento e canary), só Traefik (rate limit genérico, não entende o que é um comprador) e Kong (mais pesado, também sem lógica de domínio). Preço aceito: um salto de rede a mais por requisição, medido no Jaeger, e o Guard vira peça crítica para comprar; se ele cair, a compra é bloqueada (fail-closed), mitigado com duas réplicas, e a consulta de assentos continua porque não passa por ele.
- **Inventário e Checkout não ficam expostos.** Só o Traefik recebe tráfego de fora, então o token e o rate limit valem para todo mundo, inclusive para o cambista.
- **Keycloak em vez de um serviço de login próprio**, para ter OAuth2/OIDC real sem escrever código de autenticação.
- O evento `TicketIssued` sai por Transactional Outbox ([ADR-001](../adr/0001-SAGA-HIBRIDA.md)), e o controle do hold fica no Postgres, com o Redis só como cache de leitura ([ADR-004](../adr/0004-CONTROLE-DO-HOLD.md)).

## O que os testes mostraram sobre estas decisões

- **Postgres como fonte da verdade do hold (ADR-004): confirmado.** 1.000 compradores no mesmo assento deram exatamente 1 vencedor, e o cenário `corrida` do kit (500 compradores, 50 assentos) vendeu os 50 sem repetir. O que o ADR não previa: pedido de vários assentos precisa travar as linhas sempre na mesma ordem, ou dois pedidos cruzados se travam um ao outro ([INVENTARIO.md](../services/INVENTARIO.md#holds-segurar-renovar-vender-e-liberar)).
- **Redis como ponto único de falha: menor do que o previsto.** Com o Redis parado, o mapa responde do Postgres e o Guard deixa passar (fail-open), então a compra não para. O que para é só o que é assíncrono por natureza (eventos pós-compra), e ele espera o Redis voltar. Ver a [divergência com o ADR-006](../TESTES.md#divergência-com-o-adr-006).
- **Um salto a mais pelo Guard: confirmado como barato.** 1,0 ms no p95 a cerca de 350 requisições por segundo ([TESTES.md](../TESTES.md#resultados)).
- **Guard fail-closed: mudou o código de resposta.** Com as duas réplicas fora, o Traefik respondia `500`; passou a responder `503` por uma rota interna ([ADR-012](../adr/0012-GUARD-INDISPONIVEL-503.md)).
- **Configuração em memória não serve com réplicas.** O tempo do hold que o kit configura ficava só no processo que recebia a carga; passou para o Postgres, para valer em todas as réplicas.
