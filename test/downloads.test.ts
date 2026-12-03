import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { DownloadItem, Session, WebContents } from 'electron';
import { saveDownloads } from '../src/main/downloads';

interface Download {
  prevented: boolean;
  savedTo?: string;
  suggested?: string;
  finish(state: string): void;
}

function downloads(t: TestContext, rules: Partial<Parameters<typeof saveDownloads>[1]>) {
  const folder = mkdtempSync(join(tmpdir(), 'browserclaw-downloads-'));
  t.after(() => {
    rmSync(folder, { recursive: true, force: true });
  });
  const finished: string[] = [];
  let listener: (event: unknown, item: DownloadItem, contents: WebContents | null) => void = () => undefined;
  const browsing = {
    on: (_name: string, handler: typeof listener) => {
      listener = handler;
    },
  } as unknown as Pick<Session, 'on'>;
  saveDownloads(browsing, {
    folder: () => folder,
    clicked: 'save',
    unclicked: 'ask',
    finished: (path) => finished.push(path),
    ...rules,
  });
  const download = (
    filename: string,
    requested: boolean,
    contents: WebContents | null = {} as unknown as WebContents,
  ): Download => {
    const started: Download = { prevented: false, finish: () => undefined };
    const item = {
      hasUserGesture: () => requested,
      getFilename: () => filename,
      setSavePath: (path: string) => {
        started.savedTo = path;
      },
      setSaveDialogOptions: (options: { defaultPath: string }) => {
        started.suggested = options.defaultPath;
      },
      getSavePath: () => started.savedTo ?? started.suggested ?? '',
      once: (_name: string, done: (event: unknown, state: string) => void) => {
        started.finish = (state) => {
          done({}, state);
        };
      },
    } as unknown as DownloadItem;
    const event = {
      preventDefault: () => {
        started.prevented = true;
      },
    };
    listener(event, item, contents);
    return started;
  };
  return { folder, finished, download };
}

void test('saves a download the person asked for under a free name and reports it when it finishes', (t) => {
  const { folder, finished, download } = downloads(t, {});
  writeFileSync(join(folder, 'statement.pdf'), '');
  const clicked = download('../statement.pdf', true);
  assert.equal(clicked.savedTo, join(folder, 'statement (1).pdf'));
  clicked.finish('cancelled');
  assert.deepEqual(finished, []);
  clicked.finish('completed');
  assert.deepEqual(finished, [join(folder, 'statement (1).pdf')]);
});

void test('asks where to save a download that is not a document or media file, or that the page started on its own', (t) => {
  const { folder, download } = downloads(t, {});
  for (const name of [
    'Installer.dmg',
    'disk.sparseimage',
    'tool.mjs',
    'Tool.APP',
    'archive.zip',
    'notes.txt.command',
  ]) {
    assert.equal(download(name, true).suggested, join(folder, name));
  }
  assert.equal(download('invoice.pdf', false).suggested, join(folder, 'invoice.pdf'));
  assert.equal(download('photo.JPG', true).savedTo, join(folder, 'photo.JPG'));
});

void test('asks the person about every agent download and refuses those the page started on its own', (t) => {
  const { folder, download } = downloads(t, { clicked: 'ask', unclicked: 'refuse' });
  assert.equal(download('invoice.pdf', true).suggested, join(folder, 'invoice.pdf'));
  assert.equal(download('invoice.pdf', false).prevented, true);
});

void test('refuses downloads without a page', (t) => {
  const { download } = downloads(t, {});
  assert.equal(download('invoice.pdf', true, null).prevented, true);
});
