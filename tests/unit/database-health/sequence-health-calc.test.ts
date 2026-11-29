import { describe, expect, it } from 'vitest';

import { SequenceHealthCalc } from '../../../src/database-health/sequence-health-calc.ts';
import { fakeExecutor, sentQueries } from '../../support/fake-executor.ts';

describe('SequenceHealthCalc.parseSequenceName', () => {
  it('parses a simple unquoted sequence name', () => {
    const [schema, name] = SequenceHealthCalc.parseSequenceName("nextval('my_seq'::regclass)");
    expect(schema).toBe('public');
    expect(name).toBe('my_seq');
  });

  it('parses a sequence with an explicit schema', () => {
    const [schema, name] = SequenceHealthCalc.parseSequenceName("nextval('myschema.my_seq'::regclass)");
    expect(schema).toBe('myschema');
    expect(name).toBe('my_seq');
  });

  it('parses an uppercase sequence name quoted by PostgreSQL', () => {
    const [schema, name] = SequenceHealthCalc.parseSequenceName('nextval(\'"UpperCaseSeq"\'::regclass)');
    expect(schema).toBe('public');
    expect(name).toBe('UpperCaseSeq');
  });

  it('parses an uppercase sequence with a schema', () => {
    const [schema, name] = SequenceHealthCalc.parseSequenceName('nextval(\'"MySchema"."MySeq"\'::regclass)');
    expect(schema).toBe('MySchema');
    expect(name).toBe('MySeq');
  });

  it('parses the text cast format', () => {
    const [schema, name] = SequenceHealthCalc.parseSequenceName("nextval(('my_seq'::text)::regclass)");
    expect(schema).toBe('public');
    expect(name).toBe('my_seq');
  });

  it('parses an auto-generated SERIAL sequence name', () => {
    const [schema, name] = SequenceHealthCalc.parseSequenceName("nextval('users_id_seq'::regclass)");
    expect(schema).toBe('public');
    expect(name).toBe('users_id_seq');
  });

  it('parses the sequence of an uppercase table with a SERIAL column', () => {
    // PostgreSQL generates: "TableName_column_seq"
    const [schema, name] = SequenceHealthCalc.parseSequenceName('nextval(\'"UpperCaseOrders_id_seq"\'::regclass)');
    expect(schema).toBe('public');
    expect(name).toBe('UpperCaseOrders_id_seq');
  });

  // Known limitation: a literal dot in a sequence name is split as schema.name.
  it.fails('parses a sequence name containing a dot', () => {
    const [schema, name] = SequenceHealthCalc.parseSequenceName('nextval(\'"my.seq"\'::regclass)');
    expect(schema).toBe('public');
    expect(name).toBe('my.seq');
  });
});

describe('SequenceHealthCalc.sequenceDangerCheck', () => {
  it('measures a smallint column against the smallint maximum', async () => {
    const calc = new SequenceHealthCalc(
      fakeExecutor((query) => {
        if (query.includes('has_sequence_privilege')) {
          return [{ readable: true }];
        }
        if (query.includes('last_value')) {
          return [{ last_value: 32_000 }];
        }
        return [
          {
            table_schema: 'public',
            table: 't',
            column: 'id',
            column_type: 'smallint',
            default_value: "nextval('t_id_seq'::regclass)",
          },
        ];
      })
    );

    await expect(calc.sequenceDangerCheck()).resolves.toContain('(32,000 of 32,767, 767 remaining)');
  });

  it('skips a sequence the role cannot read, reports the others, and never selects from it', async () => {
    const executor = fakeExecutor((query) => {
      if (query.includes('has_sequence_privilege')) {
        return [{ readable: !query.includes('locked_seq') }];
      }
      if (query.includes('last_value')) {
        return [{ last_value: 32_000 }];
      }
      return [
        { table: 'a', column: 'id', column_type: 'smallint', default_value: "nextval('open_seq'::regclass)" },
        { table: 'b', column: 'id', column_type: 'smallint', default_value: "nextval('locked_seq'::regclass)" },
      ];
    });

    const report = await new SequenceHealthCalc(executor).sequenceDangerCheck();

    expect(report).toBe(
      "Sequences approaching maximum value:\nSequence 'public.open_seq' used for a.id has used 97.7% of available values (32,000 of 32,767, 767 remaining)\nSkipped 1 sequence(s) the current role cannot read: public.locked_seq"
    );
    const lastValueReads = sentQueries(executor.executeResultSet).filter((q) => q.includes('last_value'));
    expect(lastValueReads.some((q) => q.includes('locked_seq'))).toBe(false);
    expect(lastValueReads.some((q) => q.includes('open_seq'))).toBe(true);
  });

  it('reports only the skip line when no sequence is readable', async () => {
    const executor = fakeExecutor((query) => {
      if (query.includes('has_sequence_privilege')) {
        return [{ readable: false }];
      }
      return [{ table: 'b', column: 'id', column_type: 'smallint', default_value: "nextval('locked_seq'::regclass)" }];
    });

    await expect(new SequenceHealthCalc(executor).sequenceDangerCheck()).resolves.toBe(
      'Skipped 1 sequence(s) the current role cannot read: public.locked_seq'
    );
  });
});
