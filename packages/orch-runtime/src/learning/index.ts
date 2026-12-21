export { classify } from './classify.js';
export { correlate, isFixConfirmed } from './correlate.js';
export { deriveAnchor, extractMechanicalId, gateKindOf } from './mechanical.js';
export { redactDeep, redactString } from './redact.js';
export { renderReportMarkdown } from './render.js';
export { gitAncestryChecker, runShadowLearning, type RunShadowLearningOptions } from './shadow.js';
export { computeUtilitySignals } from './signals.js';
export {
  DEFAULT_LEARNING_THRESHOLDS,
  resolveLearningThresholds,
  type AncestryChecker,
  type LearningThresholds,
  type ReportFinding,
  type ShadowReport,
  type UtilitySignal,
} from './types.js';
