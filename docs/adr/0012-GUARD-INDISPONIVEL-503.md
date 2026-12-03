# ADR-012: Guard fora do ar responde 503, e não 500

- **Status:** aceita
- **Data:** 03/12/2026
- **Responsável pela implementação:** Johan
- **Complementa:** [ADR-002](0002-TRAEFIK-GUARD.md) (Traefik + Guard, fail-closed)

## Contexto

O ADR-002 decidiu que, sem o Guard, a compra fica bloqueada (fail-closed): é melhor recusar do que deixar passar alguém sem verificar o token e o limite por conta. O teste R9 de 02/12/2026 confirmou que a decisão funciona. Com as duas réplicas do Guard derrubadas no meio da carga, nenhuma requisição passou sem verificação.

O mesmo teste mostrou que o **código** da recusa estava errado. O Traefik perguntava ao Guard direto pelo endereço `guard`. Sem nenhuma réplica, a pergunta nem chegava a ser feita, e o Traefik respondia `500 Internal Server Error`. Isso trata uma situação prevista no projeto como se fosse um defeito inesperado:

| Código | O que diz a quem chamou | Como é lido |
|---|---|---|
| `500` | "Quebrei, não sei por quê" | Bug: alguém precisa olhar o código. O kit de avaliação conta como falha |
| `503` | "Agora não consigo atender; é temporário" | Indisponibilidade conhecida: tentar de novo depois. O kit conta como recusa controlada, aceitável ([ADR-011](0011-KIT-DE-AVALIACAO.md)) |

## Decisão

A pergunta do Traefik ao Guard passa por uma **porta interna do próprio Traefik** (entrypoint `guard`, em `127.0.0.1:8090`, sem acesso de fora do container). Atrás dessa porta fica um serviço do Traefik (`guard-pool`) que consulta o `/health` do Guard a cada segundo e só manda a pergunta para uma réplica que respondeu.

```
Antes:  Traefik ── "pode passar?" ──► endereço "guard" ──► (ninguém) ──► 500

Depois: Traefik ── "pode passar?" ──► porta interna do Traefik ──► guard-pool
                                                                    ├─ réplica saudável ──► Guard decide
                                                                    └─ nenhuma saudável ──► 503
```

A regra de negócio não muda: quem decide se o comprador passa continua sendo o Guard. Muda só quem cuida de achar uma réplica viva. Essa tarefa passa para o Traefik, que já faz isso para os outros serviços.

Como os cabeçalhos `X-Forwarded-Method` e `X-Forwarded-Uri` agora atravessam o próprio Traefik, a porta interna confia neles só quando vêm do `127.0.0.1`.

## Alternativas consideradas

- **Manter o `500` e documentar.** A segurança já estava certa. Mas o monitoramento ia mostrar "erro de servidor" numa situação prevista, e o kit contaria cada recusa como falha.
- **Middleware `errors` do Traefik para trocar o código.** Ele troca a página de erro, mas mantém o código original da resposta.
- **Uma terceira réplica do Guard.** Diminui a chance de as três caírem juntas, mas quando isso acontece o código continua sendo `500`.

## Consequências

**Positivas**
- Com as duas réplicas fora, as recusas saem como `503`. No R9, a fatia contada como erro pelo critério do kit caiu de **34,7% para 0,7%** das requisições do teste. O que sobrou foram 17 `502` e 3 sem resposta no segundo exato da queda ([TESTES.md](../TESTES.md#resultados)).
- Uma réplica que trava sem morrer (o processo vivo, mas sem responder) também sai da roda em cerca de 1 s, pelo `/health`. Antes, o endereço `guard` continuava apontando para ela.
- Com uma réplica fora, continua sem erro: 9.001 de 9.001 no R8.

**Negativas e riscos aceitos**
- **Uma volta a mais dentro do Traefik em toda compra.** A pergunta passa pela porta interna antes de chegar ao Guard. Não é mais um container nem mais uma máquina: é uma chamada do Traefik para ele mesmo. Medido com a mesma carga (fãs a 100 req/s e cambistas a 250 req/s), o custo foi de cerca de 0,4 ms: p50 de 2,06 para 2,45 ms e p95 de 3,53 para 3,94 ms do lado do cliente, em uma rodada de cada.
- **No segundo exato da queda ainda aparecem alguns `502`.** São as perguntas que já estavam a caminho da réplica quando ela morreu, antes de o `/health` tirá-la da roda.
- **Mais uma rota no Traefik** (`guard-pool@file`), que aparece nas métricas de entrada ao lado das rotas públicas.

## Como validar

- R9 com carga: as duas réplicas do Guard derrubadas por 20 s. A compra fica bloqueada com `503`, nenhuma identidade forjada passa e tudo volta ao religar.
- R8 com carga: uma réplica derrubada, nenhum erro.
- A porta interna recusa conexão vinda de outro container.
