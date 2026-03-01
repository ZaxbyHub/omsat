import ast
import pathlib

def test_task_3_1_changes():
    """Test Task 3.1 changes in inference_worker.py"""
    
    # Read the source file
    file_path = r"C:\opencode\RadiologyApp\radiology-electron\python\inference_worker.py"
    src = pathlib.Path(file_path).read_text()
    
    # Parse the source
    tree = ast.parse(src)
    
    # Extract constant values
    model_id = None
    model_dir_expression = None
    tokenizer = None
    model_needs_attention_mask = None
    
    # Walk the AST to find assignments
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            if len(node.targets) > 0:
                target = node.targets[0]
                if isinstance(target, ast.Name):
                    if target.id == "MODEL_ID":
                        if isinstance(node.value, ast.Constant):
                            model_id = node.value.value
                        elif isinstance(node.value, ast.Str):
                            model_id = node.value.s
                    elif target.id == "_tokenizer":
                        if isinstance(node.value, ast.Constant) and node.value.value is None:
                            tokenizer = None
                        elif isinstance(node.value, ast.Name) and node.value.id == "None":
                            tokenizer = None
                    elif target.id == "_model_needs_attention_mask":
                        if isinstance(node.value, ast.Constant):
                            model_needs_attention_mask = node.value.value
                        elif isinstance(node.value, ast.Name) and node.value.id == "False":
                            model_needs_attention_mask = False
                    elif target.id == "MODEL_DIR":
                        # MODEL_DIR is a Path expression: Path(__file__).parent.parent / "data" / "models" / "medasr-openvino"
                        # Store the expression to analyze later
                        model_dir_expression = node.value
    
    # Verification Tests
    assert model_id == "medasr-openvino", f"MODEL_ID should be 'medasr-openvino', got '{model_id}'"
    print("PASS: MODEL_ID test passed")
    
    # Check that MODEL_DIR is a Path expression with proper structure
    # We expect it to be a BinOp (division) operation
    assert model_dir_expression is not None, "MODEL_DIR should be defined"
    assert isinstance(model_dir_expression, ast.BinOp), "MODEL_DIR should be a BinOp expression"
    assert isinstance(model_dir_expression.op, ast.Div), "MODEL_DIR should use '/' operator"
    print("PASS: MODEL_DIR expression test passed")
    
    assert tokenizer is None, "_tokenizer should be None"
    print("PASS: _tokenizer test passed")
    
    assert model_needs_attention_mask is False, "_model_needs_attention_mask should be False"
    print("PASS: _model_needs_attention_mask test passed")
    
    # Adversarial Tests
    assert model_id != "whisper-small-medical3-ov", "MODEL_ID should not be the old value"
    print("PASS: MODEL_ID adversarial test passed")
    
    # Check that MODEL_ID doesn't contain 'whisper'
    model_id_str = str(model_id)
    assert "whisper" not in model_id_str, "MODEL_ID should not contain 'whisper'"
    print("PASS: MODEL_ID whisper substring test passed")
    
    # Check that MODEL_ID doesn't contain 'Johnyquest7'
    assert "Johnyquest7" not in model_id_str, "MODEL_ID should not contain 'Johnyquest7'"
    print("PASS: MODEL_ID Johnyquest7 substring test passed")
    
    # Test that MODEL_DIR expression is properly formed
    # Check that it uses the correct structure: Path(__file__).parent.parent / "data" / "models" / "medasr-openvino"
    # This should contain a sequence of division operations ending with "medasr-openvino"
    model_dir_str = str(ast.dump(model_dir_expression))
    assert "medasr-openvino" in model_dir_str, "MODEL_DIR should reference 'medasr-openvino'"
    print("PASS: MODEL_DIR content test passed")
    
    print("\nAll tests passed!")

if __name__ == "__main__":
    test_task_3_1_changes()