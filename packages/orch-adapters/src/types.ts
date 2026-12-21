import type { Provider } from '@memorybox/contracts';
import type {
  CheckerExecutor,
  CheckerInvocationContext,
  CheckerInvocationResult,
  CheckerOutcomeKind,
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

export interface CheckerAdapter extends CheckerExecutor {
  readonly name: string;
  readonly provider: Provider;
  readonly billingMode: BillingMode;
  review(ctx: CheckerInvocationContext): Promise<CheckerInvocationResult>;
}

export type {
  CheckerInvocationContext,
  CheckerInvocationResult,
  CheckerOutcomeKind,
  MakerInvocationContext,
  MakerInvocationResult,
  MakerOutcomeKind,
};
