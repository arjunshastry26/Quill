import type { GateAnswers, GateThresholds } from "./types";

export interface GateDecision {
  pass: boolean;
  reason: string;
}

/**
 * Applies the Auto-Scan pass condition. Thresholds are compared with the raw calibrated
 * probabilities; the rescaled `confidence` field is deliberately ignored.
 */
export function evaluateGate(answers: GateAnswers, thresholds: GateThresholds): GateDecision {
  const { has_visuals: visuals, action, richness } = answers;
  if (visuals.noul < thresholds.prismNoulMin) {
    return {
      pass: false,
      reason: `Prism probability ${visuals.noul.toFixed(2)} < ${thresholds.prismNoulMin.toFixed(2)}`,
    };
  }
  if (action.choice === "ignore") {
    return { pass: false, reason: "Prism judged there is not enough visual description here" };
  }
  const probability = action.probabilities[action.choice] ?? 0;
  if (probability < thresholds.prismChoiceMin) {
    return {
      pass: false,
      reason: `Prism action probability ${probability.toFixed(2)} < ${thresholds.prismChoiceMin.toFixed(2)}`,
    };
  }
  if (richness.score < thresholds.prismRichnessMin) {
    return {
      pass: false,
      reason: `Visual richness ${richness.score.toFixed(2)} < ${thresholds.prismRichnessMin.toFixed(2)}`,
    };
  }
  return { pass: true, reason: "Passed" };
}
