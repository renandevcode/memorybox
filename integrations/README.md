# Memory Box — Integrações de Captura Rápida (<= 2s)

Scripts e receitas leves para capturar notas pessoais ou propostas ao time sem abrir editor nem depender de LLM.

## 1. CLI (Terminal)

```bash
# Nota pessoal (nasce active no cofre ~/.memorybox/personal/)
mb note "Não usar DATE_TRUNC sem AT TIME ZONE em relatórios"

# Proposta ao time (nasce sempre proposed em quarentena)
mb note --team -t gotcha --path packages/db/src/query.ts "Cursor precisa de índice composto"

# Via stdin (seguro para textos multilinhas ou com caracteres especiais)
printf '%s' "Decisão: manter pool max <= 10" | mb note --scope org -t decision
```

## 2. Desktop — Raycast (`integrations/raycast/memorybox-note.sh`)

1. Abra o **Raycast → Extensions → Script Commands → Add Directories** e adicione `integrations/raycast`.
2. Associe um atalho global (ex.: `⌥⌘M`) ao comando **Quick Note to Memory Box**.
3. Argumentos:
   - `arg1`: texto da nota (obrigatório)
   - `arg2`: `personal` (default), `team` ou `org`
   - `arg3`: `observation` (default), `gotcha`, `decision`, `constraint` ou `proposal`
4. Opcional: defina `MB_BIN` se `mb` estiver fora do `PATH` padrão e `MEMORYBOX_PROJECT` se usar `team` fora de um repositório Git.

## 3. Desktop — Alfred (`integrations/alfred/memorybox-note.sh`)

1. Crie um **Workflow** com um **Keyword** (ex.: `mb`) ou **Hotkey** ligado a uma ação **Run Script**:
   - Language: `/bin/bash`
   - Input: **with input as argv**
   - Script: `"/caminho/para/integrations/alfred/memorybox-note.sh" "$1"`
2. Ligue a saída a um **Post Notification** para ver a confirmação em 1 linha.
3. Prefixos rápidos opcionais:
   - `mb <texto>` → cofre pessoal (`observation`)
   - `mb team: <texto>` → proposta de projeto (`proposed`)
   - `mb team gotcha: <texto>` → `gotcha` em quarentena
   - `mb org decision: <texto>` → decisão de org em quarentena

## 4. Mobile — Apple Shortcuts & PWA Share Sheet

- **Apple Shortcuts (Botão de Ação / iOS Share Sheet):** siga [mobile/apple-shortcuts.md](./mobile/apple-shortcuts.md).
- **PWA Share Sheet (Android / Chrome / Edge):** hospede os arquivos estáticos em `integrations/mobile/pwa/` em uma origem HTTPS e adicione essa origem exata em `SYNC_HUB_CORS_ORIGINS` no `packages/sync-hub`.
