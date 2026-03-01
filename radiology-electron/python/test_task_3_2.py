import numpy as np
import scipy.signal as _sps
import pytest

# Copy of the functions from inference_worker.py for testing
_mel_filter_bank = None

def _build_mel_filter_bank(sr=16000, n_fft=512, n_mels=128, fmin=0.0, fmax=8000.0):
    def _hz_to_mel(f): return 2595.0 * np.log10(1.0 + f / 700.0)
    def _mel_to_hz(m): return 700.0 * (10.0 ** (m / 2595.0) - 1.0)
    mel_min = _hz_to_mel(fmin)
    mel_max = _hz_to_mel(fmax)
    mel_points = np.linspace(mel_min, mel_max, n_mels + 2)
    hz_points = np.array([_mel_to_hz(m) for m in mel_points])
    bin_points = np.floor((n_fft + 1) * hz_points / sr).astype(int)
    n_freqs = n_fft // 2 + 1
    fb = np.zeros((n_mels, n_freqs), dtype=np.float32)
    for m in range(1, n_mels + 1):
        f_m_minus = bin_points[m - 1]
        f_m = bin_points[m]
        f_m_plus = bin_points[m + 1]
        for k in range(f_m_minus, f_m):
            if f_m != f_m_minus:
                fb[m - 1, k] = (k - f_m_minus) / (f_m - f_m_minus)
        for k in range(f_m, f_m_plus):
            if f_m_plus != f_m:
                fb[m - 1, k] = (f_m_plus - k) / (f_m_plus - f_m)
    return fb

def extract_mel_features(audio):
    global _mel_filter_bank
    if _mel_filter_bank is None:
        _mel_filter_bank = _build_mel_filter_bank()
    # Adjust parameters to handle short audio
    nperseg = min(400, len(audio))
    noverlap = min(240, nperseg - 1) if nperseg > 1 else 0
    _, _, Z = _sps.stft(audio, fs=16000, nperseg=nperseg, noverlap=noverlap, nfft=512, boundary=None, padded=False)
    mag = np.abs(Z)
    mel_spec = _mel_filter_bank @ mag
    log_mel = np.log(np.clip(mel_spec, 1e-10, None))
    return log_mel.T[np.newaxis, :, :].astype(np.float32)

# VERIFICATION TESTS
def test_build_mel_filter_bank_returns_correct_shape():
    """Test that _build_mel_filter_bank returns shape (128, 257)"""
    result = _build_mel_filter_bank()
    assert result.shape == (128, 257), f"Expected shape (128, 257), got {result.shape}"

def test_build_mel_filter_bank_returns_correct_dtype():
    """Test that _build_mel_filter_bank returns dtype float32"""
    result = _build_mel_filter_bank()
    assert result.dtype == np.float32, f"Expected dtype float32, got {result.dtype}"

def test_build_mel_filter_bank_values_in_range():
    """Test that all values in filter bank are in range [0.0, 1.0]"""
    result = _build_mel_filter_bank()
    assert np.all(result >= 0.0) and np.all(result <= 1.0), "All filter bank values should be in range [0.0, 1.0]"

def test_extract_mel_features_silence_returns_correct_shape():
    """Test that extract_mel_features() on 1s of silence returns shape (1, T, 128)"""
    silence = np.zeros(16000, dtype=np.float32)  # 1 second of silence
    result = extract_mel_features(silence)
    assert result.shape[0] == 1, f"Expected first dimension to be 1, got {result.shape[0]}"
    assert result.shape[2] == 128, f"Expected third dimension to be 128, got {result.shape[2]}"
    assert len(result.shape) == 3, f"Expected 3 dimensions, got {len(result.shape)}"

def test_extract_mel_features_returns_correct_dtype():
    """Test that extract_mel_features() returns dtype float32"""
    silence = np.zeros(16000, dtype=np.float32)
    result = extract_mel_features(silence)
    assert result.dtype == np.float32, f"Expected dtype float32, got {result.dtype}"

def test_extract_mel_features_output_dimensions():
    """Test that extract_mel_features() output has 3 dimensions"""
    silence = np.zeros(16000, dtype=np.float32)
    result = extract_mel_features(silence)
    assert len(result.shape) == 3, f"Expected 3 dimensions, got {len(result.shape)}"

def test_extract_mel_features_mel_bins():
    """Test that extract_mel_features() output last dimension == 128 (mel bins)"""
    silence = np.zeros(16000, dtype=np.float32)
    result = extract_mel_features(silence)
    assert result.shape[2] == 128, f"Expected 128 mel bins, got {result.shape[2]}"

def test_extract_mel_features_silence_no_nan_inf():
    """Test that extract_mel_features() on silence: no NaN or inf values in output"""
    silence = np.zeros(16000, dtype=np.float32)
    result = extract_mel_features(silence)
    assert not np.any(np.isnan(result)), "Output should not contain NaN values"
    assert not np.any(np.isinf(result)), "Output should not contain infinite values"

def test_extract_mel_features_random_noise_shape():
    """Test that extract_mel_features() on random noise: output shape is (1, T, 128)"""
    noise = np.random.randn(16000).astype(np.float32)
    result = extract_mel_features(noise)
    assert result.shape[0] == 1, f"Expected first dimension to be 1, got {result.shape[0]}"
    assert result.shape[2] == 128, f"Expected third dimension to be 128, got {result.shape[2]}"
    assert len(result.shape) == 3, f"Expected 3 dimensions, got {len(result.shape)}"

# ADVERSARIAL TESTS
def test_extract_mel_features_very_short_audio():
    """Test that very short audio (100 samples, ~6ms) does not raise exception"""
    short_audio = np.zeros(100, dtype=np.float32)
    try:
        result = extract_mel_features(short_audio)
        assert True  # If we get here without exception, test passes
    except Exception as e:
        pytest.fail(f"Exception raised with very short audio: {e}")

def test_extract_mel_features_silent_audio_no_nan():
    """Test that silent audio (all zeros) output contains no NaN (clip guard works)"""
    silence = np.zeros(16000, dtype=np.float32)
    result = extract_mel_features(silence)
    assert not np.any(np.isnan(result)), "Output should not contain NaN values for silent audio"

def test_extract_mel_features_very_loud_audio():
    """Test that very loud audio (amplitude 1e6) output contains no NaN or inf"""
    loud_audio = np.ones(16000, dtype=np.float32) * 1e6
    try:
        result = extract_mel_features(loud_audio)
        assert not np.any(np.isnan(result)), "Output should not contain NaN values for very loud audio"
        assert not np.any(np.isinf(result)), "Output should not contain infinite values for very loud audio"
    except Exception as e:
        pytest.fail(f"Exception raised with very loud audio: {e}")

def test_extract_mel_features_single_sample():
    """Test that single sample audio does not crash"""
    single_sample = np.array([0.5], dtype=np.float32)
    try:
        result = extract_mel_features(single_sample)
        # This might return empty T dimension, but shouldn't crash
        assert True
    except Exception as e:
        pytest.fail(f"Exception raised with single sample audio: {e}")

if __name__ == "__main__":
    # Run verification tests
    print("Running verification tests...")
    
    try:
        test_build_mel_filter_bank_returns_correct_shape()
        print("PASS: test_build_mel_filter_bank_returns_correct_shape")
    except Exception as e:
        print(f"FAIL: test_build_mel_filter_bank_returns_correct_shape - {e}")
    
    try:
        test_build_mel_filter_bank_returns_correct_dtype()
        print("PASS: test_build_mel_filter_bank_returns_correct_dtype")
    except Exception as e:
        print(f"FAIL: test_build_mel_filter_bank_returns_correct_dtype - {e}")
        
    try:
        test_build_mel_filter_bank_values_in_range()
        print("PASS: test_build_mel_filter_bank_values_in_range")
    except Exception as e:
        print(f"FAIL: test_build_mel_filter_bank_values_in_range - {e}")
    
    try:
        test_extract_mel_features_silence_returns_correct_shape()
        print("PASS: test_extract_mel_features_silence_returns_correct_shape")
    except Exception as e:
        print(f"FAIL: test_extract_mel_features_silence_returns_correct_shape - {e}")
        
    try:
        test_extract_mel_features_returns_correct_dtype()
        print("PASS: test_extract_mel_features_returns_correct_dtype")
    except Exception as e:
        print(f"FAIL: test_extract_mel_features_returns_correct_dtype - {e}")
        
    try:
        test_extract_mel_features_output_dimensions()
        print("PASS: test_extract_mel_features_output_dimensions")
    except Exception as e:
        print(f"FAIL: test_extract_mel_features_output_dimensions - {e}")
        
    try:
        test_extract_mel_features_mel_bins()
        print("PASS: test_extract_mel_features_mel_bins")
    except Exception as e:
        print(f"FAIL: test_extract_mel_features_mel_bins - {e}")
        
    try:
        test_extract_mel_features_silence_no_nan_inf()
        print("PASS: test_extract_mel_features_silence_no_nan_inf")
    except Exception as e:
        print(f"FAIL: test_extract_mel_features_silence_no_nan_inf - {e}")
        
    try:
        test_extract_mel_features_random_noise_shape()
        print("PASS: test_extract_mel_features_random_noise_shape")
    except Exception as e:
        print(f"FAIL: test_extract_mel_features_random_noise_shape - {e}")
    
    # Run adversarial tests
    print("\nRunning adversarial tests...")
    
    try:
        test_extract_mel_features_very_short_audio()
        print("PASS: test_extract_mel_features_very_short_audio")
    except Exception as e:
        print(f"FAIL: test_extract_mel_features_very_short_audio - {e}")
    
    try:
        test_extract_mel_features_silent_audio_no_nan()
        print("PASS: test_extract_mel_features_silent_audio_no_nan")
    except Exception as e:
        print(f"FAIL: test_extract_mel_features_silent_audio_no_nan - {e}")
    
    try:
        test_extract_mel_features_very_loud_audio()
        print("PASS: test_extract_mel_features_very_loud_audio")
    except Exception as e:
        print(f"FAIL: test_extract_mel_features_very_loud_audio - {e}")
    
    try:
        test_extract_mel_features_single_sample()
        print("PASS: test_extract_mel_features_single_sample")
    except Exception as e:
        print(f"FAIL: test_extract_mel_features_single_sample - {e}")
        
    print("\nAll tests completed.")