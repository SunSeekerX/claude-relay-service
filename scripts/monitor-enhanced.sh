#!/bin/bash

# Claude Relay Service - 增强版实时监控脚本
# 结合并发监控和系统状态的完整监控方案

if [ "$1" = "-h" ] || [ "$1" = "--help" ]; then
    cat <<'EOF'
Claude Relay Service 实时监控脚本（每 5 秒刷新）

用法:
  pnpm run monitor
  bash scripts/monitor-enhanced.sh

快捷键:
  Enter / s   切换简单/详细显示模式
  Ctrl+C      退出监控
EOF
    exit 0
fi

# 安全加载 .env
load_dotenv() {
    local file="$1"
    [ -f "$file" ] || return 0
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        case "$line" in
            ''|\#*) continue ;;
        esac
        if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
            local key="${BASH_REMATCH[1]}"
            local val="${BASH_REMATCH[2]}"
            if [[ "$val" =~ ^\"(.*)\"$ ]]; then val="${BASH_REMATCH[1]}"; fi
            if [[ "$val" =~ ^\'(.*)\'$ ]]; then val="${BASH_REMATCH[1]}"; fi
            if [ -z "${!key+x}" ] || [ -z "${!key}" ]; then
                export "${key}=${val}"
            fi
        fi
    done < "$file"
}

load_dotenv ".env"

echo "Claude Relay Service - 增强版实时监控"
echo "按 Ctrl+C 退出 | 按 Enter 或 s 切换详细/简单模式"
echo "========================================"

# 获取服务配置
SERVICE_HOST=${HOST:-127.0.0.1}
SERVICE_PORT=${PORT:-3000}

# 如果 HOST 是 0.0.0.0，客户端应连接 127.0.0.1
if [ "$SERVICE_HOST" = "0.0.0.0" ]; then
    SERVICE_HOST="127.0.0.1"
fi

SERVICE_URL="http://${SERVICE_HOST}:${SERVICE_PORT}"

# 获取 Redis 配置（密码通过 REDISCLI_AUTH 传递，不暴露在命令行）
REDIS_HOST=${REDIS_HOST:-127.0.0.1}
REDIS_PORT=${REDIS_PORT:-6379}
if [ -n "$REDIS_PASSWORD" ]; then
    export REDISCLI_AUTH="$REDIS_PASSWORD"
fi

redis_cli() {
    redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" --no-auth-warning "$@"
}

# 检查 Redis 连接
if ! command -v redis-cli > /dev/null 2>&1; then
    echo "未检测到 redis-cli 命令，请先安装 Redis 客户端工具" >&2
    exit 1
fi
if ! redis_cli ping > /dev/null 2>&1; then
    echo "Redis 连接失败，请检查 Redis 服务是否运行" >&2
    echo "  配置: $REDIS_HOST:$REDIS_PORT" >&2
    exit 1
fi

# 显示模式: simple(简单) / detailed(详细)
DISPLAY_MODE="simple"

# 获取 API Key 详细信息
get_api_key_info() {
    local api_key_id=$1
    local api_key_name=$(redis_cli hget "apikey:$api_key_id" name 2>/dev/null)
    local concurrency_limit=$(redis_cli hget "apikey:$api_key_id" concurrencyLimit 2>/dev/null)
    local token_limit=$(redis_cli hget "apikey:$api_key_id" tokenLimit 2>/dev/null)
    local created_at=$(redis_cli hget "apikey:$api_key_id" createdAt 2>/dev/null)

    api_key_name=${api_key_name:-"Unknown"}

    if [ -z "$concurrency_limit" ] || [ "$concurrency_limit" = "0" ]; then
        concurrency_limit="无限制"
    fi

    if [ -z "$token_limit" ] || [ "$token_limit" = "0" ]; then
        token_limit="无限制"
    else
        token_limit=$(format_number "$token_limit")
    fi

    echo "$api_key_name|$concurrency_limit|$token_limit|$created_at"
}

# 获取使用统计信息
get_usage_stats() {
    local api_key_id=$1
    local today=$(date '+%Y-%m-%d')

    local total_requests=$(redis_cli hget "usage:$api_key_id" totalRequests 2>/dev/null)
    local total_tokens=$(redis_cli hget "usage:$api_key_id" totalTokens 2>/dev/null)
    local daily_requests=$(redis_cli hget "usage:daily:$api_key_id:$today" requests 2>/dev/null)
    local daily_tokens=$(redis_cli hget "usage:daily:$api_key_id:$today" tokens 2>/dev/null)

    total_requests=${total_requests:-0}
    total_tokens=${total_tokens:-0}
    daily_requests=${daily_requests:-0}
    daily_tokens=${daily_tokens:-0}

    echo "$total_requests|$total_tokens|$daily_requests|$daily_tokens"
}

# 格式化数字（使用 awk，不依赖 bc）
format_number() {
    local num=${1:-0}
    if [ "$num" -ge 1000000 ] 2>/dev/null; then
        awk -v n="$num" 'BEGIN { printf "%.1fM", n / 1000000 }'
    elif [ "$num" -ge 1000 ] 2>/dev/null; then
        awk -v n="$num" 'BEGIN { printf "%.1fK", n / 1000 }'
    else
        echo "$num"
    fi
}

# 获取系统信息
get_system_info() {
    local redis_info=$(redis_cli info server 2>/dev/null)
    local redis_memory_info=$(redis_cli info memory 2>/dev/null)

    local redis_version=$(echo "$redis_info" | grep '^redis_version:' | cut -d: -f2 | tr -d '\r')
    local redis_uptime=$(echo "$redis_info" | grep '^uptime_in_seconds:' | cut -d: -f2 | tr -d '\r')
    local used_memory=$(echo "$redis_memory_info" | grep '^used_memory_human:' | cut -d: -f2 | tr -d '\r')

    local redis_uptime_hours=0
    if [ -n "$redis_uptime" ]; then
        redis_uptime_hours=$((redis_uptime / 3600))
    fi

    local service_status="unknown"
    local service_uptime="0"
    if command -v curl > /dev/null 2>&1; then
        local health_response=$(curl -s --connect-timeout 3 "${SERVICE_URL}/health" 2>/dev/null)
        if [ $? -eq 0 ] && [ -n "$health_response" ]; then
            service_status=$(echo "$health_response" | grep -o '"status":"[^"]*"' | cut -d'"' -f4 | head -1)
            service_uptime=$(echo "$health_response" | grep -o '"uptime":[^,}]*' | cut -d: -f2 | head -1)
        fi
    fi

    local service_uptime_hours="0"
    if [ -n "$service_uptime" ] && [ "$service_uptime" != "null" ]; then
        service_uptime_hours=$(awk -v u="$service_uptime" 'BEGIN { printf "%.1f", u / 3600 }' 2>/dev/null)
    fi

    echo "${redis_version:-未知}|$redis_uptime_hours|${used_memory:-未知}|${service_status:-unknown}|${service_uptime_hours:-0}"
}

# 主监控函数
monitor_enhanced() {
    while true; do
        clear
        local mode_label="简单模式"
        if [ "$DISPLAY_MODE" = "detailed" ]; then
            mode_label="详细模式"
        fi
        echo "Claude Relay Service - 增强版实时监控 | $(date '+%Y-%m-%d %H:%M:%S')"
        echo "模式: $mode_label | 服务: $SERVICE_URL | Redis: $REDIS_HOST:$REDIS_PORT"
        echo "========================================"

        local system_info=$(get_system_info)
        local redis_version=$(echo "$system_info" | cut -d'|' -f1)
        local redis_uptime=$(echo "$system_info" | cut -d'|' -f2)
        local redis_memory=$(echo "$system_info" | cut -d'|' -f3)
        local service_status=$(echo "$system_info" | cut -d'|' -f4)
        local service_uptime=$(echo "$system_info" | cut -d'|' -f5)

        echo "系统状态概览："
        if [ "$service_status" = "healthy" ]; then
            echo "  服务: 健康 (运行 ${service_uptime}h)"
        else
            echo "  服务: 异常 ($service_status)"
        fi
        echo "  Redis: v${redis_version} (运行 ${redis_uptime}h, 内存 ${redis_memory})"
        echo ""

        local concurrency_keys=$(redis_cli --scan --pattern "concurrency:*" 2>/dev/null)
        local total_concurrent=0
        local active_keys=0
        local concurrent_details=""

        if [ -n "$concurrency_keys" ]; then
            while IFS= read -r key; do
                [ -z "$key" ] && continue
                local count=$(redis_cli get "$key" 2>/dev/null)
                if [ -n "$count" ] && [ "$count" -gt 0 ] 2>/dev/null; then
                    local api_key_id=${key#concurrency:}
                    local key_info=$(get_api_key_info "$api_key_id")
                    local key_name=$(echo "$key_info" | cut -d'|' -f1)
                    local concurrency_limit=$(echo "$key_info" | cut -d'|' -f2)

                    concurrent_details="${concurrent_details}${key_name}:${count}/${concurrency_limit} "
                    total_concurrent=$((total_concurrent + count))
                    active_keys=$((active_keys + 1))
                fi
            done <<< "$concurrency_keys"
        fi

        echo "当前并发状态："
        if [ "$total_concurrent" -eq 0 ]; then
            echo "  无活跃并发连接"
        else
            echo "  总并发: $total_concurrent 个连接 ($active_keys 个 API Key)"
            if [ "$DISPLAY_MODE" = "detailed" ]; then
                echo "  详情: $concurrent_details"
            fi
        fi
        echo ""

        local api_keys=$(redis_cli --scan --pattern "apikey:*" 2>/dev/null | awk -F: 'NF == 2 && $2 != "hash_map"')
        local total_keys=0
        if [ -n "$api_keys" ]; then
            total_keys=$(printf '%s\n' "$api_keys" | wc -l | tr -d ' ')
        fi
        local total_accounts=$(redis_cli --scan --pattern "claude:account:*" 2>/dev/null | awk 'NF' | wc -l | tr -d ' ')

        echo "资源统计："
        echo "  API Keys: $total_keys 个"
        echo "  Claude 账户: $total_accounts 个"

        if [ "$DISPLAY_MODE" = "detailed" ]; then
            echo ""
            echo "使用统计 (今日/总计)："

            local total_daily_requests=0
            local total_daily_tokens=0
            local total_requests=0
            local total_tokens=0

            if [ -n "$api_keys" ]; then
                while IFS= read -r key; do
                    [ -z "$key" ] && continue
                    local api_key_id=${key#apikey:}
                    local key_info=$(get_api_key_info "$api_key_id")
                    local key_name=$(echo "$key_info" | cut -d'|' -f1)
                    local usage_info=$(get_usage_stats "$api_key_id")

                    local key_total_requests=$(echo "$usage_info" | cut -d'|' -f1)
                    local key_total_tokens=$(echo "$usage_info" | cut -d'|' -f2)
                    local key_daily_requests=$(echo "$usage_info" | cut -d'|' -f3)
                    local key_daily_tokens=$(echo "$usage_info" | cut -d'|' -f4)

                    total_daily_requests=$((total_daily_requests + key_daily_requests))
                    total_daily_tokens=$((total_daily_tokens + key_daily_tokens))
                    total_requests=$((total_requests + key_total_requests))
                    total_tokens=$((total_tokens + key_total_tokens))

                    if [ $((key_daily_requests + key_total_requests)) -gt 0 ]; then
                        echo "  $key_name: ${key_daily_requests}req/$(format_number "$key_daily_tokens") | ${key_total_requests}req/$(format_number "$key_total_tokens")"
                    fi
                done <<< "$api_keys"
            fi

            echo "  系统总计: ${total_daily_requests}req/$(format_number "$total_daily_tokens") | ${total_requests}req/$(format_number "$total_tokens")"
        fi

        echo ""
        echo "刷新间隔: 5秒 | 按 Ctrl+C 退出 | 按 Enter 或 s 切换详细/简单模式"

        read -t 5 user_input
        if [ $? -eq 0 ]; then
            case "$user_input" in
                "s"|"S"|"")
                    if [ "$DISPLAY_MODE" = "simple" ]; then
                        DISPLAY_MODE="detailed"
                    else
                        DISPLAY_MODE="simple"
                    fi
                    ;;
            esac
        fi
    done
}

# 信号处理
cleanup() {
    echo ""
    echo "监控已停止"
    exit 0
}

trap cleanup SIGINT SIGTERM

# 开始监控
monitor_enhanced
