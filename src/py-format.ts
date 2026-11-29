const EXPONENT_NOTATION_BELOW = -4;
const EXPONENT_NOTATION_FROM = 16;
const MIN_EXPONENT_DIGITS = 2;

/** Python's `f"{value:.{digits}f}"`, including its spelling of non-finite values. */
export function formatFixed(value: number, digits: number): string {
  if (Number.isNaN(value)) {
    return 'nan';
  }
  if (!Number.isFinite(value)) {
    return value > 0 ? 'inf' : '-inf';
  }
  return value.toFixed(digits);
}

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

/** Python's `str(float)` / `repr(float)`: shortest round-trip digits, Python's notation thresholds. */
export function pyFloatStr(value: number): string {
  if (Number.isNaN(value)) {
    return 'nan';
  }
  if (!Number.isFinite(value)) {
    return value > 0 ? 'inf' : '-inf';
  }
  if (value === 0) {
    return Object.is(value, -0) ? '-0.0' : '0.0';
  }
  const sign = value < 0 ? '-' : '';
  const [mantissa = '', exponentText = '0'] = Math.abs(value).toExponential().split('e');
  const exponent = Number(exponentText);
  const digits = mantissa.replace('.', '');

  if (exponent < EXPONENT_NOTATION_BELOW || exponent >= EXPONENT_NOTATION_FROM) {
    const head = digits.length > 1 ? `${digits.slice(0, 1)}.${digits.slice(1)}` : digits;
    const expSign = exponent < 0 ? '-' : '+';
    const expDigits = String(Math.abs(exponent)).padStart(MIN_EXPONENT_DIGITS, '0');
    return `${sign}${head}e${expSign}${expDigits}`;
  }
  if (exponent < 0) {
    return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`;
  }
  const intLength = exponent + 1;
  if (digits.length <= intLength) {
    return `${sign}${digits.padEnd(intLength, '0')}.0`;
  }
  return `${sign}${digits.slice(0, intLength)}.${digits.slice(intLength)}`;
}
