#!/bin/bash
# shellcheck source=.env
set -e

[ -e ".env" ] && source .env

REGISTRY="${DOCKER_REGISTRY:-docker.io}"
IMAGE_NAME="s19y-mcp"
NAMESPACE="${DOCKER_NAMESPACE:-$USER}"
TAG="${DOCKER_TAG:-latest}"
PLATFORMS="${DOCKER_PLATFORMS:-linux/amd64,linux/arm64}"

# Optional argument: <namespace>/<image>[:<tag>], e.g.
# ./scripts/build.sh hqcz/s19y-mcp:v0.18.12
# Overrides NAMESPACE/IMAGE_NAME/TAG; the registry prefix stays
# DOCKER_REGISTRY (default docker.io).
if [ -n "$1" ]; then
  REF="$1"
  TAG="${REF##*:}"
  case "$TAG" in
    "$REF") TAG="latest" ;;
    *) REF="${REF%:*}" ;;
  esac
  IMAGE_NAME="${REF##*/}"
  NAMESPACE="${REF%/*}"
  case "$NAMESPACE" in
    */*) REGISTRY="${NAMESPACE%%/*}"
      NAMESPACE="${NAMESPACE#*/}" ;;
  esac
fi

FULL_IMAGE="${REGISTRY}/${NAMESPACE}/${IMAGE_NAME}:${TAG}"

echo "Building multi-arch image: ${FULL_IMAGE}"
echo "Platforms: ${PLATFORMS}"

# Create/use buildx builder
docker buildx create --name multiarch --driver docker-container --use 2>/dev/null || true
docker buildx inspect --bootstrap > /dev/null 2>&1

# Build and push
docker buildx build \
  --platform "${PLATFORMS}" \
  -t "${FULL_IMAGE}" \
  --push \
  .

echo "Done! Pushed: ${FULL_IMAGE}"
