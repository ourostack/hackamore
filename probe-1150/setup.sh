#!/bin/bash
# The old agent every try starts from: v0.1.473's, whose engine is the one released from November on.
set -euo pipefail
sw_vers
mkdir -p rel473 rel474
gh release download v0.1.473 --repo ourostack/hackamore -D rel473 -p 'ouro-reins-agent.*'
gh release download v0.1.474 --repo ourostack/hackamore -D rel474 -p 'ouro-reins-agent.*'
git clone -q --depth 1 --branch v0.1.473 https://github.com/ourostack/hackamore hk473
curl -fsSL https://github.com/ourostack/hackamore/releases/latest/download/ouro-reins-agent.json | tee latest.json
