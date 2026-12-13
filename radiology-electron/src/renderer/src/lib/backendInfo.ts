import type { BackendInfo } from '../../../preload/electronAPI';
import { isIpcFailure } from './ipcResult';

// Requests are shared by App and Settings. Every lifecycle change invalidates
// older promises before they can restore a replaced worker's state.
let requestSequence = 0;

export class BackendInfoIpcError extends Error {}

export function invalidateBackendInfo(setBackendInfo: (info: null) => void): void {
  requestSequence += 1;
  setBackendInfo(null);
}

export async function fetchCurrentBackendInfo(): Promise<BackendInfo | null> {
  const sequence = ++requestSequence;
  try {
    const info = await window.electronAPI.getBackendInfo();
    if (sequence !== requestSequence) return null;
    if (isIpcFailure(info)) throw new BackendInfoIpcError(info.message || info.error);
    return info;
  } catch (error) {
    if (sequence !== requestSequence) return null;
    throw error;
  }
}
