# controlelabprotese-api (Cloudflare Worker)

API do sistema, publicada em `https://controlelabprotese-api.pedrosindeaux.workers.dev`.

| Arquivo | Para que serve |
|---|---|
| `worker.js` | Código do Worker: login, laboratórios (multi-cliente), permissões por perfil, regras de status, anexos no R2 |
| `schema.sql` | Estrutura do banco D1 `controlelabprotese-db` |

## Perfis

| Perfil | O que faz |
|---|---|
| **Master** (`controlelabprotesemaster`) | Cria, edita, suspende, reativa e exclui laboratórios; reseta senhas dos usuários dos laboratórios |
| **Admin** | Administra o próprio laboratório (usuários, etapas, financeiro) |
| **Recepção** | Entrada de trabalhos, clientes e envio |
| **Técnico** | Inicia e termina trabalhos |

Cada laboratório só enxerga os próprios dados. A senha padrão de reset é `123456`, e o sistema obriga a troca no próximo acesso.

## Configuração no painel do Cloudflare

- **Bindings:** `DB` → D1 `controlelabprotese-db` · `BUCKET` → R2 `controlelabprotese-anexos`
- **Variáveis:** `AUTH_SECRET` (Secret, texto longo aleatório) · `ALLOWED_ORIGINS` = `https://pedrosindeaux-dot.github.io`

## Como atualizar o Worker

1. Workers & Pages → `controlelabprotese-api` → **Edit code**
2. Substitua todo o conteúdo pelo `worker.js` deste repositório e clique em **Deploy**

Nenhum segredo fica neste repositório: o `AUTH_SECRET` existe apenas no painel do Cloudflare.
