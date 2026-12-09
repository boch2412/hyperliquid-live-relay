// Research summaries only. Raw arithmetic is retained for audit; evidence
// status never treats a tiny sample, an unknown outcome or censoring as proof.
const LABELS = new Set(["TARGET_FIRST", "STOP_FIRST", "TIMEOUT", "AMBIGUOUS"]);
const EXCURSIONS = ["mfeAtr", "maeAtr", "mfePct", "maePct"];
const finite = value => typeof value === "number" && Number.isFinite(value);
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const unique = values => [...new Set(values)];

function measured(outcome) {
  return outcome?.status === "READY" && LABELS.has(outcome.label) &&
    EXCURSIONS.every(key => finite(outcome[key]) && outcome[key] >= 0) &&
    (outcome.label === "TIMEOUT" ? outcome.firstBarrierTime === null : timestamp(outcome.firstBarrierTime));
}

function rate(numerator, denominator, minimumSamples, qualityReasons, durationReasons) {
  const reasons = unique([
    ...(denominator === 0 ? ["no_evaluable_denominator"] : []),
    ...(denominator < minimumSamples ? ["insufficient_samples"] : []),
    ...qualityReasons, ...durationReasons,
  ]);
  const descriptiveValue = denominator ? numerator / denominator : null;
  return { status: reasons.length ? "UNKNOWN" : "EVALUABLE",
    value: reasons.length ? null : descriptiveValue, descriptiveValue,
    numerator, denominator, minimumSamples, reason: reasons[0] ?? null, reasons };
}

function distribution(values, minimumSamples, qualityReasons, durationReasons) {
  const clean = values.filter(finite).sort((a, b) => a - b);
  const reasons = unique([
    ...(clean.length === 0 ? ["no_measured_samples"] : []),
    ...(clean.length < minimumSamples ? ["insufficient_samples"] : []),
    ...qualityReasons, ...durationReasons,
  ]);
  const quantile = q => {
    if (!clean.length) return null;
    const position = (clean.length - 1) * q;
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    return clean[lower] + (clean[upper] - clean[lower]) * (position - lower);
  };
  return { count: clean.length,
    // These are descriptive sample statistics even when evidence is UNKNOWN.
    mean: clean.length ? clean.reduce((mean, item, i) => mean + (item - mean) / (i + 1), 0) : null,
    median: quantile(0.5), p90: quantile(0.9),
    evidenceStatus: reasons.length ? "UNKNOWN" : "EVALUABLE", reasons,
    interpretation: "descriptive_complete_horizon_sample_statistics" };
}

function summarizeRows(opportunities, context) {
  const { methodId, horizon, minimumSamples, durationReasons } = context;
  const rows = opportunities.map(opportunity => {
    const method = opportunity?.methods?.[methodId];
    const signal = method?.signal ?? null;
    const signalValid = signal != null && timestamp(signal.asOf) &&
      timestamp(opportunity?.asOf) && signal.asOf >= opportunity.asOf &&
      timestamp(opportunity?.detectionEndTime) && signal.asOf < opportunity.detectionEndTime;
    const outcome = signal?.outcomes?.[horizon];
    const reference = opportunity?.referenceOutcomes?.[horizon];
    const observationValid = method != null && Object.hasOwn(method, "signal") &&
      (method.firstUnknownTime == null || timestamp(method.firstUnknownTime));
    const referenceValid = measured(reference) && timestamp(opportunity?.asOf) &&
      timestamp(opportunity?.detectionEndTime) && opportunity.detectionEndTime > opportunity.asOf &&
      (reference.label === "TIMEOUT" || reference.firstBarrierTime >= opportunity.asOf);
    return { opportunity, method, signal, signalValid, outcome, reference, referenceValid,
      observationValid, outcomeValid: signalValid && measured(outcome) &&
        (outcome.label === "TIMEOUT" || outcome.firstBarrierTime >= signal.asOf) };
  });
  const signalRows = rows.filter(row => row.signal != null);
  const known = signalRows.filter(row => row.outcomeValid);
  const count = label => known.filter(row => row.outcome.label === label).length;
  const targetFirst = count("TARGET_FIRST");
  const stopFirst = count("STOP_FIRST");
  const timeout = count("TIMEOUT");
  const ambiguous = count("AMBIGUOUS");
  const unknown = signalRows.length - known.length;
  const resolvedSignals = targetFirst + stopFirst;
  const invalidMethodObservations = rows.filter(row => !row.observationValid).length;
  const invalidSignals = signalRows.filter(row => !row.signalValid).length;
  const unknownReferenceOutcomes = rows.filter(row => !row.referenceValid).length;
  const ambiguousReferenceOutcomes = rows.filter(row => row.referenceValid && row.reference.label === "AMBIGUOUS").length;
  const successful = rows.filter(row => row.referenceValid && row.reference.label === "TARGET_FIRST");
  const capture = row => row.signalValid && row.signal.asOf <= row.reference.firstBarrierTime;
  const censored = row => !capture(row) && row.reference.firstBarrierTime >= row.opportunity.detectionEndTime;
  const uncertainBeforeTarget = row => !capture(row) && (!row.observationValid ||
    (row.signal != null && !row.signalValid) ||
    (timestamp(row.method?.firstUnknownTime) && row.method.firstUnknownTime <= row.reference.firstBarrierTime));
  const unresolved = row => censored(row) || uncertainBeforeTarget(row);
  const capturedSuccessfulOpportunities = successful.filter(capture).length;
  const unknownSuccessfulOpportunities = successful.filter(unresolved).length;
  const evaluatedSuccessfulOpportunities = successful.length - unknownSuccessfulOpportunities;
  const missedOpportunities = successful.filter(row => !capture(row) && !unresolved(row)).length;
  const censoredSuccessfulOpportunities = successful.filter(censored).length;
  const unknownBeforeTargetOpportunities = successful.filter(uncertainBeforeTarget).length;
  const lateDetectedSuccessfulOpportunities = successful.filter(row => row.signalValid && !capture(row)).length;
  const outcomeQuality = [
    ...(unknown ? ["unknown_signal_outcomes"] : []),
    ...(invalidSignals ? ["invalid_signal_time"] : []),
  ];
  const falseSignalQuality = [...outcomeQuality,
    ...(ambiguous ? ["ambiguous_first_barrier_outcomes"] : [])];
  const missedQuality = [
    ...(unknownReferenceOutcomes ? ["unknown_reference_outcomes"] : []),
    ...(ambiguousReferenceOutcomes ? ["ambiguous_reference_outcomes"] : []),
    ...(unknownSuccessfulOpportunities ? ["unknown_or_censored_successful_opportunities"] : []),
    ...(invalidMethodObservations ? ["invalid_method_observations"] : []),
  ];
  const falseSignalRate = rate(stopFirst, resolvedSignals, minimumSamples, falseSignalQuality, durationReasons);
  const missedOpportunityRate = rate(missedOpportunities, evaluatedSuccessfulOpportunities,
    minimumSamples, missedQuality, durationReasons);
  const excursions = Object.fromEntries(EXCURSIONS.map(key => [key,
    distribution(known.map(row => row.outcome[key]), minimumSamples, outcomeQuality, durationReasons)]));
  const reasons = unique([
    ...falseSignalRate.reasons.map(reason => `false_signal_rate:${reason}`),
    ...missedOpportunityRate.reasons.map(reason => `missed_opportunity_rate:${reason}`),
    ...excursions.mfeAtr.reasons.map(reason => `excursions:${reason}`),
  ]);
  return {
    methodId, horizon, opportunityCount: opportunities.length,
    signalCount: signalRows.length, measuredSignals: known.length, resolvedSignals,
    targetFirst, stopFirst, timeout, ambiguous, unknown, invalidSignals,
    invalidMethodObservations, unknownReferenceOutcomes, ambiguousReferenceOutcomes,
    successfulOpportunities: successful.length, evaluatedSuccessfulOpportunities,
    capturedSuccessfulOpportunities, missedOpportunities, unknownSuccessfulOpportunities,
    lateDetectedSuccessfulOpportunities, censoredSuccessfulOpportunities, unknownBeforeTargetOpportunities,
    falseSignalRate, missedOpportunityRate, ...excursions,
    byDirection: Object.fromEntries(["LONG", "SHORT"].map(direction => [direction,
      signalRows.filter(row => row.opportunity.direction === direction).length])),
    evidenceStatus: reasons.length ? "UNKNOWN" : "EVALUABLE", reasons,
    limitation: "Descriptive evidence minima are not a significance test, independent holdout proof or trading approval.",
  };
}

/** Common opportunities and subsequent signal returns are supplied separately.
 * This function does no detection, tuning, candle access or network access. */
export function summarizeMethod({ opportunities, methodId, horizon, minimumSamples = 30,
  holdoutDays = null, minHoldoutDays = 14 } = {}) {
  if (!Array.isArray(opportunities) || typeof methodId !== "string" || !methodId.trim() ||
      !["1h", "4h"].includes(horizon) || !Number.isInteger(minimumSamples) || minimumSamples <= 0 ||
      !finite(minHoldoutDays) || minHoldoutDays < 0 ||
      (holdoutDays !== null && (!finite(holdoutDays) || holdoutDays < 0))) {
    throw new TypeError("invalid_sequential_summary_options");
  }
  const durationReasons = holdoutDays !== null && holdoutDays < minHoldoutDays
    ? ["holdout_shorter_than_minimum_days"] : [];
  const context = { methodId, horizon, minimumSamples, durationReasons };
  const summary = summarizeRows(opportunities, context);
  const coins = [...new Set(opportunities.map(row => typeof row?.coin === "string" ? row.coin : "UNKNOWN"))].sort();
  return { ...summary, minimumSamples, holdoutDays, minHoldoutDays,
    byCoin: Object.fromEntries(coins.map(coin => [coin,
      summarizeRows(opportunities.filter(row => (typeof row?.coin === "string" ? row.coin : "UNKNOWN") === coin), context)])) };
}
