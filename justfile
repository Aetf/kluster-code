# Custom CNPG postgres images. Each has a sibling `.conf` holding its build args,
# which doubles as the source of the image tag, so a version bump is a one-line
# edit in the `.conf`.

# pgvecto.rs + VectorChord, for immich
docker-vchord:
    #!/usr/bin/env bash
    set -euo pipefail
    set -a; source docker/pgvecto-rs-cnpg.conf; set +a
    tag="ghcr.io/aetf/vchord-cnpg:${PG_MAJOR}.${PG_MINOR}-${PG_REV}-${VECTORCHORD_SEMVER}"
    buildah bud -f docker/pgvecto-rs-cnpg.Containerfile \
      --build-arg-file docker/pgvecto-rs-cnpg.conf \
      --annotation org.opencontainers.image.source=https://github.com/Aetf/kluster-code \
      -t "$tag"
    buildah push "$tag"

updatecrd:
    npm run crds

docker-gha-runner:
    #!/usr/bin/env bash
    set -euo pipefail
    set -a; source docker/gha-runner.conf; set +a
    tag="ghcr.io/aetf/gha-runner:${GHA_RUNNER_VERSION}"
    buildah bud -f docker/gha-runner.Containerfile \
      --build-arg-file docker/gha-runner.conf \
      --annotation org.opencontainers.image.source=https://github.com/Aetf/kluster-code \
      -t "$tag"
    buildah push "$tag"
