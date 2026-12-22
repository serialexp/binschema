// ABOUTME: Node-only file-path helpers for the binary runtime.
// ABOUTME: Kept off the core decode import path so browser bundles stay fs-free.

// This module is the ONLY runtime file that references Node's `fs`. It is never
// imported by generated decoders (which only need `decode(Uint8Array)` and the
// seekable decoder built from a Uint8Array), so browser bundlers and
// browser-targeted `tsc` never pull it in. Node consumers that want to read
// directly from a file path import these helpers explicitly.

import * as fs from "node:fs";
import { FileHandleReader } from "./binary-reader.js";
import { SeekableBitStreamDecoder } from "./seekable-bit-stream.js";
import { BitOrder } from "./bit-stream.js";
import { BinSchemaError, ErrorCode } from "./errors.js";

/** A reader that owns `fd`, which is closed again if there is no reader after all. */
function readerForDescriptor(fd: number): FileHandleReader {
  try {
    return new FileHandleReader(
      {
        readSync: (buffer: Uint8Array, offset: number, length: number, position: number) => ({
          bytesRead: fs.readSync(fd, buffer, offset, length, position),
        }),
        closeSync: () => fs.closeSync(fd),
      },
      fs.fstatSync(fd).size
    );
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/**
 * Synchronously open a file path as a seekable {@link FileHandleReader} (Node only).
 */
export function openFileSync(path: string): FileHandleReader {
  return readerForDescriptor(fs.openSync(path, "r"));
}

/**
 * Asynchronously open a file path as a seekable {@link FileHandleReader} (Node
 * only). Its reads are synchronous, like those of any reader.
 */
export async function openFile(path: string): Promise<FileHandleReader> {
  const fd = await new Promise<number>((resolve, reject) => {
    fs.open(path, "r", (error, descriptor) => (error ? reject(error) : resolve(descriptor)));
  });
  return readerForDescriptor(fd);
}

/**
 * Create a {@link SeekableBitStreamDecoder} for the contents of a file (Node
 * only). Reads the whole file: a decoder needs its input in memory.
 *
 * Throws {@link BinSchemaError} with {@link ErrorCode.INVALID_VALUE} if the file
 * cannot be read.
 */
export function seekableDecoderFromFile(
  path: string,
  bitOrder: BitOrder = "msb_first"
): SeekableBitStreamDecoder {
  let contents: Uint8Array;
  try {
    contents = fs.readFileSync(path);
  } catch (e: any) {
    throw new BinSchemaError(
      ErrorCode.INVALID_VALUE,
      "Failed to open file: " + path + ". " + e.message,
      { cause: e }
    );
  }
  return new SeekableBitStreamDecoder(contents, bitOrder);
}
