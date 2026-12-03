# Testes de carga da entrada (Traefik e Guard)

Cenários R8, R9, R10 e S5 do [plano de testes](../../docs/TESTES.md#resiliência): carga sobre a rota de teste `/api/whoami`, que passa pela mesma corrente das rotas de compra (controle de admissão, `strip-identity` e Guard). Não dependem do Inventário nem do Checkout.

| Arquivo | O que faz |
|---|---|
| [`entrada.js`](entrada.js) | Script do k6. Fãs: muitas contas, cada uma bem abaixo do limite por conta. Cambistas: poucas contas, cada uma muito acima. Toda requisição leva um `X-User-Id: 999` forjado, e o script confere que ele nunca chega ao serviço |
| [`analisar.py`](analisar.py) | Resume o log do k6 por tipo e código, no teste inteiro e em janelas de tempo (por exemplo, enquanto uma réplica estava fora). Separa como o kit de avaliação: `429` e `503` são recusa controlada; outro 5xx ou nenhuma resposta é erro |

## Como rodar

Contas de carga e tokens pela ferramenta em [`bots/`](../README.md#contas-de-carga-testusers); o k6 roda em container ([`k6-docker.sh`](../../kit-avaliacao/k6-docker.sh)).

```bash
cd bots
go run ./cmd/testusers create -buyers 500 -scalpers 5
go run ./cmd/testusers tokens -buyers 500 -scalpers 5 -out k6/resultados/tokens.json
cd k6
../../kit-avaliacao/k6-docker.sh run -e TOKENS=$PWD/resultados/tokens.json -e DURATION=60s \
  -e FAN_RATE=100 -e SCALPER_RATE=50 --console-output resultados/s5.log entrada.js
python3 analisar.py resultados/s5.log
```

| Variável | Padrão | O que é |
|---|---|---|
| `BASE` | `http://localhost:8180` | Entrada do Traefik |
| `DURATION` | `60s` | Duração |
| `FAN_RATE` | `100` | Requisições por segundo de todos os fãs juntos |
| `SCALPER_RATE` | `0` | Requisições por segundo de **cada** cambista |

Para os cenários de falha, a derrubada roda em paralelo ao k6 (o horário de cada passo vai junto do resultado):

| Cenário | Derrubada | Carga |
|---|---|---|
| R8, uma réplica do Guard fora | `docker kill` na réplica 1 aos 30 s, `docker start` aos 60 s | 90 s, fãs a 100/s |
| R9, as duas réplicas fora | `docker kill` nas duas aos 20 s, `docker start` aos 40 s | 60 s, fãs a 50/s |
| R10, Keycloak fora | `docker stop` aos 20 s, `docker start` aos 40 s; um login novo no meio da queda | 60 s, fãs a 50/s |

Os resultados de 02/12/2026 estão no [plano de testes](../../docs/TESTES.md#resultados).
