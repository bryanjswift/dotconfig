// The `default` of a switch that handles every member of a union: passing the
// value here fails the type check when a member is left unhandled.

/** Never returns; reaching it at runtime means a value the types ruled out. */
export function assertNever(_value: never): never {
  throw new Error('reached a case the types rule out');
}
