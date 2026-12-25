#!/usr/bin/env bash
# Runs all given check scripts, even if an earlier one fails:
#   bash scripts/checks/run.sh <script>...
# The result is red if one fails. With EXPECT_RED=true it is the other way
# round: green only if at least one fails, to prove that a new check works.

if [ $# -eq 0 ]; then echo "::error::no check scripts given"; exit 1; fi
for script in "$@"; do
  # A missing file is never a planned failure.
  if [ ! -f "$script" ]; then echo "::error::$script does not exist"; exit 1; fi
done

failed=()
for script in "$@"; do
  echo "== $script"
  pnpm exec tsx "$script" || failed+=("$script")
done

if [ "${EXPECT_RED:-false}" = true ]; then
  if [ ${#failed[@]} -eq 0 ]; then
    echo "::error::a failure was expected, but all check scripts passed"
    exit 1
  fi
  for script in "${failed[@]}"; do echo "::notice::failed as expected: $script"; done
  exit 0
fi

for script in "${failed[@]}"; do echo "::error file=$script::$script failed"; done
[ ${#failed[@]} -eq 0 ]
