#!/usr/bin/env bash
# Reset the sample company, then run the named scenarios in order (default: all eleven).
#   scripts/scenarios/run.sh            # s1 .. s11
#   scripts/scenarios/run.sh s2 s5      # only these
# The API must be running (default http://127.0.0.1:3002, override with SCENARIO_API).
# Each scenario writes results/results-S<n>.json and results/out-s<n>.txt.
set -u
cd "$(dirname "$0")"
B="${SCENARIO_API:-http://127.0.0.1:3002}"
mkdir -p results
[ $# -eq 0 ] && set -- s1 s2 s3 s4 s5 s6 s7 s8 s9 s10 s11

for i in $(seq 1 40); do curl -s -o /dev/null -w "%{http_code}" "$B/api/health" | grep -q 200 && break; sleep 2; done
tok() { curl -s -X POST "$B/api/authentication/login" -H "Content-Type: application/json" -d '{"username":"sample.admin","password":"Sample!Pass42"}' \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).token||'')}catch{console.log('')}})"; }
T=$(tok)
curl -s -X POST -H "Authorization: Bearer $T" -H "Content-Type: application/json" -d '{}' "$B/api/v1/advanced-planning/sample-panel/reset" >/dev/null
S=?
for i in $(seq 1 50); do
  sleep 8; T=$(tok)
  S=$(curl -s -H "Authorization: Bearer $T" "$B/api/v1/advanced-planning/sample-panel" \
    | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).reset.state)}catch{console.log('?')}})")
  { [ "$S" = done ] || [ "$S" = failed ]; } && break
done
echo "reset $S"
[ "$S" = done ] || exit 1

for s in "$@"; do
  n=$(echo "$s" | tr a-z A-Z)
  node "$s.mjs" > "results/out-$s.txt" 2>&1
  node -e "const r=require('./results/results-$n.json');const c={};r.forEach(x=>c[x.result]=(c[x.result]||0)+1);console.log('$n',JSON.stringify(c))"
  grep -v ": Pass" "results/out-$s.txt" | grep -E "^S" || true
done
