import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createMemoryStore, MemoryTooLargeError } from '@tilde/linux';
import {
  MAX_MEMORY_BYTES,
  MAX_MEMORY_HISTORY_BYTES,
  MAX_MEMORY_HISTORY_COUNT,
  resolveRuntimePaths,
  type MemoryRevisionMeta,
  type RuntimePaths,
} from '@tilde/protocol';
import {
  createMemoryJournal,
  MemoryRevisionConflictError,
} from './memory-history.js';
import { openWorkspace } from './workspace.js';

const tempDirs: string[] = [];

async function makeFixture(): Promise<{ root: string; paths: RuntimePaths }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-mem-history-'));
  tempDirs.push(root);
  const paths = resolveRuntimePaths({
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
  });
  return { root, paths };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('MemoryJournal (M3.1)', () => {
  it('undo after a competing external edit preserves proposed and current text', async () => {
    const { paths } = await makeFixture();
    const workspace = openWorkspace(paths);
    const memory = createMemoryStore(paths.memoryPath);
    const notices: MemoryRevisionMeta[] = [];

    let injectExternalOnNextStage: string | undefined;
    const journal = createMemoryJournal({
      workspace,
      memory,
      onMemoryUpdated: (meta) => notices.push(meta),
      onAfterStageBeforeWrite: async () => {
        if (injectExternalOnNextStage !== undefined) {
          const text = injectExternalOnNextStage;
          injectExternalOnNextStage = undefined;
          await fs.writeFile(paths.memoryPath, text, 'utf8');
        }
      },
    });

    try {
      const initial = await journal.readNotes();
      const oldContent = '# Machine Notes\n- Host uses PipeWire\n';
      const oldRev = await journal.writeNotes(oldContent, initial.revision, 'user');
      const old = { revision: oldRev, content: oldContent };

      const secondContent = '# Machine Notes\n- Host uses PipeWire\n- GPU is AMD\n';
      const secondRev = await journal.writeNotes(secondContent, old.revision, 'assistant', {
        sourceConversationId: 'conv-42',
      });

      const external = '# Machine Notes\n- Edited externally in vim\n';
      injectExternalOnNextStage = external;

      let conflict: MemoryRevisionConflictError | undefined;
      try {
        await journal.undoNotes(old.revision, secondRev);
      } catch (err) {
        assert.ok(err instanceof MemoryRevisionConflictError);
        conflict = err;
      }

      assert.ok(conflict, 'Expected REVISION_CONFLICT when external editor won the race');
      assert.equal(conflict.code, 'REVISION_CONFLICT');
      assert.equal(conflict.currentContent, external);
      assert.equal(conflict.proposedContent, oldContent);

      const onDisk = await fs.readFile(paths.memoryPath, 'utf8');
      assert.equal(onDisk, external);

      // Retrying undo against the observed external revision succeeds with a brand-new revision ID.
      const undoRev = await journal.undoNotes(old.revision, conflict.currentRevision);
      const undo = { revision: undoRev };
      assert.equal(undo.revision === old.revision, false);
      assert.equal(await fs.readFile(paths.memoryPath, 'utf8'), oldContent);

      // Notices are metadata-only: never include note content.
      assert.ok(notices.length >= 3);
      for (const notice of notices) {
        const serialized = JSON.stringify(notice);
        assert.equal(serialized.includes('PipeWire'), false);
        assert.equal(serialized.includes('Edited externally'), false);
      }

      // Exercise retention limits: >20 revisions and >2 MiB total historical bytes.
      let curRev = undoRev;
      for (let i = 0; i < 25; i++) {
        const payload = `# Rev ${i}\n${'x'.repeat(120 * 1024)}\n`;
        curRev = await journal.writeNotes(payload, curRev, 'user');
      }
      const history = await journal.listHistory();
      const totalBytes = history.reduce((sum, item) => sum + item.byteLength, 0);
      assert.ok(history.length <= MAX_MEMORY_HISTORY_COUNT && totalBytes <= MAX_MEMORY_HISTORY_BYTES);
      assert.ok(history.length <= 20 && totalBytes <= 2097152);
    } finally {
      workspace.close();
    }
  });

  it('recovers old, new, and third disk contents explicitly across restart', async () => {
    // 1. Crash before rename (disk still has OLD content) -> discards staged write.
    {
      const { paths } = await makeFixture();
      let workspace = openWorkspace(paths);
      const memory = createMemoryStore(paths.memoryPath);
      const j1 = createMemoryJournal({
        workspace,
        memory,
        onAfterStageBeforeWrite: () => {
          throw new Error('simulated crash before rename');
        },
      });
      const init = await j1.readNotes();
      // First write without crash by using a fresh journal without hook.
      const clean = createMemoryJournal({ workspace, memory });
      const rev1 = await clean.writeNotes('old content\n', init.revision, 'user');
      await assert.rejects(
        () => j1.writeNotes('proposed content\n', rev1, 'user'),
        /simulated crash before rename/,
      );
      workspace.close();

      // Restart
      workspace = openWorkspace(paths);
      const j2 = createMemoryJournal({ workspace, memory });
      const recovered = await j2.readNotes();
      assert.equal(recovered.content, 'old content\n');
      assert.equal(recovered.revision, rev1);
      workspace.close();
    }

    // 2. Crash after rename before finalize (disk has NEW content) -> finalizes staged revision.
    {
      const { paths } = await makeFixture();
      let workspace = openWorkspace(paths);
      const memory = createMemoryStore(paths.memoryPath);
      const clean = createMemoryJournal({ workspace, memory });
      const init = await clean.readNotes();
      const rev1 = await clean.writeNotes('old content\n', init.revision, 'user');

      const crashing = createMemoryJournal({
        workspace,
        memory,
        onAfterWriteBeforeFinalize: () => {
          throw new Error('simulated crash after rename');
        },
      });
      await assert.rejects(
        () => crashing.writeNotes('new content\n', rev1, 'assistant', { sourceConversationId: 'c-9' }),
        /simulated crash after rename/,
      );
      workspace.close();

      workspace = openWorkspace(paths);
      const j2 = createMemoryJournal({ workspace, memory });
      const recovered = await j2.readNotes();
      assert.equal(recovered.content, 'new content\n');
      assert.notEqual(recovered.revision, rev1);
      const history = await j2.listHistory();
      assert.equal(history[0]?.origin, 'assistant');
      assert.equal(history[0]?.sourceConversationId, 'c-9');
      workspace.close();
    }

    // 3. Crash after stage and external editor wrote THIRD content -> preserves old in history & records third as external.
    {
      const { paths } = await makeFixture();
      let workspace = openWorkspace(paths);
      const memory = createMemoryStore(paths.memoryPath);
      const clean = createMemoryJournal({ workspace, memory });
      const init = await clean.readNotes();
      const rev1 = await clean.writeNotes('old content\n', init.revision, 'user');

      const crashing = createMemoryJournal({
        workspace,
        memory,
        onAfterStageBeforeWrite: () => {
          throw new Error('simulated crash before rename');
        },
      });
      await assert.rejects(
        () => crashing.writeNotes('proposed content\n', rev1, 'user'),
        /simulated crash/,
      );
      workspace.close();

      // External editor writes third content while daemon is down.
      await fs.writeFile(paths.memoryPath, 'third external content\n', 'utf8');

      workspace = openWorkspace(paths);
      const j2 = createMemoryJournal({ workspace, memory });
      const recovered = await j2.readNotes();
      assert.equal(recovered.content, 'third external content\n');
      const history = await j2.listHistory();
      assert.equal(history[0]?.origin, 'external');
      const oldEntry = await j2.getRevision(rev1);
      assert.equal(oldEntry?.content, 'old content\n');
      workspace.close();
    }
  });

  it('bounds current text at 131072 bytes and clears current independently of retained history', async () => {
    const { paths } = await makeFixture();
    const workspace = openWorkspace(paths);
    const memory = createMemoryStore(paths.memoryPath);
    const journal = createMemoryJournal({ workspace, memory });

    try {
      const init = await journal.readNotes();
      const rev1 = await journal.writeNotes('important fact\n', init.revision, 'user');

      await assert.rejects(
        () => journal.writeNotes('a'.repeat(MAX_MEMORY_BYTES + 1), rev1, 'user'),
        (err: unknown) => err instanceof MemoryTooLargeError && err.code === 'MEMORY_TOO_LARGE',
      );

      // Clear current text -> memory.md becomes empty, history still contains rev1 for undo.
      const clearedRev = await journal.clearNotes(rev1);
      const afterClear = await journal.readNotes();
      assert.equal(afterClear.content, '');
      assert.equal(afterClear.revision, clearedRev);
      const savedRev1 = await journal.getRevision(rev1);
      assert.equal(savedRev1?.content, 'important fact\n');

      // Undo restores cleared note.
      const restoredRev = await journal.undoNotes(rev1, clearedRev);
      assert.equal((await journal.readNotes()).content, 'important fact\n');

      // Clear retained history -> current text on disk remains intact.
      await journal.clearHistory();
      const afterHistoryClear = await journal.readNotes();
      assert.equal(afterHistoryClear.content, 'important fact\n');
      assert.equal(afterHistoryClear.revision, restoredRev);
      const historyAfter = await journal.listHistory();
      assert.equal(historyAfter.length, 0);
    } finally {
      workspace.close();
    }
  });

  it('undoNotesWithContent returns matching revision and restored content atomically inside the journal queue (Review #11)', async () => {
    const { paths } = await makeFixture();
    const workspace = openWorkspace(paths);
    const memory = createMemoryStore(paths.memoryPath);
    const journal = createMemoryJournal({ workspace, memory });
    try {
      const init = await journal.readNotes();
      const rev1 = await journal.writeNotes('first version\n', init.revision, 'user');
      const rev2 = await journal.writeNotes('second version\n', rev1, 'user');
      const undone = await journal.undoNotesWithContent(rev1, rev2);
      assert.equal(undone.content, 'first version\n');
      assert.notEqual(undone.revision, rev1);
      assert.notEqual(undone.revision, rev2);
    } finally {
      workspace.close();
    }
  });

  it('prunes contiguous history without leaving gaps behind oversized entries (M3 minor #1)', async () => {
    const { paths } = await makeFixture();
    const workspace = openWorkspace(paths);
    const memory = createMemoryStore(paths.memoryPath);
    const journal = createMemoryJournal({
      workspace,
      memory,
      maxHistoryCount: 20,
      maxHistoryBytes: 100,
    });
    try {
      const init = await journal.readNotes();
      const rev1 = await journal.writeNotes('small-1\n', init.revision, 'user');
      const rev2 = await journal.writeNotes('small-2\n', rev1, 'user');
      // Larger than remaining budget (80 B + 40 B > 100 B), then a newer small write (20 B).
      const rev3 = await journal.writeNotes('x'.repeat(90), rev2, 'user');
      const rev4 = await journal.writeNotes('newest-small\n', rev3, 'user');

      const history = await journal.listHistory();
      const revs = history.map((h) => h.revision);
      // rev4 fits (13 B); rev3 (90 B) exceeds 100 B budget, so pruning must stop and drop rev3 AND older rev2/rev1 (no gap!).
      assert.deepEqual(revs, [rev4]);
    } finally {
      workspace.close();
    }
  });
});
