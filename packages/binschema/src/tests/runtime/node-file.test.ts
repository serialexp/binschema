// ABOUTME: Tests for the helpers that read a file by its path.
// ABOUTME: Includes that they leave no file descriptor open.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openFile, openFileSync, seekableDecoderFromFile } from "../../runtime/node-file.js";

/** The files under `directory` that this process has open, or undefined where the system does not tell. */
function openDescriptors(directory: string): number | undefined {
  if (!fs.existsSync("/proc/self/fd")) return undefined;
  return fs.readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith(directory);
    } catch {
      return false; // The descriptor that readdir itself used
    }
  }).length;
}

export async function runNodeFileTests() {
  const checks: { description: string; passed: boolean; message?: string }[] = [];
  const check = async (description: string, run: () => unknown) => {
    try {
      await run();
      checks.push({ description, passed: true });
    } catch (error: any) {
      checks.push({ description, passed: false, message: error.message });
    }
  };
  const equal = (actual: unknown, expected: unknown) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  };

  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "binschema-node-file-")));
  const file = path.join(directory, "data.bin");
  fs.writeFileSync(file, new Uint8Array([1, 2, 3, 4]));
  const noneOpen = () => {
    const open = openDescriptors(directory);
    if (open !== undefined) equal(open, 0);
  };
  try {
    await check("openFileSync reads at a position and closes", () => {
      const reader = openFileSync(file);
      equal([...reader.readAt(1, 2)], [2, 3]);
      equal(reader.size, 4);
      reader.close();
      noneOpen();
    });
    await check("openFile reads at a position and closes", async () => {
      const reader = await openFile(file);
      equal([...reader.readAt(-2, 2)], [3, 4]);
      reader.close();
      noneOpen();
    });
    await check("seekableDecoderFromFile decodes and leaves nothing open", () => {
      const decoder = seekableDecoderFromFile(file);
      equal(decoder.readUint16("big_endian"), 0x0102);
      noneOpen();
    });
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
  const passed = checks.filter((c) => c.passed).length;
  return { passed, failed: checks.length - passed, checks };
}
