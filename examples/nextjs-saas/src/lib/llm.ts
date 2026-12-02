/** Stand-in for a paid model call (think ~$0.01 each) so the demo can show cost avoided. */
export const COST_PER_CALL_USD = 0.01;

export function fakeCompletion(prompt: string): { answer: string; costUsd: number } {
  return { answer: `(pretend LLM) You asked: ${prompt.slice(0, 80)}`, costUsd: COST_PER_CALL_USD };
}
