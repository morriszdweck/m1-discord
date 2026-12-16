import { describe, expect, test } from "bun:test";
import { validateSchema } from "../src/agent/schema.js";

const schema = {
  type: "object" as const,
  properties: {
    name: { type: "string" as const, minLength: 1, maxLength: 20 },
    count: { type: "integer" as const, minimum: 0, maximum: 10 },
    mode: { type: "string" as const, enum: ["on", "off"] },
    tags: { type: "array" as const, items: { type: "string" as const } },
    nested: {
      type: "object" as const,
      properties: { flag: { type: "boolean" as const } },
      required: ["flag"],
    },
  },
  required: ["name"],
  additionalProperties: false,
};

describe("validateSchema", () => {
  test("accepts valid input and strips unknown keys", () => {
    const out = validateSchema(schema, { name: "ok", extra: "ignored" });
    expect(out).toEqual({ name: "ok" });
  });

  test("coerces numeric strings, booleans and comma lists", () => {
    const out = validateSchema(schema, { name: "ok", count: "3", tags: "a, b", nested: { flag: "true" } });
    expect(out).toEqual({ name: "ok", count: 3, tags: ["a", "b"], nested: { flag: true } });
  });

  test("parses JSON strings for objects and arrays", () => {
    const out = validateSchema(schema, { name: "ok", tags: '["x","y"]', nested: '{"flag":false}' });
    expect(out).toEqual({ name: "ok", tags: ["x", "y"], nested: { flag: false } });
  });

  test("rejects missing required fields", () => {
    expect(() => validateSchema(schema, {})).toThrow(/arguments\.name is required/);
  });

  test("rejects out-of-range and enum violations", () => {
    expect(() => validateSchema(schema, { name: "ok", count: 11 })).toThrow(/<= 10/);
    expect(() => validateSchema(schema, { name: "ok", mode: "maybe" })).toThrow(/must be one of/);
    expect(() => validateSchema(schema, { name: "" })).toThrow(/at least 1/);
    expect(() => validateSchema(schema, { name: "ok", nested: {} })).toThrow(/arguments\.nested\.flag is required/);
  });

  test("empty input becomes an empty object for all-optional schemas", () => {
    const optional = { type: "object" as const, properties: { a: { type: "string" as const } } };
    expect(validateSchema(optional, undefined)).toEqual({});
    expect(validateSchema(optional, "{}")).toEqual({});
  });
});
