# The local install never listens beyond this machine

The local install has no accounts: anyone who can reach its port can read every project and change every setting. So it, and the services it launches, listen on loopback only, with no setting or env var to open them to the network. Using the app from another computer is what server mode is for (accounts and JWT). Reaching your own machine from elsewhere works through an SSH tunnel or Tailscale to `localhost`, which arrives over loopback.

## Considered Options

- **Opt-in with a shared access token** (`GENSTUDIO_HOST` plus `GENSTUDIO_ACCESS_TOKEN`, a cookie set by opening `/?token=`, and the token required on every request from another machine). We built it for #1 and dropped it before release. Every way into the app needed its own token handling: the browser cookie, the `/mcp` bearer (`settings.mcp.token`), the MCP stdio bridge (#11), assets and server-sent events. Each one was another place to get authentication wrong, for a use case that server mode already covers.
- **An "Allow other computers to connect" switch for the Python tool services.** Dropped for the same reason, with the removal tracked in #18. Those services have no authentication at all.

## Consequences

- `/mcp` accepts loopback callers only, so `settings.mcp.token` has no effect in a local install.
- The Origin/Host guard (#2) still matters: binding to loopback doesn't stop a malicious web page in the user's own browser, or DNS rebinding.
