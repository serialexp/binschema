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

/** A page of the metrics file: two values of 8 bytes. */
const parquetPage = (body: number[]) => ({
  header: {
    page_type: 0,
    uncompressed_page_size: 16,
    data_page_header: {
      num_values: 2, encoding: 0, definition_level_encoding: 3, repetition_level_encoding: 3, statistics: {},
    },
  },
  body,
});

const parquetDecodedPage = (body: number[]) => ({
  header: {
    fh_type: 0x15, page_type: 0,
    fh_uncompressed: 0x15, uncompressed_page_size: 16,
    fh_compressed: 0x15, compressed_page_size: 16,
    fh_data_page_header: 0x2c,
    data_page_header: {
      fh_num_values: 0x15, num_values: 2,
      fh_encoding: 0x15, encoding: 0,
      fh_def_level_encoding: 0x15, definition_level_encoding: 3,
      fh_rep_level_encoding: 0x15, repetition_level_encoding: 3,
      fh_statistics: 0x1c, statistics: { stop: 0 },
      stop: 0,
    },
    stop: 0,
  },
  body,
});

/** The columns of the metrics file, their Parquet types, their two values, and where Arrow says their page is. */
const PARQUET_COLUMNS = [
  { name: "fingerprint", column_type: 2, body: [7, 0, 0, 0, 0, 0, 0, 0, 7, 0, 0, 0, 0, 0, 0, 0], offset: 4 },
  { name: "ts", column_type: 2, body: [0xe8, 3, 0, 0, 0, 0, 0, 0, 0xd0, 7, 0, 0, 0, 0, 0, 0], offset: 39 },
  { name: "value", column_type: 5, body: [0, 0, 0, 0, 0, 0, 0xe0, 0x3f, 0, 0, 0, 0, 0, 0, 0xf8, 0x3f], offset: 74 },
];

const parquetMetricsFile = {
  chunks: PARQUET_COLUMNS.map(({ body }) => ({ page: parquetPage(body) })),
  footer: {
    version: 2,
    schema: [
      { type: "SchemaRoot", repetition_type: 0, name: "schema", num_children: 3 },
      ...PARQUET_COLUMNS.map(({ name, column_type }) => ({ type: "SchemaColumn", column_type, repetition_type: 0, name })),
    ],
    num_rows: 2,
    row_groups: [
      {
        columns: PARQUET_COLUMNS.map(({ name, column_type, offset }) => ({
          file_offset: 0,
          meta_data: {
            column_type, encodings: [3, 0], path_in_schema: [name], codec: 0, num_values: 2,
            total_uncompressed_size: 35, data_page_offset: offset,
            encoding_stats: [{ page_type: 0, encoding: 0, count: 1 }],
          },
        })),
        total_byte_size: 105, num_rows: 2, file_offset: 4, total_compressed_size: 105,
      },
    ],
    created_by: "parquet-cpp-arrow version 27.0.0",
    column_orders: PARQUET_COLUMNS.map(() => ({ type_order: {} })),
  },
};

const parquetDecodedMetricsFile = {
  magic_head: 0x31524150,
  chunks: PARQUET_COLUMNS.map(({ body }) => ({ page: parquetDecodedPage(body) })),
  footer: {
    fh_version: 0x15, version: 2,
    fh_schema: 0x19,
    schema: [
      {
        type: "SchemaRoot",
        fh_first: 0x35, repetition_type: 0, fh_name: 0x18, name: "schema", fh_num_children: 0x15, num_children: 3, stop: 0,
      },
      ...PARQUET_COLUMNS.map(({ name, column_type }) => ({
        type: "SchemaColumn",
        fh_first: 0x15, column_type, fh_repetition_type: 0x25, repetition_type: 0, fh_name: 0x18, name, stop: 0,
      })),
    ],
    fh_num_rows: 0x16, num_rows: 2,
    fh_row_groups: 0x19,
    row_groups: [
      {
        fh_columns: 0x19,
        columns: PARQUET_COLUMNS.map(({ name, column_type, offset }) => ({
          fh_file_offset: 0x26, file_offset: 0,
          fh_meta_data: 0x1c,
          meta_data: {
            fh_type: 0x15, column_type,
            fh_encodings: 0x19, encodings: [3, 0],
            fh_path_in_schema: 0x19, path_in_schema: [name],
            fh_codec: 0x15, codec: 0,
            fh_num_values: 0x16, num_values: 2,
            fh_total_uncompressed_size: 0x16, total_uncompressed_size: 35,
            fh_total_compressed_size: 0x16, total_compressed_size: 35,
            fh_data_page_offset: 0x26, data_page_offset: offset,
            fh_encoding_stats: 0x49,
            encoding_stats: [
              { fh_page_type: 0x15, page_type: 0, fh_encoding: 0x15, encoding: 0, fh_count: 0x15, count: 1, stop: 0 },
            ],
            stop: 0,
          },
          stop: 0,
        })),
        fh_total_byte_size: 0x16, total_byte_size: 105,
        fh_num_rows: 0x16, num_rows: 2,
        fh_file_offset: 0x26, file_offset: 4,
        fh_total_compressed_size: 0x16, total_compressed_size: 105,
        stop: 0,
      },
    ],
    fh_created_by: 0x28, created_by: "parquet-cpp-arrow version 27.0.0",
    fh_column_orders: 0x19,
    column_orders: PARQUET_COLUMNS.map(() => ({ fh_type_order: 0x1c, type_order: { stop: 0 }, stop: 0 })),
    stop: 0,
  },
  footer_len: 237,
  magic_tail: 0x31524150,
};

// The file that pyarrow 27.0.0 writes for three required columns (int64, int64, float64) and two rows:
//   pq.write_table(table, path, compression="NONE", use_dictionary=False, write_statistics=False,
//                  store_schema=False, data_page_version="1.0")
const PARQUET_METRICS_BYTES = [...Buffer.from(`
  50 41 52 31 15 00 15 20 15 20 2c 15 04 15 00 15 06 15 06 1c 00 00 00 07 00 00 00 00 00 00 00 07
  00 00 00 00 00 00 00 15 00 15 20 15 20 2c 15 04 15 00 15 06 15 06 1c 00 00 00 e8 03 00 00 00 00
  00 00 d0 07 00 00 00 00 00 00 15 00 15 20 15 20 2c 15 04 15 00 15 06 15 06 1c 00 00 00 00 00 00
  00 00 00 e0 3f 00 00 00 00 00 00 f8 3f 15 04 19 4c 35 00 18 06 73 63 68 65 6d 61 15 06 00 15 04
  25 00 18 0b 66 69 6e 67 65 72 70 72 69 6e 74 00 15 04 25 00 18 02 74 73 00 15 0a 25 00 18 05 76
  61 6c 75 65 00 16 04 19 1c 19 3c 26 00 1c 15 04 19 25 06 00 19 18 0b 66 69 6e 67 65 72 70 72 69
  6e 74 15 00 16 04 16 46 16 46 26 08 49 1c 15 00 15 00 15 02 00 00 00 26 00 1c 15 04 19 25 06 00
  19 18 02 74 73 15 00 16 04 16 46 16 46 26 4e 49 1c 15 00 15 00 15 02 00 00 00 26 00 1c 15 0a 19
  25 06 00 19 18 05 76 61 6c 75 65 15 00 16 04 16 46 16 46 26 94 01 49 1c 15 00 15 00 15 02 00 00
  00 16 d2 01 16 04 26 08 16 d2 01 00 28 20 70 61 72 71 75 65 74 2d 63 70 70 2d 61 72 72 6f 77 20
  76 65 72 73 69 6f 6e 20 32 37 2e 30 2e 30 19 3c 1c 00 00 1c 00 00 1c 00 00 00 ed 00 00 00 50 41
  52 31
`.replace(/\s+/g, ""), "hex")];

export const exampleParquetTestSuite = defineTestSuite({
  name: "example_parquet",
  description: "examples/parquet.schema.json: a file written by Apache Arrow",
  schema: example("parquet"),
  test_type: "ParquetFile",
  test_cases: [
    {
      description: "Two rows of the columns fingerprint, ts and value",
      value: parquetMetricsFile,
      decoded_value: parquetDecodedMetricsFile,
      bytes: PARQUET_METRICS_BYTES,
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
