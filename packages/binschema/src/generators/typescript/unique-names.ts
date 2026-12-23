// ABOUTME: Numbers the variables of generated TypeScript that may otherwise collide in one scope
// ABOUTME: Counts from the start of each generated file, so that a schema always gives the same code

let count = 0;

/** Start a new file. */
export function resetUniqueNames(): void {
  count = 0;
}

/** `name` with a number that no other name in the file has. */
export function uniqueName(name: string): string {
  return `${name}_${count++}`;
}
