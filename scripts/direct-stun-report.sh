#!/usr/bin/env bash
# 汇总直连（STUN/WebRTC）成功率、建立耗时与关闭原因（ADR-0136）。
#
# 用法：scripts/direct-stun-report.sh <cloud-log> [agent-log]
#   cloud-log  Cloud 的 zap JSON 日志，包含浏览器直连诊断与 direct offer 结果。
#   agent-log  可选。Agent 的 zap JSON 日志，用于配对 offer 与数据通道建立。
#
# 日志可以包含非 JSON 行，脚本会跳过它们。
set -euo pipefail

if [ $# -lt 1 ]; then
    echo "usage: $0 <cloud-log> [agent-log]" >&2
    exit 2
fi

cloud_log=$1
agent_log=${2:-}

for path in "$cloud_log" ${agent_log:+"$agent_log"}; do
    if [ ! -f "$path" ]; then
        echo "no such log file: $path" >&2
        exit 2
    fi
done

# read_json 把一行的 JSON 日志拆成对象，跳过无法解析的行。
read_json() {
    jq -R 'fromjson? // empty' < "$1"
}

section() {
    printf '\n== %s ==\n' "$1"
}

# percentiles 从标准输入的毫秒值算 n/p50/p90/max。
percentiles() {
    sort -n | awk '
        { v[NR] = $1 }
        END {
            if (NR == 0) { print "(无数据)"; exit }
            printf "n=%d p50=%dms p90=%dms max=%dms", NR, v[int((NR - 1) * 0.5) + 1], v[int((NR - 1) * 0.9) + 1], v[NR]
        }'
}

section "建立结果（浏览器 direct warm）"
read_json "$cloud_log" \
    | jq -r 'select(.msg == "frontend direct warm") | [.extra.deviceId // "unknown", .extra.outcome // "unknown"] | @tsv' \
    | awk -F'\t' '
        { total[$1]++; outcome[$1 SUBSEP $2]++; device[$1] = 1 }
        END {
            ready = 0; attempts = 0
            for (d in device) {
                attempts += total[d]
                ready += outcome[d SUBSEP "ready"]
                printf "  %s: %d/%d (%.1f%%)\n", d, outcome[d SUBSEP "ready"], total[d], 100 * outcome[d SUBSEP "ready"] / total[d]
            }
            if (attempts > 0) printf "  overall: %d/%d (%.1f%%)\n", ready, attempts, 100 * ready / attempts
            else print "  (无数据)"
        }'

section "失败阶段分布"
read_json "$cloud_log" \
    | jq -r 'select(.msg == "frontend direct warm" and .extra.outcome != "ready") | .extra.failStage // "unknown"' \
    | sort | uniq -c | sort -rn || true

section "失败原因（detail）"
read_json "$cloud_log" \
    | jq -r 'select(.msg == "frontend direct warm" and .extra.outcome != "ready") | (.extra.failStage // "unknown") + ": " + (.extra.detail // "")' \
    | sort | uniq -c | sort -rn | head -20 || true

section "建立耗时（成功尝试，totalMs）"
read_json "$cloud_log" \
    | jq -r 'select(.msg == "frontend direct warm" and .extra.outcome == "ready") | .extra.totalMs // empty' \
    | percentiles

section "各阶段耗时（成功尝试，累计毫秒）"
for field in configMs stunMs iceMs offerMs readyMs; do
    stats=$(read_json "$cloud_log" \
        | jq -r "select(.msg == \"frontend direct warm\" and .extra.outcome == \"ready\") | .extra.$field // empty" \
        | percentiles)
    printf '  %-9s %s\n' "$field" "$stats"
done

section "STUN 服务器探测（可达数/配置数 cached）"
read_json "$cloud_log" \
    | jq -r 'select(.msg == "frontend direct warm" and ((.extra.stunConfigured // 0) > 0)) | "\(.extra.stunReachable // 0)/\(.extra.stunConfigured) cached=\(.extra.stunCached // false)"' \
    | sort | uniq -c | sort -rn || true

section "成功连接的候选类型（local->remote）"
read_json "$cloud_log" \
    | jq -r 'select(.msg == "frontend direct warm" and .extra.outcome == "ready") | "\(.extra.localType // "?")->\(.extra.remoteType // "?")"' \
    | sort | uniq -c | sort -rn || true

section "关闭原因"
read_json "$cloud_log" \
    | jq -r 'select(.msg == "frontend direct close") | .extra.reason // "unknown"' \
    | sort | uniq -c | sort -rn || true

section "Cloud direct offer 结果"
read_json "$cloud_log" \
    | jq -r 'if .msg == "direct offer completed" then "ok" elif .msg == "direct offer failed" then (.code // "unknown") else empty end' \
    | sort | uniq -c | sort -rn || true

section "Cloud direct offer 信令耗时（毫秒）"
read_json "$cloud_log" \
    | jq -r 'select(.msg == "direct offer completed") | .elapsed // empty' \
    | awk '{ printf "%d\n", $1 * 1000 }' \
    | percentiles

if [ -n "$agent_log" ]; then
    section "Agent 配对（accept / channel open）"
    read_json "$agent_log" \
        | jq -r 'select(.msg == "direct lease accepted" or .msg == "direct channel open") | [.leaseID // "unknown", (if .msg == "direct channel open" then "open" else "accepted" end)] | @tsv' \
        | awk -F'\t' '
            { seen[$1] = 1; if ($2 == "open") opened[$1] = 1 }
            END {
                total = 0; open = 0
                for (l in seen) { total++; if (opened[l]) open++ }
                if (total == 0) print "  (无数据)"
                else printf "  channel open: %d/%d (%.1f%%)\n", open, total, 100 * open / total
            }'

    section "Agent 建立耗时（offer→channel open，毫秒）"
    read_json "$agent_log" \
        | jq -r 'select(.msg == "direct channel open") | .establish // empty' \
        | awk '{ printf "%d\n", $1 * 1000 }' \
        | percentiles

    section "Agent 关闭原因"
    read_json "$agent_log" \
        | jq -r 'select(.msg == "direct peer closed") | .reason // "unknown"' \
        | sort | uniq -c | sort -rn || true
fi
