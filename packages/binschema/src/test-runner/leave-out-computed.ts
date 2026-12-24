// ABOUTME: Turns a message as it is decoded into what an encoder takes for it
// ABOUTME: So a test case can state the whole message, with the lengths that encoders compute

import type { BinarySchema } from "../schema/binary-schema.js";
import type { TestCase } from "../schema/test-schema.js";
import { resolveAlias } from "../schema/type-alias.js";

/**
 * The case with a `value` that has no computed fields. If it stated any, and no
 * `decoded_value`, the whole message is what decoding has to give.
 *
 * A case that expects an encoder to refuse its value keeps it as it is.
 */
export function leaveOutComputed(testCase: TestCase, type: string, schema: BinarySchema): TestCase {
  if (testCase.should_error_on_encode || testCase.value === undefined) return testCase;
  const value = withoutComputed(testCase.value, { type }, schema);
  return value === testCase.value ? testCase : { ...testCase, value, decoded_value: testCase.decoded_value ?? testCase.value };
}

/** `value`, or a copy of it if something in it is computed. */
function withoutComputed(value: any, definition: any, schema: BinarySchema): any {
  if (value === null || typeof value !== "object" || !definition) return value;
  const { type } = definition;
  if (type === "array") {
    if (!Array.isArray(value)) return value;
    const items = value.map((item) => withoutComputed(item, element(definition.items), schema));
    return items.some((item, i) => item !== value[i]) ? items : value;
  }
  if (type === "optional" || type === "compressed") return withoutComputed(value, element(definition.value_type), schema);
  if (type === "back_reference") return withoutComputed(value, { type: definition.target_type }, schema);
  if (type === "choice") return withoutComputed(value, { type: value.type }, schema);
  if (type === "discriminated_union" || definition.variants) {
    const inner = withoutComputed(value.value, { type: value.type }, schema);
    return inner === value.value ? value : { ...value, value: inner };
  }
  if (!definition.sequence) {
    const behind = (schema.types as Record<string, any>)[type];
    return behind && behind !== definition ? withoutComputed(value, behind, schema) : value;
  }
  const result: Record<string, unknown> = {};
  let isChanged = false;
  const fields = new Map<string, any>(definition.sequence.map((field: any) => [field.name, field]));
  for (const [name, held] of Object.entries(value)) {
    const field = fields.get(name);
    const kept = field?.computed ? undefined : withoutComputed(held, field, schema);
    if (kept !== held) isChanged = true;
    if (!field?.computed) result[name] = kept;
  }
  return isChanged ? result : value;
}

/** An item or optional value, which can be the name of its type. */
const element = (definition: any): any => (typeof definition === "string" ? { type: definition } : definition);
