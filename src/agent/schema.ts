import type { JsonSchema } from "../agent/types.js";

export class ValidationError extends Error {
  override name = "ValidationError";
}

function coerce(schema: JsonSchema, value: unknown): unknown {
  if (schema.type === "number" || schema.type === "integer") {
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
    if (typeof value === "boolean") return value ? 1 : 0;
  }
  if (schema.type === "boolean" && typeof value === "string") {
    if (/^(true|yes|1)$/i.test(value)) return true;
    if (/^(false|no|0)$/i.test(value)) return false;
  }
  if (schema.type === "array" && typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      /* not JSON */
    }
    if (value.trim() === "") return [];
    return value.split(",").map((part) => part.trim()).filter(Boolean);
  }
  if (schema.type === "object" && typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      /* not JSON */
    }
  }
  return value;
}

/** Validates + coerces model-supplied tool arguments against a small JSON-schema subset. */
export function validateSchema(schema: JsonSchema, input: unknown, path = "arguments"): Record<string, unknown> {
  const value = coerce(schema, input);
  if (schema.type === "object") {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new ValidationError(`${path} must be an object`);
    }
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (source[key] === undefined || source[key] === null) {
        throw new ValidationError(`${path}.${key} is required`);
      }
    }
    for (const [key, child] of Object.entries(properties)) {
      if (source[key] === undefined) continue;
      out[key] = validateValue(child, source[key], `${path}.${key}`);
    }
    return out;
  }
  return validateValue(schema, value, path) as Record<string, unknown>;
}

function validateValue(schema: JsonSchema, raw: unknown, path: string): unknown {
  const value = coerce(schema, raw);
  if (value === undefined || value === null) {
    throw new ValidationError(`${path} is required`);
  }
  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") throw new ValidationError(`${path} must be a string`);
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        throw new ValidationError(`${path} must be at least ${schema.minLength} characters`);
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        throw new ValidationError(`${path} must be at most ${schema.maxLength} characters`);
      }
      if (schema.enum && !schema.enum.includes(value)) {
        throw new ValidationError(`${path} must be one of: ${schema.enum.join(", ")}`);
      }
      return value;
    }
    case "number":
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new ValidationError(`${path} must be a number`);
      }
      if (schema.type === "integer" && !Number.isInteger(value)) {
        throw new ValidationError(`${path} must be an integer`);
      }
      if (schema.enum && !schema.enum.includes(value)) {
        throw new ValidationError(`${path} must be one of: ${schema.enum.join(", ")}`);
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        throw new ValidationError(`${path} must be >= ${schema.minimum}`);
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        throw new ValidationError(`${path} must be <= ${schema.maximum}`);
      }
      return value;
    }
    case "boolean": {
      if (typeof value !== "boolean") throw new ValidationError(`${path} must be a boolean`);
      return value;
    }
    case "array": {
      if (!Array.isArray(value)) throw new ValidationError(`${path} must be an array`);
      if (!schema.items) return value;
      return value.map((item, index) => validateValue(schema.items as JsonSchema, item, `${path}[${index}]`));
    }
    case "object": {
      return validateSchema(schema, value, path);
    }
    default:
      return value;
  }
}

/** Convenience builder so tool schemas stay terse and readable. */
export function objectSchema(
  properties: Record<string, JsonSchema>,
  required: string[] = [],
): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false };
}

export const STR = (description: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({
  type: "string",
  description,
  ...extra,
});
export const NUM = (description: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({
  type: "number",
  description,
  ...extra,
});
export const INT = (description: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({
  type: "integer",
  description,
  ...extra,
});
export const BOOL = (description: string): JsonSchema => ({ type: "boolean", description });
export const STR_ARR = (description: string): JsonSchema => ({
  type: "array",
  description,
  items: { type: "string" },
});
