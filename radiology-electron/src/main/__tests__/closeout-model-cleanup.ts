/** Run all cleanup stages, preserving the capture failure and every cleanup failure. */
export async function cleanupModelCapture(
  stages: { close: () => Promise<void>; verifyWorker: () => Promise<void>; removeProfile: () => void },
  primary: unknown[] = [],
): Promise<void> {
  const errors: unknown[] = [...primary];
  for (const stage of [stages.close, stages.verifyWorker, stages.removeProfile]) {
    try { await stage(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Model capture or cleanup failed');
}
