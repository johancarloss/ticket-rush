# Kit de avaliação da disciplina

O professor avalia e compara os cinco projetos de ingressos da turma com o [kit de avaliação](https://github.com/rkulesza/esd-carga-tickets): a mesma massa de dados e os mesmos seis cenários (carga, pico, corrida, idempotência, expiração e compensação) contra todos os grupos. O Ticket Rush é o grupo 09.

**O código do kit não foi alterado.** O Ticket Rush se liga a ele só pelo adaptador [`grupo_09.json`](grupo_09.json), que traduz os nomes de rota, campos, códigos e status da nossa API (`/api/orders`, `order_id`, `CONFIRMED`) para os do contrato do kit (`/reservas`, `reserva_id`, `confirmada`). O que o sistema mudou para isso, e por quê, está no [ADR-011](../docs/adr/0011-KIT-DE-AVALIACAO.md): o perfil de teste (`EVALUATION_MODE`), a reserva e o pagamento idempotentes, o tempo da reserva configurável, a simulação de pagamento por requisição e o serviço das rotas `/_teste`.

| Item | Valor |
|---|---|
| Versão do kit usada | commit [`07ef200`](https://github.com/rkulesza/esd-carga-tickets/tree/07ef200c101a72704803e37da8247a0d7e0d4152) (13/11/2026) |
| Token | Conta de serviço `evaluation-kit` do Keycloak, papel `buyer`, token de 1 hora; o script de execução preenche `{{TOKEN_DO_KIT}}` |
| Chave das rotas de teste | `{{CHAVE_DE_TESTE}}`, preenchida a partir do `.env` |
| Serviço derrubado no teste de caos | `checkout` |

## Rotas de teste

As rotas `/_teste/reset`, `/_teste/carga` e `/_teste/vendas` do kit são atendidas pelo serviço [`services/evaluation`](../services/evaluation/), que não guarda dado nenhum: ele chama rotas internas do Inventário, do Checkout e do Pagamento. O contrato das duas pontas, com a tradução dos estados para o vocabulário do kit, está em [`docs/contracts/EVALUATION.md`](../docs/contracts/EVALUATION.md).

```bash
# no .env: EVALUATION_KEY=<valor>, e EVALUATION_MODE=true nos serviços de negócio
docker compose --profile evaluation up -d
```

| Situação | Resposta |
|---|---|
| Sem o perfil `evaluation` | `404`: o serviço não sobe e não há rota no Traefik |
| Sem `X-Chave-Teste` ou com outro valor | `403` |
| Um dos serviços de negócio fora do ar | `502`, com o nome do serviço na mensagem |

O `carga.json` real do kit (4,4 MB) é convertido para a carga do Inventário com os números do README do kit: 4 locais, 13 setores, 21.450 assentos, 5 eventos e reserva de 20 s. Isso é conferido por um teste que lê o arquivo do kit quando ele está disponível (`KIT_CARGA=<caminho> go test ./...`).

## Como rodar

```bash
./kit-avaliacao/run.sh --referencia leve corrida   # o kit contra o servidor de referência do professor (confere o ambiente)
./kit-avaliacao/run.sh leve                         # os seis cenários contra o Ticket Rush, perfil leve
./kit-avaliacao/run.sh padrao corrida idempotencia  # só alguns cenários
```

Rodar da pasta principal do repositório, onde está o `.env`. Precisa de Docker, Python 3 e curl; o k6 roda em container ([`k6-docker.sh`](k6-docker.sh), `grafana/k6:1.8.2` fixado por digest), então não precisa ser instalado.

O que o [`run.sh`](run.sh) faz contra o Ticket Rush:

1. Baixa o kit no commit fixado, em `kit-avaliacao/kit/` (fora do Git).
2. Liga o modo de avaliação: `EVALUATION_MODE=true`, o serviço `evaluation` e o limite por conta do Guard alto, porque todas as compras do kit usam a mesma conta de serviço (ADR-011, seção 1).
3. Cria ou atualiza o client `evaluation-kit` no Keycloak e pega um token de 1 hora ([`token.sh`](token.sh)).
4. Preenche o adaptador com o token e a chave de teste e roda o `executar.sh` do kit.
5. Desliga o modo de avaliação no fim, mesmo se algo falhar no meio: o Guard volta ao limite do `.env` e o serviço `evaluation` para.

Os resultados ficam em `kit-avaliacao/kit/resultados/` (um `verificacao.json` por cenário e o `comparativo.csv`), e os números entram no [plano de testes](../docs/TESTES.md#resultados).

| Variável do `.env` | Para quê |
|---|---|
| `EVALUATION_KEY` | Valor do `X-Chave-Teste` das rotas `/_teste` |
| `EVALUATION_KIT_CLIENT_SECRET` | Segredo do client `evaluation-kit` do Keycloak |
| `KEYCLOAK_ADMIN_USER`, `KEYCLOAK_ADMIN_PASSWORD` | Criar o client pela API de administração (porta local 8185) |

### Conta de serviço do kit

O client `evaluation-kit` usa o fluxo *client credentials*: o token é da própria conta de serviço, com o papel `buyer`, a audiência `ticket-rush-api` e 60 minutos de validade, o tempo de uma rodada inteira (os tokens dos usuários continuam com 5 minutos). Ele é criado pelo script, e não pelo arquivo do realm, para não existir numa instalação normal. Rodar o script de novo atualiza o client em vez de duplicar. Os resultados de cada rodada ficam no [plano de testes](../docs/TESTES.md#kit-de-avaliação-da-disciplina).
