import { render } from 'preact';

function ErrorPage({ address, reason }: { address: string; reason: string }) {
  return (
    <main>
      <h1>This page isn’t available</h1>
      <p id="address">{address}</p>
      <p class="hint" id="reason">
        {reason}
      </p>
      <a id="retry" href="retry">
        Try again
      </a>
    </main>
  );
}

const details = new URLSearchParams(location.search);
render(<ErrorPage address={details.get('url') ?? ''} reason={details.get('reason') ?? ''} />, document.body);
