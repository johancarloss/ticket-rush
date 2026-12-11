# Changelog

Mudanças notáveis do projeto, agrupadas por versão. Cada versão corresponde a um marco concluído, e o texto da versão indica a qual Projeto da disciplina ela pertence. Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/).

## [Unreleased]

## [0.5.0] - 2026-12-10

Entrega do Projeto 03: serviços de domínio, observabilidade, deploy sem queda e documentação final. O Checkout (orquestração da compra) ainda não entrou.

### Funcionalidades
- Inventário: eventos e assentos no Postgres, criação de evento por organizador, carga do kit em lote e seed de 500 assentos para os bots.
- Inventário: segurar, renovar, vender e liberar assentos com `UPDATE` condicional, tudo ou nada por pedido, sem deadlock e com hold vencido sem job (ADR-004).
- Inventário: mapa de assentos com Cache-Aside no Redis (2 s) e queda para o Postgres com o Redis fora.
- Pagamento simulado com idempotência por `Idempotency-Key`, recusas e atrasos configuráveis.
- Notificação (e-mail pelo Mailpit) e Estatísticas consumindo o `TicketIssued` com retry e DLQ.
- Controle de admissão no Traefik e Guard respondendo `503` quando indisponível (ADR-012).
- Deploy Blue-Green e Canary com `scripts/deploy.sh` (ADR-009) e adaptador do kit de avaliação (ADR-011).

### Observabilidade
- Métricas Prometheus e traces OpenTelemetry/Jaeger em Guard, Inventário, Pagamento, Notificação e Estatísticas.
- Painéis Venda e Pós-compra no Grafana e alerta de mensagem na DLQ, provisionados pelo repositório.

### Correções
- Tempo do hold configurado pelo kit vale para todas as réplicas do Inventário (gravado no Postgres).

### Documentação
- C4, evolução da arquitetura (v0.5), padrões com o estado de cada um, resultados dos testes, lições aprendidas e README com o passo a passo do clone até o mapa de assentos.

### Interno
- CI por serviço com CodeQL, Trivy, SBOM e busca de segredos.

## [0.3.2] - 2026-11-13

Tarefas do Projeto 03 organizadas, depois da apresentação do Projeto 02.

### Documentação
- Mapa das tarefas do Projeto 03 em `docs/tarefas/README.md`: fases até 11/12, grafo de dependências, caminho crítico, divisão por integrante e o ciclo de uma tarefa. As tarefas estão nas issues #13 a #64, com o quadro do projeto no GitHub.
- Modelo de issue **Tarefa** e seção Tarefas no CONTRIBUTING.

### Segurança
- Guard compilado com Go 1.27.4, que corrige a GO-2026-6859 em `net/http`, encontrada pelo `govulncheck`.

## [0.3.1] - 2026-11-05

Divisão do grupo registrada e Guard atualizado, antes da apresentação do Projeto 02.

### Documentação
- Responsáveis definidos no README, no C4 de containers e no ADR-003: Bruno com o Checkout e Luis com o Inventário.

### Segurança
- Guard compilado com Go 1.27.3, que corrige a GO-2026-6809 em `crypto/x509`, encontrada pelo `govulncheck`.

## [0.3.0] - 2026-10-13

Infraestrutura e entrada do sistema rodando, parte do setup do Projeto 02. Os serviços da aplicação entram nas próximas versões.

### Funcionalidades
- Guard em Go respondendo ao `forwardAuth` do Traefik: confere os tokens do Keycloak (RS256, assinatura, emissor, audiência e validade) e repassa `X-User-Id` e `X-User-Roles` ao serviço. Duas réplicas; se as duas caírem, a compra é bloqueada.
- Keycloak com o realm `ticket-rush` importado de um arquivo versionado: papéis `buyer` e `organizer`, client `ticket-rush-web` e usuários de teste.

### Infraestrutura
- Docker Compose com PostgreSQL, Redis, Traefik, Keycloak e Guard, todos com healthcheck.
- PostgreSQL com um schema e um usuário por serviço, cada usuário restrito ao próprio schema, e um database separado para o Keycloak.
- Redis com AOF ligado.
- Redes separadas: `edge` para o que passa pelo Traefik e `data` para bancos.
- Rota temporária `/api/whoami` para testar o Guard de ponta a ponta.

### Segurança
- Traefik apaga os cabeçalhos `X-User-Id` e `X-User-Roles` mandados pelo cliente antes de consultar o Guard.
- Guard compilado com Go 1.27.2, que corrige 9 vulnerabilidades da biblioteca padrão encontradas pelo `govulncheck`.

### CI
- Pipeline em todo PR e push: testes, `go vet`, detector de corrida e `govulncheck` do Guard; validação do Compose; `gitleaks` no histórico inteiro; links da documentação.
- Actions fixadas por hash de commit e gitleaks com checksum conferido.
- Dependabot para Go, Docker e Actions, com 14 dias de espera para versões novas.

### Documentação
- `docs/infra/`: como executar, PostgreSQL, Redis, Traefik, Keycloak, Guard e CI.
- `docs/architecture/EVOLUCAO.md` com a arquitetura versão por versão.
- Guia de criação de serviço em `docs/guides/NOVO-SERVICO.md`.
- Nomes dos documentos em maiúsculas.

## [0.2.0] - 2026-10-13

Documentação de arquitetura do Projeto 02. O setup (Docker Compose e CI) entra na próxima versão.

### Documentação
- Diagrama C4 nível 1 (contexto) e nível 2 (containers).
- ADRs 001 a 007: SAGA híbrida, Traefik com Guard, stack, controle do hold, schema por serviço, Redis Streams e Keycloak.
- Contrato do evento `TicketIssued`.
- Lista de padrões arquiteturais com o problema que cada um resolve e o ADR correspondente.
- Guia de contribuição com o fluxo de branches, commits e pull requests do grupo.
- README com arquitetura, responsabilidades e índice da documentação.

## [0.1.0] - 2026-10-09

Projeto 01: definição do grupo e tema.

### Documentação
- README inicial com descrição, equipe e tecnologias previstas.
- Proposta do projeto.
