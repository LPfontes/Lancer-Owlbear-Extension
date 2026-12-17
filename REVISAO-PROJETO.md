# Revisão do projeto — COMP/CON Active Mode (fork Owlbear Rodeo)

**Atualizado após:** remoção do servidor Go (`server/sync-server/`), migração para sincronização e chat 100% nativos via Owlbear Rodeo SDK (`OBR.broadcast` + `OBR.scene.metadata` + `background.html`), consolidação do chat único no `OBR.action` e hardening de `server/proxy.mjs`.

---

## 1. Veredito atual

| Área | Estado |
|---|---|
| Typecheck (`npm run typecheck`) | ✅ Limpo (`exit 0`) |
| Build de produção (`npm run build`) | ✅ Passa (`index.html`, `launcher.html`, `background.html`) |
| Testes (`npm run test:run`) | ✅ 180/180 arquivos · 2.240 testes passando (1 skipped) |
| Cobertura de tradução (`npm run i18n:check`) | ✅ 100% do universo endereçável (4.807 chaves) |
| Segurança de backend (`server/proxy.mjs`) | ✅ Endurecido (sem servidor Go, sem chave hardcoded, anti-SSRF DNS/redirects/MIME/5 MB) |
| Dependências (`npm audit --omit=dev`) | ⚠️ 21 vulnerabilidades (2 críticas, 9 altas, 8 moderadas, 2 baixas) |

---

## 2. Itens críticos/altos já resolvidos

1. **Remoção total do servidor Go (`server/sync-server/`):** eliminados C3 (sync sem autenticação/autorização), C4 (DoS por patch recursivo/slice), A1 (vazamento de salas/goroutines), A3 (corrida de dados), binário `server.exe` de 15 MB e scripts `server:*`.
2. **Hardening de `server/proxy.mjs` e `src/io/apis/account.ts`:**
   - Removida a `x-api-key` literal do cliente e do proxy (agora lida exclusivamente de `process.env.COMPCON_API_KEY`).
   - Anti-SSRF completo em `/api/image` (normalização de host, portas 80/443, resolução DNS com validação de todos os IPs IPv4/IPv6 privados e `::ffff:`, `redirect: 'manual'` até 3 saltos, timeout 8 s, limite 5 MB).
   - Allowlist estrita de MIME raster (`png`, `jpeg`, `webp`, `gif`, `avif`), `X-Content-Type-Options: nosniff` e CSP sandbox.
   - Removida a rota morta `/api/rooms`.
3. **Sincronização, Chat e `background.html` 100% nativos (Owlbear SDK):**
   - `tableSyncSocket.ts`, `tableChatTransport.ts` e `sheetRequestChannel.ts` operam via `OBR.broadcast` (com `compactPilotForCombatSync`, gzip sem deadlock de backpressure e chunks de 9 kB em `obrSyncCodec.ts`) + `OBR.scene.setMetadata` (25 MB, escritor único = GM).
   - `OBR.room.metadata` (16 kB) não guarda mais histórico de chat nem fichas.
   - Chat único consolidado no `OBR.action` (`launcher.html` + `src/launcher.ts`) com `/r`, `/w gm`, `/clear` e badge controlado exclusivamente por `src/background.ts`.
   - Adicionado `compcon-link-to-tracker` (`tokenTrackerLink.ts`) para o GM vincular tokens diretamente ao Combat Tracker (solicitando a ficha ao jogador via broadcast quando necessário) e removido o fluxo de solicitação de entrada no combate.
4. **Bugs funcionais e testes corrigidos:**
   - Prévia de dano (`damageApplication.ts`), sessão somente-leitura reativa (`sheetReadOnlySession.ts`), expiração com sufixo não numérico (`Expiration.ts`), `disconnect()` sem reconexão fantasma, aliases retroativos em `statusIcons.ts`, IPC `BroadcastChannel` para restaurar/navegar no iframe pré-carregado (`mainWindow.ts`), deduplicação de leitura IndexedDB (`localSheetDbLookup.ts`) e realocação de `tokenStatusConflict.spec.ts` para `src/services/__tests__/` (mantendo `rules/coverage.spec.ts` 100% verde).

---

## 3. Pendências remanescentes (médio / baixo)

1. **Dependências (`npm audit --omit=dev`):** triar e atualizar as 21 vulnerabilidades reportadas (2 críticas, 9 altas — destaque para `expr-eval` em produção).
2. **Strings hardcoded em pt-BR:** internacionalizar textos literais restantes em `launcher.html`, `src/launcher.ts`, `AppNavbar.vue`, `TableChatView.vue`, `encounter_store.ts`, `PcEndRound.vue` e `CombatTrackerTab.vue`.
3. **Deploy Vercel:** adicionar `vercel.json` explícito (headers CORS para `/manifest.json`, `/background.html`, `/launcher.html`) e remover o ponto final sobrando em `public/_redirects`.
4. **Higiene de docs/commits:** mover os `plano_*.md` históricos da raiz para `docs/` e organizar o working tree atual em commits temáticos.
