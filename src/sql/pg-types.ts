/** How a column's values are written, classified once from the column's type. */
export type ColumnKind = 'integer' | 'float' | 'interval' | 'text' | 'temporal' | 'timeOfDay' | 'boolean' | 'other';

const INT2_RANGE = [-32_768n, 32_767n] as const;
const INT4_RANGE = [-2_147_483_648n, 2_147_483_647n] as const;
const INT8_RANGE = [-(2n ** 63n), 2n ** 63n - 1n] as const;

/** The lowest and highest value of an integer type, by its name in `pg_type`. */
export function integerRange(typeName: string): readonly [bigint, bigint] {
  switch (typeName) {
    case 'int2': {
      return INT2_RANGE;
    }
    case 'int4': {
      return INT4_RANGE;
    }
    default: {
      return INT8_RANGE;
    }
  }
}

/** The kind of a column, by its type's name in `pg_type`. */
export function columnKind(typeName: string): ColumnKind {
  switch (typeName) {
    case 'int2':
    case 'int4':
    case 'int8': {
      return 'integer';
    }
    case 'float4':
    case 'float8':
    case 'numeric': {
      return 'float';
    }
    case 'text':
    case 'varchar':
    case 'bpchar':
    case 'char':
    case 'name': {
      return 'text';
    }
    case 'date':
    case 'timestamp':
    case 'timestamptz': {
      return 'temporal';
    }
    case 'time':
    case 'timetz': {
      return 'timeOfDay';
    }
    case 'interval': {
      return 'interval';
    }
    case 'bool': {
      return 'boolean';
    }
    default: {
      return 'other';
    }
  }
}

/** Whether two values of a type are an interval apart, or a number of days for a date. */
export function differsByInterval(typeName: string): boolean {
  const kind = columnKind(typeName);
  return kind === 'temporal' || kind === 'timeOfDay' || kind === 'interval';
}

/** The name `pg_type` has for the type a cast names, where an array type ends in `[]`. */
export function catalogTypeName(castType: string): string {
  return castType.endsWith('[]') ? `_${castType.slice(0, -2)}` : castType;
}
