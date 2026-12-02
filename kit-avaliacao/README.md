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

O script que prepara o ambiente (conta de serviço, token) e roda o kit é a issue #84. Os resultados de cada rodada ficam no [plano de testes](../docs/TESTES.md#kit-de-avaliação-da-disciplina).
