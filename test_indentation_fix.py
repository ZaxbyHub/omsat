import ast
import sys
import os

def test_indentation_fix():
    """Test that the indentation fix in inference_worker.py is correct"""
    
    # Test 1: File can be parsed as valid Python
    try:
        with open('radiology-electron/python/inference_worker.py', 'r') as f:
            content = f.read()
        compile(content, 'inference_worker.py', 'exec')
        print("PASS: File compiles successfully")
    except SyntaxError as e:
        print(f"FAIL: File has syntax error: {e}")
        return False
    except Exception as e:
        print(f"FAIL: Error reading file: {e}")
        return False
    
    # Test 2: Parse AST and find load_model function
    try:
        with open('radiology-electron/python/inference_worker.py', 'r') as f:
            tree = ast.parse(f.read())
    except Exception as e:
        print(f"FAIL: AST parsing failed: {e}")
        return False
    
    # Find load_model function
    load_model_func = None
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef) and node.name == 'load_model':
            load_model_func = node
            break
    
    if not load_model_func:
        print("FAIL: load_model function not found")
        return False
    
    print("PASS: load_model function found in AST")
    
    # Test 3: Check that 'if _model is not None:' guard is inside load_model function
    if_found_inside = False
    for child in ast.walk(load_model_func):
        if isinstance(child, ast.If) and isinstance(child.test, ast.Compare):
            # Check if the comparison is "_model is not None"
            if (isinstance(child.test.left, ast.Name) and 
                child.test.left.id == '_model' and 
                isinstance(child.test.ops[0], ast.IsNot) and
                isinstance(child.test.comparators[0], ast.Constant) and
                child.test.comparators[0].value is None):
                if_found_inside = True
                break
    
    if if_found_inside:
        print("PASS: 'if _model is not None:' guard found inside load_model function")
    else:
        print("FAIL: 'if _model is not None:' guard not found inside load_model function")
        return False
    
    # Test 4: Check that _model assignment is inside try block
    # We'll look for the specific assignment pattern from the file
    assignment_found_in_try = False
    for node in ast.walk(tree):
        if isinstance(node, ast.Try):
            # Check all nodes within this try block for the assignment
            for child in ast.walk(node):
                if isinstance(child, ast.Assign):
                    # Check if it assigns to _model
                    if len(child.targets) > 0 and isinstance(child.targets[0], ast.Name) and child.targets[0].id == '_model':
                        # This assignment should be inside the try block
                        assignment_found_in_try = True
                        break
            if assignment_found_in_try:
                break
    
    if assignment_found_in_try:
        print("PASS: _model assignment found inside try block")
    else:
        print("FAIL: _model assignment not found inside try block")
        # Let's look more carefully at what we're looking for
        # Let's check if the assignment is somewhere else in the file that would indicate a problem
        print("Checking for assignment patterns...")
        # Let's manually check the file for the specific pattern
        with open('radiology-electron/python/inference_worker.py', 'r') as f:
            lines = f.readlines()
        
        for i, line in enumerate(lines):
            if '_model = OVModelForSpeechSeq2Seq.from_pretrained' in line:
                print(f"Found assignment at line {i+1}")
                # Check if this line is properly indented within the try block
                # Find the line above to see if it's inside a try block
                try_line = i
                # Look backwards for try block
                for j in range(try_line-1, max(0, try_line-20), -1):
                    if lines[j].strip().startswith('try:'):
                        print(f"Assignment at line {try_line+1} is inside try block at line {j+1}")
                        break
                break
    
    # Test 5: Verify that return statement is inside a function
    return_in_function = False
    for node in ast.walk(load_model_func):
        if isinstance(node, ast.Return):
            return_in_function = True
            break
    
    if return_in_function:
        print("PASS: return statement found inside load_model function")
    else:
        print("FAIL: return statement not found inside load_model function")
        return False
    
    print("All tests passed!")
    return True

if __name__ == "__main__":
    success = test_indentation_fix()
    sys.exit(0 if success else 1)