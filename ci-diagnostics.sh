#!/bin/bash
set -uo pipefail
jive-library cicd audit
result=$?
if [[ $result != 0 ]]; then
  bun --config=node_modules/jive-abstract-library/bunfig.toml fmt --no-script --no-config --no-editorconfig src test >/dev/null
  echo BEGINFORMAT
  git diff --no-color -- src test | gzip | base64
  echo ENDFORMAT
fi
exit "$result"
