import ast
import pathlib
import re

def test_load_model_changes():
    """Test that load_model() function in inference_worker.py has been updated correctly"""
    
    # Read the source file
    src = pathlib.Path(r"C:\opencode\RadiologyApp\radiology-electron\python\inference_worker.py").read_text(encoding='utf-8')
    
    # Find the load_model function using regex (simpler approach)
    load_model_pattern = r'def load_model\(\) -> None:\s*.*?^(?=(?:\s*#.*$|\s*$))*'
    match = re.search(r'def load_model\(\) -> None:\s*(.*?)(?=def |\Z)', src, re.DOTALL | re.MULTILINE)
    
    if not match:
        raise AssertionError("load_model function not found")
    
    func_body_source = match.group(1)
    
    # Test 1: global _model, _processor, _tokenizer appears in load_model() body
    has_global_decl = 'global _model, _processor, _tokenizer' in func_body_source
    assert has_global_decl, "global _model, _processor, _tokenizer declaration not found"
    
    # Test 2: _tokenizer is not None condition appears in load_model()
    has_none_check = '_tokenizer is not None' in func_body_source or '_model is not None' in func_body_source
    assert has_none_check, "_tokenizer is not None condition not found"
    
    # Test 3: Source contains 'from openvino import Core as _OVCore' inside load_model()
    has_ovcore_import = 'from openvino import Core as _OVCore' in func_body_source
    assert has_ovcore_import, "from openvino import Core as _OVCore not found in load_model()"
    
    # Test 4: Source contains 'from transformers import PreTrainedTokenizerFast' inside load_model()
    has_tokenizer_import = 'from transformers import PreTrainedTokenizerFast' in func_body_source
    assert has_tokenizer_import, "from transformers import PreTrainedTokenizerFast not found in load_model()"
    
    # Test 5: Source contains '_ov_core.compile_model(' inside load_model()
    has_compile_model = '_ov_core.compile_model(' in func_body_source
    assert has_compile_model, "_ov_core.compile_model() not found in load_model()"
    
    # Test 6: Source does NOT contain 'OVModelForSpeechSeq2Seq' inside load_model()
    has_ov_model = 'OVModelForSpeechSeq2Seq' in func_body_source
    assert not has_ov_model, "OVModelForSpeechSeq2Seq found in load_model() - should be removed"
    
    # Test 7: Source does NOT contain 'AutoProcessor' inside load_model()
    has_auto_processor = 'AutoProcessor' in func_body_source
    assert not has_auto_processor, "AutoProcessor found in load_model() - should be removed"
    
    # Test 8: Source contains 'tokenizer.json' in load_model() (tokenizer file path)
    has_tokenizer_json = 'tokenizer.json' in func_body_source
    assert has_tokenizer_json, "tokenizer.json not found in load_model()"
    
    # Test 9: Source contains 'PROGRESS: 75' (warmup progress message)
    has_progress_75 = 'PROGRESS: 75' in func_body_source
    assert has_progress_75, "PROGRESS: 75 not found in load_model()"
    
    # Test 10: Source contains 'PROGRESS: 90' (ready progress message)
    has_progress_90 = 'PROGRESS: 90' in func_body_source
    assert has_progress_90, "PROGRESS: 90 not found in load_model()"
    
    # Test 11: Source contains '{"input_features": _dummy}' (warmup infer call shape)
    has_dummy_input = '{"input_features": _dummy}' in func_body_source
    assert has_dummy_input, '{"input_features": _dummy} not found in load_model()'
    
    # Test 12: The READY message still exists: source contains '"type": "READY"' in load_model()
    has_ready_msg = '"type": "READY"' in func_body_source
    assert has_ready_msg, '"type": "READY" not found in load_model()'

    # Adversarial Tests
    
    # Test 13: OVModelForSpeechSeq2Seq does NOT appear anywhere in the load_model() function body
    has_ov_model_anywhere = 'OVModelForSpeechSeq2Seq' in func_body_source
    assert not has_ov_model_anywhere, "OVModelForSpeechSeq2Seq found anywhere in load_model() function body"
    
    # Test 14: AutoProcessor does NOT appear anywhere in the load_model() function body
    has_auto_processor_anywhere = 'AutoProcessor' in func_body_source
    assert not has_auto_processor_anywhere, "AutoProcessor found anywhere in load_model() function body"
    
    # Test 15: 'from_pretrained' does NOT appear inside load_model() (old loading pattern gone)
    has_from_pretrained = 'from_pretrained' in func_body_source
    assert not has_from_pretrained, "from_pretrained found anywhere in load_model() function body"
    
    # Test 16: _processor is NOT being assigned inside load_model() (processor no longer loaded here)
    has_processor_assignment = '_processor =' in func_body_source
    assert not has_processor_assignment, "_processor assignment found in load_model() - should not be assigned here"
    
    print("All tests passed!")

if __name__ == "__main__":
    test_load_model_changes()