# FAQ

## What is Cinderdeck?

Cinderdeck combines a native macOS host with an embedded agent interface and a mobile companion. The native host owns app identity, capture permissions, services, operational logs, recordings and whole-app updates. The embedded runtime manages agent conversations, providers, diffs, terminals and project previews. See [the unified app guide](../../../docs/UNIFIED_APP.md).

## Do I need a Cinderdeck account or subscription?

Cinderdeck does not require a Cinderdeck account. Agent providers use the authentication and billing of the provider you configure. There is no Cinderdeck Chat plan or hosted account tier that raises a machine limit.

## Can I use an existing provider account?

Configure and authenticate the provider CLI on the computer that runs the agent, then select its provider instance in Cinderdeck. A separate Cinderdeck session directory does not create a separate provider account or migrate its credentials. See [provider setup](./install.md#providers).

## Why is my provider missing?

Check that its CLI is installed, authenticated and on the runtime computer's `PATH`. In provider settings, an explicit binary path can help when a version manager installs the CLI outside that path. Provider availability and capabilities depend on the installed CLI.

## Where are my conversations and captures stored?

Agent conversations use the host's dedicated runtime store and profile. Earlier stores retain their compatibility paths. Native capture history keeps its own storage. See [storage and runtime ownership](../../../docs/UNIFIED_APP.md).

## How does the mobile companion connect?

The companion connects to a configured runtime API. Pairing and connection authorization are separate from provider authentication. Vendor-hosted accounts, relay deployments and vendor telemetry are outside this product. Connection diagnostics link to [the troubleshooting guide](./cinderdeck-connect-troubleshooting.md).

## What platforms are supported?

The complete desktop product is the Cinderdeck macOS application. The mobile source is its companion. The private embedded desktop runtime is shipped inside the Mac app, with no separate desktop installer or update feed.

## How do I build or update the app?

Use the [whole-app builder](../../../docs/UNIFIED_APP.md) to produce a disposable local bundle. The native host owns Sparkle updates for the complete app. Building is separate from installation, signing for distribution, and [manual release publication](../../../docs/RELEASES.md).
