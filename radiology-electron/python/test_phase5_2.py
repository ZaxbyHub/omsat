import numpy as np
import itertools
import types
import importlib

import inference_worker

# Helper to reset pool for isolation

def reset_pool():
    # Reinitialize pool to original state
    inference_worker._feature_buffer_pool = [np.zeros((1,256,128),dtype=np.float32) for _ in range(4)]
    # Mark each buffer with explicit attribute
    for buf in inference_worker._feature_buffer_pool:
        buf._from_pool = True


def test_pool_initial_size():
    reset_pool()
    assert len(inference_worker._feature_buffer_pool) == 4


def test_acquire_all_buffers():
    reset_pool()
    buffers = [inference_worker._acquire_feature_buffer() for _ in range(4)]
    assert len(inference_worker._feature_buffer_pool) == 0
    # all acquired buffers should be unique and in pool ids
    ids = [id(b) for b in buffers]
    assert len(set(ids)) == 4


def test_acquire_fifth_buffer_new():
    reset_pool()
    for _ in range(4):
        inference_worker._acquire_feature_buffer()
    buf5 = inference_worker._acquire_feature_buffer()
    assert buf5.shape == (1,256,128)
    # Newly created buffer should NOT have _from_pool marker
    assert not (hasattr(buf5, '_from_pool') and buf5._from_pool)


def test_release_returns_to_pool():
    reset_pool()
    buf = inference_worker._acquire_feature_buffer()
    inference_worker._release_feature_buffer(buf)
    assert len(inference_worker._feature_buffer_pool) == 4


def test_release_non_pool_not_returned():
    reset_pool()
    buf_new = np.zeros((1,256,128),dtype=np.float32)
    inference_worker._release_feature_buffer(buf_new)
    assert len(inference_worker._feature_buffer_pool) == 4


def test_extract_mel_features_output_buffer():
    # create dummy audio: 1s of silence at 16000Hz
    audio = np.zeros(16000,dtype=np.float32)
    out_buf = np.empty((1,100,128),dtype=np.float32)  # placeholder shape
    result = inference_worker.extract_mel_features(audio, output_buffer=out_buf)
    assert result is out_buf
    assert result.shape[2] == 128
    # ensure output buffer is not all zeros (silence -> zeros, but check shape)
    assert result.ndim == 3


def test_ctc_greedy_decode_empty():
    logits = np.array([],dtype=np.float32).reshape(0,10)
    text, conf = inference_worker.ctc_greedy_decode(logits)
    assert text == ""
    assert conf == 0.0


def test_ctc_greedy_decode_no_nonblank():
    # logits with all blanks (blank index 0)
    logits = np.array([[ -1, -2, -3],[-4,-5,-6]],dtype=np.float32)
    text, conf = inference_worker.ctc_greedy_decode(logits)
    assert text == ""
    assert conf == 0.0


def test_ctc_greedy_confidence_calculation():
    # logits where first token max prob 0.9
    logits = np.array([[2.0,0.1],[0.2,3.0]])
    text, conf = inference_worker.ctc_greedy_decode(logits)
    # max logits per frame: [2.0,3.0] -> probabilities approx exp/exp
    # probability close to 1 because dominated
    assert 0.8 <= conf <= 1.0


def test_ctc_greedy_handles_blanks():
    # simple sequence: blank, token1, blank, token2
    logits = np.array([[2.0,0.1],[0.1,2.0],[2.0,0.1],[0.1,2.0]])
    text, _ = inference_worker.ctc_greedy_decode(logits)
    # blank token index assumed 0; token indices 1
    assert text == "12"
