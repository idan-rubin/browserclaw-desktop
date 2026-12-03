# Reporting a vulnerability

If you find a security vulnerability in browserclaw desktop, send a [private vulnerability report](https://github.com/idan-rubin/browserclaw-desktop/security/advisories/new). Include the app version or commit, your macOS and browser versions, the impact, and steps to reproduce. Keep API keys, passwords, cookies and content from your signed-in pages out of the report.

For the browser library or the agent, report to [browserclaw](https://github.com/idan-rubin/browserclaw/security/advisories/new) or [browserclaw-agent](https://github.com/idan-rubin/browserclaw-agent/security/advisories/new).

# What browserclaw does not protect against

- **Programs running as your macOS user.** While the agent window is open or a page is shared, they can connect the same way Codex does. They can also read browserclaw's app data. Close the agent window and stop sharing when you are done.
- **Instructions written into web pages.** Page text reaches Codex labelled as data, but Codex decides what to do with it. Run Codex in a workspace without secrets, and sign the agent window in only to the sites a task needs.
