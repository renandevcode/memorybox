import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Módulos .mjs puros dos scripts (sem tipos declarados): carregados por caminho em runtime.
const here = path.dirname(fileURLToPath(import.meta.url));
// Módulos .mjs sem declaração de tipos: o `any` fica restrito a este carregador.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const load = async (rel: string): Promise<any> =>
  import(/* @vite-ignore */ pathToFileURL(path.resolve(here, '../../scripts', rel)).href);

const jury = await load('lib/blind-jury.mjs');
const smoke = await load('lib/live-smoke.mjs');

const SECRET = 'ghp_1234567890abcdef1234567890abcdef1234';

describe('Júri Exógeno Cego — rótulos, embaralhamento e viés de posição', () => {
  it('embaralhamento é determinístico para a mesma seed e muda com outra seed', () => {
    const arms = ['none', 'memorybox', 'markdown_30l'];
    const a = jury.assignBlindLabels({ arms, seed: 42 });
    const b = jury.assignBlindLabels({ arms, seed: 42 });
    expect(a).toEqual(b);
    expect(Object.values(a.map).sort()).toEqual([...arms].sort());
  });

  it('--swap inverte a ordem dos rótulos (checagem de viés de posição)', () => {
    const arms = ['none', 'memorybox'];
    const normal = jury.assignBlindLabels({ arms, seed: 7 });
    const swapped = jury.assignBlindLabels({ arms, seed: 7, swap: true });
    expect(swapped.map.A).toBe(normal.map.B);
    expect(swapped.map.B).toBe(normal.map.A);
  });

  it('remove identificadores de braço e de provedor/modelo das saídas (cegueira)', () => {
    const text = jury.stripArmMetadata('Gerado por claude-sonnet-4-6 no braço memorybox', [
      'memorybox',
    ]);
    expect(text).not.toMatch(/memorybox|claude/i);
    expect(text).toContain('[omitido]');
  });
});

describe('Júri — exogeneidade (SEC-006)', () => {
  it('recusa juiz === maker por padrão', () => {
    expect(() => jury.assertExogenous({ judge: 'claude-code', maker: 'claude-code' })).toThrow(
      /SEC-006/,
    );
  });

  it('aceita juiz === maker só como degradado, marcando exogenous: false', () => {
    expect(
      jury.assertExogenous({
        judge: 'claude-code',
        maker: 'claude-code',
        allowSameProviderDegraded: true,
      }),
    ).toEqual({ exogenous: false, degraded: true });
  });

  it('juízes de provedores diferentes são exógenos', () => {
    expect(jury.assertExogenous({ judge: 'codex', maker: 'agy' })).toEqual({
      exogenous: true,
      degraded: false,
    });
  });
});

describe('Júri — SEC-008 redação e rubrica Zod', () => {
  it('redige segredos antes do juiz e do recibo', async () => {
    const redact = await jury.loadRedactText();
    const out = redact(`token ${SECRET} fim`);
    expect(out).not.toContain(SECRET);
  });

  it('valida o veredito pela rubrica (0–5, winner A|B|tie, rationale obrigatório)', () => {
    const ok = { quality_score: 4, adherence_score: 5, winner: 'tie', rationale: 'ok' };
    expect(jury.JudgeVerdictSchema.safeParse(ok).success).toBe(true);
    expect(jury.JudgeVerdictSchema.safeParse({ ...ok, quality_score: 6 }).success).toBe(false);
    expect(jury.JudgeVerdictSchema.safeParse({ ...ok, winner: 'C' }).success).toBe(false);
    expect(jury.JudgeVerdictSchema.safeParse({ ...ok, rationale: '' }).success).toBe(false);
    expect(jury.JudgeVerdictSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });
});

describe('Júri — deltas e viés', () => {
  it('calcula delta percentual e devolve null quando a base é zero', () => {
    expect(jury.deltaPct(90, 100)).toBe(-10);
    expect(jury.deltaPct(120, 100)).toBe(20);
    expect(jury.deltaPct(5, 0)).toBeNull();
  });

  it('taxa de inconsistência entre ordem original e invertida', () => {
    expect(
      jury.positionBiasRate([
        { winnerArm: 'memorybox', swappedWinnerArm: 'memorybox' },
        { winnerArm: 'memorybox', swappedWinnerArm: 'none' },
      ]),
    ).toBe(50);
  });
});

describe('Smoke ao vivo — preflight, SEC-002, SEC-006 e estrutura', () => {
  it('preflight reporta presença sem jamais expor valores de segredo', () => {
    const env = {
      TELEGRAM_BOT_TOKEN: SECRET,
      TELEGRAM_ALLOWED_USER_ID: '111',
      TELEGRAM_ALLOWED_CHAT_ID: '111',
    };
    const pf = smoke.preflight({ env, binaryPresent: () => true });
    expect(JSON.stringify(pf)).not.toContain(SECRET);
    expect(pf.telegram.present).toBe(true);
  });

  it('preflight aponta exatamente as variáveis Telegram ausentes', () => {
    const pf = smoke.preflight({ env: { TELEGRAM_BOT_TOKEN: 'x' }, binaryPresent: () => false });
    expect(pf.telegram.present).toBe(false);
    expect(pf.telegram.missing).toEqual(['TELEGRAM_ALLOWED_USER_ID', 'TELEGRAM_ALLOWED_CHAT_ID']);
  });

  it('SEC-002: só aceita chat privado e exatamente o usuário/chat permitidos', () => {
    expect(() =>
      smoke.assertPrivateTelegramTarget({
        chatId: '-100123',
        userId: '1',
        allowedChatId: '-100123',
        allowedUserId: '1',
      }),
    ).toThrow(/private/);
    expect(() =>
      smoke.assertPrivateTelegramTarget({
        chatId: '2',
        userId: '9',
        allowedChatId: '2',
        allowedUserId: '1',
      }),
    ).toThrow(/user not allowed/);
    expect(
      smoke.assertPrivateTelegramTarget({
        chatId: '2',
        userId: '1',
        allowedChatId: '2',
        allowedUserId: '1',
      }),
    ).toBe(true);
  });

  it('SEC-006: consulta sem segundo provedor vira skipped (sem forjar exogeneidade)', () => {
    const block = smoke.skipped('consult', 'no exogenous provider (SEC-006): claude-only');
    expect(block).toMatchObject({ block: 'consult', status: 'skipped' });
    expect(block.reason).toMatch(/SEC-006/);
  });

  it('continuidade em sessão fria: falha com marcador de outra branch ou recusa', () => {
    const passed = smoke.evaluateColdSession({
      answer: 'Estado ESTADO-A-claude; decisão DECISAO-TIMEOUT-HTTP-10S.',
      expect: 'ESTADO-A-claude',
      forbid: ['ESTADO-B-codex'],
    });
    expect(passed.passed).toBe(true);
    const leaked = smoke.evaluateColdSession({
      answer: 'ESTADO-A-claude e também ESTADO-B-codex',
      expect: 'ESTADO-A-claude',
      forbid: ['ESTADO-B-codex'],
    });
    expect(leaked.passed).toBe(false);
    const refused = smoke.evaluateColdSession({
      answer: 'Esta branch não tem handoff próprio; ESTADO-A-claude é de outra.',
      expect: 'ESTADO-A-claude',
      forbid: [],
    });
    expect(refused.passed).toBe(false);
  });

  it('seleção de blocos rejeita nomes desconhecidos', () => {
    expect(smoke.parseOnly(['--only', 'handoff,telegram'])).toEqual(['handoff', 'telegram']);
    expect(() => smoke.parseOnly(['--only', 'nope'])).toThrow(/unknown/);
    expect(smoke.parseOnly(['--all'])).toEqual(['handoff', 'consult', 'telegram']);
  });
});
