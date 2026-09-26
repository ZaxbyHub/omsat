import type { IpcFailure, IpcResult } from '../../../preload/electronAPI';

/**
 * Type guard for the IPC error envelope (issue #18, F-057).
 *
 * Main-process handlers resolve failures as payloads — never rejections — so
 * a renderer `catch` cannot observe an IPC failure. Every consumer of an
 * `IpcResult<T>`-typed call MUST pass the resolved value through this guard
 * before trusting it.
 */
export function isIpcFailure<T>(result: IpcResult<T>): result is IpcFailure {
  return (
    result !== null &&
    typeof result === 'object' &&
    'error' in result &&
    typeof (result as IpcFailure).error === 'string'
  );
}
