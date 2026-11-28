import { expect, it as test } from 'vitest';

import { getObjectDetails, listObjects } from '../../../src/tools/objects.ts';
import { fakeExecutor } from '../../support/fake-executor.ts';

test('list_objects and get_object_details reject an unsupported object type', async () => {
  const executor = fakeExecutor(() => []);

  const listed = await listObjects(executor, 'public', 'index');
  const detailed = await getObjectDetails(executor, 'public', 'i', 'index');

  expect(listed).toMatchObject({ isError: true, content: [{ text: 'Error: Unsupported object type: index' }] });
  expect(detailed).toMatchObject({ isError: true, content: [{ text: 'Error: Unsupported object type: index' }] });
});

test('list_objects lists extensions as name, version and relocatable', async () => {
  const executor = fakeExecutor(() => [{ extname: 'plpgsql', extversion: '1.0', extrelocatable: false }]);

  const result = await listObjects(executor, 'public', 'extension');
  const [content] = result.content;

  expect(JSON.parse(content?.type === 'text' ? content.text : '')).toEqual([
    { name: 'plpgsql', version: '1.0', relocatable: false },
  ]);
});
