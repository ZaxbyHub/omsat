"""Identity-bound Windows worker cleanup for the real-model capture test."""
import ctypes
from ctypes import wintypes
import sys

QUERY = 0x1000
TERMINATE = 0x0001
SYNCHRONIZE = 0x00100000
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 258


def kernel():
    if sys.platform != "win32":
        raise RuntimeError("model capture cleanup requires Windows")
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k.OpenProcess.restype = wintypes.HANDLE
    k.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
    k.GetProcessTimes.restype = wintypes.BOOL
    k.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    k.WaitForSingleObject.restype = wintypes.DWORD
    k.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    k.TerminateProcess.restype = wintypes.BOOL
    k.CloseHandle.argtypes = [wintypes.HANDLE]
    k.CloseHandle.restype = wintypes.BOOL
    return k


def creation_ticks(k, handle):
    created, exited, kernel_time, user = (wintypes.FILETIME() for _ in range(4))
    if not k.GetProcessTimes(handle, ctypes.byref(created), ctypes.byref(exited), ctypes.byref(kernel_time), ctypes.byref(user)):
        raise ctypes.WinError(ctypes.get_last_error())
    return (created.dwHighDateTime << 32) | created.dwLowDateTime


def observe(pid):
    k = kernel()
    handle = k.OpenProcess(QUERY | SYNCHRONIZE, False, pid)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if k.WaitForSingleObject(handle, 0) != WAIT_TIMEOUT:
            raise RuntimeError("worker exited before identity was observed")
        return creation_ticks(k, handle)
    finally:
        k.CloseHandle(handle)


def cleanup(pid, expected, k=None, read_creation=creation_ticks):
    if k is None:
        k = kernel()
    handle = k.OpenProcess(QUERY | SYNCHRONIZE | TERMINATE, False, pid)
    if not handle:
        error = ctypes.get_last_error()
        if error == 87:  # No process exists with that PID.
            return False
        raise ctypes.WinError(error)
    try:
        if read_creation(k, handle) != expected:
            return False  # PID was reused; never signal the replacement.
        result = k.WaitForSingleObject(handle, 5000)
        if result == WAIT_OBJECT_0:
            return False
        if result != WAIT_TIMEOUT:
            raise ctypes.WinError(ctypes.get_last_error())
        if not k.TerminateProcess(handle, 1):
            error = ctypes.get_last_error()
            # It may have exited naturally between wait and termination.
            if k.WaitForSingleObject(handle, 0) != WAIT_OBJECT_0:
                raise ctypes.WinError(error)
            return False
        if k.WaitForSingleObject(handle, 5000) != WAIT_OBJECT_0:
            raise RuntimeError("worker termination could not be verified")
        return True
    finally:
        k.CloseHandle(handle)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise ValueError("expected worker PID and creation ticks")
    if cleanup(int(sys.argv[1]), int(sys.argv[2])):
        raise SystemExit("worker required forced termination")
