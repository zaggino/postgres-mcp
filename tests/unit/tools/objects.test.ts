import { expect, it as test } from 'vitest';

import { listObjects } from '../../../src/tools/objects.ts';
import { fakeExecutor } from '../../support/fake-executor.ts';

test('list_objects lists extensions as name, version and relocatable', async () => {
  const executor = fakeExecutor(() => [{ extname: 'plpgsql', extversion: '1.0', extrelocatable: false }]);

  const result = await listObjects(executor, { schema_name: 'public', object_type: 'extension' });
  const [content] = result.content;

  expect(JSON.parse(content?.type === 'text' ? content.text : '')).toEqual([
    { name: 'plpgsql', version: '1.0', relocatable: false },
  ]);
});
