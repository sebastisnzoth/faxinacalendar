# Faxina Calendar

Aplicativo web de gestão de tarefas para equipes de limpeza, com **agenda pública somente leitura** e **painel administrativo protegido**.

- **URL pública (GitHub Pages):** <https://sebastisnzoth.github.io/faxinacalendar/>
- **API (Vercel Serverless, plano Hobby — USD 0):** <https://faxinacalendar-backend.vercel.app/api/>
- **Banco de dados (única fonte de verdade):** Neon PostgreSQL 18 — projeto `spring-grass-97912889`, branch `br-gentle-waterfall-bfrxt96p`, database `neondb`
- **Idioma / fuso horário:** `pt-BR` / `America/Sao_Paulo`
- **Versão:** 1.0.0

> O mesmo aplicativo também é servido pela origem da API em <https://faxinacalendar-backend.vercel.app/> (útil quando o GitHub Pages ainda estiver propagando).

---

## O que o sistema faz

### Agenda pública (sem login)
- Vistas **Dia** (agenda cronológica), **Semana** (7 dias) e **Mês** (grade mensal real).
- Botão **Hoje**, navegação anterior/seguinte, seletor de data e **filtro por funcionário**.
- Horários, títulos e pessoas responsáveis com **cor de identificação** de cada funcionário.
- **Atualização automática a cada 60 segundos** e indicadores de conexão (conectado / carregando / sem conexão / erro).
- Não expõe endereços privados, descrições internas nem observações: o que é público passa por sanitização na API.

### Painel administrativo (login exclusivo)
- **Visão geral**: contadores, próximas tarefas, conflitos futuros e atividade recente.
- **Funcionários**: cadastrar, editar, ativar, desativar, excluir (apenas quando não há histórico), pesquisar e consultar tarefas atribuídas.
- **Tarefas**: criar, editar, eliminar, reprogramar e atribuir a **um ou mais** funcionários, com **detecção de conflitos de horário** (campos: Título, Descrição, Local, Data, Horário inicial, Horário final, Funcionários responsáveis, Observações).
- **Calendário**: as três vistas com dados administrativos (inclui local privado e observações).
- **Sair**: encerra a sessão no servidor (revogação persistida em banco).

### Reservas da Bertha (aplicativo independente em `/reservas/`)
- Tela única de escrita: **«Olá, Bertha!»** → código privado → **«Nova reserva»**.
- Campos: **Nome do cliente**, **Data da faxina**, **Horário inicial**, **Horário final**,
  **Endereço**, **Tipo de faxina** (Extra / Cliente fixo), **Responsáveis sugeridos**
  (multi-seleção com os funcionários ativos reais) e **Observações**.
- **Enviar reserva** grava em `service_requests` com `origin = 'bertha'` e `status = 'novo'`:
  a reserva aparece em **Pendências** para o administrador confirmar e atribuir.
- **Enviar pelo WhatsApp** monta o resumo em `wa.me` sem gravar nada.
- Data, horários ou responsáveis ausentes ficam **pendentes de confirmação**: nada é inventado.
- Não há **nenhuma** função administrativa nesta tela; o código da Bertha não serve nas rotas
  de administração e o token administrativo não serve nas rotas de reserva.
- PWA instalável (`Faxina Reservas` / `Reservas`, `standalone`, escopo `/reservas/`) com
  Service Worker mínimo que só guarda a casca pública — nunca a API nem credenciais.

---

## Arquitetura em uma linha

```
GitHub Pages (site/ estático)  ──HTTPS──▶  Vercel Serverless (Node 22+)  ──TLS──▶  Neon PostgreSQL
      navegador do usuário                    validação + auth + SQL parametrizado        RLS + GRANTs
```

Detalhes completos em [`ARCHITECTURE.md`](ARCHITECTURE.md) e [`DATABASE_SCHEMA.md`](DATABASE_SCHEMA.md).

---

## Estrutura do repositório

| Caminho | Conteúdo |
| --- | --- |
| `site/` | Frontend estático publicado no GitHub Pages (Mobile First, sem build) |
| `site/assets/css/app.css` | Sistema de design (verde esmeralda / branco / cinza claro) |
| `site/assets/js/*.js` | Módulos ES: `api`, `dates`, `dom`, `calendar`, `auth`, `admin`, `app` |
| `site/reservas/` | Aplicativo independente da Bertha (PWA: HTML, CSS, JS, manifest, ícones, `sw.js`) |
| `lib/bertha.js` | Sessões da Bertha: verificação do código, cookie HttpOnly, revogação, bloqueio e auditoria |
| `backend/index.js` | Roteador da API serverless (`/api/*` e `/srv/*`) |
| `lib/` | `config`, `db`, `http`, `security`, `validate`, `repo`, `auth`, `migrate`, `selftest` |
| `migrations/` | Migrações SQL versionadas (`001_core_schema.sql`, `002_auth_and_security.sql`) |
| `scripts/bundle-migrations.js` | Gera `lib/migrations.generated.js` a partir dos `.sql` |
| `server.js` | Servidor Node para desenvolvimento local (mesmo roteador da API + estáticos) |
| `tests/e2e/browser.mjs` | E2E em navegador real (Playwright/Chromium) contra as URLs públicas |
| `tests/e2e/api-suites.mjs` | Execução das suítes E2E de servidor (inclui `s8_bertha`) |
| `tests/e2e/browser-bertha.mjs` | Chromium real contra o app da Bertha (T01–T24) com base efêmera |
| `tests/e2e/dom-bertha.mjs` | O frontend real da Bertha em jsdom (textos, campos, validações, idempotência) |
| `scripts/make-icons.mjs` | Gera os PNG 192/512/180 do app de reservas sem dependências |
| `.github/workflows/pages.yml` | Publicação do GitHub Pages a cada push em `main` |
| `.github/workflows/e2e.yml` | E2E de navegador (dispatch manual, sem segredos) |
| `.github/workflows/e2e-api.yml` | Suítes de servidor (requer segredo `FAXINA_MAINTENANCE_KEY`) |

---

## Rodando localmente

Requisitos: Node.js >= 22.13.0 e uma `DATABASE_URL` do Neon.

```bash
npm ci
cp .env.example .env      # preencha DATABASE_URL, SESSION_PEPPER, etc.
set -a; . ./.env; set +a
npm run bundle:migrations # regenera o bundle de migrações (opcional)
npm start                 # http://localhost:3000 (frontend + API na mesma origem)
```

`server.js` serve `site/` e encaminha `/api/*` e `/srv/*` para o mesmo roteador usado na Vercel — não há dependência de SQLite em nenhuma parte do projeto.

---

## Migrações

As migrações são SQL versionado em `migrations/` e são aplicadas pelo runner `lib/migrate.js`, que registra versão e checksum em `public.schema_migrations`.

As operações de manutenção são locais, nunca por HTTP: o bloco temporário
`/srv/maintenance/*` foi retirado antes do release (a única superfície exposta é `/api/*`).

```bash
export DATABASE_URL=postgres://...   # só no ambiente do operador
npm run migrate:status               # versões, checksums e pendências
npm run migrate                      # aplica as migrações pendentes (idempotente)
npm run db:audit                     # tabelas, colunas, RLS, políticas e grants
npm run selftest                     # as 13 suítes E2E contra a API pública
```

Após alterar qualquer `.sql`:

```bash
npm run bundle:migrations   # atualiza lib/migrations.generated.js
```

Nunca edite uma migração já aplicada: crie a seguinte (`003_*.sql`).

---

## Segurança (resumo)

- Senha administrativa com **scrypt** (N=16384, r=8, p=1) + sal aleatório; apenas o hash fica no banco.
- Tokens de sessão aleatórios; o banco guarda somente **HMAC-SHA256(token, SESSION_PEPPER)**.
- Sessões expiram (8 h por padrão, renovação deslizante) e o logout as revoga em banco.
- **Bloqueio por força bruta**: 5 falhas → 15 minutos de bloqueio, mais limite por IP.
- Ativação inicial por **token temporário de uso único** (`ADMIN_BOOTSTRAP_TOKEN` + prazo de validade).
- **RLS** em todas as tabelas e `REVOKE` total de escrita para os papéis `anonymous`/`authenticated`.
- CORS por whitelist explícita, consultas 100% parametrizadas, renderização por `textContent` (anti-XSS).
- Nenhuma credencial do PostgreSQL chega ao frontend estático.

Documento completo: [`SECURITY.md`](SECURITY.md).

---

## Testes

| Camada | Como executar | O que cobre |
| --- | --- | --- |
| Servidor + Neon | `npm run e2e:api` (requer `FAXINA_MAINTENANCE_KEY`) | auth, CRUD, conflitos, RLS, SQLi/XSS, limpeza |
| Navegador real | `.github/workflows/e2e.yml` (dispatch) ou `npm run e2e:browser` com Playwright | agenda pública, vistas, filtros, responsividade, escrita anônima, login inválido |

Relatório consolidado com resultados reais: [`TEST_REPORT.md`](TEST_REPORT.md).

---

## Documentação

[`AGENTS.md`](AGENTS.md) · [`ARCHITECTURE.md`](ARCHITECTURE.md) · [`SECURITY.md`](SECURITY.md) · [`DATABASE_SCHEMA.md`](DATABASE_SCHEMA.md) · [`DEPLOYMENT.md`](DEPLOYMENT.md) · [`TEST_REPORT.md`](TEST_REPORT.md) · [`ROADMAP.md`](ROADMAP.md) · [`CHANGELOG.md`](CHANGELOG.md) · [`BLOCKERS.md`](BLOCKERS.md)

## Licença

Uso interno do projeto. Todos os direitos reservados.
