# controlelabprotese-api (Cloudflare Worker)

API do sistema, publicada em `https://controlelabprotese-api.pedrosindeaux.workers.dev`.

| Arquivo | Para que serve |
|---|---|
| `worker.js` | Código do Worker (login, permissões por perfil, regras de status, anexos no R2, importação de backup) |
| `schema.sql` | Estrutura do banco D1 `controlelabprotese-db` |

## Configuração no painel do Cloudflare

- **Bindings:** `DB` → D1 `controlelabprotese-db` · `BUCKET` → R2 `controlelabprotese-anexos`
- **Variáveis:** `AUTH_SECRET` (Secret, texto longo aleatório) · `ALLOWED_ORIGINS` = `https://pedrosindeaux-dot.github.io`

## Como atualizar o Worker

1. Workers & Pages → `controlelabprotese-api` → **Edit code**
2. Substitua todo o conteúdo pelo `worker.js` deste repositório e clique em **Deploy**

Nenhum segredo fica neste repositório: o `AUTH_SECRET` existe apenas no painel do Cloudflare.
