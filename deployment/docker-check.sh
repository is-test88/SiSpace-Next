#!/bin/sh
# 仅制作本地镜像，使用无网络、无卷、不会读取企业配置的临时容器试运行。
set -eu
cd "$(dirname "$0")/.."
test -z "$(git status --porcelain --untracked-files=all)" || { echo '请先使用干净提交。' >&2; exit 1; }
SOURCE_COMMIT=$(git rev-parse --verify HEAD)
SISPACE_TAG=$(git rev-parse --short=12 HEAD)
export SOURCE_COMMIT SISPACE_TAG
docker compose -f compose.yaml --profile '*' config --quiet
docker compose -f compose.yaml -f compose.postgres.yaml --profile '*' config --quiet
docker compose -f compose.yaml build app
docker compose -f compose.yaml --profile demo build demo
demo="sispace-next-demo:$SISPACE_TAG"
image="sispace-next:$SISPACE_TAG"
test "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image")" = "$SOURCE_COMMIT"
docker run --rm --init --network=none --read-only --cap-drop ALL --security-opt=no-new-privileges:true \
  --tmpfs /tmp:rw,nosuid,nodev,noexec,size=384m,mode=1777 "$demo" node deployment/smoke.ts
printf '镜像验收通过 %s  %s\n' "$image" "$SOURCE_COMMIT"
docker image inspect --format '{{.Id}}' "$image"
