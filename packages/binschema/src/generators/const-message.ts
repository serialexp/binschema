// ABOUTME: The error text for bytes that contradict a `const` field
// ABOUTME: One wording for every target language, followed by the value that was read

export function constMismatchMessage(field: any): string {
  return `Field '${field.name}': expected the constant ${JSON.stringify(field.const)}, got `;
}
