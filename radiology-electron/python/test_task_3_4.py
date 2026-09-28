import ast
import pathlib

import inference_worker


def _function_source(src: str, name: str):
    """Return the def line through end of `name` from the parsed source, or None."""
    tree = ast.parse(src)
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
            lines = src.split("\n")
            return "\n".join(lines[node.lineno - 1 : node.end_lineno])
    return None


def test_load_model_changes():
    """Test that load_model() and the functions that now own each loading step
    (compile_model, _warmup_inference, _load_sherpa_model) match the current
    backend-dispatch design."""

    # Read the source file next to the imported module (no hardcoded paths)
    src = pathlib.Path(inference_worker.__file__).read_text(encoding="utf-8")

    load_model_src = _function_source(src, "load_model")
    assert load_model_src is not None, "load_model function not found"

    # Test 1: load_model declares the current backend globals (no _processor)
    assert "global _model, _tokenizer" in load_model_src, (
        "global _model, _tokenizer declaration not found in load_model()"
    )

    # Test 2: loaded-model short-circuit condition appears in load_model()
    has_none_check = (
        "_tokenizer is not None" in load_model_src or "_model is not None" in load_model_src
    )
    assert has_none_check, "_tokenizer is not None condition not found in load_model()"

    # Test 3: load_model dispatches to the sherpa loader for the sherpa backend
    assert 'INFERENCE_BACKEND == "sherpa"' in load_model_src, (
        "sherpa backend dispatch not found in load_model()"
    )
    assert "_load_sherpa_model()" in load_model_src, (
        "_load_sherpa_model() call not found in load_model()"
    )

    # Test 4: the OpenVINO loader steps moved into compile_model(), which now
    # owns the imports, compilation and warmup hand-off
    compile_model_src = _function_source(src, "compile_model")
    assert compile_model_src is not None, "compile_model function not found"
    assert "from openvino import Core as _OVCore" in compile_model_src, (
        "from openvino import Core as _OVCore not found in compile_model()"
    )
    assert "from transformers import PreTrainedTokenizerFast" in compile_model_src, (
        "from transformers import PreTrainedTokenizerFast not found in compile_model()"
    )
    assert "_ov_core.compile_model(" in compile_model_src, (
        "_ov_core.compile_model() not found in compile_model()"
    )
    assert "tokenizer.json" in compile_model_src, (
        "tokenizer.json not found in compile_model()"
    )

    # Test 5: the 75/90 progress milestones now live in compile_model() via
    # _emit_progress (the historical bare "PROGRESS: 75" string is gone)
    assert "_emit_progress(75" in compile_model_src, (
        "_emit_progress(75 milestone not found in compile_model()"
    )
    assert "_emit_progress(90" in compile_model_src, (
        "_emit_progress(90 milestone not found in compile_model()"
    )

    # Test 6: the warmup inference call shape lives in _warmup_inference()
    warmup_src = _function_source(src, "_warmup_inference")
    assert warmup_src is not None, "_warmup_inference function not found"
    assert '{"input_features": _dummy}' in warmup_src, (
        '{"input_features": _dummy} not found in _warmup_inference()'
    )

    # Test 7: the READY emission now lives in each backend loader
    sherpa_src = _function_source(src, "_load_sherpa_model")
    assert sherpa_src is not None, "_load_sherpa_model function not found"
    assert '_emit_event("ready"' in sherpa_src, (
        'ready event emission not found in _load_sherpa_model()'
    )
    assert "validate_sherpa_model_files(" in sherpa_src, (
        "validate_sherpa_model_files() call not found in _load_sherpa_model()"
    )

    # Adversarial Tests

    # Test 8: OVModelForSpeechSeq2Seq does NOT appear in the loading path
    for func_src in (load_model_src, compile_model_src):
        assert "OVModelForSpeechSeq2Seq" not in func_src, (
            "OVModelForSpeechSeq2Seq found in the model loading path - should be removed"
        )

    # Test 9: AutoProcessor does NOT appear in the loading path
    for func_src in (load_model_src, compile_model_src):
        assert "AutoProcessor" not in func_src, (
            "AutoProcessor found in the model loading path - should be removed"
        )

    # Test 10: 'from_pretrained' does NOT appear in the loading path
    # (old hub-loading pattern gone)
    for func_src in (load_model_src, compile_model_src):
        assert "from_pretrained" not in func_src, (
            "from_pretrained found in the model loading path"
        )

    # Test 11: _processor is NOT assigned anywhere in the loading path
    # (the processor global was deleted with the backend split)
    for func_src in (load_model_src, compile_model_src):
        assert "_processor =" not in func_src, (
            "_processor assignment found in the model loading path"
        )


if __name__ == "__main__":
    test_load_model_changes()
