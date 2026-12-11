# ADR-008 — Circuit Breaker no Checkout

- **Status**: aceita
- **Issue**: [#38](https://github.com/johancarloss/ticket-rush/issues/38)

## Contexto

O Checkout depende de chamadas síncronas ao Inventário e ao Pagamento. Um destino lento ou indisponível pode ocupar conexões do Checkout até o timeout de cada tentativa.

## Decisão

Cada processo mantém um Circuit Breaker próprio para cada destino. Todas as chamadas continuam usando `HTTP_CLIENT_TIMEOUT_MS` (5 s por padrão), inclusive a leitura do corpo. Três falhas consecutivas por ordem de conclusão abrem o circuito. Timeouts, falhas de transporte e HTTP 5xx contam como falha. Uma resposta 4xx indica que o destino respondeu e reinicia a contagem, inclusive quando o Inventário reporta um conflito de negócio.

O circuito aberto recusa novas chamadas localmente. Após 5 s, uma única chamada testa o destino. Se falhar, o circuito volta a abrir. Se o destino responder sem falha, o circuito fecha. As réplicas mantêm estados independentes.

Se a renovação do hold, a cobrança ou a venda estiver bloqueada pelo circuito, o pedido permanece em `PAYING`. O job consulta o Pagamento antes de decidir o desfecho, seguindo o [ADR-001](0001-SAGA-HIBRIDA.md). O job compartilha os mesmos clientes e aguarda um ciclo posterior se o circuito estiver aberto.

## Alternativas

- Só timeout. Limita a duração de uma chamada e cobra o custo integral da espera em cada tentativa durante a indisponibilidade.
- Retry síncrono com backoff. Aumenta a duração da requisição e a carga sobre o destino. O job já recupera resultados incertos seguindo as regras de idempotência.

## Consequências

Chamadas após a abertura falham imediatamente. A recuperação pode esperar pelo intervalo de teste do circuito. Uma recuperação do destino é detectada pela próxima chamada que puder testar o circuito.
