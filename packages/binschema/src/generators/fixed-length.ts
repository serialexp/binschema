// ABOUTME: What every encoder says about a fixed-length array, or bytes, with another number of items
// ABOUTME: Which fields need that check, and the message up to the number that they got

/** The number of items a value has to have, or undefined if any number will do or a constant gives them. */
export function requiredItems(field: any): number | undefined {
  return field.kind === "fixed" && field.const === undefined ? field.length : undefined;
}

export function wrongLengthMessage(field: any): string {
  return `${field.name ? `'${field.name}'` : "An array"} must have exactly ${field.length} items, got `;
}
