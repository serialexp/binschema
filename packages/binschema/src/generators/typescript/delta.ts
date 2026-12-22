// ABOUTME: Generated arithmetic for arrays with `transform: "delta"`
// ABOUTME: Shared by array encoding, array decoding and size calculation

import { isSignedVarlengthEncoding } from "../../schema/binary-schema.js";

/*
 * Delta arithmetic (`transform: "delta"`) wraps around at the item's width, 64
 * bits for a varlength, as fixed-width integers do in the other targets. So a
 * difference that is out of the item's range still decodes to the value it came
 * from. Items up to 32 bits use numbers, wider ones bigints.
 */

function usesBigInt(item: any): boolean {
  return item.type === "uint64" || item.type === "int64" || item.type === "varlength";
}

export function deltaZero(item: any): string {
  return usesBigInt(item) ? "0n" : "0";
}

export function deltaOperand(item: any, value: string): string {
  return item.type === "varlength" ? `BigInt(${value})` : value;
}

/** Reduce an integer expression to the item's range. */
export function wrapToItem(item: any, expr: string): string {
  switch (item.type) {
    case "uint8": return `(${expr}) & 0xff`;
    case "uint16": return `(${expr}) & 0xffff`;
    case "uint32": return `(${expr}) >>> 0`;
    case "int8": return `((${expr}) << 24) >> 24`;
    case "int16": return `((${expr}) << 16) >> 16`;
    case "int32": return `(${expr}) | 0`;
    case "uint64": return `BigInt.asUintN(64, ${expr})`;
    case "int64": return `BigInt.asIntN(64, ${expr})`;
    case "varlength": return `BigInt.${isSignedVarlengthEncoding(item.encoding) ? "asIntN" : "asUintN"}(64, ${expr})`;
    default: throw new Error(`transform 'delta' does not support items of type '${item.type}'`);
  }
}

export function deltaBetween(item: any, value: string, previous: string): string {
  return wrapToItem(item, `${deltaOperand(item, value)} - ${previous}`);
}

