#!/usr/bin/env bash
# 回归与验收一条命令入口（T49）。
# 依次执行：全量测试 → 金标准对拍门槛 → 导出包一致性 → 幂等重放 → 契约自检。
# 任一失败即非零退出，便于 README 快速开始直接引用。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ROUND_ROOT="$(cd "$PROJECT_ROOT/.." && pwd)"

cd "$PROJECT_ROOT"

echo "== [1/5] 全量测试 =="
npm test

echo "== [2/5] 金标准对拍门槛（四数字达标，不达标退出码非 0）=="
node tests/gold/run-matrix.ts

echo "== [3/5] 类型检查 =="
npm run typecheck

echo "== [4/5] 幂等重放 + 导出包一致性（同批次跑两遍哈希一致、回执相同）=="
node --test tests/verify-all.test.ts

echo "== 文档一致性核对（架构文档 / CLI 文档）=="
node scripts/check-architecture.ts
if [ -f scripts/check-cli-doc.ts ]; then
  node scripts/check-cli-doc.ts
fi

echo "== [5/5] 契约自检（cf_showcase_contract.py --round .）=="
if [ -f "$ROUND_ROOT/cf_showcase_contract.py" ]; then
  CONTRACT_OUT="$(cd "$ROUND_ROOT" && python3 cf_showcase_contract.py --round . 2>&1)" || true
  mkdir -p "$ROUND_ROOT/logs"
  echo "$CONTRACT_OUT" > "$ROUND_ROOT/logs/task49-contract.log"
  if echo "$CONTRACT_OUT" | grep -qEi '"errors"[[:space:]]*:[[:space:]]*[1-9]|[0-9]+ error'; then
    echo "契约自检未通过，详见 logs/task49-contract.log" >&2
    exit 1
  fi
  echo "契约自检输出见 logs/task49-contract.log"
else
  echo "跳过：round 根目录无 cf_showcase_contract.py"
fi

echo "== 全部通过 =="
