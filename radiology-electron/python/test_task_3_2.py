"""Tests for the production mel-feature pipeline in inference_worker.

Covers the REAL _build_mel_filter_bank (:1440-1475) and
extract_mel_features (:1626-1654):

- the filter bank has shape (n_mels, n_fft//2+1) -> (128, 257) by default,
  float32, all values in [0, 1];
- extract_mel_features returns a (1, T, 128) float32 log-mel spectrogram
  (1 s of 16 kHz audio yields T=101: 16000 samples padded by
  boundary="constant" to 16400, hop 160);
- audio shorter than 241 samples cannot satisfy production's fixed
  nperseg=400/noverlap=240 STFT parameters and raises ValueError — the
  real behavior for sub-frame audio, asserted as such.
"""

import numpy as np
import pytest

from inference_worker import _build_mel_filter_bank, extract_mel_features


class TestBuildMelFilterBank:
    def test_default_shape(self):
        """Default parameters produce (128 mel bins, 257 frequency bins)."""
        fb = _build_mel_filter_bank()
        assert fb.shape == (128, 257)

    def test_default_dtype_float32(self):
        assert _build_mel_filter_bank().dtype == np.float32

    def test_values_within_unit_range(self):
        """Triangle filters are normalized ramps: every value is in [0, 1]."""
        fb = _build_mel_filter_bank()
        assert np.all(fb >= 0.0)
        assert np.all(fb <= 1.0)

    def test_non_default_parameters_shape(self):
        fb = _build_mel_filter_bank(n_mels=64, n_fft=256, fmax=4000)
        assert fb.shape == (64, 129)

    def test_filter_peaks_and_coverage(self):
        """Every non-empty triangle filter peaks at exactly 1.0 (the ramp
        starts its descending arm at the center bin), and most of the 128
        mel rows are non-empty — only the highest, narrowest filters
        collapse onto too few frequency bins."""
        fb = _build_mel_filter_bank()
        assert fb.max() == 1.0
        assert fb.sum() > 0
        row_max = fb.max(axis=1)
        non_empty = row_max > 0
        assert non_empty.sum() > 100
        assert np.all(row_max[non_empty] == 1.0)


class TestExtractMelFeatures:
    def test_one_second_silence_shape(self):
        """1 s of silence yields exactly (1, 101, 128)."""
        silence = np.zeros(16000, dtype=np.float32)
        result = extract_mel_features(silence)
        assert result.shape == (1, 101, 128)

    def test_returns_float32(self):
        silence = np.zeros(16000, dtype=np.float32)
        assert extract_mel_features(silence).dtype == np.float32

    def test_silence_has_no_nan_or_inf(self):
        """The log-floor clip (1e-10) keeps silence finite."""
        silence = np.zeros(16000, dtype=np.float32)
        result = extract_mel_features(silence)
        assert not np.any(np.isnan(result))
        assert not np.any(np.isinf(result))

    def test_silence_log_value_is_the_floor(self):
        """Silent audio clips to the 1e-10 floor, so every value is
        log(1e-10)."""
        silence = np.zeros(16000, dtype=np.float32)
        result = extract_mel_features(silence)
        assert np.allclose(result, np.log(1e-10))

    def test_random_noise_shape(self):
        noise = np.random.randn(16000).astype(np.float32)
        result = extract_mel_features(noise)
        assert result.ndim == 3
        assert result.shape[0] == 1
        assert result.shape[2] == 128
        assert result.shape[1] > 0

    def test_very_loud_audio_finite(self):
        """Amplitude 1e6 stays finite through the log-mel pipeline."""
        loud = np.ones(16000, dtype=np.float32) * 1e6
        result = extract_mel_features(loud)
        assert not np.any(np.isnan(result))
        assert not np.any(np.isinf(result))

    def test_noise_finite(self):
        noise = np.random.randn(16000).astype(np.float32)
        result = extract_mel_features(noise)
        assert not np.any(np.isnan(result))
        assert not np.any(np.isinf(result))


class TestShortAudioBehavior:
    """Production fixes nperseg=400/noverlap=240; scipy clamps nperseg to
    the input length and then rejects noverlap >= nperseg, so inputs of
    240 samples or fewer raise ValueError (the real, current behavior)."""

    def test_100_samples_raises(self):
        short = np.zeros(100, dtype=np.float32)
        with pytest.raises(ValueError, match="noverlap must be less than nperseg"):
            extract_mel_features(short)

    def test_single_sample_raises(self):
        with pytest.raises(ValueError, match="noverlap must be less than nperseg"):
            extract_mel_features(np.array([0.5], dtype=np.float32))

    def test_240_samples_raises_at_boundary(self):
        with pytest.raises(ValueError, match="noverlap must be less than nperseg"):
            extract_mel_features(np.zeros(240, dtype=np.float32))

    def test_241_samples_is_smallest_accepted(self):
        """241 samples keeps nperseg above noverlap after scipy clamps it."""
        result = extract_mel_features(np.zeros(241, dtype=np.float32))
        assert result.ndim == 3
        assert result.shape[0] == 1
        assert result.shape[2] == 128
        assert result.shape[1] >= 1


if __name__ == "__main__":
    # pytest is the supported runner (see python/conftest.py).
    raise SystemExit(pytest.main([__file__, "-v"]))
