import { expect, test } from 'vitest';

import { HYPOPG_RESET, hypopgResetOptions } from '../../../src/sql/extension-utils.ts';
import { fakeExecutor, sentQueries } from '../../support/fake-executor.ts';

/** An executor whose extension lookup finds hypopg when `installed`. */
function database(installed: boolean) {
  return fakeExecutor((query) => (query.includes('FROM pg_extension') && installed ? [{ '?column?': 1 }] : []));
}

test('SQL that cannot call hypopg gets no cleanup and costs no catalog query', async () => {
  const driver = database(true);

  await expect(hypopgResetOptions(driver, 'SELECT 1')).resolves.toEqual({});
  expect(sentQueries(driver.executeResultSet)).toEqual([]);
});

test.each([
  ['names a hypopg function in any case', "SELECT * FROM HYPOPG_CREATE_INDEX('CREATE INDEX ON t (c)')"],
  [
    'spells it as a Unicode-escaped identifier',
    String.raw`SELECT * FROM U&"\0068ypopg_create_index"('CREATE INDEX ON t (c)')`,
  ],
])('SQL that %s gets the hypopg reset as cleanup when the extension is installed', async (_case, sql) => {
  await expect(hypopgResetOptions(database(true), sql)).resolves.toEqual({ cleanup: HYPOPG_RESET });
});

test('SQL that names hypopg gets no cleanup when the extension is not installed', async () => {
  await expect(hypopgResetOptions(database(false), 'SELECT hypopg_reset()')).resolves.toEqual({});
});
