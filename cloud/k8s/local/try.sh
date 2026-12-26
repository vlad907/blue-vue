#!/bin/sh
# Runs the cloud in a small Kubernetes on this computer (needs docker, kind and kubectl), at
# http://remote.localhost:8088. Remove it again with: kind delete cluster --name bluvu
set -e
cd "$(dirname "$0")/../../.."
here=cloud/k8s/local
[ -n "$SKIP_BUILD" ] || docker build -f cloud/Dockerfile -t bluvu-cloud:local .
kind get clusters | grep -qx bluvu || kind create cluster --config $here/kind.yaml
kind load docker-image --name bluvu bluvu-cloud:local
kubectl --context kind-bluvu apply -k $here
kubectl --context kind-bluvu -n bluvu-cloud rollout status deploy/postgres deploy/traefik deploy/bluvu-cloud --timeout=180s
kubectl --context kind-bluvu -n bluvu-cloud exec deploy/bluvu-cloud -- node server.mjs operator "${1:-you@example.com}"
