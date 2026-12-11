# Evolução da arquitetura

Registro de como a arquitetura do Ticket Rush foi sendo construída, versão por versão: o que entrou, como o sistema estava naquele momento e o que aprendemos. Os detalhes de cada decisão ficam nos [ADRs](../adr/README.md); aqui fica a sequência.

## v0.1: proposta (09/10/2026)

Definição do tema e do problema: venda de ingressos sob alta demanda, com disputa por assentos, falhas no meio da compra e bots de cambistas. A [proposta](../PROPOSTA.md) listava sete padrões e as tecnologias previstas, ainda sem desenho de serviços.

**Aprendizado:** o tema foi escolhido a partir das áreas que o grupo queria aprofundar (confiabilidade, desempenho, segurança e deployment), e não o contrário. O critério que decidiu foi ter atores disputando o mesmo recurso, para que os problemas distribuídos aparecessem sozinhos nos testes com bots.

## v0.2: arquitetura no papel (13/10/2026)

O sistema foi dividido em seis serviços, com a regra de que cada um é dono de um dado e só ele escreve nesse dado. Foram escritos os diagramas C4 ([contexto](C4-1-CONTEXTO.md) e [containers](C4-2-CONTAINERS.md)), sete ADRs e o contrato do evento `TicketIssued`.

```
Comprador ─► Traefik ─► Guard (token, limite por conta)
                │
                ├─► Inventário ─► Postgres (inventory) + Redis (cache)
                └─► Checkout (SAGA) ─► Pagamento (externo)
                        └─► Redis Streams ─► Notificação, Estatísticas
```

**Aprendizados:**
- A primeira versão da SAGA tinha um mecanismo para cada caso de canto. Ela foi simplificada para três regras (tempo de 5 minutos, repetir é seguro, um job termina o que ficou pela metade), que cobrem os mesmos casos com menos peças ([ADR-001](../adr/0001-SAGA-HIBRIDA.md)).
- O limite de assentos por comprador tinha sido colocado no Guard, que não é dono dos pedidos. A regra "cada dado tem um dono" mostrou o erro, e o limite foi para o Checkout.
- A revisão cruzada dos documentos achou três lacunas que nenhum documento mostrava sozinho: a Notificação precisava de um lugar para guardar os pedidos já notificados, o Keycloak não tinha banco definido, e os nomes de estados e eventos estavam em dois idiomas.

## v0.3: infraestrutura rodando (13/10/2026)

Primeira versão que sobe com `docker compose up`: Traefik, PostgreSQL, Redis e Keycloak, todos com healthcheck, e o Guard com duas réplicas respondendo ao `forwardAuth` do Traefik. Ainda sem nenhum serviço da aplicação; uma rota de teste (`/api/whoami`) faz o papel de serviço protegido.

```
             :8180
Internet ──► Traefik ──/auth──────────► Keycloak ──┐
            [rede edge]                              │ [rede data]
               │ /api/whoami                         ▼
               ├── pergunta ──► Guard ×2   Postgres (inventory, checkout,
               │                           notification, stats, keycloak)
               └──► whoami (teste)         Redis (AOF ligado)
```

O que foi verificado na prática, e não só no papel:
- `checkout_svc` não consegue ler `inventory.seats` nem criar tabelas no `public` ([POSTGRES.md](../infra/POSTGRES.md)). O isolamento do ADR-005 é imposto pelo banco.
- `keycloak_svc` não consegue conectar no database da aplicação.
- O Keycloak responde pelo Traefik e já publica o endereço das chaves públicas (JWKS), que o Guard vai usar.
- O Redis está com AOF ligado.
- O Keycloak sobe com o realm `ticket-rush` importado de um arquivo versionado, com papéis, client e usuários de teste, sem nenhuma senha no repositório ([KEYCLOAK.md](../infra/KEYCLOAK.md)).
- O Guard confere a assinatura, o emissor, a audiência e a validade dos tokens do Keycloak e devolve quem é o usuário. Tokens inventados ou de outro realm dão 401; um `X-User-Id` forjado pelo cliente é substituído pelo verdadeiro ([GUARD.md](../infra/GUARD.md)).
- O CI roda em todo PR: testes e vulnerabilidades do Guard, validação do Compose, busca de segredos no histórico inteiro e links da documentação ([CI.md](../infra/CI.md)). O Dependabot propõe atualizações com duas semanas de espera.
- Com uma réplica do Guard derrubada, 10 de 10 compras passaram; com as duas, a compra foi bloqueada e o Keycloak continuou respondendo, como o fail-closed do ADR-002 prevê.

**Aprendizados:**
- O Traefik `v3.3.4` não enxergava os containers, porque usa uma versão da API do Docker que o Docker 29 não aceita mais. A imagem foi fixada em `v3.7.13` ([TRAEFIK.md](../infra/TRAEFIK.md)). Fixar versões evita surpresas, mas uma versão fixada pode envelhecer em relação ao ambiente.
- Separar as redes `edge` e `data` impede que o Traefik alcance os bancos, mesmo com uma rota errada.
- O `forwardAuth` só repassa ao serviço os cabeçalhos que o Guard devolve, mas deixa passar os que o cliente mandou. Sem o middleware que apaga o `X-User-Id` de entrada, um comprador poderia se passar por outro. O problema apareceu ao desenhar o fluxo, antes de existir código que confiasse no cabeçalho.
- O `govulncheck` encontrou 9 vulnerabilidades da biblioteca padrão do Go 1.27.1 alcançáveis pelo Guard, todas corrigidas no 1.27.2. A regra de esperar duas semanas antes de adotar uma versão nova foi pensada para pacotes de terceiros; para uma correção de segurança oficial da própria linguagem, esperar seria manter falhas conhecidas abertas. A exceção ficou registrada no GUARD.md.
- Recriar o Postgres derrubou as conexões abertas do Keycloak, e a primeira requisição depois disso deu erro 500. O Keycloak se recuperou sozinho na seguinte; é um efeito esperado de reiniciar o banco, e não uma dependência entre Keycloak e Guard.

## v0.4: plataforma pronta para a compra (02/12/2026)

Tudo o que a compra precisa em volta dela ficou pronto antes do Checkout e do Inventário: entrada protegida contra cambistas, observabilidade, deploy sem queda, CI com segurança e o caminho para rodar o kit de avaliação do professor. As tarefas do Projeto 03 viraram issues com dependências num quadro ([tarefas](../tarefas/README.md)), e os primeiros serviços de domínio (Estatísticas e Notificação, do Diego) já consomem o `TicketIssued`.

```
                   :8180
Comprador ──► Traefik ── admissão (200 por vez) ── apaga X-User-Id ── Guard ×2 ──► Checkout, Inventário
              │  │                                                   │ token (JWKS) + limite por conta (Redis)
              │  └── pesos azul/verde (deploy-<serviço>.yml) ──► Estatísticas, Estatísticas-verde
              └── /api/_teste (só no modo de avaliação) ──► Evaluation ──► rotas internas dos serviços

Redis Streams (TicketIssued) ──► Estatísticas, Notificação (retry e DLQ)
Todos ──► Prometheus (métricas por réplica), Jaeger (traces), Grafana (painéis)
```

O que foi verificado na prática:
- Cambistas a 50 requisições por segundo por conta, misturados com fãs: 99,8% do excesso recusado e nenhum erro para os fãs. Uma réplica do Guard derrubada no meio da carga: nenhum erro. As duas: a compra é bloqueada. Keycloak parado: quem já tinha token continua ([TESTES.md](../TESTES.md#resultados)).
- O Guard decide em 1 ms no p95 com cerca de 350 requisições por segundo, o salto a mais que o ADR-002 aceitou.
- Deploy das Estatísticas com tráfego contínuo, passando por 10%, 50% e 100% na versão nova: 975 requisições, todas respondidas ([DEPLOY.md](../infra/DEPLOY.md)).
- O kit de avaliação roda contra o nosso sistema com um comando, pela tradução de nomes e rotas do [ADR-011](../adr/0011-KIT-DE-AVALIACAO.md).
- O CI testa e varre cada serviço só quando ele muda, com CodeQL, Trivy nas imagens, SBOM e busca de segredos ([CI.md](../infra/CI.md)). As imagens de terceiros caíram de 22 vulnerabilidades críticas para 1, com o risco aceito registrado.

**Aprendizados:**
- **Teste isolado na mesma máquina precisa isolar o Traefik também.** Uma segunda cópia do sistema, com outro nome de projeto, ainda tinha os containers enxergados pelo Traefik da primeira, que distribuía requisições entre as duas e respondia `504` de forma alternada. A cópia de teste passou a ter rede própria e um filtro de projeto no Traefik ([OBSERVABILIDADE.md](../infra/OBSERVABILIDADE.md)).
- **Montar um arquivo no container prende a versão antiga.** O Traefik não percebia o `dynamic.yml` atualizado depois de um `git pull`, porque o Git troca o arquivo por outro e o container continua vendo o antigo. Montar a pasta inteira resolveu, e é isso que permite o deploy mudar os pesos sem reiniciar nada.
- **O Traefik só roteia container saudável.** O script do kit recebia `404` logo depois de subir o serviço de avaliação; passou a esperar o healthcheck e a rota responder antes de começar.
- **Um serviço com peso que cita um container em recriação derruba a rota inteira.** Por isso a troca total do deploy aponta só para a versão nova antes de recriar a antiga ([ADR-009](../adr/0009-DEPLOY-BLUE-GREEN-CANARY.md)).
- **Quando as duas réplicas do Guard caem, o Traefik responde `500`, e não `503`.** A compra fica bloqueada, como o fail-closed prevê, mas o código diz "erro do servidor" em vez de "indisponível", e o kit de avaliação conta isso como erro. Corrigido no dia seguinte: a pergunta passa por uma rota interna do Traefik que só usa réplicas saudáveis e responde `503` quando não há nenhuma ([ADR-012](../adr/0012-GUARD-INDISPONIVEL-503.md)).
- **Um consumidor com o nome da máquina perde as mensagens pendentes quando o container é recriado**, porque o nome muda e ninguém mais as reivindica. Achado na revisão da Notificação e registrado na issue #41.
- **Ferramenta de segurança também é dependência.** A action oficial do Trivy teve um alerta de comprometimento; o CI passou a baixar o binário conferindo o checksum, e todas as actions ficaram fixadas pelo hash do commit.

## v0.5: serviços de domínio e entrega do Projeto 03 (10/12/2026)

Os serviços em volta da compra ficaram prontos e instrumentados: Pagamento simulado, Notificação, Estatísticas e o Inventário inteiro (eventos, mapa com cache, reserva, venda e liberação). Todos expõem métricas ao Prometheus e mandam traces ao Jaeger. O Checkout, que orquestra a compra (SAGA, Outbox, Circuit Breaker), ainda não entrou no repositório, então a compra de ponta a ponta e os testes que dependem dela (C2, R1 a R4) não rodaram até esta data.

```
                   :8180
Comprador ──► Traefik ── admissão ── Guard ×2 ──► Checkout (pendente) ──► Inventário ──► Postgres (UPDATE condicional)
              │                                         │                    └── mapa ──► Redis (cache 2 s) ──► Postgres
              │                                         └──► Pagamento (schema payment, idempotente)
              └── GET /api/events* ──► Inventário (sem Guard)

Redis Streams (TicketIssued) ──► Notificação (Mailpit), Estatísticas (retry e DLQ)
Todos ──► Prometheus, Jaeger
```

O que mudou em relação ao planejado:
- **O Pagamento ganhou um schema próprio.** No C4 ele aparecia como sistema externo sem dado. Para a idempotência por `Idempotency-Key` sobreviver a um reinício (que é justamente o teste R3), ele passou a gravar as cobranças no schema `payment`, com usuário próprio, como os outros serviços.
- **O tempo do hold do kit passou para o Postgres.** A carga do kit configurava 20 s só no processo que a recebia; com duas réplicas do Inventário, a outra continuaria com 300 s.
- **O Inventário sobe sem o Redis.** Como o Redis só guarda cache, exigir ele para iniciar transformaria um cache num ponto de falha.

O que foi verificado na prática:
- Inventário contra Postgres real: 1.000 compradores no mesmo assento, exatamente 1 vencedor; cenário `corrida` do kit (500 compradores, 50 assentos), os 50 vendidos sem repetir; 200 pedidos de 4 assentos em ordens opostas, nenhum travamento ([INVENTARIO.md](../services/INVENTARIO.md#holds-segurar-renovar-vender-e-liberar)).
- Mapa de assentos com o Redis parado: continuou respondendo `200`, direto do Postgres, e o cache voltou sozinho quando o Redis subiu.
- Estatísticas no Compose: pedido repetido conta uma vez, evento quebrado vai para a DLQ depois de 3 tentativas, e com o Postgres parado por 25 s nenhuma mensagem se perdeu ([ESTATISTICAS.md](../services/ESTATISTICAS.md)).
- O trace de uma leitura do mapa atravessa Traefik e Inventário com o mesmo `trace_id`, e as consultas ao Postgres e ao Redis aparecem como filhas.

**Aprendizados:**
- **Uma instrução SQL só resolve "tudo ou nada" sem transação aberta.** A reserva de vários assentos trava as linhas em ordem de `seat_id`, confere se todas estão livres e só então grava, numa ida ao banco. Sem a ordem fixa, dois pedidos que se cruzam (1-2-3-4 e 4-3-2-1) se travam um ao outro.
- **Cliente Redis com fila offline transforma cache em gargalo.** Com a configuração padrão do ioredis, os comandos esperam numa fila enquanto o Redis está fora, e o mapa travaria em vez de cair para o Postgres. A falha precisa ser imediata para o fallback funcionar.
- **Teste de integração que apaga dados não pode rodar em paralelo com outro.** A carga do kit substitui todos os eventos; rodando ao mesmo tempo que os testes de reserva, um apagava o evento do outro e a falha aparecia só às vezes.
- **Pacote "auto-instrumentations" traz dependências demais.** No Inventário ele puxava cerca de 40 instrumentações e cinco vulnerabilidades no `npm audit`; as três instrumentações que o serviço usa bastaram, com o audit zerado.
- **O caminho crítico concentrado num serviço só pesa no fim.** Todo o resto do sistema ficou pronto e testado, mas sem o orquestrador da compra não há como medir o cenário principal da proposta. Dividir o Checkout em partes que outra pessoa pudesse pegar cedo teria reduzido esse risco.
