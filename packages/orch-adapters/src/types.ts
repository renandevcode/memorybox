import type { Provider } from '@memorybox/contracts';
import type {
  MakerExecutor,
  MakerInvocationContext,
  MakerInvocationResult,
  MakerOutcomeKind,
} from '@memorybox/orch-runtime';

export type BillingMode = 'subscription' | 'api_key' | 'local';

export type CliProviderName = 'claude' | 'codex' | 'agy';

export type CliErrorKind =
  | 'AUTH_ERROR'
  | 'INVALID_FLAG'
  | 'QUOTA_EXHAUSTED'
  | 'EMPTY_OUTPUT_ON_ZERO_EXIT'
  | 'INVALID_JSON_OUTPUT'
  | 'CLI_ERROR';

export interface MakerAdapter extends MakerExecutor {
  readonly name: string;
  readonly provider: Provider;
  readonly billingMode: BillingMode;
  execute(ctx: MakerInvocationContext): Promise<MakerInvocationResult>;
}

export type { MakerInvocationContext, MakerInvocationResult, MakerOutcomeKind };
