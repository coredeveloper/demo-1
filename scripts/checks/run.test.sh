#!/usr/bin/env bash
# Tests run.sh in both directions with one good and one bad check script.
# Always red if run.sh is wrong, also when a failure is expected.

run="$(dirname "$0")/run.sh"
folder=$(mktemp -d)
trap 'rm -rf "$folder"' EXIT
good=$folder/good.check.ts
bad=$folder/bad.check.ts
missing=$folder/missing.check.ts
echo 'console.log("good ran");' > "$good"
echo 'throw new Error("planted");' > "$bad"

wrong=0
# test_run <name> <EXPECT_RED> <exit code> <annotation, may be empty> <script>...
test_run() {
  local name=$1 expect_red=$2 code=$3 annotation=$4 output actual
  shift 4
  output=$(EXPECT_RED=$expect_red bash "$run" "$@" 2>&1)
  actual=$?
  if [ $actual -eq "$code" ] && [ "$(grep '^::' <<< "$output")" = "$annotation" ]; then
    echo "  ✓ $name: exit code $actual"
  else
    echo "  ✗ $name: exit code $actual instead of $code, or a wrong annotation"
    # The prefix keeps GitHub from reading the annotations in the output.
    sed 's/^/    | /' <<< "$output"
    wrong=1
  fi
}

test_run "all pass" false 0 "" "$good"
test_run "one fails" false 1 "::error file=$bad::$bad failed" "$bad" "$good"
test_run "all pass, failure expected" true 1 "::error::a failure was expected, but all check scripts passed" "$good"
test_run "one fails, failure expected" true 0 "::notice::failed as expected: $bad" "$bad" "$good"
test_run "missing file, failure expected" true 1 "::error::$missing does not exist" "$missing"
test_run "no scripts, failure expected" true 1 "::error::no check scripts given"

if ! EXPECT_RED=false bash "$run" "$bad" "$good" 2>&1 | grep -qx "good ran"; then
  echo "  ✗ a script after a failed one did not run"
  wrong=1
fi
exit $wrong
