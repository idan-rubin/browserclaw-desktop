import { app, BaseWindow, dialog } from 'electron';
import type { MessageBoxOptions } from 'electron';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { ExtensionHost, Extensions } from '../src/main/browser/extensions';

const fromApp = () => createRequire(join(app.getAppPath(), 'package.json'));
const answer = process.env.BROWSERCLAW_TEST_PROMPT_ANSWER;
if (answer !== undefined) {
  const setAbout = app.setAboutPanelOptions.bind(app);
  app.setAboutPanelOptions = (options) => {
    writeFileSync(join(app.getPath('userData'), 'about.json'), JSON.stringify(options));
    setAbout(options);
  };
  let host: ExtensionHost;
  app.once('ready', () => {
    const implementation = fromApp()('./dist/main/browser/extensions.js') as { Extensions: typeof Extensions };
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const start = implementation.Extensions.prototype.start;
    implementation.Extensions.prototype.start = function () {
      host = (this as unknown as { host: ExtensionHost }).host;
      return start.call(this);
    };
  });
  dialog.showMessageBox = (...args: [MessageBoxOptions] | [BaseWindow, MessageBoxOptions]) => {
    const options = args.length === 1 ? args[0] : args[1];
    const blocked: string[] = [];
    for (const open of [() => host.createTab('about:blank', true), () => host.createWindow('about:blank')]) {
      try {
        open();
      } catch (error) {
        blocked.push(error instanceof Error ? error.message : String(error));
      }
    }
    const { message, buttons } = options;
    writeFileSync(
      join(app.getPath('userData'), 'prompt.json'),
      JSON.stringify({ message, blocked, windows: BaseWindow.getAllWindows().length }),
    );
    return Promise.resolve({ response: buttons?.indexOf(answer) ?? -1, checkboxChecked: false });
  };
}
if (app.isPackaged) fromApp()('./dist/main/main.js');
