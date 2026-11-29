/** Python's `str(type(value))` for a parsed JSON value, used in user-facing error messages. */
export function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) {
    return "<class 'NoneType'>";
  }
  if (Array.isArray(value)) {
    return "<class 'list'>";
  }
  // oxlint-disable-next-line typescript/switch-exhaustiveness-check -- every other typeof is reported as dict, as upstream does
  switch (typeof value) {
    case 'string': {
      return "<class 'str'>";
    }
    case 'boolean': {
      return "<class 'bool'>";
    }
    case 'number': {
      return Number.isInteger(value) ? "<class 'int'>" : "<class 'float'>";
    }
    default: {
      return "<class 'dict'>";
    }
  }
}
