// ABOUTME: Batched compilation for Go test suites
// ABOUTME: Compiles all test suites at once for fast execution

package test

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/aeolun/json5"
)

// TestResult represents the result of a single test case
type TestResult struct {
	Description  string      `json:"description"`
	Pass         bool        `json:"pass"`
	Error        string      `json:"error,omitempty"`
	EncodedBytes []byte      `json:"encoded_bytes,omitempty"`
	DecodedValue interface{} `json:"decoded_value,omitempty"`
}

// CompileAndTestBatch compiles all test suites together and runs them
func CompileAndTestBatch(suites []*TestSuite) (map[string][]TestResult, error) {
	// Create temporary directory
	tmpDir, err := os.MkdirTemp("", "binschema-batch-*")
	if err != nil {
		return nil, fmt.Errorf("failed to create temp dir: %w", err)
	}

	// If DEBUG_GENERATED is set, save files to tmp-go/ instead of deleting
	debugDir := os.Getenv("DEBUG_GENERATED")
	if debugDir != "" {
		tmpDir = debugDir
		os.RemoveAll(tmpDir) // Clean old files
		os.MkdirAll(tmpDir, 0755)
	} else {
		defer os.RemoveAll(tmpDir)
	}

	// Track results for suites that fail code generation
	results := make(map[string][]TestResult)

	// Track which suites successfully generated code
	var successfulSuites []*TestSuite
	var typeNamePrefixes []string

	// Generate code for all suites - write each to its own file in main package
	for i, suite := range suites {
		// Skip suites with no test cases - these are schema validation error tests
		// that intentionally test invalid schemas (e.g., duplicate discriminator values)
		if len(suite.TestCases) == 0 {
			continue
		}

		// Skip suites where test_type is a string type alias (no encode/decode methods).
		// Go generator produces bare type aliases (type X = string) for these — encoding
		// is inlined at call sites when used as struct fields, not standalone.
		if isStringTypeAliasSuite(suite) {
			fmt.Fprintf(os.Stderr, "Skipping suite %q: test_type %q is a string type alias (no standalone encode/decode)\n", suite.Name, suite.TestType)
			continue
		}

		code, err := generateGoSource(suite.Schema, suite.TestType)
		if err != nil {
			// Mark all test cases in this suite as failed due to code generation error
			var failedResults []TestResult
			for _, tc := range suite.TestCases {
				failedResults = append(failedResults, TestResult{
					Description: tc.Description,
					Pass:        false,
					Error:       fmt.Sprintf("code generation failed: %v", err),
				})
			}
			results[suite.Name] = failedResults
			continue
		}

		// Prefix type names to avoid conflicts
		prefix := strings.ReplaceAll(suite.Name, "-", "_")

		// Save original code for debugging if DEBUG_GENERATED is set
		// Use .go.orig extension so it doesn't get compiled with go run .
		if debugDir != "" {
			origFilename := fmt.Sprintf("orig_%d.go.orig", i)
			origFile := filepath.Join(tmpDir, origFilename)
			os.WriteFile(origFile, []byte(code), 0644)
		}

		prefixedCode := prefixTypeNames(code, suite.TestType, prefix)

		// Write to separate file (Go allows multiple files in same package/directory)
		filename := fmt.Sprintf("gen_%d_suite.go", i)
		codeFile := filepath.Join(tmpDir, filename)
		if err := os.WriteFile(codeFile, []byte(prefixedCode), 0644); err != nil {
			return nil, fmt.Errorf("failed to write generated code: %w", err)
		}

		// Track successful generation
		successfulSuites = append(successfulSuites, suite)
		typeNamePrefixes = append(typeNamePrefixes, prefix)
	}

	// If no suites generated successfully, return the failure results
	if len(successfulSuites) == 0 {
		return results, nil
	}

	// Generate unified test harness (only for successfully generated suites)
	testHarness := generateBatchedTestHarness(successfulSuites, typeNamePrefixes)
	harnessFile := filepath.Join(tmpDir, "main.go")
	if err := os.WriteFile(harnessFile, []byte(testHarness), 0644); err != nil {
		return nil, fmt.Errorf("failed to write test harness: %w", err)
	}

	// Initialize go.mod
	cmd := exec.Command("go", "mod", "init", "testmodule")
	cmd.Dir = tmpDir
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("failed to init go module: %w", err)
	}

	// Add dependency on binschema runtime
	runtimePath, err := filepath.Abs(".")
	if err != nil {
		return nil, fmt.Errorf("failed to get abs path: %w", err)
	}
	runtimePath = filepath.Dir(runtimePath) // go up to binschema root

	goModPath := filepath.Join(tmpDir, "go.mod")
	goModContent, err := os.ReadFile(goModPath)
	if err != nil {
		return nil, fmt.Errorf("failed to read go.mod: %w", err)
	}

	goModContent = append(goModContent, []byte(fmt.Sprintf("\nreplace github.com/serialexp/binschema => %s\n", runtimePath))...)
	if err := os.WriteFile(goModPath, goModContent, 0644); err != nil {
		return nil, fmt.Errorf("failed to update go.mod: %w", err)
	}

	// Run go get to fetch dependencies
	cmd = exec.Command("go", "get", "github.com/serialexp/binschema/runtime", "github.com/aeolun/json5")
	cmd.Dir = tmpDir
	if output, err := cmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("failed to get dependencies: %w\nOutput: %s", err, output)
	}

	// Run the test harness (only one compilation!)
	cmd = exec.Command("go", "run", ".")
	cmd.Dir = tmpDir
	output, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("failed to run test harness: %w\nOutput: %s", err, output)
	}

	// Parse results - array of arrays, one per suite
	var allResults [][]TestResult
	if err := json5.Unmarshal(output, &allResults); err != nil {
		return nil, fmt.Errorf("failed to parse test results: %w\nOutput: %s", err, output)
	}

	// Map results from test harness back to suite names
	for i, suite := range successfulSuites {
		if i < len(allResults) {
			results[suite.Name] = allResults[i]
		}
	}

	return results, nil
}

// prefixTypeNames adds a prefix to ALL type names and functions to avoid conflicts
func prefixTypeNames(code string, typeName string, prefix string) string {
	// Use regexp to find and prefix ALL type definitions and decode functions
	// This is more robust than string replacement as schemas may define multiple types

	// Prefix all struct type definitions: "type Foo struct" -> "type prefix_Foo struct"
	// Include underscores to handle bitfield struct names like DnsMessage_Flags
	typeDefRegex := regexp.MustCompile(`\btype\s+([A-Z][a-zA-Z0-9_]*)\s+struct`)
	code = typeDefRegex.ReplaceAllStringFunc(code, func(match string) string {
		parts := typeDefRegex.FindStringSubmatch(match)
		if len(parts) >= 2 {
			typeName := parts[1]
			return fmt.Sprintf("type %s_%s struct", prefix, typeName)
		}
		return match
	})

	// Prefix all interface type definitions: "type Foo interface" -> "type prefix_Foo interface"
	interfaceDefRegex := regexp.MustCompile(`\btype\s+([A-Z][a-zA-Z0-9_]*)\s+interface`)
	code = interfaceDefRegex.ReplaceAllStringFunc(code, func(match string) string {
		parts := interfaceDefRegex.FindStringSubmatch(match)
		if len(parts) >= 2 {
			typeName := parts[1]
			return fmt.Sprintf("type %s_%s interface", prefix, typeName)
		}
		return match
	})

	// Prefix enum type definitions: "type Foo uint8/uint16/uint32" -> "type prefix_Foo uint8"
	enumTypeDefRegex := regexp.MustCompile(`\btype\s+([A-Z][a-zA-Z0-9_]*)\s+(uint8|uint16|uint32)\b`)
	code = enumTypeDefRegex.ReplaceAllString(code, fmt.Sprintf("type %s_$1 $2", prefix))

	// Prefix type alias definitions: "type Foo = string" -> "type prefix_Foo = string"
	typeAliasRegex := regexp.MustCompile(`\btype\s+([A-Z][a-zA-Z0-9_]*)\s*=\s*(\w+)`)
	code = typeAliasRegex.ReplaceAllString(code, fmt.Sprintf("type %s_$1 = $2", prefix))

	// Prefix value receiver methods: "func (x Foo)" -> "func (x prefix_Foo)" (no pointer)
	valueReceiverRegex := regexp.MustCompile(`\bfunc\s+\(([a-z]+)\s+([A-Z][a-zA-Z0-9_]*)\)`)
	code = valueReceiverRegex.ReplaceAllString(code, fmt.Sprintf("func ($1 %s_$2)", prefix))

	// Prefix const declarations with type annotations: "\tFooBar Foo = 0" -> "\tprefix_FooBar prefix_Foo = 0"
	constDeclRegex := regexp.MustCompile(`(\t)([A-Z][a-zA-Z0-9_]*)\s+([A-Z][a-zA-Z0-9_]*)\s*=`)
	// IMPORTANT: Use ${N} syntax because $N followed by alphanumeric (e.g., $1enum...) is parsed as one group name
	code = constDeclRegex.ReplaceAllString(code, fmt.Sprintf("${1}%s_${2} %s_${3} =", prefix, prefix))

	// Prefix type conversions: ":= Foo(" or "= Foo(" -> ":= prefix_Foo(" or "= prefix_Foo("
	// Process line-by-line to avoid matching Decode function calls (which look like type conversions syntactically)
	{
		typeConvRegex := regexp.MustCompile(`(=\s*)([A-Z][a-zA-Z0-9_]*)\(`)
		typeConvLines := strings.Split(code, "\n")
		for i, line := range typeConvLines {
			if m := typeConvRegex.FindStringSubmatch(line); m != nil {
				typeName := m[2]
				// Skip decode function calls — these are handled by separate decode regexes
				if strings.HasPrefix(typeName, "Decode") || strings.HasPrefix(typeName, "decode") {
					continue
				}
				// IMPORTANT: Use ${N} syntax because $N followed by alphanumeric is parsed as one group name
				typeConvLines[i] = typeConvRegex.ReplaceAllString(line, fmt.Sprintf("${1}%s_${2}(", prefix))
			}
		}
		code = strings.Join(typeConvLines, "\n")
	}

	// Prefix bare uppercase identifiers in switch case statements: "case FooBar, FooBaz:" -> "case prefix_FooBar, prefix_FooBaz:"
	// Process line by line to handle comma-separated identifiers
	{
		enumLines := strings.Split(code, "\n")
		caseLineRegex := regexp.MustCompile(`^(\s*case\s+)(.+):$`)
		upperIdRegex := regexp.MustCompile(`\b([A-Z][a-zA-Z0-9_]*)\b`)
		for i, line := range enumLines {
			if m := caseLineRegex.FindStringSubmatch(line); m != nil {
				// Replace uppercase identifiers in the case expression (but not Go keywords)
				caseExpr := upperIdRegex.ReplaceAllString(m[2], fmt.Sprintf("%s_$1", prefix))
				enumLines[i] = m[1] + caseExpr + ":"
			}
		}
		code = strings.Join(enumLines, "\n")
	}

	// Prefix all Decode function DEFINITIONS: "func DecodeFoo" -> "func Decodeprefix_Foo"
	// and "func decodeFooWithDecoder" -> "func decodeprefixFooWithDecoder"
	// Note: Decode functions get prefix AFTER Decode, decode helpers get prefix BEFORE decode
	decodeFuncDefRegex := regexp.MustCompile(`(\bfunc\s+)Decode([A-Z][a-zA-Z0-9_]*)`)
	code = decodeFuncDefRegex.ReplaceAllString(code, fmt.Sprintf("${1}Decode%s_${2}", prefix))

	decodeHelperRegex := regexp.MustCompile(`(\bfunc\s+)decode([A-Z][a-zA-Z0-9_]*)`)
	code = decodeHelperRegex.ReplaceAllString(code, fmt.Sprintf("${1}%s_decode${2}", prefix))

	// Prefix type references in function CALLS: "DecodeFoo(" -> "Decodeprefix_Foo("
	// and "decodeFooWithDecoder(" -> "prefix_decodeFooWithDecoder("
	decodeCallRegex := regexp.MustCompile(`\bDecode([A-Z][a-zA-Z0-9_]*)\(`)
	code = decodeCallRegex.ReplaceAllString(code, fmt.Sprintf("Decode%s_${1}(", prefix))

	decodeHelperCallRegex := regexp.MustCompile(`\bdecode([A-Z][a-zA-Z0-9_]*)\(`)
	code = decodeHelperCallRegex.ReplaceAllString(code, fmt.Sprintf("%s_decode${1}(", prefix))

	// Prefix type references carefully to avoid breaking maps and other Go syntax
	// Only prefix: "&Foo{" -> "&prefix_Foo{", "*Foo," -> "*prefix_Foo,", " Foo{" -> " prefix_Foo{"
	// but NOT map[string]Foo or other complex expressions

	// Handle array types: []Type -> []prefix_Type
	code = regexp.MustCompile(`\[\]([A-Z][a-zA-Z0-9_]*)`).ReplaceAllString(code, fmt.Sprintf("[]%s_$1", prefix))

	// Handle &Type{} struct literals
	code = regexp.MustCompile(`&([A-Z][a-zA-Z0-9_]*)\{`).ReplaceAllString(code, fmt.Sprintf("&%s_$1{", prefix))

	// Handle *Type in function parameters/returns (with comma or closing paren after)
	code = regexp.MustCompile(`\*([A-Z][a-zA-Z0-9_]*)([,\)])`).ReplaceAllString(code, fmt.Sprintf("*%s_$1$2", prefix))

	// Handle *Type at end of line (struct field declarations like "Name *String")
	code = regexp.MustCompile(`\*([A-Z][a-zA-Z0-9_]*)(\s*)$`).ReplaceAllStringFunc(code, func(match string) string {
		// Process each line separately to match end of line
		return regexp.MustCompile(`\*([A-Z][a-zA-Z0-9_]*)(\s*)$`).ReplaceAllString(match, fmt.Sprintf("*%s_$1$2", prefix))
	})
	// Actually need to do per-line replacement for end-of-line patterns
	lines := strings.Split(code, "\n")
	for i, line := range lines {
		if regexp.MustCompile(`\s+\*([A-Z][a-zA-Z0-9_]*)$`).MatchString(line) {
			lines[i] = regexp.MustCompile(`(\s+)\*([A-Z][a-zA-Z0-9_]*)$`).ReplaceAllString(line, fmt.Sprintf("$1*%s_$2", prefix))
		}
	}
	code = strings.Join(lines, "\n")

	// Handle type assertions in case statements: "case *Type:" -> "case *prefix_Type:"
	code = regexp.MustCompile(`case\s+\*([A-Z][a-zA-Z0-9_]*):`).ReplaceAllString(code, fmt.Sprintf("case *%s_$1:", prefix))

	// Handle type assertions: elem.(*Type) -> elem.(*prefix_Type) and elem.(Type) -> elem.(prefix_Type)
	code = regexp.MustCompile(`\.\(\*([A-Z][a-zA-Z0-9_]*)\)`).ReplaceAllString(code, fmt.Sprintf(".(*%s_$1)", prefix))
	code = regexp.MustCompile(`\.\(([A-Z][a-zA-Z0-9_]*)\)`).ReplaceAllString(code, fmt.Sprintf(".(%s_$1)", prefix))

	// Handle bare Type in function return types: ) (Type, error) -> ) (prefix_Type, error)
	// Only match when preceded by ) to avoid matching function arguments
	code = regexp.MustCompile(`\)\s*\(([A-Z][a-zA-Z0-9_]*),`).ReplaceAllString(code, fmt.Sprintf(") (%s_$1,", prefix))

	// Handle Type{} struct literals (with space before)
	code = regexp.MustCompile(`\s([A-Z][a-zA-Z0-9_]*)\{`).ReplaceAllString(code, fmt.Sprintf(" %s_$1{", prefix))

	// Prefix method receivers: "func (m *Foo)" -> "func (m *prefix_Foo)"
	methodRegex := regexp.MustCompile(`\bfunc\s+\(([a-z])\s+\*([A-Z][a-zA-Z0-9_]*)\)`)
	code = methodRegex.ReplaceAllStringFunc(code, func(match string) string {
		parts := methodRegex.FindStringSubmatch(match)
		if len(parts) >= 3 {
			receiver := parts[1]
			typeName := parts[2]
			return fmt.Sprintf("func (%s *%s_%s)", receiver, prefix, typeName)
		}
		return match
	})

	// Handle field types in struct definitions: "FieldName TypeName" at end of line
	// Match patterns like "Value Discriminated_union" or "Cname CompressedDomain"
	// Be careful to match full lines to avoid false matches
	fieldTypeRegex := regexp.MustCompile(`(\s+\w+\s+)([A-Z][a-zA-Z0-9_]*)(\s*)$`)
	lines = strings.Split(code, "\n")
	for i, line := range lines {
		// Only process lines that look like field declarations (indent + word + Type)
		if fieldTypeRegex.MatchString(line) {
			lines[i] = fieldTypeRegex.ReplaceAllString(line, fmt.Sprintf("${1}%s_${2}${3}", prefix))
		}
	}
	code = strings.Join(lines, "\n")

	return code
}

func generateBatchedTestHarness(suites []*TestSuite, typePrefixes []string) string {
	harness := `package main

import (
	"bytes"
	"fmt"
	"math"
	"reflect"

	"github.com/aeolun/json5"
)

type TestResult struct {
	Description  string      ` + "`json:\"description\"`" + `
	Pass         bool        ` + "`json:\"pass\"`" + `
	Error        string      ` + "`json:\"error,omitempty\"`" + `
	EncodedBytes []byte      ` + "`json:\"encoded_bytes,omitempty\"`" + `
	DecodedValue interface{} ` + "`json:\"decoded_value,omitempty\"`" + `
}

// Pointer helper functions for optional fields
func ptrUint8(v uint8) *uint8 { return &v }
func ptrUint16(v uint16) *uint16 { return &v }
func ptrUint32(v uint32) *uint32 { return &v }
func ptrUint64(v uint64) *uint64 { return &v }
func ptrInt8(v int8) *int8 { return &v }
func ptrInt16(v int16) *int16 { return &v }
func ptrInt32(v int32) *int32 { return &v }
func ptrInt64(v int64) *int64 { return &v }
func ptrFloat32(v float32) *float32 { return &v }
func ptrFloat64(v float64) *float64 { return &v }
func ptrString(v string) *string { return &v }
func ptrBool(v bool) *bool { return &v }

// sameValue is reflect.DeepEqual, except that NaN equals NaN and the two zeros
// differ.
func sameValue(a, b reflect.Value) bool {
	if !a.IsValid() || !b.IsValid() {
		return a.IsValid() == b.IsValid()
	}
	if a.Type() != b.Type() {
		return false
	}
	switch a.Kind() {
	case reflect.Float32, reflect.Float64:
		x, y := a.Float(), b.Float()
		return math.Float64bits(x) == math.Float64bits(y) || math.IsNaN(x) && math.IsNaN(y)
	case reflect.Pointer, reflect.Interface:
		if a.IsNil() || b.IsNil() {
			return a.IsNil() == b.IsNil()
		}
		return sameValue(a.Elem(), b.Elem())
	case reflect.Struct:
		for i := 0; i < a.NumField(); i++ {
			if !sameValue(a.Field(i), b.Field(i)) {
				return false
			}
		}
		return true
	case reflect.Slice, reflect.Array:
		if a.Kind() == reflect.Slice && a.IsNil() != b.IsNil() || a.Len() != b.Len() {
			return false
		}
		for i := 0; i < a.Len(); i++ {
			if !sameValue(a.Index(i), b.Index(i)) {
				return false
			}
		}
		return true
	case reflect.Map:
		if a.IsNil() != b.IsNil() || a.Len() != b.Len() {
			return false
		}
		for _, key := range a.MapKeys() {
			if !sameValue(a.MapIndex(key), b.MapIndex(key)) {
				return false
			}
		}
		return true
	default:
		return a.Equal(b) // panics on the kinds left, which no generated type has
	}
}

func main() {
	_ = math.Pi
	_ = bytes.Equal // Ensure bytes import is used even for instance-field-only tests
	allResults := [][]TestResult{}

`

	// Generate test code for each suite
	for i, suite := range suites {
		typePrefix := typePrefixes[i]
		prefixedType := typePrefix + "_" + suite.TestType

		// Check if the test type has instance fields
		hasInstanceFields := false
		if types, ok := suite.Schema["types"].(map[string]interface{}); ok {
			if typeDef, ok := types[suite.TestType].(map[string]interface{}); ok {
				if instances, ok := typeDef["instances"].([]interface{}); ok && len(instances) > 0 {
					hasInstanceFields = true
				}
			}
		}

		harness += fmt.Sprintf("\t// Test suite: %s\n", suite.Name)
		harness += "\t{\n"
		harness += "\t\tresults := []TestResult{}\n\n"

		for j, tc := range suite.TestCases {
			// The generated struct carries computed fields for decoding, and Encode
			// recomputes them. Go cannot tell "supplied" from the zero value, so an
			// error case that supplies one is not expressible: reported, never passed.
			if tc.ShouldErrorOnEncode && valueSuppliesComputed(tc.Value, map[string]interface{}{"type": suite.TestType}, suite.Schema) {
				fmt.Fprintf(os.Stderr, "Not run: %s: %s (supplies a computed field, which Encode recomputes)\n", suite.Name, tc.Description)
				continue
			}

			harness += fmt.Sprintf("\t\t// Test case %d: %s\n", j, tc.Description)
			harness += "\t\tfunc() {\n"
			harness += fmt.Sprintf("\t\t\tresult := TestResult{Description: %q}\n", tc.Description)
			harness += "\t\t\tdefer func() {\n"
			harness += "\t\t\t\tif r := recover(); r != nil {\n"
			harness += "\t\t\t\t\tresult.Pass = false\n"
			harness += "\t\t\t\t\tresult.Error = fmt.Sprintf(\"panic: %v\", r)\n"
			harness += "\t\t\t\t}\n"
			harness += "\t\t\t\tresults = append(results, result)\n"
			harness += "\t\t\t}()\n\n"

			// Encode-error case: the value must not encode.
			if tc.ShouldErrorOnEncode {
				harness += generateValueConstructionWithSchema(prefixedType, tc.Value, "testValue", suite, typePrefix)
				harness += "\t\t\tif _, encErr := testValue.Encode(); encErr == nil {\n"
				harness += "\t\t\t\tresult.Error = \"expected encode error but got none\"\n"
				harness += "\t\t\t\treturn\n"
				harness += "\t\t\t}\n"
				harness += "\t\t\tresult.Pass = true\n"
				harness += "\t\t}()\n\n"
				continue
			}

			// Decode-error case: the bytes must not decode.
			if tc.ShouldError {
				harness += fmt.Sprintf("\t\t\texpectedBytes := []byte{%s}\n", formatByteSlice(tc.Bytes))
				harness += fmt.Sprintf("\t\t\t_, decErr := Decode%s(expectedBytes)\n", prefixedType)
				harness += "\t\t\tif decErr == nil {\n"
				harness += "\t\t\t\tresult.Error = \"expected decode error but got none\"\n"
				harness += "\t\t\t\tresult.Pass = false\n"
				harness += "\t\t\t\treturn\n"
				harness += "\t\t\t}\n"
				harness += "\t\t\tresult.Pass = true\n"
				harness += "\t\t}()\n\n"
				continue
			}

			// Generate expected decoded value if different from input
			hasDecodedValue := tc.DecodedValue != nil
			if hasDecodedValue {
				harness += generateValueConstructionWithSchema(prefixedType, tc.DecodedValue, "expectedDecoded", suite, typePrefix)
			}

			// Generate value construction with schema information
			// For types with instance fields AND hasDecodedValue, we only need expectedDecoded
			// Otherwise we need testValue for either encoding or comparison
			needsTestValue := !hasInstanceFields || !hasDecodedValue
			if needsTestValue {
				harness += generateValueConstructionWithSchema(prefixedType, tc.Value, "testValue", suite, typePrefix)
			}

			// Define expectedBytes for types with instance fields (used for decode-only testing).
			// round_trip_only suites have no pinned bytes (non-deterministic codec) — skip it.
			if !tc.RoundTripOnly {
				harness += fmt.Sprintf("\t\t\texpectedBytes := []byte{%s}\n", formatByteSlice(tc.Bytes))
			}

			if hasInstanceFields {
				// For types with instance fields, only test decoding
				// Instance fields are decode-only (data is at different positions in the file)
				harness += "\t\t\t// Instance fields are decode-only - skip encoding comparison\n"
				harness += "\t\t\tresult.EncodedBytes = expectedBytes\n\n"

				// Decode from expected bytes (which contains all data including instance positions)
				harness += fmt.Sprintf("\t\t\tdecoded, decErr := Decode%s(expectedBytes)\n", prefixedType)
				harness += "\t\t\tif decErr != nil {\n"
				harness += "\t\t\t\tresult.Error = fmt.Sprintf(\"decode error: %v\", decErr)\n"
				harness += "\t\t\t\treturn\n"
				harness += "\t\t\t}\n"
				harness += "\t\t\tresult.DecodedValue = decoded\n\n"
			} else {
				// Normal round-trip testing for types without instance fields
				// Encode
				harness += "\t\t\tencoded, encErr := testValue.Encode()\n"
				harness += "\t\t\tif encErr != nil {\n"
				harness += "\t\t\t\tresult.Error = fmt.Sprintf(\"encode error: %v\", encErr)\n"
				harness += "\t\t\t\treturn\n"
				harness += "\t\t\t}\n"
				harness += "\t\t\tresult.EncodedBytes = encoded\n\n"

				harness += "\t\t\tif size := testValue.CalculateSize(); size != len(encoded) {\n"
				harness += "\t\t\t\tresult.Error = fmt.Sprintf(\"CalculateSize() is %d for a value of %d bytes\", size, len(encoded))\n"
				harness += "\t\t\t\treturn\n"
				harness += "\t\t\t}\n\n"

				// Compare bytes (skipped for round_trip_only — codec output is not byte-pinned)
				if !tc.RoundTripOnly {
					harness += "\t\t\tif !bytes.Equal(encoded, expectedBytes) {\n"
					harness += "\t\t\t\tresult.Error = fmt.Sprintf(\"encoded bytes mismatch: got %v, want %v\", encoded, expectedBytes)\n"
					harness += "\t\t\t\tresult.Pass = false\n"
					harness += "\t\t\t\treturn\n"
					harness += "\t\t\t}\n\n"
				}

				// Decode
				harness += fmt.Sprintf("\t\t\tdecoded, decErr := Decode%s(encoded)\n", prefixedType)
				harness += "\t\t\tif decErr != nil {\n"
				harness += "\t\t\t\tresult.Error = fmt.Sprintf(\"decode error: %v\", decErr)\n"
				harness += "\t\t\t\treturn\n"
				harness += "\t\t\t}\n"
				harness += "\t\t\tresult.DecodedValue = decoded\n\n"
			}

			// Compare values - use expectedDecoded if available, otherwise testValue
			if hasDecodedValue {
				harness += "\t\t\tif !sameValue(reflect.ValueOf(decoded), reflect.ValueOf(&expectedDecoded)) {\n"
				harness += "\t\t\t\tresult.Error = fmt.Sprintf(\"decoded value mismatch: got %+v, want %+v\", decoded, expectedDecoded)\n"
			} else {
				harness += "\t\t\tif !sameValue(reflect.ValueOf(decoded), reflect.ValueOf(&testValue)) {\n"
				harness += "\t\t\t\tresult.Error = fmt.Sprintf(\"decoded value mismatch: got %+v, want %+v\", decoded, testValue)\n"
			}
			harness += "\t\t\t\tresult.Pass = false\n"
			harness += "\t\t\t\treturn\n"
			harness += "\t\t\t}\n\n"

			harness += "\t\t\tresult.Pass = true\n"
			harness += "\t\t}()\n\n"
		}

		harness += "\t\tallResults = append(allResults, results)\n"
		harness += "\t}\n\n"
	}

	harness += `
	// Output results as JSON5
	data, err := json5.Marshal(allResults)
	if err != nil {
		panic(err)
	}
	fmt.Println(string(data))
}
`

	return harness
}

// valueSuppliesComputed reports whether a value sets a computed field anywhere.
func valueSuppliesComputed(value interface{}, field map[string]interface{}, schema map[string]interface{}) bool {
	fieldType, _ := field["type"].(string)
	if elements, ok := value.([]interface{}); ok {
		items, _ := field["items"].(map[string]interface{})
		for _, element := range elements {
			if items != nil && valueSuppliesComputed(element, items, schema) {
				return true
			}
		}
		return false
	}
	object, ok := value.(map[string]interface{})
	if !ok {
		return false
	}
	if fieldType == "choice" || fieldType == "discriminated_union" {
		variant, _ := object["type"].(string)
		payload := value
		if inner, ok := object["value"].(map[string]interface{}); ok {
			payload = inner // unions nest the payload; choice fields are flat
		}
		return variant != "" && valueSuppliesComputed(payload, map[string]interface{}{"type": variant}, schema)
	}
	types, _ := schema["types"].(map[string]interface{})
	typeDef, ok := types[fieldType].(map[string]interface{})
	if !ok {
		return false
	}
	sequence, ok := typeDef["sequence"].([]interface{})
	if !ok {
		if aliasOf, _ := typeDef["type"].(string); aliasOf != fieldType {
			return valueSuppliesComputed(value, typeDef, schema)
		}
		return false
	}
	for _, entry := range sequence {
		member, _ := entry.(map[string]interface{})
		name, _ := member["name"].(string)
		memberValue, supplied := object[name]
		if !supplied {
			continue
		}
		if member["computed"] != nil || valueSuppliesComputed(memberValue, member, schema) {
			return true
		}
	}
	return false
}

func generateValueConstructionWithSchema(typeName string, value interface{}, varName string, suite *TestSuite, typePrefix string) string {
	// Get the type definition from the schema
	types, ok := suite.Schema["types"].(map[string]interface{})
	if !ok {
		return generateValueConstructionSimple(typeName, value, varName)
	}

	typeDef, ok := types[suite.TestType].(map[string]interface{})
	if !ok {
		return generateValueConstructionSimple(typeName, value, varName)
	}

	// Check if this is an enum type (type definition where type == "enum")
	// Go generator creates a typed uint, value is just a number
	if typeDefType, _ := typeDef["type"].(string); typeDefType == "enum" {
		if numVal, ok := value.(float64); ok {
			return fmt.Sprintf("\t\t\t%s := %s(%d)\n", varName, typeName, int(numVal))
		}
	}

	// Check if this is a string type alias (type definition where type == "string")
	// Go generator creates a type alias (type X = string) unless used as a discriminated union variant
	if typeDefType, _ := typeDef["type"].(string); typeDefType == "string" {
		if strVal, ok := value.(string); ok {
			// Check if this type is used as a discriminated union variant
			// (those keep struct wrapper, everything else is a type alias)
			if isStringUsedAsVariant(suite.TestType, types) {
				return fmt.Sprintf("\t\t\t%s := %s{Value: %q}\n", varName, typeName, strVal)
			}
			return fmt.Sprintf("\t\t\t%s := %s(%q)\n", varName, typeName, strVal)
		}
	}

	// Check if this is an array type alias (type definition where type == "array")
	// Go generator wraps these in a struct with a Value field
	if typeDefType, _ := typeDef["type"].(string); typeDefType == "array" {
		if arrVal, ok := value.([]interface{}); ok {
			// Get the array item type for proper formatting
			typePrefix := strings.TrimSuffix(typeName, "_"+suite.TestType)
			arrayValue := formatArrayTypeAliasValue(arrVal, typeDef, types, typePrefix, suite.TestType)
			return fmt.Sprintf("\t\t\t%s := %s{Value: %s}\n", varName, typeName, arrayValue)
		}
	}

	valueMap, ok := value.(map[string]interface{})
	if !ok {
		return fmt.Sprintf("\t\t\t%s := %s{}\n", varName, typeName)
	}

	// Build field definitions map from schema (sequence fields)
	fieldDefs := make(map[string]map[string]interface{})
	if sequence, ok := typeDef["sequence"].([]interface{}); ok {
		for _, fieldRaw := range sequence {
			if field, ok := fieldRaw.(map[string]interface{}); ok {
				if name, ok := field["name"].(string); ok {
					fieldDefs[name] = field
				}
			}
		}
	}

	// Build instance field definitions map from schema (position-based fields)
	instanceDefs := make(map[string]map[string]interface{})
	if instances, ok := typeDef["instances"].([]interface{}); ok {
		for _, instanceRaw := range instances {
			if instance, ok := instanceRaw.(map[string]interface{}); ok {
				if name, ok := instance["name"].(string); ok {
					instanceDefs[name] = instance
				}
			}
		}
	}

	// Use the test type as the base name (typePrefix + "_" + baseTypeName = typeName)
	baseTypeName := suite.TestType

	result := fmt.Sprintf("\t\t\t%s := %s{\n", varName, typeName)
	for key, val := range valueMap {
		fieldDef := fieldDefs[key]
		instanceDef := instanceDefs[key]

		// Handle sequence fields
		if fieldDef != nil {
			fieldName := capitalizeFirst(key)
			formattedVal := formatValueWithSchema(val, fieldDef, types, typePrefix, baseTypeName, key)
			if fieldIsPointer(baseTypeName, fieldDef, types) {
				formattedVal = "&" + formattedVal
			}
			result += fmt.Sprintf("\t\t\t\t%s: %s,\n", fieldName, formattedVal)
			continue
		}

		// Handle instance fields (position-based)
		if instanceDef != nil {
			fieldName := capitalizeFirst(key)
			formattedVal := formatInstanceFieldValue(val, instanceDef, types, typePrefix)
			result += fmt.Sprintf("\t\t\t\t%s: %s,\n", fieldName, formattedVal)
			continue
		}

		// Skip fields that don't exist in the schema
	}
	result += "\t\t\t}\n"

	return result
}

// valueTarget is the type whose struct a field holds by value, if any.
func valueTarget(fieldDef map[string]interface{}, types map[string]interface{}) string {
	target, _ := fieldDef["type"].(string)
	switch target {
	case "compressed":
		target, _ = fieldDef["value_type"].(string)
	case "back_reference":
		target, _ = fieldDef["target_type"].(string)
	}
	typeDef, ok := types[target].(map[string]interface{})
	if !ok {
		return ""
	}
	switch typeDef["type"] {
	case "enum", "discriminated_union", "choice":
		return ""
	}
	return target
}

// fieldIsPointer reports whether the generator makes a field of containingType a
// pointer because its type would otherwise hold itself by value.
func fieldIsPointer(containingType string, fieldDef map[string]interface{}, types map[string]interface{}) bool {
	seen := map[string]bool{}
	pending := []string{valueTarget(fieldDef, types)}
	for len(pending) > 0 {
		name := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		if name == "" || seen[name] {
			continue
		}
		if name == containingType {
			return true
		}
		seen[name] = true
		typeDef := types[name].(map[string]interface{})
		members, ok := typeDef["sequence"].([]interface{})
		if !ok {
			members = []interface{}{typeDef}
		}
		for _, member := range members {
			if memberDef, ok := member.(map[string]interface{}); ok {
				pending = append(pending, valueTarget(memberDef, types))
			}
		}
	}
	return false
}

// formatInstanceFieldValue formats an instance field value
// Instance fields are position-based (decoded at specific offsets)
func formatInstanceFieldValue(val interface{}, instanceDef map[string]interface{}, types map[string]interface{}, typePrefix string) string {
	if val == nil {
		return "nil"
	}

	// Get the instance type
	instanceType := instanceDef["type"]

	// Handle inline discriminated union type (type is an object with discriminator and variants)
	if instanceTypeObj, ok := instanceType.(map[string]interface{}); ok {
		if _, hasDiscriminator := instanceTypeObj["discriminator"]; hasDiscriminator {
			// Inline discriminated union - value is map with "type" and "value"
			valMap, ok := val.(map[string]interface{})
			if !ok {
				return "nil"
			}
			variantType, _ := valMap["type"].(string)
			variantValue := valMap["value"]
			goTypeName := typePrefix + "_" + capitalizeFirst(variantType)

			// Format the variant value as a struct
			if variantValMap, ok := variantValue.(map[string]interface{}); ok {
				typeDef, _ := types[variantType].(map[string]interface{})
				return fmt.Sprintf("map[string]interface{}{\"type\": %q, \"value\": &%s}", variantType, formatStructValue(variantValMap, typeDef, types, typePrefix, variantType))
			}
			return fmt.Sprintf("map[string]interface{}{\"type\": %q, \"value\": &%s{}}", variantType, goTypeName)
		}
	}

	// Simple type reference - instanceType is a string
	instanceTypeName, ok := instanceType.(string)
	if !ok {
		return "nil"
	}

	// Check if the type exists in the schema
	typeDef, hasTypeDef := types[instanceTypeName].(map[string]interface{})
	if hasTypeDef {
		typeDefType, _ := typeDef["type"].(string)

		// Handle type aliases (e.g., Uint8: { type: 'uint8' })
		// Go generator wraps these in a struct with a Value field
		if typeDefType != "" && typeDefType != "discriminated_union" && typeDefType != "array" {
			// Check if it's a primitive type alias
			goTypeName := typePrefix + "_" + capitalizeFirst(instanceTypeName)
			formattedVal := formatValueWithType(val, typeDefType)
			return fmt.Sprintf("&%s{Value: %s}", goTypeName, formattedVal)
		}

		// Check for discriminated union type
		if typeDefType == "discriminated_union" {
			// Discriminated union value - formatted as wrapped value
			valMap, ok := val.(map[string]interface{})
			if !ok {
				return "nil"
			}
			return formatDiscriminatedUnionValue(valMap, typeDef, types, typePrefix)
		}

		// Regular struct type - value is a map
		if valMap, ok := val.(map[string]interface{}); ok {
			return "&" + formatStructValue(valMap, typeDef, types, typePrefix, instanceTypeName)
		}
	}

	return "nil"
}

// formatValueWithSchema formats a value using full field definition and schema context
// parentTypeName is the base type name (without prefix) of the parent struct
// fieldName is the name of the field being formatted (for nested type names)
func formatValueWithSchema(val interface{}, fieldDef map[string]interface{}, types map[string]interface{}, typePrefix string, parentTypeName string, fieldName string) string {
	if fieldDef == nil {
		return formatValue(val)
	}

	fieldType, _ := fieldDef["type"].(string)

	// Handle bytes fields - format as []byte{...}
	if fieldType == "bytes" {
		if valSlice, ok := val.([]interface{}); ok {
			if len(valSlice) == 0 {
				return "[]byte{}"
			}
			var elements []string
			for _, elem := range valSlice {
				if f, ok := elem.(float64); ok {
					elements = append(elements, fmt.Sprintf("%d", int(f)))
				}
			}
			return fmt.Sprintf("[]byte{%s}", strings.Join(elements, ", "))
		}
	}

	// Handle inline array fields
	if fieldType == "array" {
		if valSlice, ok := val.([]interface{}); ok {
			return formatArrayWithSchema(valSlice, fieldDef, types, typePrefix, parentTypeName, fieldName)
		}
	}

	// Handle inline bitfield fields
	if fieldType == "bitfield" {
		if valMap, ok := val.(map[string]interface{}); ok {
			return formatBitfieldValue(valMap, typePrefix, parentTypeName, fieldName)
		}
	}

	// Handle inline discriminated_union fields
	if fieldType == "discriminated_union" {
		if valMap, ok := val.(map[string]interface{}); ok {
			return formatDiscriminatedUnionValue(valMap, fieldDef, types, typePrefix)
		}
	}

	// Handle inline choice fields
	if fieldType == "choice" {
		if valMap, ok := val.(map[string]interface{}); ok {
			return formatInlineChoiceValue(valMap, fieldDef, types, typePrefix)
		}
	}

	// Handle optional fields - wrap value in pointer helper
	if fieldType == "optional" {
		if val == nil {
			return "nil"
		}
		// value_type can be a string (type reference) or map (inline type object)
		valueType, _ := fieldDef["value_type"].(string)
		if valueType == "" {
			// Inline type object — extract the inner type
			if vtMap, ok := fieldDef["value_type"].(map[string]interface{}); ok {
				valueType, _ = vtMap["type"].(string)
			}
		}
		formattedVal := formatValueWithType(val, valueType)
		// Use pointer helper function based on value_type
		switch valueType {
		case "uint8":
			return fmt.Sprintf("ptrUint8(uint8(%s))", formattedVal)
		case "uint16":
			return fmt.Sprintf("ptrUint16(uint16(%s))", formattedVal)
		case "uint32":
			return fmt.Sprintf("ptrUint32(uint32(%s))", formattedVal)
		case "uint64":
			return fmt.Sprintf("ptrUint64(uint64(%s))", formattedVal)
		case "int8":
			return fmt.Sprintf("ptrInt8(int8(%s))", formattedVal)
		case "int16":
			return fmt.Sprintf("ptrInt16(int16(%s))", formattedVal)
		case "int32":
			return fmt.Sprintf("ptrInt32(int32(%s))", formattedVal)
		case "int64":
			return fmt.Sprintf("ptrInt64(int64(%s))", formattedVal)
		case "float32":
			return fmt.Sprintf("ptrFloat32(float32(%s))", formattedVal)
		case "float64":
			return fmt.Sprintf("ptrFloat64(float64(%s))", formattedVal)
		case "string":
			return fmt.Sprintf("ptrString(%s)", formattedVal)
		case "bool":
			return fmt.Sprintf("ptrBool(%s)", formattedVal)
		case "bytes":
			// Optional<bytes>: format as &[]byte{...}
			if valSlice, ok := val.([]interface{}); ok {
				if len(valSlice) == 0 {
					return "&[]byte{}"
				}
				var elements []string
				for _, elem := range valSlice {
					if f, ok := elem.(float64); ok {
						elements = append(elements, fmt.Sprintf("%d", int(f)))
					}
				}
				return fmt.Sprintf("&[]byte{%s}", strings.Join(elements, ", "))
			}
			return formattedVal
		default:
			// For type references (structs), format and take address
			if typeDef, hasTypeDef := types[valueType].(map[string]interface{}); hasTypeDef {
				typeDefType, _ := typeDef["type"].(string)
				goTypeName := typePrefix + "_" + capitalizeFirst(valueType)

				// Type reference to string type
				if typeDefType == "string" {
					if strVal, ok := val.(string); ok {
						if isStringUsedAsVariant(valueType, types) {
							return fmt.Sprintf("&%s{Value: %q}", goTypeName, strVal)
						}
						return fmt.Sprintf("ptrString(%q)", strVal)
					}
				}

				// Type reference to struct type - value is a map
				if valMap, ok := val.(map[string]interface{}); ok {
					return "&" + formatStructValue(valMap, typeDef, types, typePrefix, valueType)
				}
			}
			return formattedVal
		}
	}

	// Handle compressed fields - the decoded value is the inner type (the
	// uncompressed_size/length framing is consumed, not part of the value).
	if fieldType == "compressed" {
		valueType, _ := fieldDef["value_type"].(string)
		if valueType != "" {
			if innerTypeDef, ok := types[valueType].(map[string]interface{}); ok {
				if valMap, ok := val.(map[string]interface{}); ok {
					return formatStructValue(valMap, innerTypeDef, types, typePrefix, valueType)
				}
			}
		}
	}

	// Handle type references (field type is a name in types map)
	if typeDef, hasTypeDef := types[fieldType].(map[string]interface{}); hasTypeDef {
		typeDefType, _ := typeDef["type"].(string)

		// Handle type reference to enum type - value is just a number
		if typeDefType == "enum" {
			goTypeName := typePrefix + "_" + capitalizeFirst(fieldType)
			if numVal, ok := val.(float64); ok {
				return fmt.Sprintf("%s(%d)", goTypeName, int(numVal))
			}
		}

		// Handle type reference to string type
		if typeDefType == "string" {
			if strVal, ok := val.(string); ok {
				if isStringUsedAsVariant(fieldType, types) {
					goTypeName := typePrefix + "_" + capitalizeFirst(fieldType)
					return fmt.Sprintf("%s{Value: %q}", goTypeName, strVal)
				}
				return fmt.Sprintf("%q", strVal)
			}
		}

		// Handle type reference to array type (e.g., CompressedDomain -> array of CompressedLabel)
		// Go generator wraps array type aliases in a struct with a Value field
		if typeDefType == "array" {
			if valSlice, ok := val.([]interface{}); ok {
				goTypeName := typePrefix + "_" + capitalizeFirst(fieldType)
				arrayVal := formatArrayTypeAliasValue(valSlice, typeDef, types, typePrefix, fieldType)
				return fmt.Sprintf("%s{Value: %s}", goTypeName, arrayVal)
			}
		}

		// Handle type reference to discriminated_union type
		if typeDefType == "discriminated_union" {
			if valMap, ok := val.(map[string]interface{}); ok {
				return formatDiscriminatedUnionValue(valMap, typeDef, types, typePrefix)
			}
		}

		// Handle type alias to another user-defined type (e.g., Realm -> KerberosString)
		// Go generator wraps these in a struct with a Value field
		if aliasedTypeDef, hasAliasedType := types[typeDefType].(map[string]interface{}); hasAliasedType {
			goTypeName := typePrefix + "_" + fieldType
			if valMap, ok := val.(map[string]interface{}); ok {
				innerValue := formatStructValue(valMap, aliasedTypeDef, types, typePrefix, typeDefType)
				return fmt.Sprintf("%s{Value: %s}", goTypeName, innerValue)
			}
		}

		// Handle type reference to struct type
		if valMap, ok := val.(map[string]interface{}); ok {
			return formatStructValue(valMap, typeDef, types, typePrefix, fieldType)
		}
	}

	// For other types, use existing formatValueWithType
	return formatValueWithType(val, fieldType)
}

// isStringTypeAliasSuite checks if a suite's test_type resolves to a bare string type alias
// (no standalone encode/decode methods in generated Go code).
func isStringTypeAliasSuite(suite *TestSuite) bool {
	if len(suite.TestCases) == 0 {
		return false
	}
	types, ok := suite.Schema["types"].(map[string]interface{})
	if !ok {
		return false
	}
	typeDef, ok := types[suite.TestType].(map[string]interface{})
	if !ok {
		return false
	}
	typeDefType, _ := typeDef["type"].(string)
	if typeDefType != "string" {
		return false
	}
	return !isStringUsedAsVariant(suite.TestType, types)
}

// isStringUsedAsVariant checks if a string type is used as a discriminated union variant
// in any type within the schema. Types used as variants need struct wrappers, not type aliases.
func isStringUsedAsVariant(typeName string, types map[string]interface{}) bool {
	for _, typeDef := range types {
		tdef, ok := typeDef.(map[string]interface{})
		if !ok {
			continue
		}
		// Check top-level variants (discriminated union type)
		if variants, ok := tdef["variants"].([]interface{}); ok {
			for _, v := range variants {
				if vm, ok := v.(map[string]interface{}); ok {
					if vt, _ := vm["type"].(string); vt == typeName {
						return true
					}
				}
			}
		}
		// Check sequence fields for inline discriminated unions and choice arrays
		if seq, ok := tdef["sequence"].([]interface{}); ok {
			for _, fieldRaw := range seq {
				field, ok := fieldRaw.(map[string]interface{})
				if !ok {
					continue
				}
				// Inline discriminated union field
				if ft, _ := field["type"].(string); ft == "discriminated_union" {
					if variants, ok := field["variants"].([]interface{}); ok {
						for _, v := range variants {
							if vm, ok := v.(map[string]interface{}); ok {
								if vt, _ := vm["type"].(string); vt == typeName {
									return true
								}
							}
						}
					}
				}
				// Array with choice items
				if ft, _ := field["type"].(string); ft == "array" {
					if items, ok := field["items"].(map[string]interface{}); ok {
						if it, _ := items["type"].(string); it == "choice" {
							if choices, ok := items["choices"].([]interface{}); ok {
								for _, c := range choices {
									if cm, ok := c.(map[string]interface{}); ok {
										if ct, _ := cm["type"].(string); ct == typeName {
											return true
										}
									}
								}
							}
						}
					}
				}
				// Inline choice field
				if ft, _ := field["type"].(string); ft == "choice" {
					if choices, ok := field["choices"].([]interface{}); ok {
						for _, c := range choices {
							if cm, ok := c.(map[string]interface{}); ok {
								if ct, _ := cm["type"].(string); ct == typeName {
									return true
								}
							}
						}
					}
				}
			}
		}
	}
	return false
}

// formatArrayWithSchema formats an array using schema info (handles choice types)
// schemaTypeName is the name of the containing type in the schema (e.g., "EncryptedData")
// fieldName is the name of the array field (e.g., "fields")
func formatArrayWithSchema(arr []interface{}, fieldDef map[string]interface{}, types map[string]interface{}, typePrefix string, schemaTypeName string, fieldName string) string {
	items, ok := fieldDef["items"].(map[string]interface{})
	if !ok {
		return formatValue(arr)
	}

	itemType, _ := items["type"].(string)

	// Handle inline choice type arrays
	if itemType == "choice" {
		return formatChoiceArray(arr, items, types, typePrefix, schemaTypeName, fieldName)
	}

	// Handle inline discriminated_union type arrays
	if itemType == "discriminated_union" {
		return formatDiscriminatedUnionArray(arr, items, types, typePrefix)
	}

	// Handle nested arrays (2D arrays, etc.)
	if itemType == "array" {
		// An empty row is its type followed by {}.
		rowType := strings.TrimSuffix(formatArrayWithSchema([]interface{}{}, items, types, typePrefix, schemaTypeName, fieldName), "{}")
		var rows []string
		for _, row := range arr {
			if rowArr, ok := row.([]interface{}); ok {
				rows = append(rows, formatArrayWithSchema(rowArr, items, types, typePrefix, schemaTypeName, fieldName))
			}
		}
		return fmt.Sprintf("[]%s{%s}", rowType, strings.Join(rows, ", "))
	}

	// Handle type references
	if typeDef, hasTypeDef := types[itemType].(map[string]interface{}); hasTypeDef {
		typeDefType, _ := typeDef["type"].(string)

		// Handle reference to discriminated_union type (e.g., CompressedLabel)
		if typeDefType == "discriminated_union" {
			// Use the typed version with the type name
			return formatDiscriminatedUnionArrayTyped(arr, typeDef, types, typePrefix, itemType)
		}

		// Handle reference to string type alias (e.g., Label)
		if typeDefType == "string" {
			if isStringUsedAsVariant(itemType, types) {
				// String type used as discriminated union variant — struct wrapper
				goTypeName := typePrefix + "_" + capitalizeFirst(itemType)
				if len(arr) == 0 {
					return fmt.Sprintf("[]%s{}", goTypeName)
				}
				result := fmt.Sprintf("[]%s{\n", goTypeName)
				for _, elem := range arr {
					if strVal, ok := elem.(string); ok {
						result += fmt.Sprintf("\t\t\t\t\t{Value: %q},\n", strVal)
					}
				}
				result += "\t\t\t\t}"
				return result
			}
			// String type alias — []string
			if len(arr) == 0 {
				return "[]string{}"
			}
			result := "[]string{\n"
			for _, elem := range arr {
				if strVal, ok := elem.(string); ok {
					result += fmt.Sprintf("\t\t\t\t\t%q,\n", strVal)
				}
			}
			result += "\t\t\t\t}"
			return result
		}

		// Handle reference to struct type
		goTypeName := typePrefix + "_" + capitalizeFirst(itemType)
		if len(arr) == 0 {
			return fmt.Sprintf("[]%s{}", goTypeName)
		}
		result := fmt.Sprintf("[]%s{\n", goTypeName)
		for _, elem := range arr {
			if elemMap, ok := elem.(map[string]interface{}); ok {
				result += "\t\t\t\t\t" + formatStructValue(elemMap, typeDef, types, typePrefix, itemType) + ",\n"
			} else if elemArr, ok := elem.([]interface{}); ok && typeDefType == "array" {
				result += "\t\t\t\t\t{Value: " + formatArrayTypeAliasValue(elemArr, typeDef, types, typePrefix, itemType) + "},\n"
			}
		}
		result += "\t\t\t\t}"
		return result
	}

	// Primitive arrays - use element type from schema
	if isPrimitiveType(itemType) {
		goElemType := mapPrimitiveType(itemType)
		if itemType == "bit" || itemType == "int" {
			size, _ := items["size"].(float64)
			goElemType = bitItemGoType(itemType, int(size))
		}
		if len(arr) == 0 {
			return fmt.Sprintf("[]%s{}", goElemType)
		}
		var elements []string
		for _, elem := range arr {
			elements = append(elements, formatValueWithType(elem, itemType))
		}
		return fmt.Sprintf("[]%s{%s}", goElemType, strings.Join(elements, ", "))
	}

	// Variable-length integer arrays: signed encodings (zigzag, leb128_signed)
	// decode to int64; the unsigned encodings (der/leb128/ebml/vlq) use uint64.
	if itemType == "varlength" {
		encoding, _ := items["encoding"].(string)
		goElemType := "uint64"
		if encoding == "zigzag" || encoding == "leb128_signed" {
			goElemType = "int64"
		}
		if len(arr) == 0 {
			return fmt.Sprintf("[]%s{}", goElemType)
		}
		var elements []string
		for _, elem := range arr {
			elements = append(elements, formatValueWithType(elem, goElemType))
		}
		return fmt.Sprintf("[]%s{%s}", goElemType, strings.Join(elements, ", "))
	}

	// String arrays (inline string items, not type references)
	if itemType == "string" {
		if len(arr) == 0 {
			return "[]string{}"
		}
		var elements []string
		for _, elem := range arr {
			if strVal, ok := elem.(string); ok {
				elements = append(elements, fmt.Sprintf("%q", strVal))
			} else {
				elements = append(elements, formatValueWithType(elem, "string"))
			}
		}
		return fmt.Sprintf("[]string{%s}", strings.Join(elements, ", "))
	}

	// Fallback for unknown types
	return formatValueWithType(arr, "array")
}

// formatArrayTypeAliasValue formats an array for a type alias (e.g., CompressedDomain with items of CompressedLabel)
func formatArrayTypeAliasValue(arr []interface{}, typeDef map[string]interface{}, types map[string]interface{}, typePrefix string, arrayTypeName string) string {
	items, ok := typeDef["items"].(map[string]interface{})
	if !ok {
		return formatValue(arr)
	}

	itemType, _ := items["type"].(string)

	// Handle reference to discriminated_union type (e.g., CompressedLabel)
	if itemTypeDef, hasTypeDef := types[itemType].(map[string]interface{}); hasTypeDef {
		typeDefType, _ := itemTypeDef["type"].(string)
		if typeDefType == "discriminated_union" {
			return formatDiscriminatedUnionArrayTyped(arr, itemTypeDef, types, typePrefix, itemType)
		}
	}

	// Handle inline discriminated_union
	if itemType == "discriminated_union" {
		// For inline discriminated_union, we still need to figure out a good type name
		return formatDiscriminatedUnionArray(arr, items, types, typePrefix)
	}

	// For other types, use formatArrayWithSchema
	// Note: For type aliases, the "containing type" is the type alias itself
	return formatArrayWithSchema(arr, typeDef, types, typePrefix, arrayTypeName, "value")
}

// formatDiscriminatedUnionArrayTyped formats an array of discriminated union values with a proper Go type
func formatDiscriminatedUnionArrayTyped(arr []interface{}, unionDef map[string]interface{}, types map[string]interface{}, typePrefix string, unionTypeName string) string {
	goTypeName := typePrefix + "_" + capitalizeFirst(unionTypeName)

	if len(arr) == 0 {
		return fmt.Sprintf("[]%s{}", goTypeName)
	}

	result := fmt.Sprintf("[]%s{\n", goTypeName)
	for _, elem := range arr {
		if elemMap, ok := elem.(map[string]interface{}); ok {
			result += "\t\t\t\t\t" + formatDiscriminatedUnionValue(elemMap, unionDef, types, typePrefix) + ",\n"
		} else {
			result += fmt.Sprintf("\t\t\t\t\t%v,\n", formatValue(elem))
		}
	}
	result += "\t\t\t\t}"
	return result
}

// formatDiscriminatedUnionArray formats an array of discriminated union values (legacy, uses interface{})
func formatDiscriminatedUnionArray(arr []interface{}, unionDef map[string]interface{}, types map[string]interface{}, typePrefix string) string {
	// For inline discriminated unions without a type name, use interface{}
	if len(arr) == 0 {
		return "nil"
	}

	result := "[]interface{}{\n"
	for _, elem := range arr {
		if elemMap, ok := elem.(map[string]interface{}); ok {
			result += "\t\t\t\t\t" + formatDiscriminatedUnionValue(elemMap, unionDef, types, typePrefix) + ",\n"
		} else {
			result += fmt.Sprintf("\t\t\t\t\t%v,\n", formatValue(elem))
		}
	}
	result += "\t\t\t\t}"
	return result
}

// formatBitfieldValue formats a bitfield struct value
// parentTypeName is the name of the struct containing the bitfield field
// fieldName is the name of the bitfield field (used to derive the struct type name)
func formatBitfieldValue(val map[string]interface{}, typePrefix string, parentTypeName string, fieldName string) string {
	// The Go generator names bitfield structs as ParentType_FieldName
	goTypeName := typePrefix + "_" + parentTypeName + "_" + capitalizeFirst(fieldName)
	result := goTypeName + "{"
	var fields []string
	for key, v := range val {
		goFieldName := capitalizeFirst(key)
		fields = append(fields, fmt.Sprintf("%s: %s", goFieldName, formatValueWithType(v, "uint64")))
	}
	// Sort for deterministic output
	sort.Strings(fields)
	result += strings.Join(fields, ", ")
	result += "}"
	return result
}

// formatDiscriminatedUnionValue formats a discriminated union value
// The value has format: {type: "VariantName", value: {...}}
// formatInlineChoiceValue formats a choice value used as a direct sequence field.
// Choice values are flat maps: {type: "VariantName", field1: val1, field2: val2, ...}
// Unlike discriminated_union which wraps in {type, value}, choice fields are flat.
func formatInlineChoiceValue(val map[string]interface{}, choiceDef map[string]interface{}, types map[string]interface{}, typePrefix string) string {
	variantType, _ := val["type"].(string)
	if variantType == "" {
		return formatValue(val)
	}

	// Look up the variant type definition
	variantTypeDef, _ := types[variantType].(map[string]interface{})
	if variantTypeDef == nil {
		return formatValue(val)
	}

	// Variant struct construction is identical to a regular struct value;
	// delegate so we get bytes/optional/type-reference handling for free
	// instead of reinventing the per-field-type dispatch and emitting
	// `[]int{…}` for bytes or bare `OptionalUint64{…}` for nested types.
	return "&" + formatStructValue(val, variantTypeDef, types, typePrefix, variantType)
}

func formatDiscriminatedUnionValue(val map[string]interface{}, unionDef map[string]interface{}, types map[string]interface{}, typePrefix string) string {
	variantType, _ := val["type"].(string)
	variantValue := val["value"]

	if variantType == "" {
		return formatValue(val)
	}

	// Look up the variant type definition
	variantTypeDef, _ := types[variantType].(map[string]interface{})
	goTypeName := typePrefix + "_" + capitalizeFirst(variantType)

	// If variant value is a map (struct), format it as struct literal
	if valMap, ok := variantValue.(map[string]interface{}); ok && variantTypeDef != nil {
		return "&" + formatStructValue(valMap, variantTypeDef, types, typePrefix, variantType)
	}

	// If variant value is a simple type (like string for Label)
	if variantTypeDef != nil {
		typeDefType, _ := variantTypeDef["type"].(string)

		if typeDefType == "string" {
			if strVal, ok := variantValue.(string); ok {
				return fmt.Sprintf("&%s{Value: %q}", goTypeName, strVal)
			}
		}

		// Handle back_reference types - wrap value in target type struct
		if typeDefType == "back_reference" {
			targetType, _ := variantTypeDef["target_type"].(string)
			if targetType != "" {
				goTargetTypeName := typePrefix + "_" + capitalizeFirst(targetType)
				// Look up target type definition
				targetTypeDef, _ := types[targetType].(map[string]interface{})
				if targetTypeDef != nil {
					targetTypeType, _ := targetTypeDef["type"].(string)
					// If target type is a string, wrap the value appropriately
					if targetTypeType == "string" {
						if strVal, ok := variantValue.(string); ok {
							return fmt.Sprintf("&%s{Value: %s{Value: %q}}", goTypeName, goTargetTypeName, strVal)
						}
					}
					// If target value is a map (struct), format it as nested struct
					if valMap, ok := variantValue.(map[string]interface{}); ok {
						innerValue := formatStructValue(valMap, targetTypeDef, types, typePrefix, targetType)
						return fmt.Sprintf("&%s{Value: %s}", goTypeName, innerValue)
					}
				}
			}
		}
	}

	// Fallback
	return fmt.Sprintf("&%s{}", goTypeName)
}

// formatChoiceArray formats an array of choice type items
// schemaTypeName is the containing type name (e.g., "EncryptedData")
// fieldName is the array field name (e.g., "fields")
func formatChoiceArray(arr []interface{}, items map[string]interface{}, types map[string]interface{}, typePrefix string, schemaTypeName string, fieldName string) string {
	// Build the unique interface name: ${typePrefix}_${schemaTypeName}_${FieldName}_Choice
	goFieldName := capitalizeFirst(fieldName)
	choiceInterfaceName := fmt.Sprintf("%s_%s_%s_Choice", typePrefix, schemaTypeName, goFieldName)

	if len(arr) == 0 {
		return fmt.Sprintf("[]%s{}", choiceInterfaceName)
	}

	result := fmt.Sprintf("[]%s{\n", choiceInterfaceName)
	for _, elem := range arr {
		if elemMap, ok := elem.(map[string]interface{}); ok {
			// Get the "type" field from element to determine which variant
			variantType, _ := elemMap["type"].(string)
			if variantType != "" {
				if typeDef, ok := types[variantType].(map[string]interface{}); ok {
					// Use the variant type name directly (preserve underscores)
					goTypeName := typePrefix + "_" + variantType
					// Format as pointer to satisfy interface
					result += "\t\t\t\t\t&" + goTypeName + "{\n"
					if sequence, ok := typeDef["sequence"].([]interface{}); ok {
						for _, fieldRaw := range sequence {
							if field, ok := fieldRaw.(map[string]interface{}); ok {
								fieldName, _ := field["name"].(string)
								if fieldVal, hasVal := elemMap[fieldName]; hasVal {
									goFieldName := capitalizeFirst(fieldName)
									fieldType, _ := field["type"].(string)

									// Handle array fields with schema context
									if fieldType == "array" {
										if arrVal, ok := fieldVal.([]interface{}); ok {
											result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formatArrayWithSchema(arrVal, field, types, typePrefix, variantType, fieldName))
											continue
										}
									}

									// Handle inline bitfield fields
									if fieldType == "bitfield" {
										if bitfieldVal, ok := fieldVal.(map[string]interface{}); ok {
											result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formatBitfieldValue(bitfieldVal, typePrefix, capitalizeFirst(variantType), fieldName))
											continue
										}
									}

									// Handle inline discriminated_union fields
									if fieldType == "discriminated_union" {
										if unionVal, ok := fieldVal.(map[string]interface{}); ok {
											result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formatDiscriminatedUnionValue(unionVal, field, types, typePrefix))
											continue
										}
									}

									// Handle type references (field type is a name in types map)
									if referencedTypeDef, hasTypeDef := types[fieldType].(map[string]interface{}); hasTypeDef {
										refTypeType, _ := referencedTypeDef["type"].(string)

										// Type reference to string type
										if refTypeType == "string" {
											if strVal, ok := fieldVal.(string); ok {
												if isStringUsedAsVariant(fieldType, types) {
													refGoTypeName := typePrefix + "_" + capitalizeFirst(fieldType)
													result += fmt.Sprintf("\t\t\t\t\t\t%s: %s{Value: %q},\n", goFieldName, refGoTypeName, strVal)
												} else {
													result += fmt.Sprintf("\t\t\t\t\t\t%s: %q,\n", goFieldName, strVal)
												}
												continue
											}
										}

										// Type reference to array type (e.g., CompressedDomain)
										if refTypeType == "array" {
											if arrVal, ok := fieldVal.([]interface{}); ok {
												refGoTypeName := typePrefix + "_" + capitalizeFirst(fieldType)
												arrayVal := formatArrayTypeAliasValue(arrVal, referencedTypeDef, types, typePrefix, fieldType)
												result += fmt.Sprintf("\t\t\t\t\t\t%s: %s{Value: %s},\n", goFieldName, refGoTypeName, arrayVal)
												continue
											}
										}

										// Type reference to discriminated_union type
										if refTypeType == "discriminated_union" {
											if unionVal, ok := fieldVal.(map[string]interface{}); ok {
												result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formatDiscriminatedUnionValue(unionVal, referencedTypeDef, types, typePrefix))
												continue
											}
										}

										// Type alias to another user-defined type (e.g., Realm -> KerberosString)
										// Go generator wraps these in a struct with a Value field
										if aliasedTypeDef, hasAliasedType := types[refTypeType].(map[string]interface{}); hasAliasedType {
											refGoTypeName := typePrefix + "_" + fieldType
											if nestedMap, ok := fieldVal.(map[string]interface{}); ok {
												innerValue := formatStructValue(nestedMap, aliasedTypeDef, types, typePrefix, refTypeType)
												result += fmt.Sprintf("\t\t\t\t\t\t%s: %s{Value: %s},\n", goFieldName, refGoTypeName, innerValue)
												continue
											}
										}

										// Type reference to struct type (has sequence)
										if nestedMap, ok := fieldVal.(map[string]interface{}); ok {
											result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formatStructValue(nestedMap, referencedTypeDef, types, typePrefix, fieldType))
											continue
										}
									}

									result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formatValueWithType(fieldVal, fieldType))
								}
							}
						}
					}
					result += "\t\t\t\t\t},\n"
					continue
				}
			}
			// Fallback
			result += fmt.Sprintf("\t\t\t\t\t%v,\n", formatValue(elem))
		}
	}
	result += "\t\t\t\t}"
	return result
}

// formatStructValue formats a struct value with schema context
func formatStructValue(val map[string]interface{}, typeDef map[string]interface{}, types map[string]interface{}, typePrefix string, typeName string) string {
	// Use the type name directly (preserve underscores) since generated code preserves them
	goTypeName := typePrefix + "_" + typeName
	result := goTypeName + "{\n"

	if sequence, ok := typeDef["sequence"].([]interface{}); ok {
		for _, fieldRaw := range sequence {
			if field, ok := fieldRaw.(map[string]interface{}); ok {
				fieldName, _ := field["name"].(string)
				if fieldVal, hasVal := val[fieldName]; hasVal {
					goFieldName := capitalizeFirst(fieldName)
					fieldType, _ := field["type"].(string)

					// Check for bytes field — generated Go type is `[]byte`,
					// so a bare `[]int{…}` literal (the default for an
					// integer slice) won't typecheck. Mirror the formatting
					// in formatValueWithSchema's bytes case.
					if fieldType == "bytes" {
						if valSlice, ok := fieldVal.([]interface{}); ok {
							if len(valSlice) == 0 {
								result += fmt.Sprintf("\t\t\t\t\t\t%s: []byte{},\n", goFieldName)
							} else {
								var elems []string
								for _, e := range valSlice {
									if f, ok := e.(float64); ok {
										elems = append(elems, fmt.Sprintf("%d", int(f)))
									}
								}
								result += fmt.Sprintf("\t\t\t\t\t\t%s: []byte{%s},\n", goFieldName, strings.Join(elems, ", "))
							}
							continue
						}
					}

					// Check for inline array field
					if fieldType == "array" {
						if arrVal, ok := fieldVal.([]interface{}); ok {
							result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formatArrayWithSchema(arrVal, field, types, typePrefix, typeName, fieldName))
							continue
						}
					}

					// Check for inline bitfield field
					if fieldType == "bitfield" {
						if bitfieldVal, ok := fieldVal.(map[string]interface{}); ok {
							result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formatBitfieldValue(bitfieldVal, typePrefix, capitalizeFirst(typeName), fieldName))
							continue
						}
					}

					// Check for inline discriminated_union field
					if fieldType == "discriminated_union" {
						if unionVal, ok := fieldVal.(map[string]interface{}); ok {
							result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formatDiscriminatedUnionValue(unionVal, field, types, typePrefix))
							continue
						}
					}
					// Check for inline choice field
					if fieldType == "choice" {
						if choiceVal, ok := fieldVal.(map[string]interface{}); ok {
							result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formatInlineChoiceValue(choiceVal, field, types, typePrefix))
							continue
						}
					}


					// The generated field is a pointer where the type contains itself
					if fieldIsPointer(typeName, field, types) {
						formattedVal := formatValueWithSchema(fieldVal, field, types, typePrefix, typeName, fieldName)
						result += fmt.Sprintf("\t\t\t\t\t\t%s: &%s,\n", goFieldName, formattedVal)
						continue
					}

					// Check for optional field - wrap value in pointer helper
					if fieldType == "optional" || fieldType == "compressed" {
						formattedVal := formatValueWithSchema(fieldVal, field, types, typePrefix, typeName, fieldName)
						result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formattedVal)
						continue
					}

					// Check for type references (field type is a name in types map)
					if referencedTypeDef, hasTypeDef := types[fieldType].(map[string]interface{}); hasTypeDef {
						refTypeType, _ := referencedTypeDef["type"].(string)

						// Type reference to string type
						if refTypeType == "string" {
							if strVal, ok := fieldVal.(string); ok {
								if isStringUsedAsVariant(fieldType, types) {
									goTypeName := typePrefix + "_" + capitalizeFirst(fieldType)
									result += fmt.Sprintf("\t\t\t\t\t\t%s: %s{Value: %q},\n", goFieldName, goTypeName, strVal)
								} else {
									result += fmt.Sprintf("\t\t\t\t\t\t%s: %q,\n", goFieldName, strVal)
								}
								continue
							}
						}

						// Type reference to array type (e.g., CompressedDomain)
						// Go generator wraps array type aliases in a struct with a Value field
						if refTypeType == "array" {
							if arrVal, ok := fieldVal.([]interface{}); ok {
								goTypeName := typePrefix + "_" + capitalizeFirst(fieldType)
								arrayVal := formatArrayTypeAliasValue(arrVal, referencedTypeDef, types, typePrefix, fieldType)
								result += fmt.Sprintf("\t\t\t\t\t\t%s: %s{Value: %s},\n", goFieldName, goTypeName, arrayVal)
								continue
							}
						}

						// Type reference to discriminated_union type
						if refTypeType == "discriminated_union" {
							if unionVal, ok := fieldVal.(map[string]interface{}); ok {
								result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formatDiscriminatedUnionValue(unionVal, referencedTypeDef, types, typePrefix))
								continue
							}
						}

						// Type alias to another user-defined type (e.g., Realm -> KerberosString)
						// Go generator wraps these in a struct with a Value field
						if aliasedTypeDef, hasAliasedType := types[refTypeType].(map[string]interface{}); hasAliasedType {
							goTypeName := typePrefix + "_" + fieldType
							if nestedMap, ok := fieldVal.(map[string]interface{}); ok {
								innerValue := formatStructValue(nestedMap, aliasedTypeDef, types, typePrefix, refTypeType)
								result += fmt.Sprintf("\t\t\t\t\t\t%s: %s{Value: %s},\n", goFieldName, goTypeName, innerValue)
								continue
							}
						}

						// Type reference to struct type (has sequence)
						if nestedMap, ok := fieldVal.(map[string]interface{}); ok {
							result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formatStructValue(nestedMap, referencedTypeDef, types, typePrefix, fieldType))
							continue
						}
					}

					result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formatValueWithType(fieldVal, fieldType))
				}
			}
		}
	}

	// Handle instance fields (position-based fields)
	if instances, ok := typeDef["instances"].([]interface{}); ok {
		for _, instanceRaw := range instances {
			if instance, ok := instanceRaw.(map[string]interface{}); ok {
				instanceName, _ := instance["name"].(string)
				if instanceVal, hasVal := val[instanceName]; hasVal {
					goFieldName := capitalizeFirst(instanceName)
					formattedVal := formatInstanceFieldValue(instanceVal, instance, types, typePrefix)
					result += fmt.Sprintf("\t\t\t\t\t\t%s: %s,\n", goFieldName, formattedVal)
				}
			}
		}
	}

	result += "\t\t\t\t\t}"
	return result
}

func generateValueConstructionSimple(typeName string, value interface{}, varName string) string {
	valueMap, ok := value.(map[string]interface{})
	if !ok {
		return fmt.Sprintf("\t\t\t%s := %s{}\n", varName, typeName)
	}

	result := fmt.Sprintf("\t\t\t%s := %s{\n", varName, typeName)
	for key, val := range valueMap {
		fieldName := capitalizeFirst(key)
		result += fmt.Sprintf("\t\t\t\t%s: %s,\n", fieldName, formatValue(val))
	}
	result += "\t\t\t}\n"

	return result
}

// generateGoSource generates Go code from a schema by calling the CLI
func generateGoSource(schema map[string]interface{}, typeName string) (string, error) {
	tmpDir, err := os.MkdirTemp("", "binschema-go-gen-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(tmpDir)

	schemaFile := filepath.Join(tmpDir, "schema.json")
	schemaBytes, err := json.MarshalIndent(schema, "", "  ")
	if err != nil {
		return "", fmt.Errorf("failed to marshal schema: %w", err)
	}
	if err := os.WriteFile(schemaFile, schemaBytes, 0644); err != nil {
		return "", fmt.Errorf("failed to write schema file: %w", err)
	}

	outputDir := filepath.Join(tmpDir, "out")
	if err := os.MkdirAll(outputDir, 0755); err != nil {
		return "", fmt.Errorf("failed to create output dir: %w", err)
	}

	toolsRoot, err := filepath.Abs(filepath.Join(".", "..", ".."))
	if err != nil {
		return "", fmt.Errorf("failed to resolve tools root: %w", err)
	}

	cmd := exec.Command(
		"bun", "run", "packages/binschema/src/cli/index.ts", "generate",
		"--language", "go",
		"--schema", schemaFile,
		"--out", outputDir,
	)
	cmd.Dir = toolsRoot
	if output, err := cmd.CombinedOutput(); err != nil {
		return "", fmt.Errorf("failed to run Go generator CLI: %w\nOutput: %s", err, output)
	}

	codePath := filepath.Join(outputDir, "generated.go")
	codeBytes, err := os.ReadFile(codePath)
	if err != nil {
		return "", fmt.Errorf("failed to read generated code: %w", err)
	}

	return string(codeBytes), nil
}

// formatValueWithType formats a value for Go code generation with explicit type information
func formatValueWithType(val interface{}, fieldType string) string {
	// nil means optional field not present
	if val == nil {
		return "nil"
	}

	switch v := val.(type) {
	case int:
		return fmt.Sprintf("%d", v)
	case int64:
		return fmt.Sprintf("%d", v)
	case uint:
		return fmt.Sprintf("%d", v)
	case uint64:
		return fmt.Sprintf("%d", v)
	case float64:
		// Check for special values - cast based on field type
		if math.IsInf(v, 1) {
			if fieldType == "float32" {
				return "float32(math.Inf(1))"
			}
			return "math.Inf(1)"
		}
		if math.IsInf(v, -1) {
			if fieldType == "float32" {
				return "float32(math.Inf(-1))"
			}
			return "math.Inf(-1)"
		}
		if math.IsNaN(v) {
			if fieldType == "float32" {
				return "float32(math.NaN())"
			}
			// math.NaN() has a payload of 1; use the plain quiet NaN.
			return "math.Float64frombits(0x7FF8000000000000)"
		}
		if v == 0 && math.Signbit(v) {
			if fieldType == "float32" {
				return "float32(math.Copysign(0, -1))"
			}
			return "math.Copysign(0, -1)"
		}
		// Check if it's actually an integer
		if v == float64(int64(v)) {
			return fmt.Sprintf("%d", int64(v))
		}
		// For float values, use %.17g to maintain full precision
		str := fmt.Sprintf("%.17g", v)
		// Remove + from scientific notation (1e+38 -> 1e38)
		str = strings.Replace(str, "e+", "e", 1)
		return str
	case float32:
		return fmt.Sprintf("%f", v)
	case string:
		return fmt.Sprintf("%q", v)
	case bool:
		return fmt.Sprintf("%t", v)
	case []interface{}:
		// Handle slices - empty slices should be nil in Go
		if len(v) == 0 {
			return "nil"
		}
		// Format non-empty slices with proper Go syntax
		var elements []string
		for _, elem := range v {
			elements = append(elements, formatValueWithType(elem, ""))
		}
		// Determine element type from first element for better type inference
		elemType := "interface{}"
		if len(v) > 0 {
			switch v[0].(type) {
			case int, int64, float64:
				// Check if all elements are integers that fit in common types
				allInts := true
				for _, e := range v {
					if f, ok := e.(float64); ok {
						if f != float64(int64(f)) {
							allInts = false
							break
						}
					}
				}
				if allInts {
					elemType = "int"
				}
			case string:
				elemType = "string"
			case bool:
				elemType = "bool"
			}
		}
		if elemType == "interface{}" {
			return fmt.Sprintf("[]interface{}{%s}", strings.Join(elements, ", "))
		}
		return fmt.Sprintf("[]%s{%s}", elemType, strings.Join(elements, ", "))
	case map[string]interface{}:
		// Handle maps/objects - format as struct literal if fieldType is provided
		if fieldType != "" && !isPrimitiveType(fieldType) && fieldType != "array" && fieldType != "string" {
			// It's a struct type - generate proper struct literal
			goTypeName := toGoFieldName(fieldType)
			var fields []string
			for key, val := range v {
				goFieldName := toGoFieldName(key)
				fields = append(fields, fmt.Sprintf("%s: %s", goFieldName, formatValueWithType(val, "")))
			}
			// Sort fields for deterministic output
			sort.Strings(fields)
			return fmt.Sprintf("%s{%s}", goTypeName, strings.Join(fields, ", "))
		}
		// Fallback - should not happen often
		return fmt.Sprintf("%v", v)
	default:
		return fmt.Sprintf("%v", v)
	}
}

func formatValue(val interface{}) string {
	// Fallback for when type information is not available
	return formatValueWithType(val, "")
}

func formatByteSlice(bytes []byte) string {
	if len(bytes) == 0 {
		return ""
	}
	result := ""
	for i, b := range bytes {
		if i > 0 {
			result += ", "
		}
		result += fmt.Sprintf("%d", b)
	}
	return result
}

// toGoFieldName converts snake_case or camelCase to PascalCase (Go exported field name)
func toGoFieldName(s string) string {
	if s == "" {
		return ""
	}
	// Split on underscores and hyphens
	parts := strings.FieldsFunc(s, func(r rune) bool {
		return r == '_' || r == '-'
	})
	result := ""
	for _, part := range parts {
		if part == "" {
			continue
		}
		// Capitalize first letter of each part
		if part[0] >= 'a' && part[0] <= 'z' {
			result += string(part[0]-32) + part[1:]
		} else {
			result += part
		}
	}
	return result
}

// capitalizeFirst is an alias for toGoFieldName
func capitalizeFirst(s string) string {
	return toGoFieldName(s)
}

// isPrimitiveType checks if a type is a BinSchema primitive type
func isPrimitiveType(t string) bool {
	switch t {
	case "uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64", "float32", "float64", "bit", "int":
		return true
	}
	return false
}

// bitItemGoType is the Go type the generator gives a `bit` or `int` item: the
// narrowest integer that holds its size.
func bitItemGoType(itemType string, size int) string {
	prefix := "uint"
	if itemType == "int" {
		prefix = "int"
	}
	for _, width := range []int{8, 16, 32} {
		if size <= width {
			return fmt.Sprintf("%s%d", prefix, width)
		}
	}
	return prefix + "64"
}

// mapPrimitiveType maps BinSchema primitive types to Go types
func mapPrimitiveType(binschemaType string) string {
	switch binschemaType {
	case "uint8":
		return "uint8"
	case "uint16":
		return "uint16"
	case "uint32":
		return "uint32"
	case "uint64":
		return "uint64"
	case "int8":
		return "int8"
	case "int16":
		return "int16"
	case "int32":
		return "int32"
	case "int64":
		return "int64"
	case "float32":
		return "float32"
	case "float64":
		return "float64"
	case "string":
		return "string"
	default:
		return "interface{}"
	}
}
