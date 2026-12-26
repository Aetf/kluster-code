# Pulumi Project Analysis: kluster-code

This project manages a k3s cluster configuration using Pulumi with the Node.js runtime. It's structured as a set of modular components for infrastructure and applications.

## Development Environment

- **Runtime manager**: This project uses [`mise`](https://mise.jdx.dev/) to manage the Node.js runtime and tool versions. **Do NOT use `npx`** to run project tools — use the binaries directly (use `mise x <tool>`)
- **TypeScript check**: `mise x -- pulumi preview --diff --json` will check the code for syntax errors before generating the preview.
- **Package manager**: `npm`
- **State backend**: Pulumi state lives in a self-hosted Postgres backend (`deploy/state-backend/`); `mise` injects `PULUMI_BACKEND_URL` + `PULUMI_CONFIG_PASSPHRASE` automatically. The k8s provider uses the ambient kubeconfig (k3s API over ZeroTier at `https://10.144.180.10:6443`).
- **CI/CD**: `.github/workflows/` run `pulumi preview` on PRs (posted as a PR comment; required `preview` check on `main`) and `pulumi up` on push to `main` — merging deploys, there is no approval gate — via `pulumi/actions` over ZeroTier. A third workflow approves and auto-merges (rebase) PRs that touch neither `src/` nor `Pulumi.*`, after proving the preview is a no-op. Details and required secrets are in `README.md`.

## Core Structure

- **`src/index.ts`**: The main entry point. It orchestrates the deployment of the base cluster, infrastructure services, and various user applications.
- **`src/base-cluster/`**: Contains the core infrastructure setup.
  - **`BaseCluster`**: Installs essential services: `cert-manager` (with Let's Encrypt and private CA), `sealed-secrets`, `local-path-provisioner`, `reloader`, and `descheduler`.
  - **`Nodes`**: Manages cluster node information and provides selectors.
  - **`Certs`**: Handles frontend and backend certificate generation.

## Serving & Ingress

This area manages external access, SSL/TLS termination, and authentication.

- **Traefik Ingress Controller**:
  - Deployed via Helm as the primary ingress controller.
  - Configured with two main entrypoints: `web` (port 80) and `websecure` (port 443).
  - Implements automatic HTTP to HTTPS redirection.
  - Integrated with `reloader` to automatically restart on configuration changes.
  - Supports `ExternalName` services, allowing routing to services outside the cluster or in different namespaces.
  - Uses `BackendCertificate` for internal TLS and SNI strictness.

- **Certificate Management**:
  - Uses `cert-manager` to automate the issuance and renewal of SSL certificates.
  - **Let's Encrypt**: Configured with DNS-01 challenge via Cloudflare for public-facing domains.
  - **Private CA**: A self-signed root CA for internal service-to-service communication.
  - `FrontendCertificate` and `BackendCertificate` abstractions simplify certificate requests for different use cases.

- **FrontendService Abstraction**:
  - A custom `ComponentResource` that streamlines the deployment of web-facing services.
  - Automatically creates:
    - An `ExternalName` service pointing to the backend deployment.
    - A Kubernetes `Ingress` resource with necessary Traefik annotations.
    - TLS configuration using the correct certificates based on the hostname.
- **`src/utils.ts`**: Contains critical helper classes and extensions:
  - `HelmChart`: Simplified Helm chart management with versioning from config.
  - `ConfigMap`: Enhanced ConfigMap with file globbing and Handlebars templating.
  - `SealedSecret`: Integration with Bitnami Sealed Secrets.
  - A monkey-patch for `Node` that adds its `hostnameSelector` and `hostnameSelectorLabels`.
- **`src/crds/`**: Local copies or generated types for Custom Resource Definitions used in the project (cert-manager, sealed-secrets, etc.).

## Database & State Management

- **PostgreSQL (CloudNativePG)**: the **CloudNativePG** operator is installed (`src/postgresql.ts`), and no database runs on it.

## Storage Infrastructure

The cluster employs a tiered storage strategy to balance performance, persistence, and scalability.

- **Local Path Provisioner**:
  - Provides dynamic provisioning of host-path based volumes.
  - **Reclaim Policies**:
    - `local-path`: Uses `Delete` policy for transient data.
    - `local-path-stable`: Uses `Retain` policy for important persistent data.
  - Configured with `WaitForFirstConsumer` binding mode to ensure volumes are created on the correct node where the pod is scheduled.

- **Static Node PVs (`NodePV`)**:
  - A custom abstraction for manually binding a specific host path on a specific node to a PVC.
  - Used for large-scale data that pre-exists on nodes, such as hath's cache on the NAS mount.
  - Ensures pod affinity to the node where the physical data resides.

- **The retired Prometheus's claim**:
  - It is in the namespace `mon`, which the program declares, protected, for it alone. The program does not declare the claim, which a StatefulSet's claim template made.
  - Its volume is `Retain`, set by hand, since `local-path` makes volumes `Delete`. The namespace is protected so that the claim stays bound. Once the data is no longer wanted, the claim, the volume and its directory on the homelab host are each removed by hand.

## Application Services

The cluster hosts a variety of user-facing applications, each with tailored infrastructure requirements.

### Utility & Specialized Apps

- **Hath (Hentai@Home)**: A specialized client for a distributed image hosting network, utilizing cluster storage and networking.
- **Genshin Everyday**: An automation service for daily tasks in Genshin Impact.
- **Games**: Minecraft (Mc).

## Configuration Management

- Uses `Pulumi.yaml` and `Pulumi.<stack>.yaml` for configuration.
- `src/config.ts` uses Proxies to provide typed access to `image:*`, `chart:*`, and boolean flags.
- Heavily relies on **Sealed Secrets** for sensitive data, ensuring they can be safely committed to version control.

## Key Patterns

1. **Namespacing**: Most services are deployed into dedicated namespaces using the `namespaced` helper in `index.ts`.
2. **Component Resources**: High-level abstractions are built using `pulumi.ComponentResource` (e.g., `BaseCluster`, `Serving`, `Hath`).
3. **Template-based Config**: ConfigMaps are often generated from local files with template interpolation.
4. **Physical Name Management**: Uses `deleteBeforeReplace: true` and explicit names for resources that require stable naming or have Helm naming quirks.
