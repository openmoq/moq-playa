import { deepStrictEqual } from 'node:assert';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

// Verify numeric reason counts through the built public declarations.
{
  const file = fileURLToPath(new URL('./discard-consumer.ts', import.meta.url));
  const source = `import type { PlaybackPipeline, PlaybackInputDiscardReason } from '../packages/playback/dist/index.js';
    type IsAny<T> = 0 extends (1 & T) ? true : false;
    const numeric: IsAny<PlaybackPipeline['objectsDiscardedBeforeDecodeByReason'][PlaybackInputDiscardReason]> = false;
    const count: number = null! as PlaybackPipeline['objectsDiscardedBeforeDecodeByReason']['stale group'];`;
  const options = { noEmit: true, strict: true, skipLibCheck: true,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ES2022 };
  const host = ts.createCompilerHost(options), read = host.getSourceFile.bind(host);
  host.getSourceFile = (name, language, error, fresh) => name === file
    ? ts.createSourceFile(name, source, language, true) : read(name, language, error, fresh);
  const program = ts.createProgram([file], options, host);
  deepStrictEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);
}
