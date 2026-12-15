import { render } from 'preact';
import { COPYRIGHT } from '../../shared/brand';
import { Logo, Name } from '../brand';

function About({ version }: { version: string }) {
  return (
    <main>
      <Logo />
      <h1>
        <Name />
      </h1>
      <p id="version">{version}</p>
      <p id="copyright">{COPYRIGHT}</p>
    </main>
  );
}

render(<About version={new URLSearchParams(location.search).get('version') ?? ''} />, document.body);
