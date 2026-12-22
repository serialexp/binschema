// ABOUTME: Turns the issues of a schema that does not parse into messages for people
// ABOUTME: Of a union, only the issues of the arm that the author most likely meant are kept

import type { z } from "zod";

type Issue = z.core.$ZodIssue;

interface PlacedIssue {
  path: PropertyKey[];
  message: string;
}

/** Whether an issue says that the value is not of the kind that this arm of a union is for. */
const isAboutKind = (issue: PlacedIssue, prefix: PropertyKey[]) =>
  issue.path.length === prefix.length + 1 && ["type", "kind", "sequence"].includes(String(issue.path[prefix.length]));

/** Lower for an arm that is closer to what the author wrote. */
const distance = (issues: PlacedIssue[], prefix: PropertyKey[]) =>
  issues.length + (issues.some((issue) => isAboutKind(issue, prefix)) ? 1000 : 0);

function place(issue: Issue, prefix: PropertyKey[]): PlacedIssue[] {
  const path = [...prefix, ...issue.path];
  if (issue.code === "invalid_union" && issue.errors.length > 0) {
    return issue.errors
      .map((arm) => arm.flatMap((nested) => place(nested, path)))
      .reduce((best, arm) => (distance(arm, path) < distance(best, path) ? arm : best));
  }
  if (issue.code === "invalid_key") {
    return issue.issues.map((nested) => ({ path, message: nested.message }));
  }
  return [{ path, message: issue.message }];
}

/** One line for each thing that is wrong, like `types.Header.sequence.0: Unrecognized key: "endian"`. */
export function describeSchemaIssues(error: z.ZodError): string[] {
  return error.issues
    .flatMap((issue) => place(issue, []))
    .map(({ path, message }) => `${path.length ? path.map(String).join(".") : "(root)"}: ${message}`);
}
