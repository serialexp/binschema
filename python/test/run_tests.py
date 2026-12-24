#!/usr/bin/env python3
"""
BinSchema Python Test Harness

Loads the test suites with their generated code from prepare_suites.ts, and runs encode/decode tests against the expected bytes.

This is the Python equivalent of go/test/compile_batch.go.
"""

import json
import os
import re
import struct
import subprocess
import sys
import math
from contextlib import contextmanager
from pathlib import Path


def find_project_root() -> Path:
    """Find the BinSchema project root by looking for justfile."""
    current = Path(__file__).resolve().parent
    while current != current.parent:
        if (current / "justfile").exists():
            return current
        current = current.parent
    raise RuntimeError("Could not find project root (no justfile found)")


PROJECT_ROOT = find_project_root()
TESTS_DIR = Path(os.environ.get("BINSCHEMA_TESTS_DIR") or PROJECT_ROOT / "packages" / "binschema" / ".generated" / "tests-json")
RUNTIME_DIR = PROJECT_ROOT / "python" / "runtime"


@contextmanager
def deep_recursion():
    """Let the JSON parser, which recurses per level, read values of recursive
    types. Only while parsing: generated code runs with Python's default limit,
    as it does for its users."""
    limit = sys.getrecursionlimit()
    sys.setrecursionlimit(100_000)
    try:
        yield
    finally:
        sys.setrecursionlimit(limit)


def load_test_suites(tests_dir: Path, filter_pattern: str = "") -> list[dict]:
    """Load the matching suites, each with its generated `code` (or `code_error`)."""
    script = PROJECT_ROOT / "python" / "test" / "prepare_suites.ts"
    result = subprocess.run(
        ["bun", "run", str(script), str(tests_dir), filter_pattern],
        stdout=subprocess.PIPE,
        text=True,
        check=True,
    )
    with deep_recursion():
        suites = json.loads(result.stdout)

    for suite in suites:
        # Normalize test_cases field
        suite["test_cases"] = process_bigint_values(suite.get("test_cases", suite.get("tests", [])))

        # Convert bits to bytes if needed
        config = suite.get("schema", {}).get("config") or {}
        convert_bits_to_bytes(suite["test_cases"], config.get("bit_order", "msb_first"))

    return suites


def process_bigint_values(test_cases: list) -> list:
    """Convert BigInt strings (ending in 'n') to ints."""
    for tc in test_cases:
        tc["value"] = _process_bigint(tc.get("value"))
        if "decoded_value" in tc and tc["decoded_value"] is not None:
            tc["decoded_value"] = _process_bigint(tc["decoded_value"])
    return test_cases


def _process_bigint(val):
    if isinstance(val, str) and val.endswith("n"):
        try:
            return int(val[:-1])
        except ValueError:
            return val
    elif isinstance(val, dict):
        return {k: _process_bigint(v) for k, v in val.items()}
    elif isinstance(val, list):
        return [_process_bigint(v) for v in val]
    return val


def convert_bits_to_bytes(test_cases: list, bit_order: str):
    """Convert test cases with bits field to bytes field."""
    for tc in test_cases:
        bits = tc.get("bits")
        if bits and not tc.get("bytes"):
            tc["bytes"] = bits_to_bytes(bits, bit_order)


def bits_to_bytes(bits: list[int], bit_order: str) -> list[int]:
    """Convert bit array to byte array respecting bit order."""
    if not bits:
        return []
    num_bytes = (len(bits) + 7) // 8
    result = [0] * num_bytes

    for i, bit in enumerate(bits):
        if bit:
            byte_idx = i // 8
            if bit_order == "lsb_first":
                bit_idx = i % 8
            else:
                bit_idx = 7 - (i % 8)
            result[byte_idx] |= 1 << bit_idx

    return result


def run_test_suite(suite: dict) -> list[dict]:
    """Run all test cases in a suite and return results."""
    results = []
    schema = suite["schema"]
    test_type = suite["test_type"]
    test_cases = suite["test_cases"]

    if not test_cases:
        return results

    # Skip schema validation error tests
    if suite.get("schema_validation_error"):
        return results

    if "code_error" in suite:
        for tc in test_cases:
            results.append({
                "description": tc["description"],
                "pass": False,
                "error": f"Code generation failed: {suite['code_error']}",
            })
        return results
    code = suite["code"]

    # Prepare the execution namespace with the runtime
    namespace: dict = {}

    # Add runtime to sys.path temporarily
    sys.path.insert(0, str(RUNTIME_DIR.parent))
    try:
        # Import runtime into the namespace
        exec("from runtime.bitstream import BitStreamEncoder, BitStreamDecoder, SeekableBitStreamDecoder, compute_crc32", namespace)
        exec("from typing import Any", namespace)
        exec("from __future__ import annotations", namespace)
        exec("import math", namespace)
        exec("import struct", namespace)

        if os.environ.get("DEBUG_GENERATED"):
            print(f"=== Generated code for {suite.get('name', 'unknown')} ===")
            for i, line in enumerate(code.split('\n'), 1):
                print(f"  {i:4d} | {line}")
            print("=== End generated code ===")

        # Fix imports in generated code: the runtime is not installed as binschema_runtime
        fixed_code = code.replace("from binschema_runtime import", "from runtime import")
        # Also remove duplicate future import
        fixed_code = fixed_code.replace('from __future__ import annotations\n', '', 1)

        exec(fixed_code, namespace)
    except Exception as e:
        for tc in test_cases:
            results.append({
                "description": tc["description"],
                "pass": False,
                "error": f"Code compilation failed: {e}",
            })
        return results
    finally:
        sys.path.pop(0)

    # Find encoder and decoder classes
    pascal_name = to_pascal_case(test_type)
    snake_name = to_snake_case(test_type)

    encoder_class = namespace.get(f"{pascal_name}Encoder")
    decoder_class = namespace.get(f"{pascal_name}Decoder")
    decode_func = namespace.get(f"decode_{snake_name}")

    if not encoder_class:
        for tc in test_cases:
            results.append({
                "description": tc["description"],
                "pass": False,
                "error": f"Encoder class {pascal_name}Encoder not found in generated code",
            })
        return results

    # Skip encoding for types with instance fields (position-based lazy fields).
    # Matches TS test runner behavior (runner.ts: `hasInstanceFields` ->
    # `skipEncoding`). Instance fields are decode-only — the user provides
    # them in the value but they're encoded at arbitrary positions, which
    # requires back-patching that we don't currently support.
    test_type_def = (schema.get("types") or {}).get(test_type, {})
    has_instance_fields = bool(test_type_def.get("instances"))

    # Run each test case
    for tc in test_cases:
        result = run_single_test(
            tc, encoder_class, decoder_class, decode_func,
            namespace, schema, test_type, has_instance_fields or tc.get("decode_only", False)
        )
        results.append(result)

    return results


def check_error(tc: dict, error: Exception) -> dict:
    """The result of a case that expects an error, which must have the error code of the case."""
    code = getattr(error, "code", None)
    if code == tc["error_code"]:
        return {"description": tc["description"], "pass": True}
    return {
        "description": tc["description"],
        "pass": False,
        "error": f"Expected an error with code {tc['error_code']}, got {code}: {error!r}",
    }


def run_single_test(
    tc: dict,
    encoder_class,
    decoder_class,
    decode_func,
    namespace: dict,
    schema: dict,
    test_type: str,
    skip_encoding: bool = False,
) -> dict:
    """Run a single test case (encode + decode)."""
    description = tc["description"]
    value = tc["value"]
    expected_bytes = tc.get("bytes", [])
    decoded_value = tc["decoded_value"] if tc.get("decoded_value") is not None else value
    should_error = tc.get("should_error", False)
    should_error_encode = tc.get("should_error_on_encode", False)
    round_trip_only = tc.get("round_trip_only", False)

    # round_trip_only: no byte pin (e.g. real deflate is non-deterministic
    # across implementations). Assert encode -> decode == value instead.
    if round_trip_only:
        try:
            encoder = encoder_class()
            encoded = encoder.encode(value)
        except Exception as e:
            return {
                "description": description,
                "pass": False,
                "error": f"Encode error: {e}\n{__import__('traceback').format_exc()}",
            }
        try:
            if decoder_class:
                decoded = decoder_class(bytes(encoded)).decode()
            elif decode_func:
                from runtime.bitstream import BitStreamDecoder as BD
                decoded = decode_func(BD(bytes(encoded)))
            else:
                return {"description": description, "pass": False, "error": "No decoder available"}
        except Exception as e:
            return {"description": description, "pass": False, "error": f"Decode error: {e}"}

        if not values_equal(decoded, decoded_value):
            return {
                "description": description,
                "pass": False,
                "error": f"Round-trip mismatch: expected {decoded_value}, got {decoded}",
            }
        return {"description": description, "pass": True, "encoded": list(encoded)}

    # Test encoding. Decode-error cases (should_error) carry no value, so they
    # must not reach the encoder: a failing encode would pass them without the
    # decoder ever running. Instance types are decode-only (skip_encoding).
    if should_error_encode or (not skip_encoding and not should_error):
        try:
            encoder = encoder_class()
            encoded = encoder.encode(value)
            encoded_list = list(encoded)

            if should_error_encode:
                return {
                    "description": description,
                    "pass": False,
                    "error": "Expected encoding error but succeeded",
                }

            if encoded_list != expected_bytes:
                return {
                    "description": description,
                    "pass": False,
                    "error": f"Encode mismatch: expected {expected_bytes}, got {encoded_list}",
                }
        except Exception as e:
            if should_error_encode:
                return check_error(tc, e)
            return {
                "description": description,
                "pass": False,
                "error": f"Encode error: {e}\n{__import__('traceback').format_exc()}",
            }

    # Test decoding
    try:
        if decoder_class:
            decoder = decoder_class(bytes(expected_bytes))
            decoded = decoder.decode()
        elif decode_func:
            from runtime.bitstream import BitStreamDecoder as BD
            decoder = BD(bytes(expected_bytes))
            decoded = decode_func(decoder)
        else:
            return {
                "description": description,
                "pass": False,
                "error": "No decoder available",
            }

        if should_error:
            return {
                "description": description,
                "pass": False,
                "error": "Expected decoding error but succeeded",
            }

        if not values_equal(decoded, decoded_value):
            return {
                "description": description,
                "pass": False,
                "error": f"Decode mismatch: expected {decoded_value}, got {decoded}",
            }
    except Exception as e:
        if should_error:
            return check_error(tc, e)
        return {
            "description": description,
            "pass": False,
            "error": f"Decode error: {e}",
        }

    return {"description": description, "pass": True}


def values_equal(actual, expected) -> bool:
    """Compare decoded value with expected value, handling type differences."""
    if actual is None and expected is None:
        return True
    if actual is None or expected is None:
        return False

    if isinstance(expected, dict) and isinstance(actual, dict):
        if set(expected.keys()) != set(actual.keys()):
            return False
        return all(values_equal(actual[k], expected[k]) for k in expected)

    if isinstance(expected, list) and isinstance(actual, list):
        if len(expected) != len(actual):
            return False
        return all(values_equal(a, e) for a, e in zip(actual, expected))

    # Python counts True as 1, so compare whether both are booleans as well.
    if isinstance(expected, bool) or isinstance(actual, bool):
        return isinstance(expected, bool) and isinstance(actual, bool) and expected == actual

    if isinstance(actual, float) and isinstance(expected, (int, float)):
        return same_float(actual, float(expected)) or same_float(actual, to_float32(expected))

    return expected == actual


def same_float(actual: float, expected: float) -> bool:
    """NaN equals NaN, and the two zeros differ."""
    if math.isnan(expected):
        return math.isnan(actual)
    return actual == expected and math.copysign(1, actual) == math.copysign(1, expected)


def to_float32(value: float) -> float:
    """What a float32 field holds for `value`, which may be stated with more digits."""
    try:
        return struct.unpack(">f", struct.pack(">f", value))[0]
    except OverflowError:
        return value


def to_pascal_case(name: str) -> str:
    if '_' not in name and '-' not in name and name[0:1].isupper():
        return name
    return ''.join(part.capitalize() for part in re.split(r'[-_]', name))


def to_snake_case(name: str) -> str:
    name = name.replace('-', '_')
    name = re.sub(r'([A-Z]+)([A-Z][a-z])', r'\1_\2', name)
    name = re.sub(r'([a-z0-9])([A-Z])', r'\1_\2', name)
    return name.lower()


def main():
    filter_pattern = os.environ.get("PYTHON_TEST_FILTER", "")
    report = os.environ.get("PYTHON_TEST_REPORT", "")
    debug = os.environ.get("DEBUG_GENERATED", "")

    if not TESTS_DIR.exists():
        print(f"Tests directory not found: {TESTS_DIR}")
        print("Run 'npm test' first to generate JSON test files.")
        sys.exit(1)

    suites = load_test_suites(TESTS_DIR, filter_pattern)
    print(f"Loaded {len(suites)} test suites")

    if filter_pattern:
        print(f"Filtered by: {filter_pattern}")
    if not suites:
        print("No test suites to run: the filter matches none, or the corpus was not exported")
        sys.exit(1)

    total_passed = 0
    total_failed = 0
    suite_results: dict[str, list[dict]] = {}

    for suite in suites:
        name = suite.get("name", "unknown")
        results = run_test_suite(suite)
        suite_results[name] = results

        passed = sum(1 for r in results if r["pass"])
        failed = sum(1 for r in results if not r["pass"])
        total_passed += passed
        total_failed += failed

        if results:
            status = "PASS" if failed == 0 else "FAIL"
            print(f"  {status} {name}: {passed}/{passed + failed}")

            if failed > 0 or report == "failing-tests":
                for r in results:
                    if not r["pass"]:
                        print(f"       FAIL: {r['description']}: {r.get('error', '')}")

    # What the encoders wrote for the cases without pinned bytes, for `just test-interop`
    encodings_dir = os.environ.get("BINSCHEMA_ENCODINGS_DIR")
    if encodings_dir:
        encodings = {
            name: {r["description"]: r["encoded"] for r in results if "encoded" in r}
            for name, results in suite_results.items()
        }
        (Path(encodings_dir) / "python.json").write_text(json.dumps(encodings))

    print(f"\nTotal: {total_passed} passed, {total_failed} failed")
    print(f"{len(suites)} test suites")

    if total_failed > 0:
        sys.exit(1)


if __name__ == "__main__":
    main()
