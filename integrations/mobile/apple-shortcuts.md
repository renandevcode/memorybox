# Captura Rápida no iPhone — Apple Shortcuts (Botão de Ação & Share Sheet)

Este guia configura um atalho nativo do iOS para enviar notas diretamente para o **Sync Hub** (`POST /v1/capture/note`) em 2 segundos.

> **Segurança:** toda captura mobile autentica via `Authorization: Bearer <session_token>`, passa pelo **scanner de segredos** server-side (`422 SECRET_DETECTED`) e nasce **sempre em quarentena** (`lifecycle: "proposed"`) até aprovação humana (`mb review --team`). O cofre pessoal (`personal`) permanece estritamente local no computador (Invariant 3).

## Pré-requisitos

1. URL HTTPS do seu Sync Hub (ex.: `https://hub.suaempresa.com`).
2. Bearer session token válido do seu tenant (com permissão `member`, `admin` ou `owner`; `viewer` e membros revogados são bloqueados com `403`).
3. Opcional: `project_id` se quiser direcionar a proposta para um projeto específico (se omitido, o Hub usa `scope: "org"` por padrão).

## Passo a Passo (Atalho "Memory Box Note")

Abra o app **Atalhos (Shortcuts)** no iPhone e crie um novo atalho com 5 ações:

1. **Receive Input (opcional para Share Sheet):**
   - Em _Detalhes do Atalho_ → habilite **Mostrar na Folha de Compartilhamento** (aceitando _Texto_ e _URLs_).
2. **If `Shortcut Input` does not have any value:**
   - **Ask for Input**: Prompt = `Nota para o Memory Box` (Tipo: _Texto_).
   - **Set Variable** `NoteText` = `Provided Input`.
   - **Otherwise:**
     - **Set Variable** `NoteText` = `Shortcut Input`.
   - **End If**
3. **Get Contents of URL:**
   - **URL:** `https://hub.suaempresa.com/v1/capture/note`
   - **Method:** `POST`
   - **Headers:**
     - `Authorization`: `Bearer <SEU_TOKEN_AQUI>`
     - `Content-Type`: `application/json`
   - **Request Body:** `JSON`
     - `text` (Text): `NoteText`
     - `source` (Text): `apple-shortcuts`
     - `epistemic_type` (Text): `observation` _(ou `gotcha`, `decision`, `constraint`, `proposal`)_
     - _(Opcional)_ `project_id` (Text): `<seu-project-id>` _(quando informado, o Hub usa `scope: "project"` automaticamente)_
4. **Get Dictionary Value** para chave `id` e `lifecycle` do resultado.
5. **Show Notification:**
   - Título: `Memory Box`
   - Corpo: `Proposta criada (proposed): <id>`

## Associar ao Botão de Ação (iPhone 15 Pro / 16+)

1. Abra **Ajustes → Botão de Ação → Atalho**.
2. Selecione **Memory Box Note**.
3. Pressione o Botão de Ação, dite ou digite a nota e confirme — ela aparecerá no próximo `mb review --team` e `mb sync`.

## Teste Rápido via `curl`

```bash
curl -sS -X POST "https://hub.suaempresa.com/v1/capture/note" \
  -H "Authorization: Bearer ${MEMORYBOX_HUB_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "text": "Validar índice composto antes da migração do billing",
    "epistemic_type": "gotcha",
    "source": "apple-shortcuts"
  }'
```
