// ABOUTME: Which conditional fields need a value from the caller, and the error when it is missing
// ABOUTME: One rule and one wording for every target language

/**
 * Whether encoding must fail when the condition of `field` holds and it has no
 * value: without it the bytes would not decode. A computed or const field takes
 * nothing from the caller, padding has no value, and an `optional` writes its
 * marker for a value that is not there.
 */
export function needsConditionalValue(field: any): boolean {
  return field.conditional !== undefined && !field.computed && field.const === undefined
    && field.type !== "padding" && field.type !== "optional";
}

export function missingConditionalMessage(field: any): string {
  return `Field '${field.name}' is required when ${field.conditional}`;
}
