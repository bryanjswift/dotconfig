// A type guard for values whose shape isn't known yet, such as parsed JSON or
// a tool's parameters, so their properties can be read and checked one by one.

/** Whether `value` is an object, other than an array, whose properties can be read by name. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
