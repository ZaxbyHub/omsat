"""Deterministic Windows process-handle cleanup checks; no processes are spawned."""

import closeout_model_cleanup as cleanup


class FakeKernel:
    def __init__(self, waits=()):
        self.waits = iter(waits)
        self.terminated = []
        self.closed = []

    def OpenProcess(self, access, inherit, pid):
        return 123

    def WaitForSingleObject(self, handle, timeout):
        return next(self.waits)

    def TerminateProcess(self, handle, code):
        self.terminated.append((handle, code))
        return True

    def CloseHandle(self, handle):
        self.closed.append(handle)
        return True


def test_reused_pid_is_never_signalled():
    api = FakeKernel([cleanup.WAIT_TIMEOUT, cleanup.WAIT_OBJECT_0])
    assert cleanup.cleanup(42, 100, api, lambda _api, _handle: 101) is False
    assert api.terminated == []
    assert api.closed == [123]


def test_survivor_is_terminated_on_same_handle_and_reported():
    api = FakeKernel([cleanup.WAIT_TIMEOUT, cleanup.WAIT_OBJECT_0])
    assert cleanup.cleanup(42, 100, api, lambda _api, _handle: 100) is True
    assert api.terminated == [(123, 1)]
    assert api.closed == [123]


def test_graceful_exit_does_not_signal():
    api = FakeKernel([cleanup.WAIT_OBJECT_0])
    assert cleanup.cleanup(42, 100, api, lambda _api, _handle: 100) is False
    assert api.terminated == []
    assert api.closed == [123]
