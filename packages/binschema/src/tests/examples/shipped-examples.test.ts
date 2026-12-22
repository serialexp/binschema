// ABOUTME: Runs the schemas shipped in `examples/` as cross-language suites, with real messages of each format
// ABOUTME: The exported corpus makes the Go, Rust, Python and Zig harnesses compile and run their generated code

import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import JSON5 from "json5";
import { defineBinarySchema, type BinarySchema } from "../../schema/binary-schema.js";
import { transformProtocolToBinary } from "../../schema/protocol-to-binary.js";
import { defineTestSuite } from "../../schema/test-schema.js";
import { minimalZipSingleFileTestSuite } from "../integration/zip-minimal.test.js";
import { kerberosAsReqTestSuite } from "../protocols/kerberos.test.js";

const EXAMPLES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../../../examples");

/** The binary schema of an example, with the `Frame` type of its protocol if it has one. */
function example(name: string): BinarySchema {
  const raw = JSON5.parse(readFileSync(join(EXAMPLES_DIR, `${name}.schema.json`), "utf-8")) as BinarySchema;
  const schema = defineBinarySchema(raw);
  if (!schema.protocol) return schema;
  const { protocol: _, ...binary } = transformProtocolToBinary(schema);
  return binary;
}

const QUESTION_BYTES = [7, 101, 120, 97, 109, 112, 108, 101, 3, 99, 111, 109, 0, 0, 1, 0, 1];
const RECORD_BYTES = [
  6, 103, 111, 111, 103, 108, 101, 3, 99, 111, 109, 0, 0, 1, 0, 1, 0, 1, 81, 128, 0, 4, 142, 250, 185, 46,
];

export const exampleDnsTestSuite = defineTestSuite({
  name: "example_dns",
  description: "examples/dns.schema.json: a query and a response",
  schema: example("dns"),
  test_type: "Frame",
  test_cases: [
    {
      description: "Query for the A record of example.com",
      value: {
        id: 0x1234, qr: 0, opcode: 0, aa: 0, tc: 0, rd: 1, ra: 0, z: 0, rcode: 0,
        qdcount: 1, ancount: 0, nscount: 0, arcount: 0,
        payload: { type: "Question", value: { qname: ["example", "com"], qtype: 1, qclass: 1 } },
      },
      bytes: [0x12, 0x34, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0, ...QUESTION_BYTES],
    },
    {
      description: "Response with the address of google.com",
      value: {
        id: 0x1234, qr: 1, opcode: 0, aa: 0, tc: 0, rd: 1, ra: 1, z: 0, rcode: 0,
        qdcount: 0, ancount: 1, nscount: 0, arcount: 0,
        payload: {
          type: "ResourceRecord",
          value: {
            name: ["google", "com"], rtype: 1, rclass: 1, ttl: 86400, rdlength: 4, rdata: [142, 250, 185, 46],
          },
        },
      },
      bytes: [0x12, 0x34, 0x81, 0x80, 0, 0, 0, 1, 0, 0, 0, 0, ...RECORD_BYTES],
    },
  ],
});

export const exampleKerberosTestSuite = defineTestSuite({
  name: "example_kerberos",
  description: "examples/kerberos.schema.json: an AS-REQ message",
  schema: example("kerberos"),
  test_type: "AS_REQ",
  test_cases: kerberosAsReqTestSuite.test_cases,
});

export const exampleMidiTestSuite = defineTestSuite({
  name: "example_midi",
  description: "examples/midi.schema.json: a file with one track",
  schema: example("midi"),
  test_type: "MIDIFile",
  test_cases: [
    {
      description: "Note on, note off after 200 ticks, end of track",
      value: {
        header: { format: 0, num_tracks: 1, division: 96 },
        tracks: [
          {
            events: [
              { delta_time: 0, status: 0x90, note_on: { note: 60, velocity: 64 } },
              { delta_time: 200, status: 0x80, note_off: { note: 60, velocity: 0 } },
              { delta_time: 0, status: 0xff, meta_event: { meta_type: 0x2f, length: 0, data: [] } },
            ],
          },
        ],
      },
      decoded_value: {
        header: { magic: [77, 84, 104, 100], length: 6, format: 0, num_tracks: 1, division: 96 },
        tracks: [
          {
            magic: [77, 84, 114, 107],
            events: [
              { delta_time: 0, status: 0x90, note_on: { note: 60, velocity: 64 } },
              { delta_time: 200, status: 0x80, note_off: { note: 60, velocity: 0 } },
              { delta_time: 0, status: 0xff, meta_event: { meta_type: 0x2f, length: 0, data: [] } },
            ],
          },
        ],
      },
      bytes: [
        0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0, 96, // MThd
        0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 13, // MTrk, 13 bytes of events
        0x00, 0x90, 60, 64,
        0x81, 0x48, 0x80, 60, 0, // 200 = 1 * 128 + 72
        0x00, 0xff, 0x2f, 0x00,
      ],
    },
  ],
});

export const exampleParquetTestSuite = defineTestSuite({
  name: "example_parquet",
  description: "examples/parquet.schema.json: a data page",
  schema: example("parquet"),
  test_type: "Page",
  test_cases: [
    {
      description: "Page header with the computed size of the body behind it",
      value: {
        header: {
          page_type: 0,
          uncompressed_page_size: 200,
          data_page_header: {
            num_values: 5, encoding: 0, definition_level_encoding: 3, repetition_level_encoding: 3,
          },
        },
        body: [0xaa, 0xbb, 0xcc],
      },
      decoded_value: {
        header: {
          fh_type: 0x15, page_type: 0,
          fh_uncompressed: 0x15, uncompressed_page_size: 200,
          fh_compressed: 0x15, compressed_page_size: 3,
          fh_data_page_header: 0x2c,
          data_page_header: {
            fh_num_values: 0x15, num_values: 5,
            fh_encoding: 0x15, encoding: 0,
            fh_def_level_encoding: 0x15, definition_level_encoding: 3,
            fh_rep_level_encoding: 0x15, repetition_level_encoding: 3,
            stop: 0,
          },
          stop: 0,
        },
        body: [0xaa, 0xbb, 0xcc],
      },
      bytes: [
        0x15, 0, 0x15, 0xc8, 0x01, 0x15, 3, 0x2c,
        0x15, 5, 0x15, 0, 0x15, 3, 0x15, 3, 0,
        0,
        0xaa, 0xbb, 0xcc,
      ],
    },
  ],
});

export const examplePcfTestSuite = defineTestSuite({
  name: "example_pcf",
  description: "examples/pcf.schema.json: a table directory",
  schema: example("pcf"),
  test_type: "PcfFont",
  test_cases: [
    {
      description: "Directory with one table",
      value: {
        magic: [0x01, 0x66, 0x63, 0x70],
        num_tables: 1,
        tables: [
          {
            table_type: 1,
            format: {
              padding1: 0, scan_unit_mask: 0, is_msb_first: 1, is_big_endian: 1, glyph_pad_mask: 2,
              format_byte: 0, padding: 0,
            },
            len_body: 100,
            ofs_body: 24,
          },
        ],
      },
      bytes: [
        0x01, 0x66, 0x63, 0x70, 1, 0, 0, 0,
        1, 0, 0, 0, 0x0e, 0, 0, 0, 100, 0, 0, 0, 24, 0, 0, 0,
      ],
    },
  ],
});

export const examplePngTestSuite = defineTestSuite({
  name: "example_png",
  description: "examples/png.schema.json: signature and chunks",
  schema: example("png"),
  test_type: "PNGFile",
  test_cases: [
    {
      description: "Header chunk of a 1x1 grayscale image and the end chunk",
      value: {
        signature: {},
        chunks: [
          { length: 13, type: "IHDR", data: [0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0], crc: 0x3a7e9b55 },
          { length: 0, type: "IEND", data: [], crc: 0xae426082 },
        ],
      },
      decoded_value: {
        signature: { magic: [137, 80, 78, 71, 13, 10, 26, 10] },
        chunks: [
          { length: 13, type: "IHDR", data: [0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0], crc: 0x3a7e9b55 },
          { length: 0, type: "IEND", data: [], crc: 0xae426082 },
        ],
      },
      bytes: [
        137, 80, 78, 71, 13, 10, 26, 10,
        0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0, 0x3a, 0x7e, 0x9b, 0x55,
        0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
      ],
    },
  ],
});

export const exampleSensornetTestSuite = defineTestSuite({
  name: "example_sensornet",
  description: "examples/sensornet.schema.json: a sensor reading and an acknowledgment",
  schema: example("sensornet"),
  test_type: "Frame",
  test_cases: [
    {
      description: "Humidity reading with an error flag and a location",
      value: {
        size: 21, msg_type: 1, device_id: 12345, sequence_num: 42,
        payload: {
          type: "SensorReading",
          value: {
            sensor_type: 1, battery_low: 0, error: 1, reserved: 0,
            timestamp: 1633017600, value: 23.5, location: { present: 1, value: 42 },
          },
        },
      },
      bytes: [
        21, 0, 1, 0x39, 0x30, 0, 0, 42, 0,
        0x14, 0x00, 0xdf, 0x55, 0x61, 0, 0, 0xbc, 0x41, 1, 42, 0, 0, 0,
      ],
    },
    {
      description: "Acknowledgment",
      value: {
        size: 8, msg_type: 3, device_id: 1, sequence_num: 2,
        payload: { type: "Acknowledgment", value: { status: 2 } },
      },
      bytes: [8, 0, 3, 1, 0, 0, 0, 2, 0, 2],
    },
  ],
});

export const exampleSuperchatTestSuite = defineTestSuite({
  name: "example_superchat",
  description: "examples/superchat.schema.json: authentication",
  schema: example("superchat"),
  test_type: "Frame",
  test_cases: [
    {
      description: "alice authenticates with a password",
      value: {
        length: 19, version: 1, type: 0x01, flags: 0,
        payload: { type: "AuthRequest", value: { nickname: "alice", password: "hunter2" } },
      },
      bytes: [
        0, 0, 0, 19, 1, 0x01, 0,
        0, 5, 97, 108, 105, 99, 101, 0, 7, 104, 117, 110, 116, 101, 114, 50,
      ],
    },
    {
      description: "Refused: the user id and nickname are absent",
      value: {
        length: 10, version: 1, type: 0x81, flags: 0,
        payload: {
          type: "AuthResponse",
          value: { success: 0, user_id: { present: 0 }, nickname: { present: 0 }, message: "no" },
        },
      },
      bytes: [0, 0, 0, 10, 1, 0x81, 0, 0, 0, 0, 0, 2, 110, 111],
    },
  ],
});

export const exampleZipTestSuite = defineTestSuite({
  name: "example_zip",
  description: "examples/zip.schema.json: archives with one stored file",
  schema: example("zip"),
  test_type: "ZipArchive",
  test_cases: minimalZipSingleFileTestSuite.test_cases,
});
