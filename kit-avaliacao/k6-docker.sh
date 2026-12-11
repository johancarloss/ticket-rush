#!/bin/sh
# Runs k6 in a container, so the kit works without installing k6 on the machine (K6=<this script>).
# The image is pinned by digest; the repository is mounted at the same path, because the kit passes absolute paths.
set -eu
image="grafana/k6:1.8.2@sha256:00fdcebafbc86cb0137d429529b1caa401a02e09025f02fc74866fa6e2b004d8"
root="$(cd "$(dirname "$0")/.." && pwd)"
exec docker run --rm --network host --user "$(id -u):$(id -g)" \
  -v "$root:$root" -w "$(pwd)" "$image" "$@"
