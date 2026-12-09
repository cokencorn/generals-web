import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadRules, modulesOf } from './rules.ts';

test('reskins replace inherited draws as a group and retain inherited simulation modules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'generals-reskin-'));
  try {
    writeFileSync(join(dir, 'objects.ini'), `
ObjectReskin Nested Reskin
  Draw = W3DModelDraw NewTag
    DefaultConditionState
      Model = NestedModel
    End
  End
End
Object Base
  Draw = W3DModelDraw OldTag
    DefaultConditionState
      Model = BaseModel
    End
  End
  Draw = W3DModelDraw OldSecondTag
    DefaultConditionState
      Model = BaseAttachment
    End
  End
  Body = ActiveBody BodyTag
    MaxHealth = 50
  End
End
ObjectReskin Reskin Base
  Draw = W3DModelDraw ReplacementTag
    DefaultConditionState
      Model = NewModel
    End
  End
  Draw = W3DModelDraw ReplacementSecondTag
    DefaultConditionState
      Model = NewAttachment
    End
  End
End
ObjectReskin Unchanged Base
  Scale = 2
End
`);
    const objects = loadRules(dir).get('Object')!;
    const tags = (name: string) => modulesOf(objects.get(name)!.entry).map((m) => m.tag);
    assert.deepEqual(tags('Reskin'), ['BodyTag', 'ReplacementTag', 'ReplacementSecondTag']);
    assert.deepEqual(tags('Nested'), ['BodyTag', 'NewTag']);
    assert.deepEqual(tags('Unchanged'), ['OldTag', 'OldSecondTag', 'BodyTag']);
    assert.deepEqual(tags('Base'), ['OldTag', 'OldSecondTag', 'BodyTag']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
