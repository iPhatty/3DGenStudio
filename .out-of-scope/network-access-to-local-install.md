# Network access to the local install

The local (desktop) install of 3D Gen Studio can't be reached from other computers. There is no setting, env var or token that opens its backend, its MCP endpoint, or the Python services it launches to the network.

## Why this is out of scope

The local install has no accounts. Whoever can reach its port can read every project and change every setting, including API keys. Making network access safe would mean adding authentication to every way in: the browser UI and its assets, the REST API, server-sent event streams, the `/mcp` endpoint, the MCP stdio bridge and the Python services. We started down that road with a shared access token and stopped. Each new client needed its own token handling, and each one was another place to get it wrong.

The project already has a way to use the app over a network: **server mode** (`GENSTUDIO_MODE=server`, the Docker image). It has user accounts and JWT authentication, and is built to be reachable over a network.

To use your *own* local install from another machine, tunnel to it so the requests arrive over loopback:

```sh
ssh -L 3001:localhost:3001 you@your-gpu-box   # then open http://localhost:3001
```

Tailscale (`tailscale serve`) or similar tools work the same way.

See `docs/adr/0001-local-install-is-loopback-only.md`.

## Prior requests

- #11: "MCP stdio bridge can't send the access token to a network-exposed local backend"
