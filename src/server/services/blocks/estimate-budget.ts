/**
 * The over-budget flag an ESTIMATE carries when the submit it prices is certain to be
 * refused by the token's static budget gate (`insufficient buzz budget: …`).
 *
 * Without it an estimate showed a price the app offered to spend, and the submit then
 * refused the job outright, which reads as a broken app. With it the app (and the App
 * Assistant building it) can say so beside the price instead of offering Spend.
 *
 * `cost` is the number the SUBMIT compares, and `budget` the bound it compares it with,
 * computed by the caller exactly as its submit does. Over when the cost exceeds the
 * budget, or when there is no budget at all (a read-only or editor token, which the
 * submit refuses whatever the price). Additive: `{}` when the submit would pass the gate,
 * so every in-budget estimate reply is byte-identical to before.
 *
 * The CALLER decides whether a confirmable-quote path applies (a viewer-confirmed fixed
 * price can run a job above the budget): where it does, it does not ask.
 */
export function estimateBudgetFields(
  cost: number,
  budget: number
): { overBudget: true; budget: number } | Record<string, never> {
  return exceedsBuzzBudget(cost, budget) ? { overBudget: true, budget } : {};
}

/**
 * THE static budget predicate, shared by each submit gate and the estimate that predicts it
 * (`submitPassThroughStepWorkflow` / `estimatePassThroughStepWorkflow`,
 * `submitMultiStepWorkflow` / `estimateMultiStepWorkflow`), so the flag cannot disagree with
 * the refusal. A cost equal to the budget passes; no budget (0 or less) refuses any cost.
 */
export function exceedsBuzzBudget(cost: number, budget: number): boolean {
  return budget <= 0 || cost > budget;
}
