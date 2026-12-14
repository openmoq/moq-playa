import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, expectTypeOf, it } from 'vitest';
import { CommandDispatcher } from './command-dispatcher.js';

it('preserves the dispatcher public members', () => {
  const expected = ['outputObserver', 'installVideoOutputAdmission', 'refreshVideoOutputs',
    'canObserveDecodedOutputs', 'supportsVideoOutputTiming', 'videoPresentation', 'updateVideoCodec',
    'resampleQueuePressure', 'hasQueueProgressObserver', 'dispatch', 'getDetectedStallElapsedMs', 'flush', 'retireVideo',
    'setVideoReferenceGate', 'destroy'] as const;
  expectTypeOf<keyof CommandDispatcher>().toEqualTypeOf<(typeof expected)[number]>();
  const source = ts.createSourceFile('dispatcher.ts', readFileSync(new URL('./command-dispatcher.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const declaration = source.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'CommandDispatcher') as ts.ClassDeclaration;
  const names = declaration.members.filter(member => member.name && !(ts.canHaveModifiers(member) && ts.getModifiers(member)?.some(
    modifier => modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword)))
    .map(member => member.name!.getText(source));
  expect([...new Set(names)].sort()).toEqual([...expected].sort());
});
