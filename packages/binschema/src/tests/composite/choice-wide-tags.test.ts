import { defineTestSuite } from "../../schema/test-schema.js";

const choice = (tag: "uint16" | "uint32", endianness: "big_endian" | "little_endian", first: number, second: number) => ({
  config: { endianness },
  types: {
    Ping: { sequence: [{ name: "tag", type: tag, const: first }, { name: "id", type: "uint8" }] },
    Pong: { sequence: [{ name: "tag", type: tag, const: second }, { name: "code", type: "uint16" }] },
    Message: {
      sequence: [
        { name: "body", type: "choice", choices: [{ type: "Ping" }, { type: "Pong" }] },
        { name: "end", type: "uint8" },
      ],
    },
  },
});

/** The tag of a choice is read in the byte order of its field. */
export const choiceUint16BigEndianTestSuite = defineTestSuite({
  name: "choice_uint16_tag_big_endian",
  description: "Choice with uint16 tags, big endian",
  schema: choice("uint16", "big_endian", 0x0102, 0x0201),
  test_type: "Message",
  test_cases: [
    {
      description: "First, whose tag is the other one in reverse",
      value: { body: { type: "Ping", id: 7 }, end: 0xff },
      decoded_value: { body: { type: "Ping", tag: 0x0102, id: 7 }, end: 0xff },
      bytes: [0x01, 0x02, 0x07, 0xff],
    },
    {
      description: "Second",
      value: { body: { type: "Pong", code: 0x0304 }, end: 0xff },
      decoded_value: { body: { type: "Pong", tag: 0x0201, code: 0x0304 }, end: 0xff },
      bytes: [0x02, 0x01, 0x03, 0x04, 0xff],
    },
  ],
});

export const choiceUint32BigEndianTestSuite = defineTestSuite({
  name: "choice_uint32_tag_big_endian",
  description: "Choice with uint32 tags, big endian",
  schema: choice("uint32", "big_endian", 0x01020304, 0x04030201),
  test_type: "Message",
  test_cases: [
    {
      description: "First, whose tag is the other one in reverse",
      value: { body: { type: "Ping", id: 7 }, end: 0xff },
      decoded_value: { body: { type: "Ping", tag: 0x01020304, id: 7 }, end: 0xff },
      bytes: [0x01, 0x02, 0x03, 0x04, 0x07, 0xff],
    },
    {
      description: "Second",
      value: { body: { type: "Pong", code: 0x0304 }, end: 0xff },
      decoded_value: { body: { type: "Pong", tag: 0x04030201, code: 0x0304 }, end: 0xff },
      bytes: [0x04, 0x03, 0x02, 0x01, 0x03, 0x04, 0xff],
    },
  ],
});

export const choiceUint16LittleEndianTestSuite = defineTestSuite({
  name: "choice_uint16_tag_little_endian",
  description: "Choice with uint16 tags, little endian",
  schema: choice("uint16", "little_endian", 0x0102, 0x0201),
  test_type: "Message",
  test_cases: [
    {
      description: "First, whose tag is the other one in reverse",
      value: { body: { type: "Ping", id: 7 }, end: 0xff },
      decoded_value: { body: { type: "Ping", tag: 0x0102, id: 7 }, end: 0xff },
      bytes: [0x02, 0x01, 0x07, 0xff],
    },
  ],
});
